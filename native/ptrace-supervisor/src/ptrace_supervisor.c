/*
 * ptrace_supervisor.c — deep 档的「路径级 syscall supervisor」（单文件 C，无 libc 之外的依赖）
 *
 * 背景：seccomp 静态 BPF 只能按 syscall 号过滤（拿不到路径字符串），本程序补上按
 * **路径 / 目标地址** 判定的一层。做法是最经典的 ptrace syscall-stop 拦截：
 *
 *   父（supervisor，以 app uid 运行，通常**不需要 root**）
 *     fork() → 子进程 PTRACE_TRACEME + raise(SIGSTOP)（父借此先把 PTRACE_SETOPTIONS 设好）
 *     父 PTRACE_SYSCALL 恢复子进程，子进程 execvp(目标)
 *   → 之后每个 tracee（含 clone/fork/vfork 出来的线程与子进程）在**每次系统调用的
 *     entry/exit** 都会 stop；entry 时读寄存器判断 syscall 号，命中
 *     openat(56) / openat2(437) / connect(203) / execve(221) / execveat(281)（aarch64 号）
 *     就从 /proc/<pid>/mem 读出路径字符串（connect 读 sockaddr），按 env allowlist 判定。
 *
 *   拒绝的落地方式（aarch64）：entry 时把 syscall 号寄存器 x8 置 -1（内核按非法调用号
 *   返回 -ENOSYS）跳过本次调用，同时把 x0 置 -EACCES(13)；随后的 syscall-exit-stop 上再写
 *   一次 x0 = -EACCES（两者都写，实测更稳，见 README「为什么两个寄存器都写」）。
 *
 * **性能快路径（seccomp RET_TRACE，v1.1）**：`PTRACE_SYSCALL` 会让每个 syscall 停两次，
 * 与「进程做了多少 syscall」线性相关（历史实测 openat ×15～×21 开销）。现在默认走快路径：
 *   子进程 TRACEME 后、exec 之前装一个 seccomp-BPF：**只对**
 *   openat/openat2/connect/execve/execveat 返回 SECCOMP_RET_TRACE，其余 SECCOMP_RET_ALLOW；
 *   父进程加 PTRACE_O_TRACESECCOMP，只在 PTRACE_EVENT_SECCOMP 停一次（其余 syscall 不再停）。
 *   拒绝时在 seccomp-stop 上把 x8 置 -1，并用**一次性** PTRACE_SYSCALL 收该调用的 exit-stop
 *   把 x0 钉成 -EACCES，之后立刻回到 PTRACE_CONT。
 *   启动前先跑一个探针子进程验证「装了 filter 之后真能收到 PTRACE_EVENT_SECCOMP」；装不上 /
 *   收不到（老内核、被裁掉的 seccomp、RET_TRACE 不生效的仿真层）就**自动回退** PTRACE_SYSCALL
 *   全停路径，行为与旧版完全一致。`DSHAGO_PTRACE_FASTPATH=0` / `--fastpath 0` 可强制回退。
 *
 * allowlist（env，均可用 `--read/--write/...` 覆盖；READ/WRITE/EXEC 用 ':' 分隔，
 * CONNECT 用 ','/';'/空白分隔，因为 host:port 里本来就有 ':'）：
 *   DSHAGO_PTRACE_READ=/a:/b          允许**读**（不含写意图的 openat）的前缀；`=/a/file` 表示精确匹配
 *   DSHAGO_PTRACE_WRITE=/c            允许**写**（O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND|O_TMPFILE）的前缀
 *   DSHAGO_PTRACE_CONNECT=…           见下：逗号/分号/空白分隔的白名单，或 audit / enforce
 *   DSHAGO_PTRACE_CONNECT_MODE=audit|enforce   连接模式（默认：给了白名单就 enforce，否则不管）
 *   DSHAGO_PTRACE_CONNECT_ALLOW=…     白名单（模式由 *_MODE 或 *_CONNECT=audit|enforce 给出时用）
 *   DSHAGO_PTRACE_EXEC=/usr/bin:/bin  允许 execve/execveat 的路径前缀；`=` 前缀表示精确匹配
 *   DSHAGO_PTRACE_MODE=enforce|audit  audit = 只审计不拒绝（默认 enforce）
 *   DSHAGO_PTRACE_FASTPATH=0|1        seccomp RET_TRACE 快路径（默认 1 = 自动探测；0 = 强制 PTRACE_SYSCALL）
 *   DSHAGO_PTRACE_AUDIT=<path>        JSONL 审计文件（默认不打文件，只在 stderr 打摘要）
 *   DSHAGO_PTRACE_AUDIT_ALLOW=0       只记 deny / fail-open（默认 1 = 全都记）
 *   DSHAGO_PTRACE_QUIET=1             不打 stderr 决策行
 *
 * 语义（"配了哪一类才管哪一类"，都没配就退化成纯直通，只在审计里留痕）：
 *   - 写意图的 openat：必须命中 WRITE；WRITE 未配置 → 一律拒绝（只白名单读时不该放写）。
 *   - 非写意图的 openat：必须命中 READ；READ 未配置 → 放行。
 *   - connect：CONNECT 未配置 → 放行；audit 模式 → 一律放行但记账；enforce 模式 → 必须命中白名单。
 *   - execve/execveat：EXEC 未配置 → 放行；配置了 → 必须命中。
 *   - 路径同时按「字面绝对路径」与「realpath 后的规范路径」判定，**两个都必须命中**，
 *     所以 `/allowed/link → /etc/shadow` 这类符号链接逃逸会被拒（见 test/ 与报告）。
 *   - 一切解析失败（读内存失败、寄存器读失败、dirfd 解析失败、未知地址族…）都 **fail-open**：
 *     放行 + 审计里记 reason，绝不因为 supervisor 自己的问题卡死 tracee。
 *
 * 退出码透传：目标进程的退出码/信号原样成为 supervisor 的退出码（信号 → 128+signo）。
 * 事件：TRACECLONE/TRACEFORK/TRACEVFORK/TRACEEXEC/TRACESYSGOOD/EXITKILL，全部子进程与线程
 * 自动 follow（新 tracee 会先 SIGSTOP 汇报，supervisor 补 SETOPTIONS 后恢复）。
 */
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stddef.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <time.h>
#include <unistd.h>

#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/uio.h>
#include <sys/un.h>
#include <sys/wait.h>

/* 只用 kernel uapi 头（glibc 与 NDK/bionic 都有），不 include <sys/ptrace.h>：
 * 它和 <linux/ptrace.h> 之间 PTRACE_* 宏重定义会打架。ptrace() 一律走 syscall()。 */
#include <linux/ptrace.h>

/* seccomp BPF 快路径：BPF 程序只用 uapi 头构造（NDK sysroot 里有）。 */
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>

#ifndef PTRACE_GETREGSET
#define PTRACE_GETREGSET 0x4204
#endif
#ifndef PTRACE_SETREGSET
#define PTRACE_SETREGSET 0x4205
#endif
#ifndef PTRACE_GET_SYSCALL_INFO
#define PTRACE_GET_SYSCALL_INFO 0x420e
#endif
#ifndef PTRACE_TRACEME
#define PTRACE_TRACEME 0
#endif
#ifndef PTRACE_CONT
#define PTRACE_CONT 7
#endif
#ifndef PTRACE_SYSCALL
#define PTRACE_SYSCALL 24
#endif
#ifndef PTRACE_SETOPTIONS
#define PTRACE_SETOPTIONS 0x4200
#endif
#ifndef PTRACE_GETEVENTMSG
#define PTRACE_GETEVENTMSG 0x4201
#endif
#ifndef PTRACE_EVENT_EXEC
#define PTRACE_EVENT_EXEC 4
#endif
#ifndef PTRACE_EVENT_FORK
#define PTRACE_EVENT_FORK 1
#endif
#ifndef PTRACE_EVENT_SECCOMP
#define PTRACE_EVENT_SECCOMP 7
#endif
#ifndef PTRACE_O_TRACESECCOMP
#define PTRACE_O_TRACESECCOMP 0x00000080
#endif
#ifndef PTRACE_SYSCALL_INFO_ENTRY
#define PTRACE_SYSCALL_INFO_ENTRY 1
#define PTRACE_SYSCALL_INFO_EXIT 2
#define PTRACE_SYSCALL_INFO_SECCOMP 3
#endif
#ifndef __WALL
#define __WALL 0x40000000
#endif
#ifndef SECCOMP_RET_ALLOW
#define SECCOMP_RET_ALLOW 0x7fff0000U
#endif
#ifndef SECCOMP_RET_TRACE
#define SECCOMP_RET_TRACE 0x7ff00000U
#endif
#ifndef SECCOMP_MODE_FILTER
#define SECCOMP_MODE_FILTER 2
#endif
#ifndef SECCOMP_SET_MODE_FILTER
#define SECCOMP_SET_MODE_FILTER 1
#endif
#ifndef PR_SET_NO_NEW_PRIVS
#define PR_SET_NO_NEW_PRIVS 38
#endif
#ifndef PR_SET_SECCOMP
#define PR_SET_SECCOMP 22
#endif
/* 少数 libc 头里没有 SYS_seccomp（但内核系统调用号是固定的）：给个兜底。 */
#ifndef SYS_seccomp
#if defined(__aarch64__)
#define SYS_seccomp 277
#else
#define SYS_seccomp 317
#endif
#endif

#define VERSION "1.1.0"

/* syscall 号（aarch64 核准：asm-generic/unistd.h；x86_64 兜底仅为方便在别的机器上自测）。 */
#if defined(__aarch64__)
#define NR_OPENAT 56
#define NR_OPENAT2 437
#define NR_CONNECT 203
#define NR_EXECVE 221
#define NR_EXECVEAT 281
#define NR_OPEN 1024 /* arm64 无 open，占位防御；真机上永不命中 */
#else
#define NR_OPENAT 257
#define NR_OPENAT2 437
#define NR_CONNECT 42
#define NR_EXECVE 59
#define NR_EXECVEAT 322
#define NR_OPEN 2
#endif

#define NT_PRSTATUS 1
#define REG_NR 8
#define REG_RET 0
#define MAX_PATH_READ 4096
#define MAX_SOCKADDR 128
#define MAX_ENTRIES 512
#define MAX_TIDS 4096

/* aarch64 struct user_pt_regs 的等价布局（不依赖 <asm/ptrace.h>：NDK sysroot 里没有）。 */
typedef struct {
  uint64_t regs[31];
  uint64_t sp;
  uint64_t pc;
  uint64_t pstate;
} a64_regs;

/* struct ptrace_syscall_info 的前 88 字节（只用 op/nr；字段偏移按 kernel uapi 定义）。 */
typedef struct {
  uint8_t op;
  uint8_t pad[3];
  uint32_t arch;
  uint64_t instruction_pointer;
  uint64_t stack_pointer;
  union {
    struct { uint64_t nr; uint64_t args[6]; } entry;
    struct { int64_t rval; uint8_t is_error; } exit_;
    struct { uint64_t nr; uint64_t args[6]; uint32_t ret_data; } seccomp;
  } u;
} ptrace_syscall_info_min;

typedef struct {
  char *items[MAX_ENTRIES];
  size_t count;
  int configured;
} prefix_list;

typedef struct {
  char host[160];
  int port;      /* -1 = 任意端口 */
  int is_path;   /* AF_UNIX 路径前缀 */
  int any_host;
} conn_entry;

