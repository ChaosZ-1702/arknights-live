/*
 * ak-cap: Lightweight native Windows packet capturer for arknights-live.
 *
 * Dynamically loads Npcap (wpcap.dll) at runtime — zero Wireshark dependency,
 * zero Npcap SDK headers required at build time, zero external runtime DLLs.
 *
 * CLI (compatible with dumpcap flags used by arknights-live):
 *   ak-cap -D
 *       List capture interfaces in UTF-8: "<idx>. <deviceName> (<friendlyName>)"
 *   ak-cap -i <index|deviceName> [-f <bpf>] -w <out.pcapng>
 *          [-c <maxPackets>] [-a duration:<seconds>] [--stop-file <path>] [-q]
 *   ak-cap --version
 *
 * Build (MinGW-w64 x64, standalone static binary):
 *   gcc -O2 -Wall -Wextra -std=c11 -static -s -o bin/ak-cap.exe native/ak-cap/ak-cap.c -liphlpapi -lws2_32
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

static bool file_exists_w(const wchar_t *wpath) {
    if (!wpath || !wpath[0]) return false;
    DWORD attr = GetFileAttributesW(wpath);
    return attr != INVALID_FILE_ATTRIBUTES;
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
    uint64_t max_packets,
    uint64_t duration_ms,
    bool quiet
) {
    char err[512] = {0};
    char *dev_name = resolve_device_name(api, iface_arg, err, sizeof(err));
    if (!dev_name) {
        fprintf(stderr, "ak-cap: %s\n", err);
        return 1;
    }

    char pcap_err[PCAP_ERRBUF_SIZE] = {0};
    int used_promisc = 1;
    pcap_t *handle = api->open_live(dev_name, AK_SNAPLEN, 1, 100, pcap_err);
    if (!handle) {
        /* 部分 Windows 无线网卡/虚拟网卡驱动拒绝混杂模式；监听本机游戏流量无需混杂模式，自动回退非混杂打开 */
        char fallback_err[PCAP_ERRBUF_SIZE] = {0};
        handle = api->open_live(dev_name, AK_SNAPLEN, 0, 100, fallback_err);
        if (handle) {
            used_promisc = 0;
            if (!quiet) {
                fprintf(stderr, "ak-cap: promiscuous open failed (%s); falling back to non-promiscuous mode\n", pcap_err);
            }
        } else {
            if (strcmp(pcap_err, fallback_err) == 0) {
                fprintf(stderr, "ak-cap: failed to open '%s': %s\n", dev_name, pcap_err);
            } else {
                fprintf(stderr, "ak-cap: failed to open '%s': %s (non-promisc fallback: %s)\n",
                        dev_name, pcap_err, fallback_err);
            }
            free(dev_name);
            return 1;
        }
    }
    if (api->setmintocopy) {
        api->setmintocopy(handle, 1);
    }

    if (bpf_filter && bpf_filter[0]) {
        ak_bpf_program_t prog = {0};
        if (api->compile(handle, &prog, bpf_filter, 1, PCAP_NETMASK_UNKNOWN) != 0) {
            fprintf(stderr, "ak-cap: invalid BPF filter '%s': %s\n", bpf_filter, api->geterr(handle));
            api->close(handle);
            free(dev_name);
            return 1;
        }
        if (api->setfilter(handle, &prog) != 0) {
            fprintf(stderr, "ak-cap: pcap_setfilter failed: %s\n", api->geterr(handle));
            api->freecode(&prog);
            api->close(handle);
            free(dev_name);
            return 1;
        }
        api->freecode(&prog);
    }

    wchar_t *out_w = utf8_to_wide(out_path_u8);
    wchar_t *stop_w = stop_file_u8 ? utf8_to_wide(stop_file_u8) : NULL;
    if (!out_w) {
        fprintf(stderr, "ak-cap: invalid output path\n");
        api->close(handle);
        free(dev_name);
        return 1;
    }

    FILE *fp = _wfsopen(out_w, L"wb", _SH_DENYNO);
    if (!fp) {
        fprintf(stderr, "ak-cap: cannot open output file '%s' (errno=%d)\n", out_path_u8, errno);
        free(out_w);
        free(stop_w);
        api->close(handle);
        free(dev_name);
        return 1;
    }

    int dlt = api->datalink(handle);
    uint16_t linktype = (dlt >= 0 && dlt <= 0xffff) ? (uint16_t)dlt : 1U;
    if (!write_pcapng_header(fp, linktype, AK_SNAPLEN)) {
        fprintf(stderr, "ak-cap: failed to write pcapng header\n");
        fclose(fp);
        free(out_w);
        free(stop_w);
        api->close(handle);
        free(dev_name);
        return 1;
    }

    if (!quiet) {
        fprintf(stderr, "Capturing on '%s' (linktype=%u, promisc=%d)\n", dev_name, (unsigned)linktype, used_promisc);
        fflush(stderr);
    }

    g_active_handle = handle;
    SetConsoleCtrlHandler(on_console_ctrl, TRUE);

    uint8_t *scratch = NULL;
    size_t scratch_cap = 0;
    uint64_t written = 0;
    ULONGLONG start_tick = GetTickCount64();
    int exit_code = 0;

    while (!InterlockedCompareExchange(&g_stop_requested, 0, 0)) {
        if (stop_w && file_exists_w(stop_w)) {
            break;
        }
        if (duration_ms > 0 && (GetTickCount64() - start_tick) >= duration_ms) {
            break;
        }
        ak_pcap_pkthdr_t *pkthdr = NULL;
        const uint8_t *pktdata = NULL;
        int rc = api->next_ex(handle, &pkthdr, &pktdata);
        if (rc == 1 && pkthdr && pktdata) {
            if (!write_pcapng_epb(fp, pkthdr, pktdata, &scratch, &scratch_cap)) {
                fprintf(stderr, "ak-cap: write error\n");
                exit_code = 1;
                break;
            }
            written++;
            if (max_packets > 0 && written >= max_packets) {
                break;
            }
        } else if (rc == 0) {
            /* read timeout (100ms), loop to check stop-file and duration */
            continue;
        } else if (rc == -2) {
            /* pcap_breakloop */
            break;
        } else {
            fprintf(stderr, "ak-cap: capture error: %s\n", api->geterr(handle));
            exit_code = 1;
            break;
        }
    }

    g_active_handle = NULL;
    fflush(fp);
    fclose(fp);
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
        "ak-cap 0.1.0 - Lightweight Npcap packet capturer for arknights-live\n"
        "Usage:\n"
        "  ak-cap -D\n"
        "  ak-cap -i <index|device> [-f <bpf>] -w <out.pcapng> [-c <count>] [-a duration:<sec>] [--stop-file <path>] [-q]\n"
        "  ak-cap --version\n"
    );
}

