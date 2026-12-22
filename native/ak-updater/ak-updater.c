/*
 * ak-updater.c — Arknights Live 原生退出后增量更新替换与回滚器（Windows x64, C11）
 *
 * 设计目标：
 *   1. 零 PowerShell / 零 .ps1 脚本 / 零外部 DLL，仅调用 Win32 kernel32 + shell32 Unicode API；
 *   2. 严格路径穿越校验（禁止盘符、根路径、.. 段），全面支持中文/空格长路径；
 *   3. 等待父进程退出 → 预检全部暂存文件 → 逐文件备份与替换（支持跨盘符 C:<->D: 与文件锁退避重试）；
 *   4. 任意文件失败立即按逆序完整回滚至更新前状态，不留半残目录；
 *   5. 成功后清理备份与暂存目录，并按计划重新启动主程序。
 *
 * 用法：
 *   ak-updater.exe --version
 *   ak-updater.exe --plan <utf8-plan-file> [--log <utf8-log-file>] [--wait-timeout-ms <ms>]
 */

#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#define WIN32_LEAN_AND_MEAN

#include <windows.h>
#include <shellapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <stdbool.h>
#include <string.h>
#include <wchar.h>
#include <stdarg.h>

#define AK_UPDATER_VERSION "0.1.0"
#define MAX_RESTART_ARGS 16
#define DEFAULT_WAIT_TIMEOUT_MS 20000
#define DEFAULT_RETRY_ATTEMPTS 15
#define DEFAULT_RETRY_DELAY_MS 200

typedef enum {
    OP_APPLY = 0,
    OP_REMOVE = 1,
} op_kind_t;

typedef struct {
    op_kind_t kind;
    wchar_t *rel; /* normalized backslash relative path under resources */
} plan_op_t;

typedef struct {
    op_kind_t kind;
    wchar_t *rel;
    bool had_backup;
} applied_op_t;

typedef struct {
    int version;
    DWORD pid;
    DWORD wait_timeout_ms;
    DWORD retry_attempts;
    DWORD retry_delay_ms;
    bool restart_on_fail;
    bool cleanup_stage;
    wchar_t *resources_dir;
    wchar_t *stage_dir;
    wchar_t *backup_dir;
    wchar_t *restart_exe;
    wchar_t *restart_args[MAX_RESTART_ARGS];
    size_t restart_arg_count;
    wchar_t *log_file;
    wchar_t *status_file;
    plan_op_t *ops;
    size_t op_count;
    size_t op_cap;
} update_plan_t;

static HANDLE g_log_handle = INVALID_HANDLE_VALUE;

static wchar_t *utf8_to_wide(const char *s, int len) {
    if (!s) return NULL;
    int needed = MultiByteToWideChar(CP_UTF8, 0, s, len, NULL, 0);
    if (needed <= 0) {
        wchar_t *empty = (wchar_t *)calloc(1, sizeof(wchar_t));
        return empty;
    }
    wchar_t *w = (wchar_t *)calloc((size_t)needed + 1, sizeof(wchar_t));
    if (!w) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, s, len, w, needed);
    w[needed] = L'\0';
    return w;
}

static char *wide_to_utf8(const wchar_t *w) {
    if (!w) return NULL;
    int needed = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
    if (needed <= 0) {
        char *empty = (char *)calloc(1, 1);
        return empty;
    }
    char *s = (char *)calloc((size_t)needed + 1, 1);
    if (!s) return NULL;
    WideCharToMultiByte(CP_UTF8, 0, w, -1, s, needed, NULL, NULL);
    return s;
}

static wchar_t *wdup(const wchar_t *s) {
    if (!s) return NULL;
    size_t n = wcslen(s);
    wchar_t *p = (wchar_t *)malloc((n + 1) * sizeof(wchar_t));
    if (!p) return NULL;
    memcpy(p, s, (n + 1) * sizeof(wchar_t));
    return p;
}

static void log_open(const wchar_t *path) {
    if (!path || !path[0]) return;
    if (g_log_handle != INVALID_HANDLE_VALUE) {
        CloseHandle(g_log_handle);
        g_log_handle = INVALID_HANDLE_VALUE;
    }
    /* Ensure parent directory exists (best effort) */
    wchar_t *copy = wdup(path);
    if (copy) {
        for (wchar_t *p = copy; *p; p++) {
            if (*p == L'/') *p = L'\\';
        }
        wchar_t *slash = wcsrchr(copy, L'\\');
        if (slash && slash > copy) {
            *slash = L'\0';
            for (wchar_t *p = copy; *p; p++) {
                if (*p == L'\\' && p > copy && *(p - 1) != L':') {
                    *p = L'\0';
                    CreateDirectoryW(copy, NULL);
                    *p = L'\\';
                }
            }
            CreateDirectoryW(copy, NULL);
        }
        free(copy);
    }
    g_log_handle = CreateFileW(
        path,
        FILE_APPEND_DATA,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        NULL,
        OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        NULL
    );
}

