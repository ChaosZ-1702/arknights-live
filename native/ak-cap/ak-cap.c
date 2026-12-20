/*
 * ak-cap: Lightweight native Windows packet capturer for arknights-live.
 *
 * Dynamically loads Npcap (wpcap.dll) at runtime — zero Wireshark dependency,
 * zero PowerShell/csc.exe runtime dependency, zero external runtime DLLs.
 *
 * CLI (compatible with dumpcap flags + native status/log/hotkey/elevation):
 *   ak-cap -D
 *       List capture interfaces in UTF-8: "<idx>. <deviceName> (<friendlyName>)"
 *   ak-cap -i <index|deviceName> [-f <bpf>] -w <out.pcapng>
 *          [-c <maxPackets>] [-a duration:<seconds>] [--stop-file <path>]
 *          [--status-file <path>] [--log-file <path>] [--tag <tag>]
 *          [--hotkey-file <path>] [--esc-flag-file <path>] [-q]
 *   ak-cap --elevate [--parent-hwnd <hwnd>] <child-args...>
 *       Relaunch self elevated via Win32 ShellExecuteExW("runas") anchored to parent HWND.
 *   ak-cap --is-admin
 *       Print "1" if current process token is elevated Administrator, else "0".
 *   ak-cap --version
 *
 * Build (MinGW-w64 x64, standalone static binary):
 *   gcc -O2 -Wall -Wextra -std=c11 -static -s -o bin/ak-cap.exe native/ak-cap/ak-cap.c \
 *       -liphlpapi -lws2_32 -lshell32 -luser32 -ladvapi32
 */

#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <iphlpapi.h>
#include <windows.h>
#include <shellapi.h>
#include <share.h>
#include <fcntl.h>
#include <io.h>
#include <stdint.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>

#ifndef MOD_NOREPEAT
#define MOD_NOREPEAT 0x4000
#endif

#ifndef SEE_MASK_NOASYNC
#define SEE_MASK_NOASYNC 0x00000100
#endif

#define AK_CAP_VERSION "0.2.0"

/* -------------------- Minimal wpcap.dll ABI (Windows x64) -------------------- */

#define PCAP_ERRBUF_SIZE 256
#define PCAP_NETMASK_UNKNOWN 0xffffffffU
#define AK_SNAPLEN 65535

typedef void pcap_t;

typedef struct ak_pcap_if {
    struct ak_pcap_if *next;
    char *name;
    char *description;
    void *addresses;
    uint32_t flags;
} ak_pcap_if_t;

typedef struct ak_pcap_pkthdr {
    struct timeval ts;   /* Windows x64: two 32-bit longs = 8 bytes */
    uint32_t caplen;
    uint32_t len;
} ak_pcap_pkthdr_t;

typedef struct ak_bpf_program {
    unsigned int bf_len;
    void *bf_insns;
} ak_bpf_program_t;

_Static_assert(sizeof(struct timeval) == 8, "Windows struct timeval must be 8 bytes");
_Static_assert(sizeof(ak_pcap_pkthdr_t) == 16, "pcap_pkthdr must be 16 bytes on Windows");

typedef int       (__cdecl *fn_pcap_findalldevs)(ak_pcap_if_t **alldevsp, char *errbuf);
typedef void      (__cdecl *fn_pcap_freealldevs)(ak_pcap_if_t *alldevs);
typedef pcap_t *  (__cdecl *fn_pcap_open_live)(const char *device, int snaplen, int promisc, int to_ms, char *errbuf);
typedef int       (__cdecl *fn_pcap_compile)(pcap_t *p, ak_bpf_program_t *fp, const char *str, int optimize, uint32_t netmask);
typedef int       (__cdecl *fn_pcap_setfilter)(pcap_t *p, ak_bpf_program_t *fp);
typedef void      (__cdecl *fn_pcap_freecode)(ak_bpf_program_t *fp);
typedef int       (__cdecl *fn_pcap_datalink)(pcap_t *p);
typedef int       (__cdecl *fn_pcap_next_ex)(pcap_t *p, ak_pcap_pkthdr_t **pkt_header, const uint8_t **pkt_data);
typedef void      (__cdecl *fn_pcap_breakloop)(pcap_t *p);
typedef void      (__cdecl *fn_pcap_close)(pcap_t *p);
typedef char *    (__cdecl *fn_pcap_geterr)(pcap_t *p);
typedef int       (__cdecl *fn_pcap_setmintocopy)(pcap_t *p, int size);

typedef struct {
    HMODULE dll;
    fn_pcap_findalldevs   findalldevs;
    fn_pcap_freealldevs   freealldevs;
    fn_pcap_open_live     open_live;
    fn_pcap_compile       compile;
    fn_pcap_setfilter     setfilter;
    fn_pcap_freecode      freecode;
    fn_pcap_datalink      datalink;
    fn_pcap_next_ex       next_ex;
    fn_pcap_breakloop     breakloop;
    fn_pcap_close         close;
    fn_pcap_geterr        geterr;
    fn_pcap_setmintocopy  setmintocopy; /* optional */
} wpcap_api_t;

static volatile LONG g_stop_requested = 0;
static pcap_t *g_active_handle = NULL;
static wpcap_api_t g_pcap = {0};

static BOOL WINAPI on_console_ctrl(DWORD ctrl_type) {
    (void)ctrl_type;
    InterlockedExchange(&g_stop_requested, 1);
    if (g_active_handle && g_pcap.breakloop) {
        g_pcap.breakloop(g_active_handle);
    }
    return TRUE;
}