typedef struct {
  pid_t tid;
  int used;
  int options_set;
  int in_syscall;    /* GET_SYSCALL_INFO 不可用时的 entry/exit 交替兜底状态 */
  int pending_deny;  /* 该 tid 本次调用被拒：exit-stop 时把 x0 写成 -EACCES */
} tid_state;

typedef struct {
  pid_t pid;
  int fd;
} mem_cache_entry;

static const char *g_self_path;      /* argv[0]，selftest 子进程回调用 */
static const char *g_audit_path;
static FILE *g_audit;
static int g_quiet;
static int g_enforce = 1;
static int g_audit_allow = 1;
static int g_verbose;
static int g_selftest;
static const char *g_selftest_path = "/tmp/dshago-ptrace-selftest.tmp";

static prefix_list g_read;
static prefix_list g_write;
static prefix_list g_exec;
static conn_entry g_conn[MAX_ENTRIES];
static size_t g_conn_count;
static int g_conn_configured;
/* 连接模式：-1 = 自动（有白名单 ⇒ enforce，无白名单 ⇒ 不管）；0 = audit（只审计不拦）；
 * 1 = enforce（必须命中白名单）。dsh 默认集成用 audit，避免一刀切挡掉模型 API 出网。 */
static int g_conn_mode = -1;

static tid_state g_tids[MAX_TIDS];
static mem_cache_entry g_mem[MAX_TIDS];
static size_t g_mem_count;

static pid_t g_main_pid = -1;
static int g_main_exit = -1;
static int g_main_done;
/**
 * 引导期豁免：目标还没 exec 成功之前（supervisor 自己的 execvp PATH 搜索、目标那次 execve
 * 本身、以及紧随其后的动态加载器 openat）不做拒绝。第一次 PTRACE_EVENT_EXEC 之后才开始执行
 * allowlist —— 否则「PATH 里靠前的候选被拒」会让 supervisor 连目标都 exec 不进去。
 */
static int g_started;
static long g_decisions, g_denies, g_failopens;
static int g_get_syscall_info = -1; /* -1 未知，1 可用，0 不可用 */
static int g_info_probe = 8;        /* 还愿意试几次 PTRACE_GET_SYSCALL_INFO */

/* ---- seccomp RET_TRACE 快路径 ---- */
static int g_want_fastpath = 1; /* 命令行/env 允许尝试快路径（1 默认；0 = 强制 PTRACE_SYSCALL） */
static int g_fastpath;          /* 本次真正启用快路径（探测+安装都成功） */
static int g_fastpath_probed;   /* 探测过（避免重复 fork 探针） */
static int g_probe_ok;          /* 探针结论：1 = 本环境支持 RET_TRACE 快路径 */
static int g_setup_fallback;    /* 快路径启动失败 → 退回 PTRACE_SYSCALL 重新 fork */
static long g_stops;            /* ptrace stop 总次数（性能证据） */
static long g_seccomp_events;   /* PTRACE_EVENT_SECCOMP 次数（快路径证据） */
static volatile sig_atomic_t g_probe_alarm; /* 探测超时标志 */

/* ------------------------------------------------------------------ 小工具 */

static long raw_ptrace(int request, pid_t pid, void *addr, void *data) {
  return syscall(SYS_ptrace, request, pid, addr, data);
}

static void warnf(const char *fmt, ...) {
  va_list ap;
  fputs("[ptrace] ", stderr);
  va_start(ap, fmt);
  vfprintf(stderr, fmt, ap);
  va_end(ap);
  fputc('\n', stderr);
}

static long long now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* JSON 字符串转义（路径里可能有 " \ 与控制字符）。 */
static void json_escape(FILE *out, const char *text) {
  if (text == NULL) { fputs("null", out); return; }
  fputc('"', out);
  for (const unsigned char *p = (const unsigned char *)text; *p; p++) {
    switch (*p) {
      case '"': fputs("\\\"", out); break;
      case '\\': fputs("\\\\", out); break;
      case '\n': fputs("\\n", out); break;
      case '\r': fputs("\\r", out); break;
      case '\t': fputs("\\t", out); break;
      default:
        if (*p < 0x20) fprintf(out, "\\u%04x", *p);
        else fputc(*p, out);
    }
  }
  fputc('"', out);
}

static const char *syscall_name(long nr) {
  switch (nr) {
    case NR_OPENAT: return "openat";
    case NR_OPENAT2: return "openat2";
    case NR_CONNECT: return "connect";
    case NR_EXECVE: return "execve";
    case NR_EXECVEAT: return "execveat";
    case NR_OPEN: return "open";
    default: return "?";
  }
}

/** 审计一行 JSONL；deny 行立刻落盘（拒绝证据必须活过一次 SIGKILL），allow 行批刷。 */
static void audit_line(const char *decision, const char *klass, pid_t tid, long nr,
                       const char *target, const char *access, const char *rule,
                       const char *reason) {
  g_decisions++;
  if (strcmp(decision, "deny") == 0) g_denies++;
  /* fail-open = 解析/读取失败导致的「被迫放行」。刻意放行（规则命中、某类没配白名单、
   * 引导期豁免）不算：它们有各自明确的 reason，审计里照样看得到。 */
  int failed = reason != NULL && strcmp(reason, "ok") != 0 &&
               strncmp(reason, "not-in-", 7) != 0 && strncmp(reason, "symlink-escape", 14) != 0 &&
               strncmp(reason, "no-", 3) != 0 && strcmp(reason, "pre-exec-bootstrap") != 0 &&
               strcmp(reason, "connect-audit") != 0 && strcmp(reason, "builtin-dev-null") != 0;
  if (failed) g_failopens++;
  int log_it = g_audit != NULL && (g_audit_allow || strcmp(decision, "deny") == 0 || failed);
  if (log_it) {
    fputs("{\"ts\":", g_audit);
    fprintf(g_audit, "%lld", now_ms());
    fputs(",\"pid\":", g_audit);
    fprintf(g_audit, "%ld", (long)tid);
    fputs(",\"syscall\":", g_audit);
    json_escape(g_audit, syscall_name(nr));
    fprintf(g_audit, ",\"nr\":%ld,\"class\":", nr);
    json_escape(g_audit, klass);
    fputs(",\"target\":", g_audit);
    json_escape(g_audit, target);
    fputs(",\"access\":", g_audit);
    json_escape(g_audit, access);
    fputs(",\"decision\":", g_audit);
    json_escape(g_audit, decision);
    fputs(",\"rule\":", g_audit);
    json_escape(g_audit, rule);
    fputs(",\"reason\":", g_audit);
    json_escape(g_audit, reason);
    fprintf(g_audit, ",\"mode\":\"%s\",\"errno\":%d}\n", g_enforce ? "enforce" : "audit",
            strcmp(decision, "deny") == 0 ? EACCES : 0);
    if (strcmp(decision, "deny") == 0) fflush(g_audit);
    else if ((g_decisions & 0xff) == 0) fflush(g_audit);
  }
  if (!g_quiet) {
    fprintf(stderr, "[ptrace] %s %s pid=%ld target=%s access=%s rule=%s%s%s\n", decision,
            syscall_name(nr), (long)tid, target ? target : "(?)", access ? access : "-",
            rule ? rule : "-", reason ? " reason=" : "", reason ? reason : "");
  }
}

/* ------------------------------------------------------------- allowlist 解析 */

static void list_reset(prefix_list *list) {
  for (size_t i = 0; i < list->count; i++) free(list->items[i]);
  list->count = 0;
  list->configured = 0;
}

static void list_add_raw(prefix_list *list, const char *item, size_t len) {
  if (list->count >= MAX_ENTRIES || len == 0) return;
  char *copy = strndup(item, len);
  if (copy == NULL) return;
  /* '=' 开头 = 精确匹配条目（`=/etc/hosts` 只能命中这个文件，不命中 /etc/hosts.d）；
   * 精确条目不做尾斜杠折叠（路径要逐字节相等）。 */
  if (copy[0] != '=') {
    size_t n = strlen(copy);
    while (n > 1 && copy[n - 1] == '/') copy[--n] = '\0';
  }
  list->items[list->count++] = copy;
  list->configured = 1;
}

/**
 * 加入一个前缀。同时加入它的 realpath 变体（存在且不同时）—— 路径别名环境下（Android 的
 * /data/user/0 ↔ /data/data、容器里的虚拟根）同一个目录会有多种写法，只认字面量会误拒。
 * 两侧都按「规范路径优先」（见 path_decision），这里补齐别名即可。
 */
static void list_add(prefix_list *list, const char *item, size_t len) {
  if (list->count >= MAX_ENTRIES || len == 0) return;
  char *copy = strndup(item, len);
  if (copy == NULL) return;
  list_add_raw(list, copy, strlen(copy));
  /* 精确条目也补 realpath 别名：路径虚拟化环境下同一个文件有多种写法。 */
  if (copy[0] == '=') {
    char resolved[PATH_MAX];
    if (realpath(copy + 1, resolved) != NULL && strcmp(resolved, copy + 1) != 0) {
      char *alt = malloc(strlen(resolved) + 2);
      if (alt != NULL) {
        alt[0] = '=';
        strcpy(alt + 1, resolved);
        list_add_raw(list, alt, strlen(alt));
        free(alt);
      }
    }
    free(copy);
    return;
  }
  char resolved[PATH_MAX];
  /* 注意**不要**自动加入 "/"：本容器的 realpath 会把虚拟根（$CORTEX_ROOT）解析成 "/"，
   * 一旦把 "/" 塞进白名单就等于什么都不管了（entry_match 里 "/" 匹配一切绝对路径）。
   * 真要放行全盘就显式传 "/"，不靠自动补。 */
  if (realpath(copy, resolved) != NULL && strcmp(resolved, copy) != 0 && strcmp(resolved, "/") != 0) {
    list_add_raw(list, resolved, strlen(resolved));
  }
  free(copy);
}

static void list_parse_env(prefix_list *list, const char *value, const char *seps) {
  const char *p = value;
  while (*p) {
    while (*p && strchr(seps, *p)) p++;
    const char *start = p;
    while (*p && !strchr(seps, *p)) p++;
    if (p > start) list_add(list, start, (size_t)(p - start));
  }
}

/** 前缀命中：条目 "*" 或 "/" 命中一切；否则要求正好相等或后一个字符是 '/'。 */
static int entry_match(const char *path, const char *entry) {
  if (path == NULL || entry == NULL || *entry == '\0') return 0;
  if (entry[0] == '=') return strcmp(path, entry + 1) == 0; /* 精确匹配 */
  if (strcmp(entry, "*") == 0) return 1;
  size_t n = strlen(entry);
  if (n == 1 && entry[0] == '/') return path[0] == '/';
  if (strncmp(path, entry, n) != 0) return 0;
  return path[n] == '\0' || path[n] == '/';
}

static const char *list_match(const prefix_list *list, const char *path) {
  if (!list->configured || path == NULL) return NULL;
  for (size_t i = 0; i < list->count; i++) {
    if (entry_match(path, list->items[i])) return list->items[i];
  }
  return NULL;
}

/* ------------------------------------------------------------------ 路径处理 */