static void log_close(void) {
    if (g_log_handle != INVALID_HANDLE_VALUE) {
        CloseHandle(g_log_handle);
        g_log_handle = INVALID_HANDLE_VALUE;
    }
}

static void log_msg(const char *fmt, ...) {
    SYSTEMTIME st;
    GetLocalTime(&st);
    char body[2048];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(body, sizeof(body), fmt, ap);
    va_end(ap);

    char line[2300];
    int n = snprintf(
        line,
        sizeof(line),
        "[%04u-%02u-%02u %02u:%02u:%02u.%03u] %s\r\n",
        (unsigned)st.wYear, (unsigned)st.wMonth, (unsigned)st.wDay,
        (unsigned)st.wHour, (unsigned)st.wMinute, (unsigned)st.wSecond,
        (unsigned)st.wMilliseconds,
        body
    );
    if (n <= 0) return;
    DWORD written = 0;
    if (g_log_handle != INVALID_HANDLE_VALUE) {
        WriteFile(g_log_handle, line, (DWORD)n, &written, NULL);
    }
}

static void write_status_file(const wchar_t *path, const char *status, const char *detail, size_t applied, size_t removed) {
    if (!path || !path[0]) return;
    HANDLE h = CreateFileW(
        path,
        GENERIC_WRITE,
        FILE_SHARE_READ,
        NULL,
        CREATE_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        NULL
    );
    if (h == INVALID_HANDLE_VALUE) return;
    char buf[2048];
    int n = snprintf(
        buf,
        sizeof(buf),
        "status=%s\napplied=%lu\nremoved=%lu\ndetail=%s\n",
        status ? status : "unknown",
        (unsigned long)applied,
        (unsigned long)removed,
        detail ? detail : ""
    );
    if (n > 0) {
        DWORD written = 0;
        WriteFile(h, buf, (DWORD)n, &written, NULL);
    }
    CloseHandle(h);
}

static bool ensure_parent_dirs(const wchar_t *file_path) {
    wchar_t *copy = wdup(file_path);
    if (!copy) return false;
    for (wchar_t *p = copy; *p; p++) {
        if (*p == L'/') *p = L'\\';
    }
    wchar_t *last = wcsrchr(copy, L'\\');
    if (!last || last == copy) {
        free(copy);
        return true;
    }
    *last = L'\0';

    /* Skip drive prefix like C:\ or UNC prefix \\server\share */
    wchar_t *start = copy;
    if (copy[0] == L'\\' && copy[1] == L'\\') {
        wchar_t *s1 = wcschr(copy + 2, L'\\');
        wchar_t *s2 = s1 ? wcschr(s1 + 1, L'\\') : NULL;
        start = s2 ? (s2 + 1) : (copy + wcslen(copy));
    } else if (copy[0] && copy[1] == L':') {
        start = copy + 2;
        if (*start == L'\\') start++;
    }

    for (wchar_t *p = start; *p; p++) {
        if (*p == L'\\') {
            *p = L'\0';
            if (copy[0]) {
                if (!CreateDirectoryW(copy, NULL)) {
                    DWORD err = GetLastError();
                    if (err != ERROR_ALREADY_EXISTS) {
                        free(copy);
                        return false;
                    }
                }
            }
            *p = L'\\';
        }
    }
    if (copy[0]) {
        if (!CreateDirectoryW(copy, NULL)) {
            DWORD err = GetLastError();
            if (err != ERROR_ALREADY_EXISTS) {
                free(copy);
                return false;
            }
        }
    }
    free(copy);
    return true;
}

static bool path_exists_file(const wchar_t *p) {
    DWORD attr = GetFileAttributesW(p);
    return (attr != INVALID_FILE_ATTRIBUTES) && ((attr & FILE_ATTRIBUTE_DIRECTORY) == 0);
}

static bool path_exists_any(const wchar_t *p) {
    return GetFileAttributesW(p) != INVALID_FILE_ATTRIBUTES;
}

static bool is_retryable_err(DWORD err) {
    return err == ERROR_SHARING_VIOLATION ||
           err == ERROR_LOCK_VIOLATION ||
           err == ERROR_ACCESS_DENIED ||
           err == ERROR_USER_MAPPED_FILE;
}