static bool load_wpcap(wpcap_api_t *api, char *err, size_t err_cap) {
    memset(api, 0, sizeof(*api));
    char sysdir[MAX_PATH] = {0};
    char npcap_dir[MAX_PATH + 32] = {0};
    if (GetSystemDirectoryA(sysdir, (UINT)sizeof(sysdir)) > 0) {
        snprintf(npcap_dir, sizeof(npcap_dir), "%s\\Npcap", sysdir);
        SetDllDirectoryA(npcap_dir);
        api->dll = LoadLibraryA("wpcap.dll");
        SetDllDirectoryA(NULL);
    }
    if (!api->dll) {
        api->dll = LoadLibraryA("wpcap.dll");
    }
    if (!api->dll) {
        snprintf(err, err_cap, "Npcap (wpcap.dll) not found; please install Npcap from https://npcap.com/");
        return false;
    }

#define LOAD_REQ(field, sym) \
    do { \
        api->field = (fn_##sym)(void *)GetProcAddress(api->dll, #sym); \
        if (!api->field) { \
            snprintf(err, err_cap, "wpcap.dll missing required symbol: %s", #sym); \
            FreeLibrary(api->dll); \
            api->dll = NULL; \
            return false; \
        } \
    } while (0)

    LOAD_REQ(findalldevs, pcap_findalldevs);
    LOAD_REQ(freealldevs, pcap_freealldevs);
    LOAD_REQ(open_live,   pcap_open_live);
    LOAD_REQ(compile,     pcap_compile);
    LOAD_REQ(setfilter,   pcap_setfilter);
    LOAD_REQ(freecode,    pcap_freecode);
    LOAD_REQ(datalink,    pcap_datalink);
    LOAD_REQ(next_ex,     pcap_next_ex);
    LOAD_REQ(breakloop,   pcap_breakloop);
    LOAD_REQ(close,       pcap_close);
    LOAD_REQ(geterr,      pcap_geterr);
#undef LOAD_REQ

    api->setmintocopy = (fn_pcap_setmintocopy)(void *)GetProcAddress(api->dll, "pcap_setmintocopy");
    return true;
}

/* -------------------- UTF-16 / UTF-8 helpers -------------------- */

static char *wide_to_utf8(const wchar_t *w) {
    if (!w) return NULL;
    int len = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
    if (len <= 0) return NULL;
    char *out = (char *)malloc((size_t)len);
    if (!out) return NULL;
    WideCharToMultiByte(CP_UTF8, 0, w, -1, out, len, NULL, NULL);
    return out;
}

static wchar_t *utf8_to_wide(const char *s) {
    if (!s) return NULL;
    int len = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    if (len <= 0) return NULL;
    wchar_t *out = (wchar_t *)malloc((size_t)len * sizeof(wchar_t));
    if (!out) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, s, -1, out, len);
    return out;
}

static char *acp_to_utf8(const char *s) {
    if (!s) return NULL;
    int wlen = MultiByteToWideChar(CP_ACP, 0, s, -1, NULL, 0);
    if (wlen <= 0) return _strdup(s);
    wchar_t *w = (wchar_t *)malloc((size_t)wlen * sizeof(wchar_t));
    if (!w) return _strdup(s);
    MultiByteToWideChar(CP_ACP, 0, s, -1, w, wlen);
    char *u = wide_to_utf8(w);
    free(w);
    return u ? u : _strdup(s);
}

static bool file_exists_w(const wchar_t *wpath) {
    if (!wpath || !wpath[0]) return false;
    DWORD attr = GetFileAttributesW(wpath);
    return attr != INVALID_FILE_ATTRIBUTES;
}

static bool is_process_admin(void) {
    SID_IDENTIFIER_AUTHORITY nt_auth = SECURITY_NT_AUTHORITY;
    PSID admin_group = NULL;
    BOOL is_member = FALSE;
    if (AllocateAndInitializeSid(&nt_auth, 2, SECURITY_BUILTIN_DOMAIN_RID, DOMAIN_ALIAS_RID_ADMINS,
                                 0, 0, 0, 0, 0, 0, &admin_group)) {
        CheckTokenMembership(NULL, admin_group, &is_member);
        FreeSid(admin_group);
    }
    return is_member ? true : false;
}

/* -------------------- Status JSON & Log File Writers -------------------- */

typedef struct {
    wchar_t *status_w;
    wchar_t *log_w;
    const char *tag_u8;
    const char *pcap_u8;
} cap_runtime_t;

static void write_json_escaped(FILE *fp, const char *s) {
    fputc('"', fp);
    if (s) {
        for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
            unsigned char c = *p;
            if (c == '"') fputs("\\\"", fp);
            else if (c == '\\') fputs("\\\\", fp);
            else if (c == '\b') fputs("\\b", fp);
            else if (c == '\f') fputs("\\f", fp);
            else if (c == '\n') fputs("\\n", fp);
            else if (c == '\r') fputs("\\r", fp);
            else if (c == '\t') fputs("\\t", fp);
            else if (c < 0x20) fprintf(fp, "\\u%04x", (unsigned)c);
            else fputc((int)c, fp);
        }
    }
    fputc('"', fp);
}

static void rt_write_log(const cap_runtime_t *rt, const char *fmt, ...) {
    if (!rt || !rt->log_w) return;
    SYSTEMTIME lt;
    GetLocalTime(&lt);
    char msg[1024];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(msg, sizeof(msg), fmt, ap);
    va_end(ap);

    FILE *fp = _wfsopen(rt->log_w, L"ab", _SH_DENYNO);
    if (!fp) return;
    fprintf(fp, "[%02u:%02u:%02u] %s\n", (unsigned)lt.wHour, (unsigned)lt.wMinute, (unsigned)lt.wSecond, msg);
    fflush(fp);
    fclose(fp);
}