/** 词法规范化（折叠 //、/./、/../）。用于防 `/allowed/../etc/shadow` 这种前缀欺骗。 */
static void path_normalize(const char *in, char *out, size_t cap) {
  if (in == NULL || in[0] != '/') {
    snprintf(out, cap, "%s", in == NULL ? "" : in);
    return;
  }
  size_t seg_start[256];
  size_t nseg = 0, len = 1;
  out[0] = '/';
  out[1] = '\0';
  const char *p = in;
  while (*p) {
    while (*p == '/') p++;
    if (*p == '\0') break;
    const char *s = p;
    while (*p && *p != '/') p++;
    size_t seg = (size_t)(p - s);
    if (seg == 1 && s[0] == '.') continue;
    if (seg == 2 && s[0] == '.' && s[1] == '.') {
      if (nseg > 0) { len = seg_start[--nseg]; out[len] = '\0'; }
      continue;
    }
    if (nseg >= sizeof(seg_start) / sizeof(seg_start[0])) break;
    if (len > 1) { if (len + 1 >= cap) break; out[len++] = '/'; }
    if (len + seg + 1 >= cap) break;
    seg_start[nseg++] = len;
    memcpy(out + len, s, seg);
    len += seg;
    out[len] = '\0';
  }
  if (len == 0) snprintf(out, cap, "/");
}

/** readlink 读 /proc/<pid>/<which>，并去掉内核追加的 " (deleted)"。 */
static int read_link(pid_t pid, const char *which, char *out, size_t cap) {
  char link[80];
  snprintf(link, sizeof(link), "/proc/%ld/%s", (long)pid, which);
  ssize_t n = readlink(link, out, cap - 1);
  if (n <= 0) return -1;
  out[n] = '\0';
  const char *suffix = " (deleted)";
  size_t slen = strlen(out), tlen = strlen(suffix);
  if (slen > tlen && strcmp(out + slen - tlen, suffix) == 0) out[slen - tlen] = '\0';
  return 0;
}

/** openat 的 dirfd → 绝对目录；AT_FDCWD 用 tracee 的 cwd。返回 -1 = 解析失败（fail-open）。 */
static int resolve_dirfd(pid_t pid, long dirfd, char *out, size_t cap) {
  if (dirfd == AT_FDCWD) return read_link(pid, "cwd", out, cap);
  if (dirfd < 0) return -1;
  char leaf[32];
  snprintf(leaf, sizeof(leaf), "fd/%ld", dirfd);
  return read_link(pid, leaf, out, cap);
}

/** tracee 的路径 → 字面绝对规范路径 + （存在时）realpath 规范路径。 */
static int absolute_candidates(pid_t pid, long dirfd, const char *raw, char *literal,
                               size_t literal_cap, char *real, size_t real_cap) {
  char abs_path[MAX_PATH_READ];
  if (raw[0] == '/') {
    snprintf(abs_path, sizeof(abs_path), "%s", raw);
  } else {
    char dir[MAX_PATH_READ];
    if (resolve_dirfd(pid, dirfd, dir, sizeof(dir)) != 0) return -1;
    int n = snprintf(abs_path, sizeof(abs_path), "%s/%s", dir, raw);
    if (n < 0 || n >= (int)sizeof(abs_path)) return -1;
  }
  path_normalize(abs_path, literal, literal_cap);
  real[0] = '\0';
  char resolved[PATH_MAX];
  if (realpath(literal, resolved) != NULL) snprintf(real, real_cap, "%s", resolved);
  return 0;
}

/* --------------------------------------------------------- /proc/<pid>/mem 读 */

static int mem_fd(pid_t pid, int reopen) {
  for (size_t i = 0; i < g_mem_count; i++) {
    if (g_mem[i].pid == pid) {
      if (!reopen) return g_mem[i].fd;
      if (g_mem[i].fd >= 0) close(g_mem[i].fd);
      g_mem[i].fd = -1;
      break;
    }
  }
  char path[64];
  snprintf(path, sizeof(path), "/proc/%ld/mem", (long)pid);
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  for (size_t i = 0; i < g_mem_count; i++) {
    if (g_mem[i].pid == pid) { g_mem[i].fd = fd; return fd; }
  }
  if (g_mem_count < MAX_TIDS) {
    g_mem[g_mem_count].pid = pid;
    g_mem[g_mem_count].fd = fd;
    g_mem_count++;
  } else {
    close(fd);
    return -1;
  }
  return fd;
}

static void mem_forget(pid_t pid) {
  for (size_t i = 0; i < g_mem_count; i++) {
    if (g_mem[i].pid == pid) {
      if (g_mem[i].fd >= 0) close(g_mem[i].fd);
      g_mem[i] = g_mem[g_mem_count - 1];
      g_mem_count--;
      return;
    }
  }
}

/**
 * 从 tracee 内存读以 NUL 结尾的字符串。逐页 pread（跨页/末页不可读时截断而非失败）；
 * 返回读到的字节数，-1 表示完全读不到（调用方 fail-open）。
 */
static ssize_t read_cstring_fd(int fd, unsigned long addr, char *out, size_t cap) {
  size_t off = 0;
  long page = sysconf(_SC_PAGESIZE);
  if (page <= 0) page = 4096;
  int any = 0;
  while (off + 1 < cap) {
    unsigned long cur = addr + off;
    size_t chunk = (size_t)page - (size_t)(cur % (unsigned long)page);
    if (chunk > cap - 1 - off) chunk = cap - 1 - off;
    ssize_t n = pread(fd, out + off, chunk, (off_t)cur);
    if (n <= 0) {
      if (g_verbose) warnf("read_cstring addr=0x%lx off=%zu pread=%zd errno=%d(%s)", addr, off, n, errno, strerror(errno));
      break;
    }
    any = 1;
    if (memchr(out + off, '\0', (size_t)n) != NULL) { off += (size_t)n; break; }
    off += (size_t)n;
  }
  out[off < cap ? off : cap - 1] = '\0';
  return any ? (ssize_t)off : -1;
}

/**
 * 读 tracee 内存；失败时**重新打开 /proc/<pid>/mem 再试一次**。
 * 有的仿真层（本容器的 libcortex-hook / 多级 exec）在多级 exec 之后会让先前打开的
 * /proc/<pid>/mem fd 读到 EIO，重开即可恢复；仍失败才由调用方 fail-open。
 */
static ssize_t read_cstring(pid_t pid, unsigned long addr, char *out, size_t cap) {
  if (addr == 0 || cap == 0) return -1;
  int fd = mem_fd(pid, 0);
  if (fd < 0) fd = mem_fd(pid, 1);
  ssize_t n = fd < 0 ? -1 : read_cstring_fd(fd, addr, out, cap);
  if (n >= 0) return n;
  fd = mem_fd(pid, 1);
  if (fd < 0) return -1;
  return read_cstring_fd(fd, addr, out, cap);
}

/** 定长读（sockaddr 里含 NUL，不能当 C 字符串读）。 */
static ssize_t read_bytes_fd(int fd, unsigned long addr, void *out, size_t cap) {
  ssize_t n = pread(fd, out, cap, (off_t)addr);
  if (n <= 0) { /* 跨页/末页不可读时退化为逐页读，取能读到的前缀 */
    size_t off = 0;
    long page = sysconf(_SC_PAGESIZE);
    if (page <= 0) page = 4096;
    while (off < cap) {
      unsigned long cur = addr + off;
      size_t chunk = (size_t)page - (size_t)(cur % (unsigned long)page);
      if (chunk > cap - off) chunk = cap - off;
      ssize_t m = pread(fd, (char *)out + off, chunk, (off_t)cur);
      if (m <= 0) break;
      off += (size_t)m;
    }
    return off == 0 ? -1 : (ssize_t)off;
  }
  return n;
}

static ssize_t read_bytes(pid_t pid, unsigned long addr, void *out, size_t cap) {
  if (addr == 0 || cap == 0) return -1;
  int fd = mem_fd(pid, 0);
  if (fd < 0) fd = mem_fd(pid, 1);
  ssize_t n = fd < 0 ? -1 : read_bytes_fd(fd, addr, out, cap);
  if (n > 0) return n;
  fd = mem_fd(pid, 1);
  if (fd < 0) return -1;
  return read_bytes_fd(fd, addr, out, cap);
}

/* ------------------------------------------------------------------ 寄存器 */
static void forward_signal(int sig) {
  /* async-signal-safe：只 kill + 记一笔，主循环在 waitpid 被打断后自然继续。 */
  if (g_main_pid > 0) kill(g_main_pid, sig);
}

static void install_signal_forwarders(void) {
  static const int sigs[] = { SIGTERM, SIGINT, SIGHUP, SIGQUIT };
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = forward_signal;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = 0; /* 不加 SA_RESTART：要让 waitpid 返回 EINTR */
  for (size_t i = 0; i < sizeof(sigs) / sizeof(sigs[0]); i++) sigaction(sigs[i], &sa, NULL);
}

static int get_regs(pid_t tid, a64_regs *regs) {
  struct iovec iov = { regs, sizeof(*regs) };
  return raw_ptrace(PTRACE_GETREGSET, tid, (void *)(long)NT_PRSTATUS, &iov) == 0 ? 0 : -1;
}

static int set_regs(pid_t tid, a64_regs *regs) {
  struct iovec iov = { regs, sizeof(*regs) };
  return raw_ptrace(PTRACE_SETREGSET, tid, (void *)(long)NT_PRSTATUS, &iov) == 0 ? 0 : -1;
}

/* ------------------------------------------------------------ tid 状态与事件 */

static tid_state *tid_get(pid_t tid) {
  for (size_t i = 0; i < MAX_TIDS; i++) if (g_tids[i].used && g_tids[i].tid == tid) return &g_tids[i];
  return NULL;
}

static tid_state *tid_add(pid_t tid) {
  for (size_t i = 0; i < MAX_TIDS; i++) {
    if (!g_tids[i].used) {
      memset(&g_tids[i], 0, sizeof(g_tids[i]));
      g_tids[i].used = 1;
      g_tids[i].tid = tid;
      return &g_tids[i];
    }
  }
  return NULL;
}

static void tid_remove(pid_t tid) {
  tid_state *st = tid_get(tid);
  if (st != NULL) memset(st, 0, sizeof(*st));
  mem_forget(tid);
}

/* ------------------------------------------------------------- connect 解析 */

static void conn_add(const char *item) {
  if (g_conn_count >= MAX_ENTRIES || *item == '\0') return;
  conn_entry *e = &g_conn[g_conn_count];
  memset(e, 0, sizeof(*e));
  e->port = -1;
  if (item[0] == '/') { /* AF_UNIX 路径前缀 */
    e->is_path = 1;
    snprintf(e->host, sizeof(e->host), "%s", item);
    g_conn_count++;
    return;
  }
  if (item[0] == '[') { /* [v6]:port */
    const char *close = strchr(item, ']');
    size_t n = close ? (size_t)(close - item - 1) : strlen(item) - 1;
    if (n >= sizeof(e->host)) n = sizeof(e->host) - 1;
    memcpy(e->host, item + 1, n);
    e->host[n] = '\0';
    if (close != NULL && close[1] == ':') e->port = atoi(close + 2);
  } else {
    const char *colon = strrchr(item, ':');
    int port_only = (item[0] == ':' && colon == item);
    if (colon != NULL && colon != item && colon[1] != '\0' &&
        strspn(colon + 1, "0123456789") == strlen(colon + 1)) {
      size_t n = (size_t)(colon - item);
      if (n >= sizeof(e->host)) n = sizeof(e->host) - 1;
      memcpy(e->host, item, n);
      e->host[n] = '\0';
      e->port = atoi(colon + 1);
    } else if (port_only && colon[1] != '\0') {
      snprintf(e->host, sizeof(e->host), "*");
      e->port = atoi(colon + 1);
    } else {
      snprintf(e->host, sizeof(e->host), "%s", item);
    }
  }
  if (strcmp(e->host, "*") == 0 || strcmp(e->host, "0.0.0.0") == 0 || e->host[0] == '\0') e->any_host = 1;
  /* 去重：start.js 会同时从 DSHAGO_PTRACE_CONNECT 和 _ALLOW 传同一批本地端口。 */
  for (size_t i = 0; i < g_conn_count; i++) {
    conn_entry *seen = &g_conn[i];
    if (seen->is_path == e->is_path && seen->any_host == e->any_host && seen->port == e->port &&
        strcmp(seen->host, e->host) == 0) {
      return;
    }
  }
  g_conn_count++;
}