static wchar_t *join_path(const wchar_t *base, const wchar_t *rel) {
    size_t blen = wcslen(base);
    size_t rlen = wcslen(rel);
    while (blen > 0 && (base[blen - 1] == L'\\' || base[blen - 1] == L'/')) {
        if (blen == 3 && base[1] == L':') break;
        blen--;
    }
    wchar_t *out = (wchar_t *)malloc((blen + 1 + rlen + 1) * sizeof(wchar_t));
    if (!out) return NULL;
    memcpy(out, base, blen * sizeof(wchar_t));
    size_t pos = blen;
    if (pos > 0 && out[pos - 1] != L'\\' && out[pos - 1] != L'/') {
        out[pos++] = L'\\';
    }
    for (size_t i = 0; i < rlen; i++) {
        out[pos++] = (rel[i] == L'/') ? L'\\' : rel[i];
    }
    out[pos] = L'\0';
    return out;
}

/* Reject absolute paths, drive prefixes, NUL/control chars, and '..' segments */
static bool validate_and_normalize_rel(const wchar_t *raw, wchar_t **out_rel) {
    if (!raw || !raw[0]) return false;
    if (raw[0] == L'/' || raw[0] == L'\\') return false;
    size_t len = wcslen(raw);
    wchar_t *norm = (wchar_t *)malloc((len + 1) * sizeof(wchar_t));
    if (!norm) return false;

    size_t out_i = 0;
    size_t seg_start = 0;
    for (size_t i = 0; i <= len; i++) {
        wchar_t ch = raw[i];
        if (ch == L':') {
            free(norm);
            return false;
        }
        if (ch != L'\0' && ch < 0x20) {
            free(norm);
            return false;
        }
        bool is_sep = (ch == L'/' || ch == L'\\' || ch == L'\0');
        if (is_sep) {
            size_t seg_len = out_i - seg_start;
            if (seg_len == 0) {
                free(norm);
                return false;
            }
            if ((seg_len == 1 && norm[seg_start] == L'.') ||
                (seg_len == 2 && norm[seg_start] == L'.' && norm[seg_start + 1] == L'.')) {
                free(norm);
                return false;
            }
            if (ch != L'\0') {
                norm[out_i++] = L'\\';
                seg_start = out_i;
            } else {
                norm[out_i] = L'\0';
            }
        } else {
            norm[out_i++] = ch;
        }
    }
    if (out_i == 0) {
        free(norm);
        return false;
    }
    *out_rel = norm;
    return true;
}

static bool clear_readonly_attr(const wchar_t *p) {
    DWORD attr = GetFileAttributesW(p);
    if (attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_READONLY)) {
        SetFileAttributesW(p, attr & ~FILE_ATTRIBUTE_READONLY);
    }
    return true;
}

static bool move_or_copy_replace(
    const wchar_t *src,
    const wchar_t *dst,
    bool delete_src_on_copy,
    DWORD attempts,
    DWORD delay_ms,
    DWORD *last_err_out
) {
    if (!ensure_parent_dirs(dst)) {
        if (last_err_out) *last_err_out = GetLastError();
        return false;
    }
    for (DWORD i = 0; i < attempts; i++) {
        clear_readonly_attr(dst);
        if (MoveFileExW(src, dst, MOVEFILE_REPLACE_EXISTING)) {
            return true;
        }
        DWORD err = GetLastError();
        if (err == ERROR_NOT_SAME_DEVICE) {
            if (CopyFileW(src, dst, FALSE)) {
                if (delete_src_on_copy) {
                    clear_readonly_attr(src);
                    if (!DeleteFileW(src)) {
                        DWORD del_err = GetLastError();
                        if (is_retryable_err(del_err) && i + 1 < attempts) {
                            Sleep(delay_ms);
                            continue;
                        }
                        if (last_err_out) *last_err_out = del_err;
                        return false;
                    }
                }
                return true;
            }
            err = GetLastError();
        }
        if (last_err_out) *last_err_out = err;
        if (!is_retryable_err(err) || i + 1 >= attempts) {
            return false;
        }
        Sleep(delay_ms);
    }
    return false;
}

static bool delete_file_retry(const wchar_t *p, DWORD attempts, DWORD delay_ms, DWORD *last_err_out) {
    for (DWORD i = 0; i < attempts; i++) {
        if (!path_exists_any(p)) return true;
        clear_readonly_attr(p);
        if (DeleteFileW(p)) return true;
        DWORD err = GetLastError();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) return true;
        if (last_err_out) *last_err_out = err;
        if (!is_retryable_err(err) || i + 1 >= attempts) return false;
        Sleep(delay_ms);
    }
    return false;
}