static void rt_write_status(const cap_runtime_t *rt, const char *status, const char *detail) {
    if (!rt || !rt->status_w) return;
    SYSTEMTIME st;
    GetSystemTime(&st);
    char ts[64];
    snprintf(ts, sizeof(ts), "%04u-%02u-%02uT%02u:%02u:%02u.%03uZ",
             (unsigned)st.wYear, (unsigned)st.wMonth, (unsigned)st.wDay,
             (unsigned)st.wHour, (unsigned)st.wMinute, (unsigned)st.wSecond,
             (unsigned)st.wMilliseconds);

    size_t slen = wcslen(rt->status_w);
    wchar_t *tmp_w = (wchar_t *)malloc((slen + 16) * sizeof(wchar_t));
    FILE *fp = NULL;
    bool use_tmp = false;
    if (tmp_w) {
        swprintf(tmp_w, slen + 16, L"%ls.tmp", rt->status_w);
        fp = _wfsopen(tmp_w, L"wb", _SH_DENYNO);
        if (fp) use_tmp = true;
    }
    if (!fp) {
        fp = _wfsopen(rt->status_w, L"wb", _SH_DENYNO);
    }
    if (!fp) {
        free(tmp_w);
        return;
    }

    fputs("{\"schemaVersion\":1,\"tag\":", fp);
    write_json_escaped(fp, rt->tag_u8 ? rt->tag_u8 : "");
    fputs(",\"status\":", fp);
    write_json_escaped(fp, status ? status : "unknown");
    fputs(",\"detail\":", fp);
    write_json_escaped(fp, detail ? detail : "");
    fputs(",\"pcap\":", fp);
    if (rt->pcap_u8 && rt->pcap_u8[0]) write_json_escaped(fp, rt->pcap_u8);
    else fputs("null", fp);
    fputs(",\"updatedAt\":", fp);
    write_json_escaped(fp, ts);
    fprintf(fp, ",\"supervisorPid\":%lu}", (unsigned long)GetCurrentProcessId());
    fflush(fp);
    fclose(fp);

    if (use_tmp) {
        if (!MoveFileExW(tmp_w, rt->status_w, MOVEFILE_REPLACE_EXISTING)) {
            /* Fallback: overwrite directly if file is transiently read-locked */
            FILE *fp2 = _wfsopen(rt->status_w, L"wb", _SH_DENYNO);
            if (fp2) {
                FILE *src = _wfsopen(tmp_w, L"rb", _SH_DENYNO);
                if (src) {
                    char buf[512];
                    size_t n;
                    while ((n = fread(buf, 1, sizeof(buf), src)) > 0) fwrite(buf, 1, n, fp2);
                    fclose(src);
                }
                fflush(fp2);
                fclose(fp2);
            }
            DeleteFileW(tmp_w);
        }
    }
    free(tmp_w);
}

/* -------------------- Native Elevated Hotkey Bridge -------------------- */

#define AK_HOTKEY_ID_ESC 0x414B

typedef struct {
    wchar_t *hotkey_w;
    wchar_t *esc_flag_w;
    bool enabled;
    bool esc_registered;
    bool last_down[5];
    ULONGLONG last_poll_tick;
} ak_hotkeys_t;

static const int AK_VKEYS[5] = { 0x77, 0x78, 0x79, 0xC0, 0x1B };
static const char *AK_VKEY_NAMES[5] = { "F8", "F9", "F10", "`", "Escape" };

static int64_t utc_epoch_ms(void) {
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    uint64_t v = ((uint64_t)ft.dwHighDateTime << 32) | (uint64_t)ft.dwLowDateTime;
    if (v < 116444736000000000ULL) return 0;
    return (int64_t)((v - 116444736000000000ULL) / 10000ULL);
}

static void hotkeys_init(ak_hotkeys_t *hk, const char *hotkey_u8, const char *esc_flag_u8) {
    memset(hk, 0, sizeof(*hk));
    if (!hotkey_u8 || !hotkey_u8[0]) return;
    hk->hotkey_w = utf8_to_wide(hotkey_u8);
    if (!hk->hotkey_w) return;
    if (esc_flag_u8 && esc_flag_u8[0]) {
        hk->esc_flag_w = utf8_to_wide(esc_flag_u8);
    }
    DeleteFileW(hk->hotkey_w);
    if (hk->esc_flag_w) DeleteFileW(hk->esc_flag_w);
    for (int i = 0; i < 5; i++) {
        (void)GetAsyncKeyState(AK_VKEYS[i]);
        hk->last_down[i] = false;
    }
    hk->enabled = true;
    hk->last_poll_tick = 0;
}

static void hotkeys_poll(ak_hotkeys_t *hk, ULONGLONG now_tick) {
    if (!hk || !hk->enabled) return;
    if (hk->last_poll_tick > 0 && (now_tick - hk->last_poll_tick) < 20ULL) return;
    hk->last_poll_tick = now_tick;

    bool want_esc = hk->esc_flag_w && file_exists_w(hk->esc_flag_w);
    if (want_esc && !hk->esc_registered) {
        hk->esc_registered = RegisterHotKey(NULL, AK_HOTKEY_ID_ESC, MOD_NOREPEAT, 0x1B) ? true : false;
    } else if (!want_esc && hk->esc_registered) {
        UnregisterHotKey(NULL, AK_HOTKEY_ID_ESC);
        hk->esc_registered = false;
    }

    bool esc_from_hotkey = false;
    MSG msg;
    while (PeekMessageW(&msg, NULL, WM_HOTKEY, WM_HOTKEY, PM_REMOVE)) {
        if ((int)msg.wParam == AK_HOTKEY_ID_ESC) {
            esc_from_hotkey = true;
        }
    }

    int64_t fg = (int64_t)(intptr_t)GetForegroundWindow();
    int64_t now_ms = utc_epoch_ms();
    char buf[512];
    size_t used = 0;

    for (int i = 0; i < 5; i++) {
        SHORT st = GetAsyncKeyState(AK_VKEYS[i]);
        bool down = (st & 0x8000) != 0;
        bool tap = (st & 0x0001) != 0;
        bool pressed = (down && !hk->last_down[i]) || (!hk->last_down[i] && tap);
        if (i == 4 && esc_from_hotkey) {
            pressed = true;
            hk->last_down[i] = true;
        } else {
            hk->last_down[i] = down;
        }
        if (pressed && used + 96 < sizeof(buf)) {
            int n = snprintf(buf + used, sizeof(buf) - used,
                             "{\"k\":\"%s\",\"fg\":\"%lld\",\"t\":%lld}\n",
                             AK_VKEY_NAMES[i], (long long)fg, (long long)now_ms);
            if (n > 0) used += (size_t)n;
        }
    }

    if (used > 0) {
        FILE *fp = _wfsopen(hk->hotkey_w, L"ab", _SH_DENYNO);
        if (fp) {
            fwrite(buf, 1, used, fp);
            fflush(fp);
            fclose(fp);
        }
    }
}

static void hotkeys_cleanup(ak_hotkeys_t *hk) {
    if (!hk) return;
    if (hk->esc_registered) {
        UnregisterHotKey(NULL, AK_HOTKEY_ID_ESC);
        hk->esc_registered = false;
    }
    if (hk->esc_flag_w) {
        DeleteFileW(hk->esc_flag_w);
        free(hk->esc_flag_w);
        hk->esc_flag_w = NULL;
    }
    if (hk->hotkey_w) {
        DeleteFileW(hk->hotkey_w);
        free(hk->hotkey_w);
        hk->hotkey_w = NULL;
    }
    hk->enabled = false;
}