static void format_ipv4(const unsigned char *addr, char *out, size_t cap) {
  snprintf(out, cap, "%u.%u.%u.%u", addr[0], addr[1], addr[2], addr[3]);
}

/** IPv6 → RFC5952 风格（最长零串压缩），足够做主机名比较。 */
static void format_ipv6(const unsigned char *addr, char *out, size_t cap) {
  uint16_t words[8];
  for (int i = 0; i < 8; i++) words[i] = (uint16_t)((addr[2 * i] << 8) | addr[2 * i + 1]);
  int best = -1, best_len = 0, cur = -1, cur_len = 0;
  for (int i = 0; i < 8; i++) {
    if (words[i] == 0) {
      if (cur < 0) { cur = i; cur_len = 1; } else cur_len++;
      if (cur_len > best_len) { best = cur; best_len = cur_len; }
    } else { cur = -1; cur_len = 0; }
  }
  if (best_len < 2) { best = -1; best_len = 0; }
  size_t off = 0;
  out[0] = '\0';
  for (int i = 0; i < 8;) {
    if (i == best) {
      off += (size_t)snprintf(out + off, off < cap ? cap - off : 0, "::");
      i += best_len;
      continue;
    }
    int last = (i == 7) || (i + 1 == best);
    off += (size_t)snprintf(out + off, off < cap ? cap - off : 0, "%x%s", words[i], last ? "" : ":");
    i++;
  }
  if (out[0] == '\0') snprintf(out, cap, "::");
}

/** connect 的 (family, host, port) 与白名单比对；命中则把规则文本写进 rule_out。 */
static const char *conn_match(int family, const char *host1, const char *host2, int port,
                              const char *unix_path, char *rule_out, size_t rule_cap) {
  for (size_t i = 0; i < g_conn_count; i++) {
    conn_entry *e = &g_conn[i];
    if (e->is_path) {
      if (family == AF_UNIX && unix_path != NULL && entry_match(unix_path, e->host)) {
        snprintf(rule_out, rule_cap, "connect:%.150s", e->host);
        return rule_out;
      }
      continue;
    }
    if (family == AF_UNIX) continue;
    int host_ok = e->any_host;
    if (!host_ok && host1 != NULL && strcmp(e->host, host1) == 0) host_ok = 1;
    if (!host_ok && host2 != NULL && strcmp(e->host, host2) == 0) host_ok = 1;
    if (!host_ok && strcmp(e->host, "localhost") == 0 && host1 != NULL &&
        (strcmp(host1, "127.0.0.1") == 0 || strcmp(host1, "::1") == 0)) host_ok = 1;
    if (!host_ok) continue;
    if (e->port >= 0 && e->port != port) continue;
    if (e->port >= 0) snprintf(rule_out, rule_cap, "connect:%.150s:%d", e->host, e->port);
    else snprintf(rule_out, rule_cap, "connect:%.150s", e->host);
    return rule_out;
  }
  return NULL;
}

/* ------------------------------------------------------------------ 决策核心 */

/**
 * 路径类判定：**规范路径优先**。
 *   - realpath 成功 ⇒ 只看规范路径（符号链接、`..`、别名都已经被解析），命中才放行；
 *   - realpath 失败（目标还不存在，例如准备创建的目录）⇒ 退回字面规范路径判定；
 *   - 字面量命中而规范路径不命中 ⇒ 判为符号链接逃逸（审计里能直接看到）。
 */
/* 内建豁免：写这些「空设备」没有任何副作用，而且 bionic 启动强依赖 /dev/null ——
 * Android 的 linker 在 execve 之后、进 main 之前会 open("/dev/null", O_RDWR)（失败再退
 * /sys/fs/selinux/null）来修补 0/1/2 号 fd。这一步被拒 ⇒ bionic 的 stdio 起不来 ⇒
 * 目标直接 SIGSEGV(exit 139)。真机 Android 10 + bionic 实测复现过，所以这里**无条件放行**。 */
static int is_builtin_dev_allow(const char *path) {
  static const char *const devs[] = { "/dev/null", "/sys/fs/selinux/null", "/dev/zero" };
  for (size_t i = 0; i < sizeof(devs) / sizeof(devs[0]); i++) {
    if (strcmp(path, devs[i]) == 0) return 1;
  }
  return 0;
}

static int path_decision(const prefix_list *list, const char *literal, const char *real,
                         const char **rule) {
  int have_real = (real != NULL && real[0] != '\0');
  const char *canonical = have_real ? real : literal;
  const char *hit = list_match(list, canonical);
  if (hit != NULL) { *rule = hit; return 1; }
  if (have_real && list_match(list, literal) != NULL) { *rule = "symlink-escape"; return 0; }
  *rule = "none";
  return 0;
}

static int is_write_intent(long flags) {
  const long mask = O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND;
#ifdef O_TMPFILE
  return ((flags & mask) != 0) || ((flags & O_TMPFILE) == O_TMPFILE);
#else
  return (flags & mask) != 0;
#endif
}

/** 连接策略：0 = audit（只记录）、1 = enforce（必须命中白名单）、-1 = 无策略（不管）。 */
static int connect_mode(void) {
  if (g_conn_mode >= 0) return g_conn_mode;
  return g_conn_configured ? 1 : -1;
}

/**
 * 拦截入口：在 syscall-entry（或 seccomp event）stop 上判定并落审计。
 * 返回 1 = 允许，0 = 拒绝（调用方负责把 x8 置 -1、x0 置 -EACCES）。
 */
static int decide(pid_t tid, long nr, const a64_regs *regs) {
  char literal[MAX_PATH_READ];
  char real[MAX_PATH_READ];
  char target[MAX_PATH_READ];
  char raw[MAX_PATH_READ];
  char rulebuf[256];
  const char *rule = NULL;

  /* 引导期：还没 exec 成功 ⇒ 一律放行（只留审计），见 g_started 的说明。 */
  if (!g_started) {
    const char *klass = (nr == NR_CONNECT) ? "connect" : ((nr == NR_EXECVE || nr == NR_EXECVEAT) ? "exec" : "open");
    audit_line("allow", klass, tid, nr, "(bootstrap)", "-", "bootstrap", "pre-exec-bootstrap");
    return 1;
  }

  if (nr == NR_OPENAT || nr == NR_OPENAT2 || nr == NR_OPEN) {
    unsigned long path_ptr;
    long dirfd, flags;
    if (nr == NR_OPEN) { path_ptr = regs->regs[0]; flags = (long)regs->regs[1]; dirfd = AT_FDCWD; }
    else {
      dirfd = (long)regs->regs[0];
      path_ptr = regs->regs[1];
      flags = (long)regs->regs[2];
      if (nr == NR_OPENAT2) {
        /* openat2(dirfd, path, struct open_how *how, size)：x2 是**指针**，flags 在 how->flags。
         * 读不到时按「读」处理并记 fail-open（宁松不误拒）。 */
        uint64_t how = 0;
        flags = read_bytes(tid, (unsigned long)regs->regs[2], &how, sizeof(how)) == (ssize_t)sizeof(how)
                     ? (long)how
                     : 0;
      }
    }
    if (read_cstring(tid, path_ptr, raw, sizeof(raw)) < 0) {
      char note[96];
      snprintf(note, sizeof(note), "mem-read-failed@0x%lx", (unsigned long)path_ptr);
      audit_line("allow", "open", tid, nr, "(unreadable)", "?", "fail-open", note);
      return 1;
    }
    if (absolute_candidates(tid, dirfd, raw, literal, sizeof(literal), real, sizeof(real)) != 0) {
      audit_line("allow", "open", tid, nr, raw, "?", "fail-open", "dirfd-unresolved");
      return 1;
    }
    snprintf(target, sizeof(target), "%s", literal);
    int write_intent = is_write_intent(flags);
    const char *access = write_intent ? "write" : "read";
    /* 空设备先放行（见 is_builtin_dev_allow：bionic 启动强依赖 /dev/null，拒了必崩） */
    if (is_builtin_dev_allow(literal) || is_builtin_dev_allow(real)) {
      audit_line("allow", "open", tid, nr, target, access, "builtin-dev-null", "builtin-dev-null");
      return 1;
    }
    if (write_intent) {
      /* 写意图但没配 WRITE 白名单 → 拒绝（只白名单读的档不该悄悄放写）。 */
      if (!g_write.configured) {
        audit_line(g_enforce ? "deny" : "allow", "open", tid, nr, target, access, "none",
                   "no-write-allowlist");
        return g_enforce ? 0 : 1;
      }
      int ok = path_decision(&g_write, literal, real, &rule);
      int escape = ok == 0 && strcmp(rule, "symlink-escape") == 0;
      audit_line((ok || !g_enforce) ? "allow" : "deny", "open", tid, nr, target, access,
                 ok ? rule : (escape ? rule : "none"),
                 ok ? "ok" : (escape ? "symlink-escape" : "not-in-write-allowlist"));
      return ok || !g_enforce;
    }
    if (!g_read.configured) {
      audit_line("allow", "open", tid, nr, target, access, "none", "no-read-allowlist");
      return 1;
    }
    int ok = path_decision(&g_read, literal, real, &rule);
    int escape = ok == 0 && strcmp(rule, "symlink-escape") == 0;
    audit_line((ok || !g_enforce) ? "allow" : "deny", "open", tid, nr, target, access,
               ok ? rule : (escape ? rule : "none"),
               ok ? "ok" : (escape ? "symlink-escape" : "not-in-read-allowlist"));
    return ok || !g_enforce;
  }

  if (nr == NR_CONNECT) {
    unsigned long sa_ptr = regs->regs[1];
    unsigned char sa[MAX_SOCKADDR];
    /* 只看不拦模式（--connect-audit / DSHAGO_PTRACE_CONNECT=audit / *_MODE=audit）：一律放行但记账。
     * dsh 自己要出网（模型 API），一刀切拦端口会把 agent 打死，所以默认只审计出网目标。 */
    if (connect_mode() == 0) {
      char peer[192];
      if (read_bytes(tid, sa_ptr, sa, sizeof(sa)) <= 2) {
        audit_line("allow", "connect", tid, nr, "(unreadable)", "connect", "audit-only", "connect-audit");
        return 1;
      }
      int fam = (int)(sa[0] | (sa[1] << 8));
      char h1[128] = "", h2[128] = "";
      int p = -1;
      if (fam == AF_INET) { p = (sa[2] << 8) | sa[3]; format_ipv4(sa + 4, h1, sizeof(h1)); }
      else if (fam == AF_INET6) {
        p = (sa[2] << 8) | sa[3];
        format_ipv6(sa + 8, h1, sizeof(h1));
        static const unsigned char v4m[12] = { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff };
        if (memcmp(sa + 8, v4m, 12) == 0) format_ipv4(sa + 20, h2, sizeof(h2));
      } else if (fam == AF_UNIX) {
        if (sa[2] == '\0') snprintf(peer, sizeof(peer), "unix:@%.100s", (char *)sa + 3);
        else snprintf(peer, sizeof(peer), "unix:%.100s", (char *)sa + 2);
        audit_line("allow", "connect", tid, nr, peer, "connect", "audit-only", "connect-audit");
        return 1;
      } else {
        snprintf(peer, sizeof(peer), "family:%d", fam);
        audit_line("allow", "connect", tid, nr, peer, "connect", "audit-only", "connect-audit");
        return 1;
      }
      snprintf(peer, sizeof(peer), "%s:%d", h1, p);
      audit_line("allow", "connect", tid, nr, peer, "connect", "audit-only", "connect-audit");
      return 1;
    }
    if (read_bytes(tid, sa_ptr, sa, sizeof(sa)) <= 2) {
      audit_line("allow", "connect", tid, nr, "(unreadable)", "connect", "fail-open", "mem-read-failed");
      return 1;
    }
    int family = (int)(sa[0] | (sa[1] << 8));
    char host1[128] = "", host2[128] = "", unix_path[128] = "";
    int port = -1;
    if (family == AF_INET) {
      port = (sa[2] << 8) | sa[3];
      format_ipv4(sa + 4, host1, sizeof(host1));
    } else if (family == AF_INET6) {
      port = (sa[2] << 8) | sa[3];
      format_ipv6(sa + 8, host1, sizeof(host1));
      static const unsigned char v4map[12] = { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff };
      if (memcmp(sa + 8, v4map, 12) == 0) format_ipv4(sa + 20, host2, sizeof(host2));
    } else if (family == AF_UNIX) {
      if (sa[2] == '\0') snprintf(unix_path, sizeof(unix_path), "@%.100s", (char *)sa + 3);
      else snprintf(unix_path, sizeof(unix_path), "%.100s", (char *)sa + 2);
      snprintf(host1, sizeof(host1), "unix:%s", unix_path);
    } else {
      snprintf(target, sizeof(target), "family:%d", family);
      audit_line("allow", "connect", tid, nr, target, "connect", "fail-open", "unknown-address-family");
      return 1;
    }
    if (family == AF_UNIX) snprintf(target, sizeof(target), "%s", host1);
    else snprintf(target, sizeof(target), "%s:%d", host1, port);
    if (connect_mode() != 1) {
      audit_line("allow", "connect", tid, nr, target, "connect", "none", "no-connect-allowlist");
      return 1;
    }
    const char *hit = conn_match(family, host1, host2[0] ? host2 : NULL, port,
                                 unix_path[0] ? unix_path : NULL, rulebuf, sizeof(rulebuf));
    int ok = hit != NULL;
    audit_line((ok || !g_enforce) ? "allow" : "deny", "connect", tid, nr, target, "connect",
               ok ? rulebuf : "none", ok ? "ok" : "not-in-connect-allowlist");
    return ok || !g_enforce;
  }

  if (nr == NR_EXECVE || nr == NR_EXECVEAT) {
    unsigned long path_ptr;
    long dirfd = AT_FDCWD;
    if (nr == NR_EXECVE) path_ptr = regs->regs[0];
    else { dirfd = (long)regs->regs[0]; path_ptr = regs->regs[1]; }
    if (read_cstring(tid, path_ptr, raw, sizeof(raw)) < 0) {
      audit_line("allow", "exec", tid, nr, "(unreadable)", "exec", "fail-open", "mem-read-failed");
      return 1;
    }
    if (absolute_candidates(tid, dirfd, raw, literal, sizeof(literal), real, sizeof(real)) != 0) {
      audit_line("allow", "exec", tid, nr, raw, "exec", "fail-open", "dirfd-unresolved");
      return 1;
    }
    if (!g_exec.configured) {
      audit_line("allow", "exec", tid, nr, literal, "exec", "none", "no-exec-allowlist");
      return 1;
    }
    int ok = path_decision(&g_exec, literal, real, &rule);
    /* selftest 时目标就是本二进制自身：exec 白名单没配也要放行，否则测不下去。 */
    if (!ok && g_selftest) { ok = 1; rule = "selftest-target"; }
    int escape = ok == 0 && strcmp(rule, "symlink-escape") == 0;
    audit_line((ok || !g_enforce) ? "allow" : "deny", "exec", tid, nr, literal, "exec",
               ok ? rule : (escape ? rule : "none"),
               ok ? "ok" : (escape ? "symlink-escape" : "not-in-exec-allowlist"));
    return ok || !g_enforce;
  }

  return 1;
}