static void delete_dir_recursive_best_effort(const wchar_t *dir) {
    if (!dir || !dir[0]) return;
    DWORD attr = GetFileAttributesW(dir);
    if (attr == INVALID_FILE_ATTRIBUTES) return;
    if ((attr & FILE_ATTRIBUTE_DIRECTORY) == 0) {
        clear_readonly_attr(dir);
        DeleteFileW(dir);
        return;
    }

    size_t len = wcslen(dir);
    wchar_t *pattern = (wchar_t *)malloc((len + 4) * sizeof(wchar_t));
    if (!pattern) return;
    swprintf(pattern, len + 4, L"%ls\\*", dir);

    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW(pattern, &fd);
    free(pattern);
    if (h != INVALID_HANDLE_VALUE) {
        do {
            if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
            wchar_t *child = join_path(dir, fd.cFileName);
            if (!child) continue;
            if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
                delete_dir_recursive_best_effort(child);
            } else {
                clear_readonly_attr(child);
                DeleteFileW(child);
            }
            free(child);
        } while (FindNextFileW(h, &fd));
        FindClose(h);
    }
    RemoveDirectoryW(dir);
}

static bool add_plan_op(update_plan_t *plan, op_kind_t kind, const wchar_t *raw_rel) {
    wchar_t *norm = NULL;
    if (!validate_and_normalize_rel(raw_rel, &norm)) {
        return false;
    }
    if (plan->op_count == plan->op_cap) {
        size_t next_cap = plan->op_cap ? plan->op_cap * 2 : 64;
        plan_op_t *next = (plan_op_t *)realloc(plan->ops, next_cap * sizeof(plan_op_t));
        if (!next) {
            free(norm);
            return false;
        }
        plan->ops = next;
        plan->op_cap = next_cap;
    }
    plan->ops[plan->op_count].kind = kind;
    plan->ops[plan->op_count].rel = norm;
    plan->op_count++;
    return true;
}

static void free_plan(update_plan_t *p) {
    free(p->resources_dir);
    free(p->stage_dir);
    free(p->backup_dir);
    free(p->restart_exe);
    for (size_t i = 0; i < p->restart_arg_count; i++) free(p->restart_args[i]);
    free(p->log_file);
    free(p->status_file);
    for (size_t i = 0; i < p->op_count; i++) free(p->ops[i].rel);
    free(p->ops);
}