/* -------------------- Native Win32 UAC Elevation (--elevate) -------------------- */

static bool append_wide(wchar_t **buf, size_t *len, size_t *cap, const wchar_t *src, size_t n) {
    if (*len + n + 1 > *cap) {
        size_t next_cap = (*cap == 0) ? 256 : *cap * 2;
        while (next_cap < *len + n + 1) next_cap *= 2;
        wchar_t *nb = (wchar_t *)realloc(*buf, next_cap * sizeof(wchar_t));
        if (!nb) return false;
        *buf = nb;
        *cap = next_cap;
    }
    memcpy(*buf + *len, src, n * sizeof(wchar_t));
    *len += n;
    (*buf)[*len] = L'\0';
    return true;
}

static bool append_quoted_win_arg(wchar_t **buf, size_t *len, size_t *cap, const wchar_t *arg) {
    if (*len > 0) {
        if (!append_wide(buf, len, cap, L" ", 1)) return false;
    }
    if (!append_wide(buf, len, cap, L"\"", 1)) return false;
    size_t bs = 0;
    for (const wchar_t *p = arg; *p; p++) {
        if (*p == L'\\') {
            bs++;
        } else if (*p == L'"') {
            for (size_t k = 0; k < bs * 2 + 1; k++) {
                if (!append_wide(buf, len, cap, L"\\", 1)) return false;
            }
            if (!append_wide(buf, len, cap, L"\"", 1)) return false;
            bs = 0;
        } else {
            for (size_t k = 0; k < bs; k++) {
                if (!append_wide(buf, len, cap, L"\\", 1)) return false;
            }
            bs = 0;
            if (!append_wide(buf, len, cap, p, 1)) return false;
        }
    }
    for (size_t k = 0; k < bs * 2; k++) {
        if (!append_wide(buf, len, cap, L"\\", 1)) return false;
    }
    return append_wide(buf, len, cap, L"\"", 1);
}

static int cmd_elevate(int wargc, LPWSTR *wargv) {
    wchar_t self_path[MAX_PATH * 4];
    DWORD self_len = GetModuleFileNameW(NULL, self_path, (DWORD)(sizeof(self_path) / sizeof(self_path[0])));
    if (self_len == 0 || self_len >= (DWORD)(sizeof(self_path) / sizeof(self_path[0]))) {
        fprintf(stderr, "ak-cap: GetModuleFileNameW failed (win32=%lu)\n", (unsigned long)GetLastError());
        return 1;
    }

    HWND parent_hwnd = NULL;
    wchar_t *params = NULL;
    size_t plen = 0, pcap = 0;

    for (int i = 1; i < wargc; i++) {
        if (wcscmp(wargv[i], L"--elevate") == 0) {
            continue;
        }
        if (wcscmp(wargv[i], L"--parent-hwnd") == 0 && i + 1 < wargc) {
            const wchar_t *hs = wargv[++i];
            unsigned long long hv = _wcstoui64(hs, NULL, 0);
            HWND cand = (HWND)(uintptr_t)hv;
            if (cand && IsWindow(cand)) {
                parent_hwnd = cand;
            }
            continue;
        }
        if (!append_quoted_win_arg(&params, &plen, &pcap, wargv[i])) {
            free(params);
            fprintf(stderr, "ak-cap: out of memory building elevated args\n");
            return 1;
        }
    }

    SHELLEXECUTEINFOW sei;
    memset(&sei, 0, sizeof(sei));
    sei.cbSize = sizeof(sei);
    sei.fMask = SEE_MASK_FLAG_NO_UI | SEE_MASK_NOASYNC;
    sei.hwnd = parent_hwnd;
    sei.lpVerb = L"runas";
    sei.lpFile = self_path;
    sei.lpParameters = params ? params : L"";
    sei.nShow = SW_HIDE;

    BOOL ok = ShellExecuteExW(&sei);
    DWORD err = ok ? 0 : GetLastError();
    free(params);

    if (ok) {
        return 0;
    }
    if (err == ERROR_CANCELLED) {
        fprintf(stderr, "UAC_CANCELLED\n");
        return (int)ERROR_CANCELLED;
    }

    LPWSTR msg_w = NULL;
    DWORD fm = FormatMessageW(
        FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
        NULL, err, 0, (LPWSTR)&msg_w, 0, NULL);
    if (fm > 0 && msg_w) {
        char *msg_u8 = wide_to_utf8(msg_w);
        LocalFree(msg_w);
        if (msg_u8) {
            for (char *p = msg_u8; *p; p++) {
                if (*p == '\r' || *p == '\n') *p = ' ';
            }
            fprintf(stderr, "%s (win32=%lu)\n", msg_u8, (unsigned long)err);
            free(msg_u8);
            return 1;
        }
    }
    fprintf(stderr, "ShellExecuteExW(runas) failed (win32=%lu)\n", (unsigned long)err);
    return 1;
}

/* -------------------- Windows FriendlyName lookup for -D -------------------- */

typedef struct {
    char *guid;      /* "{XXXXXXXX-...}" */
    char *friendly;  /* UTF-8 e.g. "以太网" */
} adapter_label_t;

typedef struct {
    adapter_label_t *items;
    size_t count;
} adapter_map_t;

static void adapter_map_free(adapter_map_t *m) {
    for (size_t i = 0; i < m->count; i++) {
        free(m->items[i].guid);
        free(m->items[i].friendly);
    }
    free(m->items);
    m->items = NULL;
    m->count = 0;
}