/** 拒绝落地：x8 = -1（跳过调用，内核返回 -ENOSYS）+ x0 = -EACCES；exit-stop 上再钉一次 x0。 */
static int apply_deny(pid_t tid) {
  a64_regs regs;
  if (get_regs(tid, &regs) != 0) return -1;
  regs.regs[REG_NR] = (uint64_t)-1;
  regs.regs[REG_RET] = (uint64_t)(-(long)EACCES);
  return set_regs(tid, &regs);
}

static int apply_errno(pid_t tid, int err) {
  a64_regs regs;
  if (get_regs(tid, &regs) != 0) return -1;
  regs.regs[REG_RET] = (uint64_t)(-(long)err);
  return set_regs(tid, &regs);
}

/* ------------------------------------------------- seccomp RET_TRACE 快路径 */

#if defined(__aarch64__)
#define SECCOMP_AUDIT_ARCH AUDIT_ARCH_AARCH64
#elif defined(__x86_64__)
#define SECCOMP_AUDIT_ARCH AUDIT_ARCH_X86_64
#else
#define SECCOMP_AUDIT_ARCH AUDIT_ARCH_AARCH64
#endif

/**
 * 装 seccomp filter：**只对** 5 个目标 syscall 返回 SECCOMP_RET_TRACE，其余 SECCOMP_RET_ALLOW。
 * 装法两条路：seccomp(2) 直调；容器里它是 ENOSYS（gVisor 系仿真层），回退 prctl(PR_SET_SECCOMP)。
 * 两条路都先 PR_SET_NO_NEW_PRIVS（不需要 CAP_SYS_ADMIN）。
 * 返回 1 = 装上了；0 = 本环境不支持（调用方回退 PTRACE_SYSCALL）。
 */
static int install_seccomp_trace_filter(void) {
  struct sock_filter filter[] = {
    /* 架构校验：不是本机架构就全放行（绝不能让 filter 把目标打成 ENOSYS）。 */
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (uint32_t)offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SECCOMP_AUDIT_ARCH, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (uint32_t)offsetof(struct seccomp_data, nr)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NR_OPENAT, 5, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NR_OPENAT2, 4, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NR_CONNECT, 3, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NR_EXECVE, 2, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NR_EXECVEAT, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_TRACE),
  };
  struct sock_fprog prog;
  memset(&prog, 0, sizeof(prog));
  prog.len = (unsigned short)(sizeof(filter) / sizeof(filter[0]));
  prog.filter = filter;
  if (syscall(SYS_prctl, PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return 0;
  if (syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &prog) != 0) {
    if (errno != ENOSYS) return 0;
    if (syscall(SYS_prctl, PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog, 0, 0) != 0) return 0;
  }
  return 1;
}

static void probe_alarm_handler(int sig) {
  (void)sig;
  g_probe_alarm = 1;
}

/**
 * 探针：fork 一个子进程走**与真实 launch 相同**的安装路径，然后 openat(/dev/null)。
 * 只有「filter 装上 + 父进程收到 PTRACE_EVENT_SECCOMP + 子进程拿到 fd」三者同时成立，
 * 快路径才算可用（老内核 / 裁掉 seccomp / RET_TRACE 不生效的仿真层会在这里失败）。
 * 超时 3s 用 SIGALRM 只置标志，不会把 supervisor 自己杀掉。
 */
static int probe_seccomp_fastpath(void) {
  int pc[2] = { -1, -1 }; /* parent → child：'1' = 允许装 filter */
  int cp[2] = { -1, -1 }; /* child → parent：装/触发结果（当前实现只看退出码） */
  if (pipe(pc) != 0) return 0;
  if (pipe(cp) != 0) {
    close(pc[0]);
    close(pc[1]);
    return 0;
  }
  fflush(NULL);
  pid_t pid = fork();
  if (pid < 0) {
    close(pc[0]); close(pc[1]); close(cp[0]); close(cp[1]);
    return 0;
  }
  if (pid == 0) {
    close(pc[1]);
    close(cp[0]);
    if (raw_ptrace(PTRACE_TRACEME, 0, NULL, NULL) != 0) _exit(1);
    raise(SIGSTOP);
    char decision = 0;
    if (read(pc[0], &decision, 1) != 1 || decision != '1') _exit(2);
    int installed = install_seccomp_trace_filter();
    int fd = installed ? open("/dev/null", O_RDONLY) : -1; /* 这一条必须触发 RET_TRACE */
    if (fd >= 0) close(fd);
    char st = (installed && fd >= 0) ? '1' : '0';
    ssize_t wr = write(cp[1], &st, 1);
    (void)wr;
    _exit(st == '1' ? 0 : 3);
  }
  close(pc[0]);
  close(cp[1]);
  int ok = 0;
  int status = 0;
  if (waitpid(pid, &status, 0) == pid && WIFSTOPPED(status)) {
    struct sigaction sa, old;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = probe_alarm_handler;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    sigaction(SIGALRM, &sa, &old);
    g_probe_alarm = 0;
    alarm(3);
    long opts = PTRACE_O_TRACESECCOMP | PTRACE_O_TRACEEXEC | PTRACE_O_EXITKILL;
    if (raw_ptrace(PTRACE_SETOPTIONS, pid, NULL, (void *)opts) == 0) {
      char decision = '1';
      if (write(pc[1], &decision, 1) == 1) {
        close(pc[1]);
        pc[1] = -1;
        int done = 0;
        int resume_sig = 0;
        while (!done && !g_probe_alarm) {
          if (raw_ptrace(PTRACE_CONT, pid, NULL, (void *)(long)resume_sig) != 0 && errno == ESRCH) break;
          resume_sig = 0;
          if (waitpid(pid, &status, __WALL) < 0) break;
          if (WIFEXITED(status) || WIFSIGNALED(status)) {
            ok = WIFEXITED(status) && WEXITSTATUS(status) == 0;
            done = 1;
          } else if (WIFSTOPPED(status)) {
            int sig = WSTOPSIG(status);
            int event = status >> 16;
            if (event != 0 || sig == SIGTRAP || sig == SIGSTOP || sig == SIGCONT || sig == SIGCHLD) {
              continue; /* seccomp event / 普通 SIGTRAP：放行即可 */
            }
            resume_sig = sig; /* 其它信号原样转发 */
          }
        }
      }
    }
    alarm(0);
    sigaction(SIGALRM, &old, NULL);
  }
  if (!ok) {
    kill(pid, SIGKILL);
    waitpid(pid, NULL, 0);
  }
  if (pc[1] >= 0) close(pc[1]);
  close(cp[0]);
  g_fastpath_probed = 1;
  return ok;
}

/* ---------------------------------------------------------------- 主循环 */

/** 恢复 tracee 的请求号：快路径用 PTRACE_CONT（不产生 syscall-stop），回退路径用 PTRACE_SYSCALL。 */
static int resume_request(void) { return g_fastpath ? PTRACE_CONT : PTRACE_SYSCALL; }