static bool parse_plan_file(const wchar_t *plan_path, update_plan_t *plan, char *err_buf, size_t err_cap) {
    HANDLE h = CreateFileW(plan_path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) {
        snprintf(err_buf, err_cap, "failed to open plan file (err=%lu)", (unsigned long)GetLastError());
        return false;
    }
    LARGE_INTEGER sz;
    if (!GetFileSizeEx(h, &sz) || sz.QuadPart <= 0 || sz.QuadPart > 32 * 1024 * 1024) {
        CloseHandle(h);
        snprintf(err_buf, err_cap, "invalid plan file size");
        return false;
    }
    size_t buf_len = (size_t)sz.QuadPart;
    char *buf = (char *)malloc(buf_len + 1);
    if (!buf) {
        CloseHandle(h);
        snprintf(err_buf, err_cap, "out of memory reading plan");
        return false;
    }
    DWORD read_bytes = 0;
    BOOL ok = ReadFile(h, buf, (DWORD)buf_len, &read_bytes, NULL);
    CloseHandle(h);
    if (!ok || read_bytes == 0) {
        free(buf);
        snprintf(err_buf, err_cap, "failed to read plan file");
        return false;
    }
    buf[read_bytes] = '\0';

    /* Strip UTF-8 BOM if present */
    char *cur = buf;
    if (read_bytes >= 3 && (unsigned char)cur[0] == 0xEF && (unsigned char)cur[1] == 0xBB && (unsigned char)cur[2] == 0xBF) {
        cur += 3;
    }

    size_t line_no = 0;
    while (*cur) {
        line_no++;
        char *eol = cur;
        while (*eol && *eol != '\n' && *eol != '\r') eol++;
        char saved = *eol;
        *eol = '\0';

        /* Trim leading spaces */
        char *line = cur;
        while (*line == ' ' || *line == '\t') line++;
        if (*line != '\0' && *line != '#') {
            char *eq = strchr(line, '=');
            if (!eq) {
                snprintf(err_buf, err_cap, "malformed plan line %lu (missing '=')", (unsigned long)line_no);
                free(buf);
                return false;
            }
            *eq = '\0';
            const char *key = line;
            const char *val = eq + 1;

            if (strcmp(key, "VERSION") == 0) {
                plan->version = atoi(val);
            } else if (strcmp(key, "PID") == 0) {
                plan->pid = (DWORD)strtoul(val, NULL, 10);
            } else if (strcmp(key, "WAIT_TIMEOUT_MS") == 0) {
                unsigned long v = strtoul(val, NULL, 10);
                if (v > 0) plan->wait_timeout_ms = (DWORD)v;
            } else if (strcmp(key, "RETRY_ATTEMPTS") == 0) {
                unsigned long v = strtoul(val, NULL, 10);
                if (v > 0 && v <= 200) plan->retry_attempts = (DWORD)v;
            } else if (strcmp(key, "RETRY_DELAY_MS") == 0) {
                unsigned long v = strtoul(val, NULL, 10);
                if (v > 0 && v <= 5000) plan->retry_delay_ms = (DWORD)v;
            } else if (strcmp(key, "RESTART_ON_FAIL") == 0) {
                plan->restart_on_fail = (strcmp(val, "1") == 0 || strcmp(val, "true") == 0);
            } else if (strcmp(key, "CLEANUP_STAGE") == 0) {
                plan->cleanup_stage = !(strcmp(val, "0") == 0 || strcmp(val, "false") == 0);
            } else if (strcmp(key, "RESOURCES_DIR") == 0) {
                free(plan->resources_dir);
                plan->resources_dir = utf8_to_wide(val, -1);
            } else if (strcmp(key, "STAGE_DIR") == 0) {
                free(plan->stage_dir);
                plan->stage_dir = utf8_to_wide(val, -1);
            } else if (strcmp(key, "BACKUP_DIR") == 0) {
                free(plan->backup_dir);
                plan->backup_dir = utf8_to_wide(val, -1);
            } else if (strcmp(key, "RESTART_EXE") == 0) {
                free(plan->restart_exe);
                plan->restart_exe = utf8_to_wide(val, -1);
            } else if (strcmp(key, "RESTART_ARG") == 0) {
                if (plan->restart_arg_count < MAX_RESTART_ARGS) {
                    plan->restart_args[plan->restart_arg_count++] = utf8_to_wide(val, -1);
                }
            } else if (strcmp(key, "LOG_FILE") == 0) {
                if (!plan->log_file) plan->log_file = utf8_to_wide(val, -1);
            } else if (strcmp(key, "STATUS_FILE") == 0) {
                free(plan->status_file);
                plan->status_file = utf8_to_wide(val, -1);
            } else if (strcmp(key, "APPLY") == 0) {
                wchar_t *wval = utf8_to_wide(val, -1);
                bool added = add_plan_op(plan, OP_APPLY, wval);
                free(wval);
                if (!added) {
                    snprintf(err_buf, err_cap, "invalid APPLY relative path at line %lu", (unsigned long)line_no);
                    free(buf);
                    return false;
                }
            } else if (strcmp(key, "REMOVE") == 0) {
                wchar_t *wval = utf8_to_wide(val, -1);
                bool added = add_plan_op(plan, OP_REMOVE, wval);
                free(wval);
                if (!added) {
                    snprintf(err_buf, err_cap, "invalid REMOVE relative path at line %lu", (unsigned long)line_no);
                    free(buf);
                    return false;
                }
            }
        }

        if (saved == '\0') break;
        cur = eol + 1;
        if (saved == '\r' && *cur == '\n') cur++;
    }

    free(buf);

    if (plan->version != 1) {
        snprintf(err_buf, err_cap, "unsupported plan VERSION=%d", plan->version);
        return false;
    }
    if (!plan->resources_dir || !plan->resources_dir[0] ||
        !plan->stage_dir || !plan->stage_dir[0] ||
        !plan->backup_dir || !plan->backup_dir[0]) {
        snprintf(err_buf, err_cap, "plan missing RESOURCES_DIR / STAGE_DIR / BACKUP_DIR");
        return false;
    }
    if (plan->op_count == 0) {
        snprintf(err_buf, err_cap, "plan contains zero APPLY/REMOVE operations");
        return false;
    }
    return true;
}