static void adapter_map_load(adapter_map_t *m) {
    memset(m, 0, sizeof(*m));
    ULONG buf_len = 32768;
    IP_ADAPTER_ADDRESSES *addrs = (IP_ADAPTER_ADDRESSES *)malloc(buf_len);
    if (!addrs) return;
    ULONG ret = GetAdaptersAddresses(AF_UNSPEC, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER, NULL, addrs, &buf_len);
    if (ret == ERROR_BUFFER_OVERFLOW) {
        free(addrs);
        addrs = (IP_ADAPTER_ADDRESSES *)malloc(buf_len);
        if (!addrs) return;
        ret = GetAdaptersAddresses(AF_UNSPEC, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER, NULL, addrs, &buf_len);
    }
    if (ret != NO_ERROR) {
        free(addrs);
        return;
    }

    size_t cap = 16;
    m->items = (adapter_label_t *)calloc(cap, sizeof(adapter_label_t));
    if (!m->items) {
        free(addrs);
        return;
    }
    for (IP_ADAPTER_ADDRESSES *cur = addrs; cur; cur = cur->Next) {
        if (!cur->AdapterName || !cur->FriendlyName) continue;
        if (m->count == cap) {
            cap *= 2;
            adapter_label_t *grown = (adapter_label_t *)realloc(m->items, cap * sizeof(adapter_label_t));
            if (!grown) break;
            m->items = grown;
        }
        m->items[m->count].guid = _strdup(cur->AdapterName);
        m->items[m->count].friendly = wide_to_utf8(cur->FriendlyName);
        m->count++;
    }
    free(addrs);
}

static const char *adapter_map_find(const adapter_map_t *m, const char *npf_name) {
    if (!npf_name) return NULL;
    const char *brace = strchr(npf_name, '{');
    if (!brace) return NULL;
    for (size_t i = 0; i < m->count; i++) {
        if (m->items[i].guid && _stricmp(m->items[i].guid, brace) == 0) {
            return m->items[i].friendly;
        }
    }
    return NULL;
}

/* -------------------- pcapng writer (SHB + IDB + EPB) -------------------- */

static void put_u16le(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v & 0xffU);
    p[1] = (uint8_t)((v >> 8) & 0xffU);
}

static void put_u32le(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xffU);
    p[1] = (uint8_t)((v >> 8) & 0xffU);
    p[2] = (uint8_t)((v >> 16) & 0xffU);
    p[3] = (uint8_t)((v >> 24) & 0xffU);
}

static bool write_pcapng_header(FILE *fp, uint16_t linktype, uint32_t snaplen) {
    uint8_t hdr[28 + 20];
    memset(hdr, 0, sizeof(hdr));
    /* SHB (28 bytes) */
    put_u32le(hdr + 0,  0x0a0d0d0aU);
    put_u32le(hdr + 4,  28U);
    put_u32le(hdr + 8,  0x1a2b3c4dU);
    put_u16le(hdr + 12, 1U);
    put_u16le(hdr + 14, 0U);
    put_u32le(hdr + 16, 0xffffffffU);
    put_u32le(hdr + 20, 0xffffffffU);
    put_u32le(hdr + 24, 28U);

    /* IDB (20 bytes, default if_tsresol = 10^-6 s = microseconds) */
    put_u32le(hdr + 28, 0x00000001U);
    put_u32le(hdr + 32, 20U);
    put_u16le(hdr + 36, linktype);
    put_u16le(hdr + 38, 0U);
    put_u32le(hdr + 40, snaplen);
    put_u32le(hdr + 44, 20U);

    if (fwrite(hdr, 1, sizeof(hdr), fp) != sizeof(hdr)) return false;
    return fflush(fp) == 0;
}

static bool write_pcapng_epb(
    FILE *fp,
    const ak_pcap_pkthdr_t *pkthdr,
    const uint8_t *data,
    uint8_t **scratch,
    size_t *scratch_cap
) {
    uint32_t caplen = pkthdr->caplen;
    uint32_t origlen = pkthdr->len;
    uint32_t pad = (4U - (caplen % 4U)) % 4U;
    uint32_t total = 32U + caplen + pad;

    if ((size_t)total > *scratch_cap) {
        size_t next_cap = (size_t)total + 4096U;
        uint8_t *nb = (uint8_t *)realloc(*scratch, next_cap);
        if (!nb) return false;
        *scratch = nb;
        *scratch_cap = next_cap;
    }

    uint64_t ts_us = (uint64_t)(uint32_t)pkthdr->ts.tv_sec * 1000000ULL
                   + (uint64_t)(uint32_t)pkthdr->ts.tv_usec;

    uint8_t *b = *scratch;
    put_u32le(b + 0,  0x00000006U);
    put_u32le(b + 4,  total);
    put_u32le(b + 8,  0U); /* interface_id = 0 */
    put_u32le(b + 12, (uint32_t)(ts_us >> 32));
    put_u32le(b + 16, (uint32_t)(ts_us & 0xffffffffULL));
    put_u32le(b + 20, caplen);
    put_u32le(b + 24, origlen);
    if (caplen > 0) memcpy(b + 28, data, caplen);
    if (pad > 0) memset(b + 28 + caplen, 0, pad);
    put_u32le(b + 28 + caplen + pad, total);

    if (fwrite(b, 1, total, fp) != total) return false;
    return fflush(fp) == 0;
}

static bool is_all_digits(const char *s) {
    if (!s || !s[0]) return false;
    for (const char *p = s; *p; p++) {
        if (*p < '0' || *p > '9') return false;
    }
    return true;
}

/* -------------------- Subcommands -------------------- */

static int cmd_list_interfaces(const wpcap_api_t *api) {
    char errbuf[PCAP_ERRBUF_SIZE] = {0};
    ak_pcap_if_t *alldevs = NULL;
    if (api->findalldevs(&alldevs, errbuf) != 0) {
        fprintf(stderr, "ak-cap: pcap_findalldevs failed: %s\n", errbuf);
        return 1;
    }
    adapter_map_t map;
    adapter_map_load(&map);

    int idx = 1;
    for (ak_pcap_if_t *d = alldevs; d; d = d->next, idx++) {
        const char *friendly = adapter_map_find(&map, d->name);
        if (friendly && friendly[0]) {
            printf("%d. %s (%s)\n", idx, d->name ? d->name : "", friendly);
        } else if (d->description && d->description[0]) {
            char *desc_u8 = acp_to_utf8(d->description);
            printf("%d. %s (%s)\n", idx, d->name ? d->name : "", desc_u8 ? desc_u8 : d->description);
            free(desc_u8);
        } else {
            printf("%d. %s\n", idx, d->name ? d->name : "");
        }
    }
    fflush(stdout);
    adapter_map_free(&map);
    api->freealldevs(alldevs);
    return 0;
}