static void resume_with(pid_t tid, int request, int sig) {
  if (raw_ptrace(request, tid, NULL, (void *)(long)sig) != 0 && errno != ESRCH) {
    if (g_verbose) {
      warnf("resume req=%d tid=%ld sig=%d 失败: %s", request, (long)tid, sig, strerror(errno));
    }
  }
}

static void resume_tid(pid_t tid, int sig) { resume_with(tid, resume_request(), sig); }

/** 只为收「被拒调用」的 exit-stop 临时走一次 PTRACE_SYSCALL，之后回默认恢复方式。 */
static void resume_tid_syscall(pid_t tid, int sig) { resume_with(tid, PTRACE_SYSCALL, sig); }

static long set_options(pid_t tid, int with_seccomp) {
  long options = PTRACE_O_TRACECLONE | PTRACE_O_TRACEFORK | PTRACE_O_TRACEVFORK |
                 PTRACE_O_TRACEEXEC | PTRACE_O_TRACESYSGOOD | PTRACE_O_EXITKILL;
  if (with_seccomp) options |= PTRACE_O_TRACESECCOMP;
  errno = 0;
  long ret = raw_ptrace(PTRACE_SETOPTIONS, tid, NULL, (void *)options);
  if (ret != 0) {
    if (g_verbose) {
      warnf("SETOPTIONS debug: ret=%ld errno=%d opts=0x%lx tid=%ld", ret, errno, options, (long)tid);
    }
    return -1;
  }
  return 0;
}

static void ensure_options(pid_t tid) {
  tid_state *st = tid_get(tid);
  if (st == NULL) st = tid_add(tid);
  if (st == NULL || st->options_set) return;
  if (set_options(tid, g_fastpath) == 0) st->options_set = 1;
}

static int info_query(pid_t tid, int *kind, long *nr_out) {
  ptrace_syscall_info_min info;
  memset(&info, 0, sizeof(info));
  long rc = raw_ptrace(PTRACE_GET_SYSCALL_INFO, tid, (void *)(long)sizeof(info), &info);
  if (rc <= 0) return -1;
  *kind = info.op;
  if (info.op == PTRACE_SYSCALL_INFO_ENTRY || info.op == PTRACE_SYSCALL_INFO_SECCOMP) {
    if (nr_out != NULL) *nr_out = (long)info.u.entry.nr;
  }
  return 0;
}

/**
 * 判定一次 stop 是不是 syscall-stop，并给出 entry/exit。返回 1 = syscall-stop。
 *
 * 分三条路，按可靠性排序：
 *   1) status 带 TRACESYSGOOD 的 0x80 位（真内核的标准行为）→ 直接是 syscall-stop；
 *   2) PTRACE_GET_SYSCALL_INFO 能给出 ENTRY/EXIT（Linux 5.3+）→ 以它为准，NONE 就是真 SIGTRAP；
 *   3) 内核/模拟层两者都没有（**本仓库 Cortex 容器实测**：不置 0x80 位、GET_SYSCALL_INFO 恒返回
 *      NONE，但 syscall-stop 确实会发生）→ 用「x8 是否是合理 syscall 号」+ 每 tid 的 entry/exit
 *      交替状态兜底。真 SIGTRAP 的 x8 通常是随手指针，落在 [0,1024] 的概率极低。
 */
static int classify_stop(pid_t tid, int sig, int event, int *is_entry, a64_regs *regs_out,
                         int *have_regs) {
  if (have_regs != NULL) *have_regs = 0;
  if (event != 0) return 0;
  int sysgood = (sig == (SIGTRAP | 0x80));
  if (!sysgood && sig != SIGTRAP) return 0;
  if (g_info_probe > 0 || g_get_syscall_info == 1) {
    int kind = 0;
    if (info_query(tid, &kind, NULL) == 0) {
      if (kind == PTRACE_SYSCALL_INFO_ENTRY || kind == PTRACE_SYSCALL_INFO_SECCOMP) {
        g_get_syscall_info = 1;
        g_info_probe = 0;
        *is_entry = 1;
        return 1;
      }
      if (kind == PTRACE_SYSCALL_INFO_EXIT) {
        g_get_syscall_info = 1;
        g_info_probe = 0;
        *is_entry = 0;
        return 1;
      }
      /* NONE：内核明确说这不是 syscall-stop ⇒ 真 SIGTRAP。 */
      if (g_get_syscall_info == 1) return 0;
      if (g_info_probe > 0) g_info_probe--;
    } else {
      g_get_syscall_info = 0;
      g_info_probe = 0;
    }
  }
  tid_state *st = tid_get(tid);
  int in_syscall = st != NULL && st->in_syscall;
  if (!sysgood) {
    /* 交替法：已经在一个调用里 ⇒ 这一停必然是 exit-stop（不需要读寄存器，省一次 GETREGSET）。
     * 否则按 x8 是否像 syscall 号来区分「真 SIGTRAP」与 syscall-entry。 */
    if (in_syscall) { *is_entry = 0; return 1; }
    a64_regs regs;
    if (get_regs(tid, &regs) != 0) return 0;
    long real_nr = (long)(int64_t)regs.regs[REG_NR];
    if (real_nr < 0 || real_nr > 1024) return 0;
    if (regs_out != NULL) *regs_out = regs;
    if (have_regs != NULL) *have_regs = 1;
    *is_entry = 1;
    return 1;
  }
  *is_entry = in_syscall ? 0 : 1;
  return 1;
}

static void handle_syscall_stop(pid_t tid, int is_entry, const a64_regs *pre_regs) {
  tid_state *st = tid_get(tid);
  if (st == NULL) st = tid_add(tid);
  if (st == NULL) { resume_tid(tid, 0); return; }
  long nr = -1;
  if (is_entry) {
    st->in_syscall = 1;
    a64_regs regs;
    if (pre_regs != NULL) regs = *pre_regs;
    else if (get_regs(tid, &regs) != 0) {
      warnf("fail-open: tid=%ld 读寄存器失败（%s）", (long)tid, strerror(errno));
      resume_tid(tid, 0);
      return;
    }
    long real_nr = (long)(int64_t)regs.regs[REG_NR];
    if (nr < 0 || nr > 1024) nr = real_nr;
    if (nr == NR_OPENAT || nr == NR_OPENAT2 || nr == NR_CONNECT || nr == NR_EXECVE ||
        nr == NR_EXECVEAT || nr == NR_OPEN) {
      if (!decide(tid, nr, &regs)) {
        if (apply_deny(tid) != 0) {
          warnf("fail-open: tid=%ld 写寄存器失败（%s），本次调用未拒绝", (long)tid, strerror(errno));
        } else {
          st->pending_deny = 1;
        }
      }
    }
    resume_tid(tid, 0);
    return;
  }
  st->in_syscall = 0;
  if (st->pending_deny) {
    st->pending_deny = 0;
    if (apply_errno(tid, EACCES) != 0 && g_verbose) {
      warnf("tid=%ld exit-stop 写 x0 失败（%s）", (long)tid, strerror(errno));
    }
  }
  resume_tid(tid, 0);
}

/**
 * PTRACE_EVENT_SECCOMP：快路径上**唯一**会为「目标 syscall」停一次的 stop。
 *   放行 ⇒ 直接 PTRACE_CONT（该 syscall 正常执行，后面不再有 entry/exit 停）；
 *   拒绝 ⇒ x8=-1 + x0=-EACCES，然后**临时** PTRACE_SYSCALL 收这次调用的 exit-stop
 *         （真内核会用 -ENOSYS 覆写 x0，所以 handle_syscall_stop 会再钉一次），随后回 CONT。
 */
static void handle_seccomp_stop(pid_t tid) {
  tid_state *st = tid_get(tid);
  if (st == NULL) st = tid_add(tid);
  a64_regs regs;
  if (st == NULL || get_regs(tid, &regs) != 0) {
    warnf("fail-open: tid=%ld seccomp-stop 读寄存器失败（%s）", (long)tid, strerror(errno));
    resume_tid(tid, 0);
    return;
  }
  long nr = (long)(int64_t)regs.regs[REG_NR];
  st->in_syscall = 1; /* entry 语义，让随后的 exit-stop 能被 classify_stop 认出 */
  if (nr == NR_OPENAT || nr == NR_OPENAT2 || nr == NR_CONNECT || nr == NR_EXECVE ||
      nr == NR_EXECVEAT || nr == NR_OPEN) {
    if (!decide(tid, nr, &regs)) {
      if (apply_deny(tid) != 0) {
        warnf("fail-open: tid=%ld 写寄存器失败（%s），本次调用未拒绝", (long)tid, strerror(errno));
        resume_tid(tid, 0);
        return;
      }
      st->pending_deny = 1;
      resume_tid_syscall(tid, 0);
      return;
    }
  }
  resume_tid(tid, 0);
}

static void handle_event_stop(pid_t tid, int event) {
  if (event == PTRACE_EVENT_FORK || event == PTRACE_EVENT_VFORK || event == PTRACE_EVENT_CLONE) {
    unsigned long msg = 0;
    if (raw_ptrace(PTRACE_GETEVENTMSG, tid, NULL, &msg) == 0 && msg != 0) {
      pid_t child = (pid_t)msg;
      if (tid_get(child) == NULL) tid_add(child);
      ensure_options(child);
      if (!g_quiet) {
        fprintf(stderr, "[ptrace] follow pid=%ld (event=%d parent=%ld)\n", (long)child, event, (long)tid);
      }
    }
  } else if (event == PTRACE_EVENT_EXEC) {
    /* exec 成功后 tid 可能变成线程组 leader：状态跟着走，exit-stop 一定还会来，in_syscall 保持 1。 */
    tid_state *st = tid_get(tid);
    if (st == NULL) st = tid_add(tid);
    if (st != NULL) {
      st->in_syscall = 1;
      ensure_options(tid);
    }
    if (tid == g_main_pid) {
      g_started = 1; /* 目标已经就位：从这里开始真正执行 allowlist */
      if (!g_quiet) fprintf(stderr, "[ptrace] enforcement on (target exec'd pid=%ld)\n", (long)tid);
    }
    if (g_verbose) fprintf(stderr, "[ptrace] exec-complete pid=%ld\n", (long)tid);
  }
  resume_tid(tid, 0);
}

/* ---------------------------------------------------------------- selftest */

/**
 * 自检子进程：只做一次**写意图** open。写意图要求命中 WRITE 白名单，而 selftest 把 WRITE 设成
 * 一个不存在的目录 ⇒ 期望被拒（errno=EACCES=13，作为退出码带回去）。
 * 用「写」而不是「读」是为了不受动态加载器 openat 的干扰（加载器只读），这样自检本身在
 * 任何 libc 上都稳。
 */
static int selftest_child(const char *path) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
  if (fd >= 0) { close(fd); unlink(path); return 0; }
  return (errno > 0 && errno < 126) ? errno : 1;
}

static int run_supervisor(char **cmd_argv);