static bool wait_for_parent_exit(DWORD pid, DWORD timeout_ms) {
    if (pid == 0) return true;
    HANDLE hProc = OpenProcess(SYNCHRONIZE, FALSE, pid);
    if (!hProc) {
        DWORD err = GetLastError();
        if (err == ERROR_INVALID_PARAMETER) {
            /* Process has already exited */
            log_msg("parent pid=%lu already exited", (unsigned long)pid);
            return true;
        }
        log_msg("OpenProcess(pid=%lu) returned err=%lu; waiting 500ms grace", (unsigned long)pid, (unsigned long)err);
        Sleep(500);
        return true;
    }
    log_msg("waiting for parent pid=%lu (timeout=%lu ms)", (unsigned long)pid, (unsigned long)timeout_ms);
    DWORD wr = WaitForSingleObject(hProc, timeout_ms);
    CloseHandle(hProc);
    if (wr == WAIT_OBJECT_0) {
        Sleep(250); /* allow Windows to release file mappings */
        log_msg("parent pid=%lu exited cleanly", (unsigned long)pid);
        return true;
    }
    log_msg("wait for parent pid=%lu failed/timed out (wr=%lu)", (unsigned long)pid, (unsigned long)wr);
    return false;
}

static void append_quoted_arg(wchar_t **buf, size_t *len, size_t *cap, const wchar_t *arg) {
    size_t need = *len + wcslen(arg) * 2 + 6;
    if (need > *cap) {
        size_t ncap = need * 2;
        wchar_t *nb = (wchar_t *)realloc(*buf, ncap * sizeof(wchar_t));
        if (!nb) return;
        *buf = nb;
        *cap = ncap;
    }
    if (*len > 0) (*buf)[(*len)++] = L' ';
    (*buf)[(*len)++] = L'"';
    size_t backslashes = 0;
    for (const wchar_t *p = arg; *p; p++) {
        if (*p == L'\\') {
            backslashes++;
        } else if (*p == L'"') {
            for (size_t k = 0; k < backslashes * 2 + 1; k++) (*buf)[(*len)++] = L'\\';
            (*buf)[(*len)++] = L'"';
            backslashes = 0;
        } else {
            for (size_t k = 0; k < backslashes; k++) (*buf)[(*len)++] = L'\\';
            (*buf)[(*len)++] = *p;
            backslashes = 0;
        }
    }
    for (size_t k = 0; k < backslashes * 2; k++) (*buf)[(*len)++] = L'\\';
    (*buf)[(*len)++] = L'"';
    (*buf)[*len] = L'\0';
}

static bool launch_restart_exe(const update_plan_t *plan) {
    if (!plan->restart_exe || !plan->restart_exe[0]) return true;
    if (!path_exists_file(plan->restart_exe)) {
        log_msg("restart exe missing, skipping relaunch");
        return false;
    }

    size_t cmd_len = 0, cmd_cap = 512;
    wchar_t *cmd = (wchar_t *)calloc(cmd_cap, sizeof(wchar_t));
    if (!cmd) return false;
    append_quoted_arg(&cmd, &cmd_len, &cmd_cap, plan->restart_exe);
    for (size_t i = 0; i < plan->restart_arg_count; i++) {
        append_quoted_arg(&cmd, &cmd_len, &cmd_cap, plan->restart_args[i]);
    }

    wchar_t *cwd = wdup(plan->restart_exe);
    if (cwd) {
        wchar_t *slash = wcsrchr(cwd, L'\\');
        if (slash) *slash = L'\0';
        else { free(cwd); cwd = NULL; }
    }

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    ZeroMemory(&si, sizeof(si));
    ZeroMemory(&pi, sizeof(pi));
    si.cb = sizeof(si);

    BOOL ok = CreateProcessW(
        plan->restart_exe,
        cmd,
        NULL,
        NULL,
        FALSE,
        DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP,
        NULL,
        cwd,
        &si,
        &pi
    );
    DWORD err = ok ? 0 : GetLastError();
    if (ok) {
        log_msg("relaunched app pid=%lu", (unsigned long)pi.dwProcessId);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
    } else {
        log_msg("failed to relaunch app (err=%lu)", (unsigned long)err);
    }
    free(cmd);
    free(cwd);
    return ok ? true : false;
}

static void rollback_ops(
    const update_plan_t *plan,
    const applied_op_t *done,
    size_t done_count
) {
    log_msg("starting rollback of %lu applied operation(s)", (unsigned long)done_count);
    for (size_t idx = done_count; idx > 0; idx--) {
        const applied_op_t *a = &done[idx - 1];
        wchar_t *dst = join_path(plan->resources_dir, a->rel);
        wchar_t *bak = join_path(plan->backup_dir, a->rel);
        char *rel_u8 = wide_to_utf8(a->rel);
        DWORD err = 0;

        if (dst && bak) {
            if (a->had_backup) {
                if (!move_or_copy_replace(bak, dst, true, plan->retry_attempts, plan->retry_delay_ms, &err)) {
                    log_msg("rollback restore FAILED for %s (err=%lu)", rel_u8 ? rel_u8 : "?", (unsigned long)err);
                } else {
                    log_msg("rollback restored %s", rel_u8 ? rel_u8 : "?");
                }
            } else if (a->kind == OP_APPLY) {
                if (!delete_file_retry(dst, plan->retry_attempts, plan->retry_delay_ms, &err)) {
                    log_msg("rollback delete FAILED for new file %s (err=%lu)", rel_u8 ? rel_u8 : "?", (unsigned long)err);
                } else {
                    log_msg("rollback removed new file %s", rel_u8 ? rel_u8 : "?");
                }
            }
        }
        free(rel_u8);
        free(dst);
        free(bak);
    }
}