static char *resolve_device_name(const wpcap_api_t *api, const char *iface_arg, char *err, size_t err_cap) {
    char errbuf[PCAP_ERRBUF_SIZE] = {0};
    ak_pcap_if_t *alldevs = NULL;
    if (api->findalldevs(&alldevs, errbuf) != 0) {
        snprintf(err, err_cap, "pcap_findalldevs failed: %s", errbuf);
        return NULL;
    }

    char *result = NULL;
    if (is_all_digits(iface_arg)) {
        int want = atoi(iface_arg);
        int idx = 1;
        for (ak_pcap_if_t *d = alldevs; d; d = d->next, idx++) {
            if (idx == want && d->name) {
                result = _strdup(d->name);
                break;
            }
        }
        if (!result) {
            snprintf(err, err_cap, "interface index %d out of range", want);
        }
    } else {
        for (ak_pcap_if_t *d = alldevs; d; d = d->next) {
            if (d->name && _stricmp(d->name, iface_arg) == 0) {
                result = _strdup(d->name);
                break;
            }
        }
        if (!result) {
            /* Fall back to passing the raw device name directly */
            result = _strdup(iface_arg);
        }
    }

    api->freealldevs(alldevs);
    return result;
}

static int run_capture(
    const wpcap_api_t *api,
    const char *iface_arg,
    const char *bpf_filter,
    const char *out_path_u8,
    const char *stop_file_u8,
    const char *hotkey_file_u8,
    const char *esc_flag_u8,
    const cap_runtime_t *rt,
    uint64_t max_packets,
    uint64_t duration_ms,
    bool quiet
) {
    wchar_t *stop_w = stop_file_u8 ? utf8_to_wide(stop_file_u8) : NULL;
    bool admin = is_process_admin();
    rt_write_log(rt, "ak-cap %s started (pid=%lu, admin=%d, iface=%s)",
                 AK_CAP_VERSION, (unsigned long)GetCurrentProcessId(), admin ? 1 : 0, iface_arg);

    if (stop_w && file_exists_w(stop_w)) {
        rt_write_log(rt, "stop already requested before start");
        DeleteFileW(stop_w);
        rt_write_status(rt, "stopped", "cancelled before start");
        free(stop_w);
        return 0;
    }

    rt_write_status(rt, "starting", "正在打开网卡抓包");

    char err[512] = {0};
    char *dev_name = resolve_device_name(api, iface_arg, err, sizeof(err));
    if (!dev_name) {
        fprintf(stderr, "ak-cap: %s\n", err);
        rt_write_log(rt, "failed: %s", err);
        rt_write_status(rt, "error", err);
        free(stop_w);
        return 1;
    }
    rt_write_log(rt, "resolved device=%s", dev_name);

    int read_timeout_ms = (hotkey_file_u8 && hotkey_file_u8[0]) ? 25 : 100;
    char pcap_err[PCAP_ERRBUF_SIZE] = {0};
    int used_promisc = 1;
    pcap_t *handle = api->open_live(dev_name, AK_SNAPLEN, 1, read_timeout_ms, pcap_err);
    if (!handle) {
        /* 部分 Windows 无线网卡/虚拟网卡驱动拒绝混杂模式；监听本机游戏流量无需混杂模式，自动回退非混杂打开 */
        char fallback_err[PCAP_ERRBUF_SIZE] = {0};
        handle = api->open_live(dev_name, AK_SNAPLEN, 0, read_timeout_ms, fallback_err);
        if (handle) {
            used_promisc = 0;
            rt_write_log(rt, "promisc open failed (%s); fallback promisc=0 succeeded", pcap_err);
            if (!quiet) {
                fprintf(stderr, "ak-cap: promiscuous open failed (%s); falling back to non-promiscuous mode\n", pcap_err);
            }
        } else {
            char detail[640];
            if (strcmp(pcap_err, fallback_err) == 0) {
                snprintf(detail, sizeof(detail), "打开网卡失败: %s", pcap_err);
                fprintf(stderr, "ak-cap: failed to open '%s': %s\n", dev_name, pcap_err);
            } else {
                snprintf(detail, sizeof(detail), "打开网卡失败: %s (非混杂回退: %s)", pcap_err, fallback_err);
                fprintf(stderr, "ak-cap: failed to open '%s': %s (non-promisc fallback: %s)\n",
                        dev_name, pcap_err, fallback_err);
            }
            rt_write_log(rt, "failed: %s", detail);
            rt_write_status(rt, "error", detail);
            free(dev_name);
            free(stop_w);
            return 1;
        }
    }
    if (api->setmintocopy) {
        api->setmintocopy(handle, 1);
    }

    int dlt = api->datalink(handle);
    uint16_t linktype = (dlt >= 0 && dlt <= 0xffff) ? (uint16_t)dlt : 1U;
    char *effective_filter = NULL;

    if (bpf_filter && bpf_filter[0]) {
        ak_bpf_program_t prog = {0};
        bool compiled = false;

        /* 以太网（DLT_EN10MB=1）下自动兼容 PPPoE 拨号封装（EtherType 0x8864），同时保留普通 IPv4 匹配 */
        if (linktype == 1U && strstr(bpf_filter, "pppoes") == NULL) {
            size_t flen = strlen(bpf_filter);
            size_t cap_len = flen * 2 + 32;
            char *pppoe_expr = (char *)malloc(cap_len);
            if (pppoe_expr) {
                snprintf(pppoe_expr, cap_len, "(%s) or (pppoes and (%s))", bpf_filter, bpf_filter);
                if (api->compile(handle, &prog, pppoe_expr, 1, PCAP_NETMASK_UNKNOWN) == 0) {
                    compiled = true;
                    effective_filter = pppoe_expr;
                } else {
                    free(pppoe_expr);
                }
            }
        }

        if (!compiled) {
            if (api->compile(handle, &prog, bpf_filter, 1, PCAP_NETMASK_UNKNOWN) != 0) {
                char detail[512];
                snprintf(detail, sizeof(detail), "BPF 过滤规则无效: %s", api->geterr(handle));
                fprintf(stderr, "ak-cap: invalid BPF filter '%s': %s\n", bpf_filter, api->geterr(handle));
                rt_write_log(rt, "failed: %s", detail);
                rt_write_status(rt, "error", detail);
                api->close(handle);
                free(dev_name);
                free(stop_w);
                return 1;
            }
            effective_filter = _strdup(bpf_filter);
        }

        if (api->setfilter(handle, &prog) != 0) {
            char detail[512];
            snprintf(detail, sizeof(detail), "设置 BPF 过滤器失败: %s", api->geterr(handle));
            fprintf(stderr, "ak-cap: pcap_setfilter failed: %s\n", api->geterr(handle));
            rt_write_log(rt, "failed: %s", detail);
            rt_write_status(rt, "error", detail);
            api->freecode(&prog);
            free(effective_filter);
            api->close(handle);
            free(dev_name);
            free(stop_w);
            return 1;
        }
        api->freecode(&prog);
    }

    wchar_t *out_w = utf8_to_wide(out_path_u8);
    if (!out_w) {
        fprintf(stderr, "ak-cap: invalid output path\n");
        rt_write_log(rt, "failed: invalid output path");
        rt_write_status(rt, "error", "输出路径无效");
        free(effective_filter);
        api->close(handle);
        free(dev_name);
        free(stop_w);
        return 1;
    }

    FILE *fp = _wfsopen(out_w, L"wb", _SH_DENYNO);
    if (!fp) {
        char detail[320];
        snprintf(detail, sizeof(detail), "无法创建抓包文件 (errno=%d)", errno);
        fprintf(stderr, "ak-cap: cannot open output file '%s' (errno=%d)\n", out_path_u8, errno);
        rt_write_log(rt, "failed: %s", detail);
        rt_write_status(rt, "error", detail);
        free(effective_filter);
        free(out_w);
        free(stop_w);
        api->close(handle);
        free(dev_name);
        return 1;
    }

    if (!write_pcapng_header(fp, linktype, AK_SNAPLEN)) {
        fprintf(stderr, "ak-cap: failed to write pcapng header\n");
        rt_write_log(rt, "failed: write pcapng header");
        rt_write_status(rt, "error", "写入 pcapng 文件头失败");
        fclose(fp);
        free(effective_filter);
        free(out_w);
        free(stop_w);
        api->close(handle);
        free(dev_name);
        return 1;
    }

    ak_hotkeys_t hotkeys;
    hotkeys_init(&hotkeys, hotkey_file_u8, esc_flag_u8);

    char run_detail[160];
    snprintf(run_detail, sizeof(run_detail), "ak-cap pid=%lu (linktype=%u, promisc=%d)",
             (unsigned long)GetCurrentProcessId(), (unsigned)linktype, used_promisc);
    rt_write_log(rt, "running: %s filter=[%s] hotkeys=%d -> %s",
                 run_detail, effective_filter ? effective_filter : "", hotkeys.enabled ? 1 : 0, out_path_u8);
    free(effective_filter);
    effective_filter = NULL;
    rt_write_status(rt, "running", run_detail);

    if (!quiet) {
        fprintf(stderr, "Capturing on '%s' (linktype=%u, promisc=%d)\n", dev_name, (unsigned)linktype, used_promisc);
        fflush(stderr);
    }

    g_active_handle = handle;
    SetConsoleCtrlHandler(on_console_ctrl, TRUE);

    uint8_t *scratch = NULL;
    size_t scratch_cap = 0;
    uint64_t written = 0;
    uint64_t bytes_written = 48;
    ULONGLONG start_tick = GetTickCount64();
    int exit_code = 0;
    char fail_detail[512] = {0};

    while (!InterlockedCompareExchange(&g_stop_requested, 0, 0)) {
        ULONGLONG now_tick = GetTickCount64();
        hotkeys_poll(&hotkeys, now_tick);

        if (stop_w && file_exists_w(stop_w)) {
            rt_write_log(rt, "stop requested (pkts=%llu)", (unsigned long long)written);
            break;
        }
        if (duration_ms > 0 && (now_tick - start_tick) >= duration_ms) {
            break;
        }
        ak_pcap_pkthdr_t *pkthdr = NULL;
        const uint8_t *pktdata = NULL;
        int rc = api->next_ex(handle, &pkthdr, &pktdata);
        if (rc == 1 && pkthdr && pktdata) {
            if (!write_pcapng_epb(fp, pkthdr, pktdata, &scratch, &scratch_cap)) {
                snprintf(fail_detail, sizeof(fail_detail), "写入 pcapng 失败");
                fprintf(stderr, "ak-cap: write error\n");
                exit_code = 1;
                break;
            }
            written++;
            bytes_written += 32ULL + pkthdr->caplen + ((4U - (pkthdr->caplen % 4U)) % 4U);
            if (max_packets > 0 && written >= max_packets) {
                break;
            }
        } else if (rc == 0) {
            /* read timeout (25-100ms), loop to check hotkeys, stop-file and duration */
            continue;
        } else if (rc == -2) {
            /* pcap_breakloop */
            break;
        } else {
            snprintf(fail_detail, sizeof(fail_detail), "抓包读取中断: %s", api->geterr(handle));
            fprintf(stderr, "ak-cap: capture error: %s\n", api->geterr(handle));
            exit_code = 1;
            break;
        }
    }

    g_active_handle = NULL;
    hotkeys_cleanup(&hotkeys);
    fflush(fp);
    fclose(fp);
    if (stop_w) DeleteFileW(stop_w);

    double mb = (double)bytes_written / (1024.0 * 1024.0);
    if (fail_detail[0]) {
        char msg[600];
        snprintf(msg, sizeof(msg), "%s（battle.pcapng %.1f MB）", fail_detail, mb);
        rt_write_log(rt, "failed: %s", msg);
        rt_write_status(rt, "error", msg);
    } else {
        char msg[160];
        snprintf(msg, sizeof(msg), "battle.pcapng %.1f MB (%llu pkts)", mb, (unsigned long long)written);
        rt_write_log(rt, "done: %s", msg);
        rt_write_status(rt, "stopped", msg);
    }

    free(scratch);
    free(out_w);
    free(stop_w);
    api->close(handle);
    free(dev_name);
    return exit_code;
}