int main(void) {
    SetConsoleOutputCP(CP_UTF8);
    _setmode(_fileno(stdout), _O_BINARY);

    int wargc = 0;
    LPWSTR *wargv = CommandLineToArgvW(GetCommandLineW(), &wargc);
    if (!wargv || wargc <= 0) return 1;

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

    char load_err[256] = {0};
    bool has_npcap = load_wpcap(&g_pcap, load_err, sizeof(load_err));

    if (version_mode) {
        printf("ak-cap 0.1.0 (npcap=%s)\n", has_npcap ? "ready" : "missing");
        fflush(stdout);
        goto cleanup;
    }

    if (!has_npcap) {
        fprintf(stderr, "ak-cap: %s\n", load_err);
        rc = 2;
        goto cleanup;
    }

    if (list_mode) {
        rc = cmd_list_interfaces(&g_pcap);
        goto cleanup;
    }

    if (!iface || !out_path) {
        print_usage();
        rc = 2;
        goto cleanup;
    }

    rc = run_capture(&g_pcap, iface, filter, out_path, stop_file, max_packets, duration_ms, quiet);

cleanup:
    if (g_pcap.dll) FreeLibrary(g_pcap.dll);
    for (int i = 0; i < wargc; i++) free(argv[i]);
    free(argv);
    return rc;
}