static int run_selftest(void) {
  char *child_argv[4];
  child_argv[0] = (char *)g_self_path;
  child_argv[1] = (char *)"--selftest-child";
  child_argv[2] = (char *)g_selftest_path;
  child_argv[3] = NULL;
  /* 先做对照：不经 supervisor 时这个路径必须写得进去。否则「拒绝」可能只是路径本身不可写，
   * 自检会假阳性 —— 这种环境问题必须报出来让 start.js 安静跳过。 */
  int probe = open(g_selftest_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
  if (probe < 0) {
    int err = errno;
    fprintf(stdout,
            "{\"selftest\":false,\"trace\":false,\"reason\":\"selftest-path-not-writable\","
            "\"errno\":%d,\"path\":\"%s\",\"version\":\"%s\"}\n",
            err, g_selftest_path, VERSION);
    return 1;
  }
  close(probe);
  unlink(g_selftest_path);
  /* 自测：WRITE 白名单设成一个必然不存在的目录 → 子进程那次写 open 必须拿到 EACCES(13)。
   * 如果本环境根本 attach 不上 / 寄存器改不动（缺权限、内核不支持、模拟层不生效），子进程会
   * 成功创建文件并返回 0 → selftest 失败，调用方（start.js）据此安静降级 [deep] ptrace=skip。 */
  list_reset(&g_read);
  list_reset(&g_write);
  list_reset(&g_exec);
  g_conn_count = 0;
  g_conn_configured = 0;
  list_add(&g_write, "/__dshago_selftest_deny_all__", 30);
  g_enforce = 1;
  int code = run_supervisor(child_argv);
  int ok = (code == EACCES);
  fprintf(stdout,
          "{\"selftest\":%s,\"trace\":%s,\"get_syscall_info\":%s,\"exit\":%d,\"expected_exit\":%d,"
          "\"decisions\":%ld,\"denies\":%ld,\"failopens\":%ld,\"stops\":%ld,\"seccomp_events\":%ld,"
          "\"fastpath\":%s,\"arch\":\"%s\",\"version\":\"%s\"}\n",
          ok ? "true" : "false", ok ? "true" : "false",
          g_get_syscall_info == 1 ? "true" : "false",
          code, EACCES, g_decisions, g_denies, g_failopens, g_stops, g_seccomp_events,
          g_fastpath ? "true" : "false",
#if defined(__aarch64__)
          "aarch64",
#else
          "other",
#endif
          VERSION);
  return ok ? 0 : 1;
}

/* ---------------------------------------------------------------- 用法/入口 */

static void usage(FILE *out) {
  fputs(
      "ptrace-supervisor " VERSION " — 路径级 syscall supervisor（deep 档）\n"
      "\n"
      "用法: ptrace-supervisor [选项] -- CMD [ARG...]\n"
      "\n"
      "选项:\n"
      "  --read PREFIX        追加读白名单（可重复；与 env DSHAGO_PTRACE_READ 叠加）\n"
      "  --write PREFIX       追加写白名单\n"
      "  --connect SPEC       追加 connect 白名单（host:port / host / :port / /unix/path）\n"
      "  --connect-mode MODE  connect 模式：audit（只审计，默认）| enforce（必须命中白名单）\n"
      "  --exec PREFIX        追加 exec 白名单\n"
      "  --fastpath 0|1       seccomp RET_TRACE 快路径（默认 1 = 自动探测；0 = 强制 PTRACE_SYSCALL）\n"
      "  --audit PATH         JSONL 审计文件（默认 env DSHAGO_PTRACE_AUDIT，未设则无文件审计）\n"
      "  --mode MODE          enforce（默认）| audit（只审计不拒绝）\n"
      "  --audit-allow 0|1    是否记 allow 行（默认 1；0 = 只记 deny/fail-open）\n"
      "  --quiet              不打 stderr 决策行\n"
      "  --verbose            打 follow/exec 等调试行\n"
      "  --selftest [PATH]    自检：能否 attach + 拒绝是否真的落到 EACCES；输出一行 JSON\n"
      "  --print-config       打印编译期 syscall 号与当前配置\n"
      "  --version            版本\n"
      "  -h, --help           本帮助\n"
      "\n"
      "env: DSHAGO_PTRACE_READ/WRITE/EXEC 用 ':' 分隔；条目默认为**前缀**（目录），以 '=' 开头的\n"
      "     条目为**精确匹配**（如 '=/etc/hosts'）。DSHAGO_PTRACE_CONNECT 用 ','/';'/空白分隔\n"
      "     （host:port 里自带 ':'），值恰为 audit|enforce 时表示模式；也可用\n"
      "     DSHAGO_PTRACE_CONNECT_MODE 与 DSHAGO_PTRACE_CONNECT_ALLOW 分开给。\n"
      "     DSHAGO_PTRACE_FASTPATH=0 强制回退 PTRACE_SYSCALL；DSHAGO_PTRACE_MODE=audit 只审计。\n"
      "     语义：配了哪一类才管哪一类；WRITE 未配时写意图一律拒；解析失败一律 fail-open。\n",
      out);
}

static void print_config(void) {
  printf("{\"version\":\"%s\",\"arch\":\"%s\",\"syscalls\":{\"openat\":%d,\"openat2\":%d,\"connect\":%d,"
         "\"execve\":%d,\"execveat\":%d},\"mode\":\"%s\",\"audit\":%s,\"quiet\":%s,"
         "\"fastpath\":{\"requested\":%s,\"probe\":%s},\"connect_mode\":\"%s\","
         "\"allowlists\":{\"read\":%d,\"write\":%d,\"exec\":%d,\"connect\":%d},"
         "\"allowlist_configured\":{\"read\":%s,\"write\":%s,\"exec\":%s,\"connect\":%s},"
         "\"entries\":{",
         VERSION,
#if defined(__aarch64__)
         "aarch64",
#else
         "other",
#endif
         NR_OPENAT, NR_OPENAT2, NR_CONNECT, NR_EXECVE, NR_EXECVEAT,
         g_enforce ? "enforce" : "audit", g_audit_path ? g_audit_path : "null",
         g_quiet ? "true" : "false", g_want_fastpath ? "true" : "false",
         g_probe_ok ? "true" : "false",
         connect_mode() == 0 ? "audit" : (connect_mode() == 1 ? "enforce" : "off"),
         (int)g_read.count, (int)g_write.count, (int)g_exec.count,
         (int)g_conn_count, g_read.configured ? "true" : "false",
         g_write.configured ? "true" : "false", g_exec.configured ? "true" : "false",
         g_conn_configured ? "true" : "false");
  /* 条目清单也打出来：白名单写错（多一条 "/"、少了别名）是线上最容易踩的坑。 */
  const struct { const char *name; const prefix_list *list; } groups[] = {
    { "read", &g_read }, { "write", &g_write }, { "exec", &g_exec },
  };
  for (size_t gi = 0; gi < sizeof(groups) / sizeof(groups[0]); gi++) {
    printf("%s\"%s\":[", gi == 0 ? "" : ",", groups[gi].name);
    for (size_t i = 0; i < groups[gi].list->count; i++) {
      if (i != 0) printf(",");
      json_escape(stdout, groups[gi].list->items[i]);
    }
    printf("]");
  }
  printf(",\"connect\":[");
  for (size_t i = 0; i < g_conn_count; i++) {
    if (i != 0) printf(",");
    char buf[200];
    if (g_conn[i].is_path) snprintf(buf, sizeof(buf), "unix:%.150s", g_conn[i].host);
    else if (g_conn[i].port >= 0) snprintf(buf, sizeof(buf), "%.150s:%d", g_conn[i].any_host ? "*" : g_conn[i].host, g_conn[i].port);
    else snprintf(buf, sizeof(buf), "%.150s", g_conn[i].host);
    json_escape(stdout, buf);
  }
  printf("]}}\n");
}

static void parse_connect_env(const char *env) {
  const char *p = env;
  while (*p) {
    while (*p && strchr(",; \t", *p)) p++;
    const char *start = p;
    while (*p && !strchr(",; \t", *p)) p++;
    if (p > start) {
      char item[256];
      size_t n = (size_t)(p - start);
      if (n >= sizeof(item)) n = sizeof(item) - 1;
      memcpy(item, start, n);
      item[n] = '\0';
      conn_add(item);
      g_conn_configured = 1;
    }
  }
}

int main(int argc, char **argv) {
  g_self_path = argv[0];
  const char *env;

  /* 自检子进程：只做一次 open，退出码 = errno（13 = 被 supervisor 拒绝）。 */
  if (argc >= 3 && strcmp(argv[1], "--selftest-child") == 0) return selftest_child(argv[2]);

  int i = 1;
  for (; i < argc; i++) {
    const char *a = argv[i];
    if (strcmp(a, "--") == 0) { i++; break; }
    if (strcmp(a, "-h") == 0 || strcmp(a, "--help") == 0) { usage(stdout); return 0; }
    if (strcmp(a, "--version") == 0) {
      printf("ptrace-supervisor %s (seccomp RET_TRACE 快路径 + PTRACE_SYSCALL 回退；fail-open；aarch64 号已核准)\n", VERSION);
      return 0;
    }
    if (strcmp(a, "--print-config") == 0) { print_config(); return 0; }
    /* --read/--write/--exec 与 env 同语义：'：' 或 ';' 分隔多个前缀（可重复给）。 */
    if (strcmp(a, "--read") == 0 && i + 1 < argc) { list_parse_env(&g_read, argv[i + 1], ":;"); i++; continue; }
    if (strcmp(a, "--write") == 0 && i + 1 < argc) { list_parse_env(&g_write, argv[i + 1], ":;"); i++; continue; }
    if (strcmp(a, "--exec") == 0 && i + 1 < argc) { list_parse_env(&g_exec, argv[i + 1], ":;"); i++; continue; }
    if (strcmp(a, "--connect") == 0 && i + 1 < argc) { conn_add(argv[i + 1]); g_conn_configured = 1; i++; continue; }
    if (strcmp(a, "--connect-audit") == 0) { g_conn_mode = 0; continue; }
    if (strcmp(a, "--connect-mode") == 0 && i + 1 < argc) {
      g_conn_mode = strcmp(argv[i + 1], "audit") == 0 ? 0 : 1;
      i++;
      continue;
    }
    if (strcmp(a, "--fastpath") == 0 && i + 1 < argc) {
      const char *v = argv[i + 1];
      g_want_fastpath = (strcmp(v, "0") != 0 && strcmp(v, "off") != 0 && strcmp(v, "no") != 0);
      i++;
      continue;
    }
    if (strcmp(a, "--audit") == 0 && i + 1 < argc) { g_audit_path = argv[i + 1]; i++; continue; }
    if (strcmp(a, "--mode") == 0 && i + 1 < argc) { g_enforce = strcmp(argv[i + 1], "audit") != 0; i++; continue; }
    if (strcmp(a, "--audit-allow") == 0 && i + 1 < argc) { g_audit_allow = atoi(argv[i + 1]) != 0; i++; continue; }
    if (strcmp(a, "--quiet") == 0) { g_quiet = 1; continue; }
    if (strcmp(a, "--verbose") == 0) { g_verbose = 1; continue; }
    if (strcmp(a, "--selftest") == 0) {
      g_selftest = 1;
      if (i + 1 < argc && argv[i + 1][0] != '-') { g_selftest_path = argv[i + 1]; i++; }
      continue;
    }
    warnf("未知选项: %s（--help 看用法）", a);
    return 2;
  }

  for (size_t k = 0; k < MAX_TIDS; k++) { g_tids[k].tid = -1; g_mem[k].fd = -1; }

  if ((env = getenv("DSHAGO_PTRACE_READ")) != NULL) list_parse_env(&g_read, env, ":;");
  if ((env = getenv("DSHAGO_PTRACE_WRITE")) != NULL) list_parse_env(&g_write, env, ":;");
  if ((env = getenv("DSHAGO_PTRACE_EXEC")) != NULL) list_parse_env(&g_exec, env, ":;");
  if ((env = getenv("DSHAGO_PTRACE_CONNECT")) != NULL) {
    /* 值恰为 "audit"/"enforce" ⇒ 设连接模式；否则当成白名单（隐含 enforce，兼容旧用法）。 */
    const char *v = env;
    while (*v == ' ' || *v == '\t') v++;
    if (strcmp(v, "audit") == 0) g_conn_mode = 0;
    else if (strcmp(v, "enforce") == 0) g_conn_mode = 1;
    else parse_connect_env(env);
  }
  /* 单独给模式/白名单：DSHAGO_PTRACE_CONNECT=audit|enforce + DSHAGO_PTRACE_CONNECT_ALLOW=host:port,… */
  if ((env = getenv("DSHAGO_PTRACE_CONNECT_MODE")) != NULL) {
    const char *v = env;
    while (*v == ' ' || *v == '\t') v++;
    if (strcmp(v, "audit") == 0) g_conn_mode = 0;
    else if (strcmp(v, "enforce") == 0) g_conn_mode = 1;
  }
  if ((env = getenv("DSHAGO_PTRACE_CONNECT_ALLOW")) != NULL) parse_connect_env(env);
  if ((env = getenv("DSHAGO_PTRACE_MODE")) != NULL && strcmp(env, "audit") == 0) g_enforce = 0;
  if ((env = getenv("DSHAGO_PTRACE_FASTPATH")) != NULL) {
    const char *v = env;
    while (*v == ' ' || *v == '\t') v++;
    if (strcmp(v, "0") == 0 || strcmp(v, "off") == 0 || strcmp(v, "no") == 0) g_want_fastpath = 0;
  }
  if (g_audit_path == NULL && (env = getenv("DSHAGO_PTRACE_AUDIT")) != NULL) g_audit_path = env;
  if ((env = getenv("DSHAGO_PTRACE_AUDIT_ALLOW")) != NULL) g_audit_allow = atoi(env) != 0;
  if ((env = getenv("DSHAGO_PTRACE_QUIET")) != NULL && atoi(env) != 0) g_quiet = 1;
  if (g_audit_path != NULL) {
    g_audit = fopen(g_audit_path, "a");
    if (g_audit == NULL) warnf("审计文件打不开（%s）：%s（继续，不阻塞）", g_audit_path, strerror(errno));
    else setvbuf(g_audit, NULL, _IOFBF, 1 << 16);
  }

  if (g_selftest) return run_selftest();

  if (i >= argc) {
    warnf("缺少要运行的目标命令（用 `-- CMD [ARG...]`）");
    usage(stderr);
    return 2;
  }
  return run_supervisor(&argv[i]);
}

/** 一次 attempt 的状态复位（快路径启动失败后重 fork 回退时用）。 */
static void reset_attempt_state(void) {
  for (size_t k = 0; k < MAX_TIDS; k++) {
    g_tids[k].used = 0;
    g_tids[k].tid = -1;
    if (g_mem[k].fd >= 0) close(g_mem[k].fd);
    g_mem[k].fd = -1;
  }
  g_mem_count = 0;
  g_main_pid = -1;
  g_main_exit = -1;
  g_main_done = 0;
  g_started = 0;
  g_fastpath = 0;
  g_stops = 0;
  g_seccomp_events = 0;
}

/**
 * fork + TRACEME + 主等待循环。cmd_argv 以 NULL 结尾。
 * want_fast=1：子进程在 exec 之前装 seccomp RET_TRACE filter（装不上就写 '0' 并自动回退）。
 * 子进程先写「filter 安装结果」再 SIGSTOP，父进程在初始 stop 上读它 → 决定用 CONT 还是 SYSCALL。
 */
static int run_supervised_once(char **cmd_argv, int want_fast) {
  reset_attempt_state();
  int status_fd[2] = { -1, -1 };
  if (pipe(status_fd) != 0) {
    warnf("pipe 失败：%s", strerror(errno));
    return 126;
  }
  pid_t pid = fork();
  if (pid < 0) {
    close(status_fd[0]);
    close(status_fd[1]);
    warnf("fork 失败：%s", strerror(errno));
    return 126;
  }
  if (pid == 0) {
    close(status_fd[0]);
    if (raw_ptrace(PTRACE_TRACEME, 0, NULL, NULL) != 0) {
      fprintf(stderr, "[ptrace] 子进程 PTRACE_TRACEME 失败：%s（无 tracer 权限？）\n", strerror(errno));
      _exit(125);
    }
    /* seccomp filter 必须在 exec 之前装（filter 跨 exec 保留，子孙继承）；失败不算错，回退即可。 */
    int installed = want_fast ? install_seccomp_trace_filter() : 0;
    char st = installed ? '1' : '0';
    ssize_t wr = write(status_fd[1], &st, 1);
    (void)wr;
    close(status_fd[1]);
    raise(SIGSTOP); /* 等父进程把 SETOPTIONS 设好，避免丢掉 execve 的 stop */
    setenv("DSHAGO_PTRACE_SUPERVISED", "1", 1);
    execvp(cmd_argv[0], cmd_argv);
    fprintf(stderr, "[ptrace] exec %s 失败：%s\n", cmd_argv[0], strerror(errno));
    _exit(errno == ENOENT ? 127 : 126);
  }

  close(status_fd[1]);
  g_main_pid = pid;
  /* 把 TERM/INT/HUP/QUIT 转发给被跟进程：start.js 关服务时杀的是 supervisor 本身，
   * 直接退出虽然也有 PTRACE_O_EXITKILL 兜底（tracee 会被 SIGKILL），但那是硬杀，
   * 转发一下让 node 走自己的优雅退出。 */
  install_signal_forwarders();
  int status = 0;
  if (waitpid(pid, &status, 0) < 0) {
    warnf("等待子进程 SIGSTOP 失败：%s", strerror(errno));
    close(status_fd[0]);
    kill(pid, SIGKILL);
    waitpid(pid, NULL, 0);
    return 126;
  }
  if (!WIFSTOPPED(status)) {
    close(status_fd[0]);
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    return WIFSIGNALED(status) ? 128 + WTERMSIG(status) : 126;
  }
  char st = '0';
  if (read(status_fd[0], &st, 1) != 1) st = '0';
  close(status_fd[0]);
  g_fastpath = (want_fast && st == '1');
  if (!g_quiet) {
    if (g_fastpath) fprintf(stderr, "[ptrace] fastpath=seccomp (RET_TRACE：只对这 5 个 syscall 停一次)\n");
    else if (want_fast) fprintf(stderr, "[ptrace] fastpath=off (filter 安装失败 → 回退 PTRACE_SYSCALL)\n");
    else fprintf(stderr, "[ptrace] fastpath=off (环境不支持 RET_TRACE → 回退 PTRACE_SYSCALL)\n");
  }
  tid_state *main_state = tid_add(pid);
  if (set_options(pid, g_fastpath) != 0) {
    warnf("PTRACE_SETOPTIONS 失败：%s（无 tracer 权限：容器缺 CAP_SYS_PTRACE 且非父子关系？）",
          strerror(errno));
    kill(pid, SIGKILL);
    waitpid(pid, NULL, 0);
    if (g_fastpath) g_setup_fallback = 1; /* filter 已装：只能重 fork 才能安全回退 */
    return 126;
  }
  if (main_state != NULL) main_state->options_set = 1;
  resume_tid(pid, 0);

  int live = 1;
  while (live) {
    pid_t tid = waitpid(-1, &status, __WALL);
    if (tid < 0) {
      if (errno == EINTR) continue;
      if (errno == ECHILD) break;
      warnf("waitpid 失败：%s", strerror(errno));
      break;
    }
    if (WIFEXITED(status) || WIFSIGNALED(status)) {
      tid_remove(tid);
      if (tid == g_main_pid) {
        g_main_exit = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
        g_main_done = 1;
        live = 0;
      }
      continue;
    }
    if (!WIFSTOPPED(status)) continue;
    g_stops++;
    int sig = WSTOPSIG(status);
    int event = status >> 16;
    if (event == PTRACE_EVENT_SECCOMP) {
      g_seccomp_events++;
      handle_seccomp_stop(tid);
      continue;
    }
    if (event != 0 && sig == SIGTRAP) { handle_event_stop(tid, event); continue; }
    {
      int is_entry = 0;
      a64_regs regs;
      int have_regs = 0;
      if (classify_stop(tid, sig, event, &is_entry, &regs, &have_regs)) {
        handle_syscall_stop(tid, is_entry, have_regs ? &regs : NULL);
        continue;
      }
      if (sig == SIGTRAP) { resume_tid(tid, SIGTRAP); continue; }
    }
    if (tid_get(tid) == NULL) {
      tid_add(tid);
      if (!g_quiet) fprintf(stderr, "[ptrace] new-tracee pid=%ld\n", (long)tid);
    }
    ensure_options(tid);
    if (sig == SIGSTOP || sig == SIGTSTP || sig == SIGTTIN || sig == SIGTTOU) resume_tid(tid, 0);
    else resume_tid(tid, sig);
  }

  if (g_audit != NULL) fflush(g_audit);
  if (!g_quiet) {
    fprintf(stderr,
            "[ptrace] done exit=%d decisions=%ld denies=%ld failopens=%ld stops=%ld "
            "seccomp_events=%ld fastpath=%s syscall_info=%s\n",
            g_main_exit < 0 ? 1 : g_main_exit, g_decisions, g_denies, g_failopens, g_stops,
            g_seccomp_events, g_fastpath ? "seccomp" : "syscall",
            g_get_syscall_info == 1 ? "yes" : "no");
  }
  return (g_main_done && g_main_exit >= 0) ? g_main_exit : 1;
}

/**
 * 快路径入口：先探测（默认；DSHAGO_PTRACE_FASTPATH=0 可跳过），再启动。
 * 探测/安装失败一律安静回退 PTRACE_SYSCALL 全停路径（行为与 1.0 版一致）。
 */
static int run_supervisor(char **cmd_argv) {
  int want_fast = 0;
  if (g_want_fastpath) {
    if (!g_fastpath_probed) g_probe_ok = probe_seccomp_fastpath();
    want_fast = g_probe_ok;
  }
  if (!g_quiet) {
    warnf("start mode=%s fastpath=%s read=%zu write=%zu exec=%zu connect=%s(%zu) audit=%s",
          g_enforce ? "enforce" : "audit",
          want_fast ? "seccomp"
                    : (g_want_fastpath ? "syscall(不可用，回退)" : "syscall(强制，DSHAGO_PTRACE_FASTPATH=0)"),
          g_read.count, g_write.count, g_exec.count,
          connect_mode() == 0 ? "audit" : (connect_mode() == 1 ? "enforce" : "off"),
          g_conn_count, g_audit_path ? g_audit_path : "(stderr only)");
  }
  int code = run_supervised_once(cmd_argv, want_fast);
  if (g_setup_fallback) {
    g_setup_fallback = 0;
    g_want_fastpath = 0;
    if (!g_quiet) warnf("fastpath 启动失败 → 重 fork 回退 PTRACE_SYSCALL 全停路径");
    code = run_supervised_once(cmd_argv, 0);
  }
  if (g_audit != NULL) {
    fflush(g_audit);
    fclose(g_audit);
    g_audit = NULL;
  }
  return code;
}