/* -------------------- Entry point (UTF-16 argv -> UTF-8) -------------------- */

static void print_usage(void) {
    fprintf(stderr,
        "ak-cap " AK_CAP_VERSION " - Lightweight Npcap packet capturer for arknights-live\n"
        "Usage:\n"
        "  ak-cap -D\n"
        "  ak-cap -i <index|device> [-f <bpf>] -w <out.pcapng> [-c <count>] [-a duration:<sec>]\n"
        "         [--stop-file <path>] [--status-file <path>] [--log-file <path>] [--tag <tag>]\n"
        "         [--hotkey-file <path>] [--esc-flag-file <path>] [-q]\n"
        "  ak-cap --elevate [--parent-hwnd <hwnd>] <child-args...>\n"
        "  ak-cap --is-admin\n"
        "  ak-cap --version\n"
    );
}

int main(void) {
    SetConsoleOutputCP(CP_UTF8);
    _setmode(_fileno(stdout), _O_BINARY);

    int wargc = 0;
    LPWSTR *wargv = CommandLineToArgvW(GetCommandLineW(), &wargc);
    if (!wargv || wargc <= 0) return 1;

    /* Fast path: native Win32 UAC elevation (no wpcap.dll load needed in launcher parent) */
    for (int i = 1; i < wargc; i++) {
        if (wcscmp(wargv[i], L"--elevate") == 0) {
            int erc = cmd_elevate(wargc, wargv);
            LocalFree(wargv);
            return erc;
        }
        if (wcscmp(wargv[i], L"--is-admin") == 0) {
            printf("%d\n", is_process_admin() ? 1 : 0);
            fflush(stdout);
            LocalFree(wargv);
            return 0;
        }
    }

    char **argv = (char **)calloc((size_t)wargc, sizeof(char *));
    if (!argv) {
        LocalFree(wargv);
        return 1;
    }
    for (int i = 0; i < wargc; i++) {
        argv[i] = wide_to_utf8(wargv[i]);
    }
    LocalFree(wargv);

    bool list_mode = false;
    bool version_mode = false;
    bool quiet = false;
    const char *iface = NULL;
    const char *filter = NULL;
    const char *out_path = NULL;
    const char *stop_file = NULL;
    const char *status_file = NULL;
    const char *log_file = NULL;
    const char *tag = NULL;
    const char *hotkey_file = NULL;
    const char *esc_flag_file = NULL;
    uint64_t max_packets = 0;
    uint64_t duration_ms = 0;

    int rc = 0;
    for (int i = 1; i < wargc; i++) {
        const char *a = argv[i];
        if (strcmp(a, "-D") == 0) {
            list_mode = true;
        } else if (strcmp(a, "--version") == 0 || strcmp(a, "-v") == 0) {
            version_mode = true;
        } else if (strcmp(a, "-q") == 0) {
            quiet = true;
        } else if (strcmp(a, "-h") == 0 || strcmp(a, "--help") == 0) {
            print_usage();
            goto cleanup;
        } else if (strcmp(a, "-i") == 0 && i + 1 < wargc) {
            iface = argv[++i];
        } else if (strcmp(a, "-f") == 0 && i + 1 < wargc) {
            filter = argv[++i];
        } else if (strcmp(a, "-w") == 0 && i + 1 < wargc) {
            out_path = argv[++i];
        } else if (strcmp(a, "--stop-file") == 0 && i + 1 < wargc) {
            stop_file = argv[++i];
        } else if (strcmp(a, "--status-file") == 0 && i + 1 < wargc) {
            status_file = argv[++i];
        } else if (strcmp(a, "--log-file") == 0 && i + 1 < wargc) {
            log_file = argv[++i];
        } else if (strcmp(a, "--tag") == 0 && i + 1 < wargc) {
            tag = argv[++i];
        } else if (strcmp(a, "--hotkey-file") == 0 && i + 1 < wargc) {
            hotkey_file = argv[++i];
        } else if (strcmp(a, "--esc-flag-file") == 0 && i + 1 < wargc) {
            esc_flag_file = argv[++i];
        } else if (strcmp(a, "-c") == 0 && i + 1 < wargc) {
            max_packets = strtoull(argv[++i], NULL, 10);
        } else if (strcmp(a, "-a") == 0 && i + 1 < wargc) {
            const char *spec = argv[++i];
            if (_strnicmp(spec, "duration:", 9) == 0) {
                double sec = atof(spec + 9);
                if (sec > 0) duration_ms = (uint64_t)(sec * 1000.0);
            }
        } else {
            fprintf(stderr, "ak-cap: unknown argument: %s\n", a);
            rc = 2;
            goto cleanup;
        }
    }

    cap_runtime_t rt = {0};
    rt.status_w = status_file ? utf8_to_wide(status_file) : NULL;
    rt.log_w = log_file ? utf8_to_wide(log_file) : NULL;
    rt.tag_u8 = tag;
    rt.pcap_u8 = out_path;

    char load_err[256] = {0};
    bool has_npcap = load_wpcap(&g_pcap, load_err, sizeof(load_err));

    if (version_mode) {
        printf("ak-cap " AK_CAP_VERSION " (npcap=%s)\n", has_npcap ? "ready" : "missing");
        fflush(stdout);
        goto cleanup_rt;
    }

    if (!has_npcap) {
        fprintf(stderr, "ak-cap: %s\n", load_err);
        rt_write_log(&rt, "failed: %s", load_err);
        rt_write_status(&rt, "error", load_err);
        rc = 2;
        goto cleanup_rt;
    }

    if (list_mode) {
        rc = cmd_list_interfaces(&g_pcap);
        goto cleanup_rt;
    }

    if (!iface || !out_path) {
        print_usage();
        rc = 2;
        goto cleanup_rt;
    }

    rc = run_capture(&g_pcap, iface, filter, out_path, stop_file, hotkey_file, esc_flag_file, &rt, max_packets, duration_ms, quiet);

cleanup_rt:
    free(rt.status_w);
    free(rt.log_w);
cleanup:
    if (g_pcap.dll) FreeLibrary(g_pcap.dll);
    for (int i = 0; i < wargc; i++) free(argv[i]);
    free(argv);
    return rc;
}