int main(void) {
    int argc = 0;
    LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv) {
        fprintf(stderr, "CommandLineToArgvW failed\n");
        return 1;
    }

    const wchar_t *plan_path = NULL;
    const wchar_t *cli_log = NULL;
    DWORD cli_wait_ms = 0;

    for (int i = 1; i < argc; i++) {
        if (wcscmp(argv[i], L"--version") == 0 || wcscmp(argv[i], L"-v") == 0) {
            printf("ak-updater %s\n", AK_UPDATER_VERSION);
            LocalFree(argv);
            return 0;
        } else if (wcscmp(argv[i], L"--plan") == 0 && i + 1 < argc) {
            plan_path = argv[++i];
        } else if (wcscmp(argv[i], L"--log") == 0 && i + 1 < argc) {
            cli_log = argv[++i];
        } else if (wcscmp(argv[i], L"--wait-timeout-ms") == 0 && i + 1 < argc) {
            cli_wait_ms = (DWORD)wcstoul(argv[++i], NULL, 10);
        } else if (wcscmp(argv[i], L"--help") == 0 || wcscmp(argv[i], L"-h") == 0) {
            printf("Usage: ak-updater.exe --version | --plan <file> [--log <file>] [--wait-timeout-ms <ms>]\n");
            LocalFree(argv);
            return 0;
        }
    }

    if (!plan_path || !plan_path[0]) {
        fprintf(stderr, "ak-updater: missing --plan <file>\n");
        LocalFree(argv);
        return 2;
    }

    update_plan_t plan;
    ZeroMemory(&plan, sizeof(plan));
    plan.wait_timeout_ms = DEFAULT_WAIT_TIMEOUT_MS;
    plan.retry_attempts = DEFAULT_RETRY_ATTEMPTS;
    plan.retry_delay_ms = DEFAULT_RETRY_DELAY_MS;
    plan.restart_on_fail = false;
    plan.cleanup_stage = true;
    if (cli_log) plan.log_file = wdup(cli_log);

    char err_buf[512] = {0};
    if (!parse_plan_file(plan_path, &plan, err_buf, sizeof(err_buf))) {
        if (plan.log_file) log_open(plan.log_file);
        log_msg("plan parse error: %s", err_buf);
        fprintf(stderr, "ak-updater: %s\n", err_buf);
        log_close();
        free_plan(&plan);
        LocalFree(argv);
        return 2;
    }
    if (cli_wait_ms > 0) plan.wait_timeout_ms = cli_wait_ms;

    if (plan.log_file) log_open(plan.log_file);
    log_msg("ak-updater %s started (ops=%lu, pid=%lu)", AK_UPDATER_VERSION, (unsigned long)plan.op_count, (unsigned long)plan.pid);

    /* Step 1: Wait for parent Electron app to exit */
    if (!wait_for_parent_exit(plan.pid, plan.wait_timeout_ms)) {
        write_status_file(plan.status_file, "timeout", "parent process did not exit in time", 0, 0);
        log_close();
        free_plan(&plan);
        LocalFree(argv);
        return 3;
    }

    /* Step 2: Preflight check all staged APPLY files exist before touching target */
    for (size_t i = 0; i < plan.op_count; i++) {
        if (plan.ops[i].kind != OP_APPLY) continue;
        wchar_t *src = join_path(plan.stage_dir, plan.ops[i].rel);
        bool ok = src && path_exists_file(src);
        free(src);
        if (!ok) {
            char *rel_u8 = wide_to_utf8(plan.ops[i].rel);
            snprintf(err_buf, sizeof(err_buf), "staged file missing: %s", rel_u8 ? rel_u8 : "?");
            log_msg("preflight FAILED: %s", err_buf);
            free(rel_u8);
            write_status_file(plan.status_file, "preflight-failed", err_buf, 0, 0);
            if (plan.restart_on_fail) launch_restart_exe(&plan);
            log_close();
            free_plan(&plan);
            LocalFree(argv);
            return 4;
        }
    }

    /* Clean any stale backup dir from a previous attempt */
    delete_dir_recursive_best_effort(plan.backup_dir);

    /* Step 3: Transactional apply with per-file backup */
    applied_op_t *done = (applied_op_t *)calloc(plan.op_count, sizeof(applied_op_t));
    if (!done) {
        log_msg("out of memory allocating applied op table");
        write_status_file(plan.status_file, "error", "out of memory", 0, 0);
        log_close();
        free_plan(&plan);
        LocalFree(argv);
        return 1;
    }

    size_t done_count = 0;
    size_t applied_count = 0;
    size_t removed_count = 0;
    bool failed = false;

    for (size_t i = 0; i < plan.op_count; i++) {
        const plan_op_t *op = &plan.ops[i];
        wchar_t *dst = join_path(plan.resources_dir, op->rel);
        wchar_t *bak = join_path(plan.backup_dir, op->rel);
        wchar_t *src = (op->kind == OP_APPLY) ? join_path(plan.stage_dir, op->rel) : NULL;
        char *rel_u8 = wide_to_utf8(op->rel);

        if (!dst || !bak || (op->kind == OP_APPLY && !src)) {
            snprintf(err_buf, sizeof(err_buf), "memory allocation failed for %s", rel_u8 ? rel_u8 : "?");
            failed = true;
        } else if (op->kind == OP_APPLY) {
            bool had_bak = false;
            DWORD err = 0;
            if (path_exists_file(dst)) {
                if (!move_or_copy_replace(dst, bak, true, plan.retry_attempts, plan.retry_delay_ms, &err)) {
                    snprintf(err_buf, sizeof(err_buf), "backup failed for %s (err=%lu)", rel_u8 ? rel_u8 : "?", (unsigned long)err);
                    failed = true;
                } else {
                    had_bak = true;
                }
            }
            if (!failed) {
                /* Keep src in stage until commit succeeds by copying if cross-device, or moving */
                if (!move_or_copy_replace(src, dst, false, plan.retry_attempts, plan.retry_delay_ms, &err)) {
                    snprintf(err_buf, sizeof(err_buf), "replace failed for %s (err=%lu)", rel_u8 ? rel_u8 : "?", (unsigned long)err);
                    /* Restore this single file's backup right away if we moved dst -> bak */
                    if (had_bak) {
                        DWORD rerr = 0;
                        move_or_copy_replace(bak, dst, true, plan.retry_attempts, plan.retry_delay_ms, &rerr);
                    }
                    failed = true;
                } else {
                    done[done_count].kind = OP_APPLY;
                    done[done_count].rel = op->rel;
                    done[done_count].had_backup = had_bak;
                    done_count++;
                    applied_count++;
                }
            }
        } else { /* OP_REMOVE */
            if (path_exists_file(dst)) {
                DWORD err = 0;
                if (!move_or_copy_replace(dst, bak, true, plan.retry_attempts, plan.retry_delay_ms, &err)) {
                    snprintf(err_buf, sizeof(err_buf), "remove/backup failed for %s (err=%lu)", rel_u8 ? rel_u8 : "?", (unsigned long)err);
                    failed = true;
                } else {
                    done[done_count].kind = OP_REMOVE;
                    done[done_count].rel = op->rel;
                    done[done_count].had_backup = true;
                    done_count++;
                    removed_count++;
                }
            }
        }

        free(rel_u8);
        free(src);
        free(bak);
        free(dst);

        if (failed) {
            log_msg("apply FAILED: %s", err_buf);
            break;
        }
    }

    if (failed) {
        rollback_ops(&plan, done, done_count);
        delete_dir_recursive_best_effort(plan.backup_dir);
        write_status_file(plan.status_file, "rolled-back", err_buf, applied_count, removed_count);
        if (plan.restart_on_fail) {
            launch_restart_exe(&plan);
        }
        free(done);
        log_close();
        free_plan(&plan);
        LocalFree(argv);
        return 1;
    }

    /* Step 4: Commit succeeded — clean backup & stage, record status, relaunch app */
    log_msg("apply SUCCEEDED (applied=%lu, removed=%lu)", (unsigned long)applied_count, (unsigned long)removed_count);
    delete_dir_recursive_best_effort(plan.backup_dir);
    if (plan.cleanup_stage) {
        delete_dir_recursive_best_effort(plan.stage_dir);
    }
    write_status_file(plan.status_file, "ok", "updated", applied_count, removed_count);
    launch_restart_exe(&plan);

    free(done);
    log_close();
    free_plan(&plan);
    LocalFree(argv);
    return 0;
}
