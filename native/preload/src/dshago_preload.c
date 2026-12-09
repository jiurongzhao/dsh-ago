/*
 * dshago_preload.c — 刀 C3：LD_PRELOAD 深控（路径/host/exec 白名单）+ 子进程 seccomp denylist
 *
 * 目标：在不改 vendor/app/start.js/hook 的前提下，用 LD_PRELOAD 给「受约束的进程树」
 * 加一层用户态策略，并在构造函数里对整棵进程树（fork + execve 继承）装上内核级
 * syscall denylist。
 *
 * ── 策略全部来自环境变量（构造函数里解析一次，子进程靠 env 继承）─────────────
 *   DSHAGO_READ_ALLOW    路径白名单（':' 分隔前缀）。设置后，未命中的「读」打开 → EACCES
 *   DSHAGO_READ_DENY     读黑名单（优先级高于白名单）
 *   DSHAGO_WRITE_ALLOW   写白名单（O_WRONLY/O_RDWR/O_CREAT/O_TRUNC/O_APPEND/O_TMPFILE）
 *   DSHAGO_WRITE_DENY    写黑名单
 *   DSHAGO_CONNECT_ALLOW 目的地址白名单，**逗号**分隔（"host:port" 自身含冒号）：
 *                        "host:port" / "host:*" / "*:port" / "*:*" / "unix:/path" / "unix:*"
 *                        （host 用数值地址，不做 DNS）
 *   DSHAGO_CONNECT_DENY  目的地址黑名单（逗号分隔，优先级最高）
 *   DSHAGO_EXEC_ALLOW    execve 路径白名单；DSHAGO_EXEC_DENY execve 路径黑名单
 *   DSHAGO_AUDIT_FILE    审计文件（append）。不设则只写 stderr
 *   DSHAGO_AUDIT_ALLOW   1 → 连「放行」也写审计（默认只记拒绝）
 *   DSHAGO_STATS         1 → 进程退出时打印计数器（destructor）
 *   DSHAGO_TAG           审计行标签，便于区分进程树
 *   DSHAGO_RESOLVE       canonical(默认，realpath 解析符号链接) | lexical(只做词法归一)
 *   DSHAGO_SECCOMP       逗号分隔 syscall 名；"none" 关闭；不设 = DP_DEFAULT_SECCOMP
 *   DSHAGO_SECCOMP_KILL  1 → 命中返回 SECCOMP_RET_KILL_PROCESS 而不是 EACCES
 *   DSHAGO_SECCOMP_TSYNC 0 → 不尝试 seccomp(2)+TSYNC（默认先试 TSYNC，ENOSYS/EINVAL 回退 prctl）
 *   DSHAGO_SECCOMP_FORCE 1 → 即使已继承到 filter 也再装一层（默认跳过，避免每层 exec 叠加）
 *   DSHAGO_VERBOSE       1 → 构造函数打印 seccomp 装载结果
 *
 * ── 覆盖范围（如实）───────────────────────────────────────────────────────
 *   命中：调用 libc 的 open/open64/openat/openat64/creat/connect/execve，
 *         且该调用经 PLT 解析到本 so 的进程（动态链接的 bash/coreutils/node…）。
 *   不命中：静态链接程序（LD_PRELOAD 根本不加载）、裸 svc/syscall 直发、
 *         glibc 内部调用（如 fopen→__open64，不经过 PLT）、openat2、
 *         stat/unlink/rename/mkdir/chdir 等其它路径类 syscall。
 *   seccomp denylist 是内核级的：对静态程序、裸 syscall 一样生效，但只能按 syscall 号，
 *   不能按路径（见 docs/SECCOMP-SHIM.md §2）。
 *
 * 构建：native/preload/build-host-glibc.sh（容器 aarch64 glibc）
 *       native/preload/build-android-arm64.sh（NDK r27c，bionic）
 */

#define _GNU_SOURCE

#include <dlfcn.h>

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/un.h>

#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <sys/prctl.h>

#ifndef O_TMPFILE
#define O_TMPFILE 020000000
#endif
#ifndef PR_SET_NO_NEW_PRIVS
#define PR_SET_NO_NEW_PRIVS 38
#endif
#ifndef PR_GET_SECCOMP
#define PR_GET_SECCOMP 21
#endif
#ifndef PR_SET_SECCOMP
#define PR_SET_SECCOMP 22
#endif
#ifndef SECCOMP_MODE_FILTER
#define SECCOMP_MODE_FILTER 2
#endif
#ifndef SECCOMP_FILTER_FLAG_TSYNC
#define SECCOMP_FILTER_FLAG_TSYNC 1
#endif
#ifndef SECCOMP_RET_KILL_PROCESS
#define SECCOMP_RET_KILL_PROCESS 0x80000000U
#endif
#ifndef SECCOMP_RET_ERRNO
#define SECCOMP_RET_ERRNO 0x00050000U
#endif
#ifndef SECCOMP_RET_ALLOW
#define SECCOMP_RET_ALLOW 0x7fff0000U
#endif
#ifndef SECCOMP_RET_DATA
#define SECCOMP_RET_DATA 0x0000ffffU
#endif

#if defined(__aarch64__)
#define DP_AUDIT_ARCH AUDIT_ARCH_AARCH64
#elif defined(__x86_64__)
#define DP_AUDIT_ARCH AUDIT_ARCH_X86_64
#elif defined(__arm__)
#define DP_AUDIT_ARCH AUDIT_ARCH_ARM
#else
#warning "dshago_preload: 未知架构，seccomp arch 检查将退化为 AUDIT_ARCH_AARCH64"
#define DP_AUDIT_ARCH AUDIT_ARCH_AARCH64
#endif

#define DP_MAX_RULES 64
#define DP_LINE 1024

/* ────────────────────────────────────────────────────────── 裸 syscall 层
 *
 * 容器里 LD_PRELOAD 已经挂了 libcortex-hook.so（会伪造 prctl 等），所以：
 *   * 策略自用的 openat/write/readlink 一律走裸 syscall，避免被自己的策略或 hook 影响；
 *   * seccomp 装载走裸 svc（aarch64），不依赖 libc 的 prctl/syscall 包装。
 */
static inline long dp_syscall6(long nr, long a0, long a1, long a2, long a3, long a4, long a5) {
#if defined(__aarch64__)
  register long x8 __asm__("x8") = nr;
  register long x0 __asm__("x0") = a0;
  register long x1 __asm__("x1") = a1;
  register long x2 __asm__("x2") = a2;
  register long x3 __asm__("x3") = a3;
  register long x4 __asm__("x4") = a4;
  register long x5 __asm__("x5") = a5;
  __asm__ volatile("svc #0"
                   : "+r"(x0)
                   : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5)
                   : "memory");
  return x0;
#elif defined(__x86_64__)
  long ret;
  register long r10 __asm__("r10") = a3;
  register long r8 __asm__("r8") = a4;
  register long r9 __asm__("r9") = a5;
  __asm__ volatile("syscall"
                   : "=a"(ret)
                   : "a"(nr), "D"(a0), "S"(a1), "d"(a2), "r"(r10), "r"(r8), "r"(r9)
                   : "rcx", "r11", "memory");
  return ret;
#else
  return syscall(nr, a0, a1, a2, a3, a4, a5);
#endif
}

static long dp_raw_openat(int dfd, const char *path, int flags, int mode) {
  return dp_syscall6(__NR_openat, dfd, (long)path, flags, mode, 0, 0);
}
static long dp_raw_write(int fd, const void *buf, size_t n) {
  return dp_syscall6(__NR_write, fd, (long)buf, (long)n, 0, 0, 0);
}
static long dp_raw_read(int fd, void *buf, size_t n) {
  return dp_syscall6(__NR_read, fd, (long)buf, (long)n, 0, 0, 0);
}
static long dp_raw_close(int fd) { return dp_syscall6(__NR_close, fd, 0, 0, 0, 0, 0); }
static long dp_raw_readlink(const char *path, char *buf, size_t n) {
  return dp_syscall6(__NR_readlinkat, AT_FDCWD, (long)path, (long)buf, (long)n, 0, 0);
}
static long dp_raw_getpid(void) { return dp_syscall6(__NR_getpid, 0, 0, 0, 0, 0, 0); }

/* ────────────────────────────────────────────────────────── 全局状态 */

typedef struct {
  char *item[DP_MAX_RULES];
  int n;
  int present; /* env 变量是否存在（存在即启用该维度策略） */
} dplist;

typedef struct {
  dplist read_allow, read_deny, write_allow, write_deny;
  dplist connect_allow, connect_deny, exec_allow, exec_deny;

  int audit_fd;
  int audit_allow;
  int stats;
  int verbose;
  int resolve_canonical;
  const char *tag;

  unsigned long n_open_checked, n_open_denied, n_write_denied;
  unsigned long n_connect_checked, n_connect_denied;
  unsigned long n_exec_checked, n_exec_denied;

  int seccomp_result;   /* 0=未尝试 1=seccomp(2) 2=prctl 3=已继承跳过 -1=失败 -2=策略关闭 */
  long seccomp_raw_errno; /* 失败时内核原始返回（负 errno） */
  int seccomp_rules;
  char seccomp_list[512];
  int initialized;
} dp_state;

static dp_state g;

static void dp_canonicalize_parent(char *path);
static void dp_canon_rule(const char *in, char *out, size_t outsz);
static int dp_real_open(const char *path, int flags, int mode);

/* ────────────────────────────────────────────────────────── 环境解析 */

static void dplist_init_sep(dplist *l, const char *name, char sep_ch, int canon) {
  const char *v = getenv(name);
  l->n = 0;
  l->present = (v != NULL);
  if (!v || !*v) return;
  char *dup = strdup(v);
  if (!dup) return;
  char *p = dup;
  while (p && *p && l->n < DP_MAX_RULES) {
    char *sep = strchr(p, sep_ch);
    if (sep) *sep = '\0';
    while (*p == ' ' || *p == '\t') p++;
    if (*p) {
      if (canon && g.resolve_canonical) {
        char real[PATH_MAX];
        dp_canon_rule(p, real, sizeof real);
        l->item[l->n++] = strdup(real);
      } else {
        l->item[l->n++] = strdup(p);
      }
    }
    p = sep ? sep + 1 : NULL;
  }
  free(dup);
}

/* 路径类白/黑名单用 ':' 分隔（与 PATH 一致） */
static void dplist_init(dplist *l, const char *name) { dplist_init_sep(l, name, ':', 1); }

static int dp_env_flag(const char *name, int dflt) {
  const char *v = getenv(name);
  if (!v || !*v) return dflt;
  return (v[0] == '1' || v[0] == 'y' || v[0] == 'Y' || v[0] == 't' || v[0] == 'T');
}

/*
 * 规则侧同样做 canonical（realpath）解析 —— 否则在「路径别名」环境里会错杀：
 * 本容器 /data/user/0/org.cortex.terminal/files/cortex/home 与 /home 是同一目录，
 * 进程看到的路径经 realpath 后可能变成另一种写法。两边都 canonical 才能一致比较。
 * 末尾 '*' 是纯前缀规则，只 canonical 前缀部分。
 */
static void dp_canon_rule(const char *in, char *out, size_t outsz) {
  char tmp[PATH_MAX];
  int star = 0;
  snprintf(tmp, sizeof tmp, "%s", in);
  size_t n = strlen(tmp);
  if (n && tmp[n - 1] == '*') { star = 1; tmp[n - 1] = '\0'; }
  char real[PATH_MAX];
  if (tmp[0] && realpath(tmp, real)) {
    snprintf(out, outsz, "%s%s", real, star ? "*" : "");
    return;
  }
  dp_canonicalize_parent(tmp);
  snprintf(out, outsz, "%s%s", tmp, star ? "*" : "");
}

/* 去掉尾部 '/'，并去掉 IPv6 规则的方括号 */
static void rule_normalize(const char *in, char *out, size_t outsz) {
  size_t n;
  if (in[0] == '[') {
    const char *end = strchr(in, ']');
    if (end) {
      snprintf(out, outsz, "%.*s%s", (int)(end - in - 1), in + 1, end + 1);
      n = strlen(out);
      while (n > 1 && out[n - 1] == '/') out[--n] = '\0';
      return;
    }
  }
  snprintf(out, outsz, "%s", in);
  n = strlen(out);
  while (n > 1 && out[n - 1] == '/') out[--n] = '\0';
}

/* name 是否以 pat 为前缀（目录边界），pat 末尾 '*' = 纯前缀 */
static int dp_prefix(const char *pat, const char *name) {
  size_t lp = strlen(pat);
  if (lp == 0) return 0;
  if (pat[lp - 1] == '*') return strncmp(pat, name, lp - 1) == 0;
  if (strncmp(pat, name, lp) != 0) return 0;
  return name[lp] == '\0' || name[lp] == '/';
}

static int dplist_match(const dplist *l, const char *name) {
  char pat[PATH_MAX];
  for (int i = 0; i < l->n; i++) {
    rule_normalize(l->item[i], pat, sizeof pat);
    if (dp_prefix(pat, name)) return 1;
  }
  return 0;
}

/* 1 = 允许, 0 = 拒绝 */
static int dp_path_verdict(const dplist *allow, const dplist *deny, const char *path) {
  if (deny->n && dplist_match(deny, path)) return 0;
  if (allow->present) return dplist_match(allow, path) ? 1 : 0;
  return 1;
}

/* ────────────────────────────────────────────────────────── 路径解析
 *
 * 词法归一（绝对化 + 消 . / ..）后，默认再走 realpath：
 * 符号链接会被解析成真实目标，所以「白名单目录里的软链 → /etc/hostname」同样被拒。
 */
static void dp_lexical(const char *in, char *out, size_t outsz) {
  char tmp[PATH_MAX];
  size_t o = 0;
  snprintf(tmp, sizeof tmp, "%s", in[0] == '/' ? in : "/");
  if (in[0] != '/') snprintf(tmp, sizeof tmp, "/%s", in);
  out[0] = '\0';
  const char *p = tmp;
  while (*p) {
    while (*p == '/') p++;
    const char *start = p;
    while (*p && *p != '/') p++;
    size_t len = (size_t)(p - start);
    if (len == 0) break;
    if (len == 1 && start[0] == '.') continue;
    if (len == 2 && start[0] == '.' && start[1] == '.') {
      while (o > 0 && out[o - 1] != '/') o--;
      if (o > 0) o--; /* 去掉那个 '/' */
      out[o] = '\0';
      continue;
    }
    out[o++] = '/';
    if (o + len + 1 >= outsz) { o = outsz - 2; break; }
    memcpy(out + o, start, len);
    o += len;
    out[o] = '\0';
  }
  if (o == 0) { out[0] = '/'; out[1] = '\0'; }
}

static void dp_canonicalize_parent(char *path) {
  char *slash = strrchr(path, '/');
  if (!slash) return;
  char saved[PATH_MAX];
  if (strlen(slash + 1) >= sizeof saved) return;
  snprintf(saved, sizeof saved, "%s", slash + 1);
  *slash = '\0';
  char real[PATH_MAX];
  const char *dir = path[0] ? path : "/";
  if (realpath(dir, real)) {
    snprintf(path, PATH_MAX, "%s%s%s", real, (real[1] == '\0' ? "" : "/"), saved);
  } else {
    *slash = '/';
  }
}

/* 返回 0 成功 */
static int dp_resolve(int dfd, const char *path, int follow, char *out, size_t outsz) {
  char joined[PATH_MAX];
  if (path[0] == '/') {
    snprintf(joined, sizeof joined, "%s", path);
  } else {
    char base[PATH_MAX];
    base[0] = '\0';
    if (dfd == AT_FDCWD) {
      if (!getcwd(base, sizeof base)) base[0] = '\0';
    } else {
      char link[64];
      snprintf(link, sizeof link, "/proc/self/fd/%d", dfd);
      long n = dp_raw_readlink(link, base, sizeof base - 1);
      if (n > 0) base[n] = '\0';
      else base[0] = '\0';
    }
    if (!base[0]) snprintf(joined, sizeof joined, "/%s", path);
    else snprintf(joined, sizeof joined, "%s%s%s", base, (base[strlen(base) - 1] == '/' ? "" : "/"), path);
  }
  dp_lexical(joined, out, outsz);
  if (follow && g.resolve_canonical) {
    char real[PATH_MAX];
    if (realpath(out, real)) {
      snprintf(out, outsz, "%s", real);
    } else if (errno == ENOENT || errno == ENOTDIR) {
      dp_canonicalize_parent(out); /* 目标还不存在（O_CREAT）：解析父目录 */
    }
  }
  return 0;
}

/* ────────────────────────────────────────────────────────── 审计 */

static void dp_comm(char *buf, size_t n) {
  buf[0] = '\0';
  long fd = dp_raw_openat(AT_FDCWD, "/proc/self/comm", O_RDONLY, 0);
  if (fd < 0) return;
  long r = dp_raw_read((int)fd, buf, n - 1);
  dp_raw_close((int)fd);
  if (r <= 0) { buf[0] = '\0'; return; }
  buf[r] = '\0';
  char *nl = strchr(buf, '\n');
  if (nl) *nl = '\0';
}

static void dp_emit(const char *line) {
  size_t n = strlen(line);
  if (g.audit_fd >= 0) dp_raw_write(g.audit_fd, line, n);
  dp_raw_write(2, line, n);
}

static void dp_audit(const char *verdict, const char *kind, const char *fmt, ...) {
  char line[DP_LINE];
  int off = 0;
  char comm[64];
  dp_comm(comm, sizeof comm);
  off += snprintf(line + off, sizeof line - (size_t)off, "[deep-preload] %s %s ", verdict, kind);
  va_list ap;
  va_start(ap, fmt);
  off += vsnprintf(line + off, sizeof line - (size_t)off, fmt, ap);
  va_end(ap);
  snprintf(line + off, sizeof line - (size_t)off, " pid=%ld comm=%s tag=%s\n",
           dp_raw_getpid(), comm[0] ? comm : "?", g.tag ? g.tag : "-");
  dp_emit(line);
}

/* ────────────────────────────────────────────────────────── seccomp denylist */

#define DP_DEFAULT_SECCOMP                                                                  \
  "mount,umount2,ptrace,kexec_load,kexec_file_load,init_module,finit_module,delete_module,"  \
  "reboot,swapon,swapoff,pivot_root,setns,chroot,bpf,userfaultfd,perf_event_open,"          \
  "open_by_handle_at,mount_setattr,fsopen,fspick,fsconfig,fsmount,move_mount,"               \
  "process_vm_readv,process_vm_writev,acct,quotactl,settimeofday,clock_settime,adjtimex,"    \
  "clock_adjtime"

typedef struct {
  const char *name;
  long nr;
} dp_syscall_entry;

/* 只列策略可能用到的名字；用 #ifdef 保护，名字在某架构不存在时直接不参与编译 */
static const dp_syscall_entry dp_syscall_table[] = {
#ifdef __NR_mount
    {"mount", __NR_mount},
#endif
#ifdef __NR_umount2
    {"umount2", __NR_umount2},
#endif
#ifdef __NR_ptrace
    {"ptrace", __NR_ptrace},
#endif
#ifdef __NR_kexec_load
    {"kexec_load", __NR_kexec_load},
#endif
#ifdef __NR_kexec_file_load
    {"kexec_file_load", __NR_kexec_file_load},
#endif
#ifdef __NR_init_module
    {"init_module", __NR_init_module},
#endif
#ifdef __NR_finit_module
    {"finit_module", __NR_finit_module},
#endif
#ifdef __NR_delete_module
    {"delete_module", __NR_delete_module},
#endif
#ifdef __NR_reboot
    {"reboot", __NR_reboot},
#endif
#ifdef __NR_swapon
    {"swapon", __NR_swapon},
#endif
#ifdef __NR_swapoff
    {"swapoff", __NR_swapoff},
#endif
#ifdef __NR_pivot_root
    {"pivot_root", __NR_pivot_root},
#endif
#ifdef __NR_setns
    {"setns", __NR_setns},
#endif
#ifdef __NR_unshare
    {"unshare", __NR_unshare},
#endif
#ifdef __NR_chroot
    {"chroot", __NR_chroot},
#endif
#ifdef __NR_bpf
    {"bpf", __NR_bpf},
#endif
#ifdef __NR_userfaultfd
    {"userfaultfd", __NR_userfaultfd},
#endif
#ifdef __NR_perf_event_open
    {"perf_event_open", __NR_perf_event_open},
#endif
#ifdef __NR_open_by_handle_at
    {"open_by_handle_at", __NR_open_by_handle_at},
#endif
#ifdef __NR_name_to_handle_at
    {"name_to_handle_at", __NR_name_to_handle_at},
#endif
#ifdef __NR_mount_setattr
    {"mount_setattr", __NR_mount_setattr},
#endif
#ifdef __NR_fsopen
    {"fsopen", __NR_fsopen},
#endif
#ifdef __NR_fspick
    {"fspick", __NR_fspick},
#endif
#ifdef __NR_fsconfig
    {"fsconfig", __NR_fsconfig},
#endif
#ifdef __NR_fsmount
    {"fsmount", __NR_fsmount},
#endif
#ifdef __NR_move_mount
    {"move_mount", __NR_move_mount},
#endif
#ifdef __NR_open_tree
    {"open_tree", __NR_open_tree},
#endif
#ifdef __NR_process_vm_readv
    {"process_vm_readv", __NR_process_vm_readv},
#endif
#ifdef __NR_process_vm_writev
    {"process_vm_writev", __NR_process_vm_writev},
#endif
#ifdef __NR_acct
    {"acct", __NR_acct},
#endif
#ifdef __NR_quotactl
    {"quotactl", __NR_quotactl},
#endif
#ifdef __NR_settimeofday
    {"settimeofday", __NR_settimeofday},
#endif
#ifdef __NR_clock_settime
    {"clock_settime", __NR_clock_settime},
#endif
#ifdef __NR_adjtimex
    {"adjtimex", __NR_adjtimex},
#endif
#ifdef __NR_clock_adjtime
    {"clock_adjtime", __NR_clock_adjtime},
#endif
#ifdef __NR_execve
    {"execve", __NR_execve},
#endif
#ifdef __NR_execveat
    {"execveat", __NR_execveat},
#endif
#ifdef __NR_openat
    {"openat", __NR_openat},
#endif
#ifdef __NR_openat2
    {"openat2", __NR_openat2},
#endif
#ifdef __NR_connect
    {"connect", __NR_connect},
#endif
    {NULL, 0},
};

static long dp_syscall_number(const char *name) {
  for (const dp_syscall_entry *e = dp_syscall_table; e->name; e++) {
    if (strcmp(e->name, name) == 0) return e->nr;
  }
  return -1;
}

/*
 * 静态 cBPF：只按 syscall 号判定（不能解引用指针 → 无法按路径过滤）。
 *   insns[0] LD  arch
 *   insns[1] JEQ AUDIT_ARCH, +1, 0    ; arch 匹配 → 跳过下一条
 *   insns[2] RET ALLOW                ; arch 不匹配 → 放行（不做跨架构误杀）
 *   insns[3] LD  nr
 *   每条规则：JEQ(nr, jt=0, jf=1) + RET DENY
 *   末尾 RET ALLOW
 */
static int dp_install_seccomp(void) {
  const char *spec = getenv("DSHAGO_SECCOMP");
  if (spec && (strcmp(spec, "none") == 0 || strcmp(spec, "") == 0)) {
    g.seccomp_result = -2;
    return 0;
  }
  if (!spec) spec = DP_DEFAULT_SECCOMP;

  snprintf(g.seccomp_list, sizeof g.seccomp_list, "%s", spec);

  /* 已继承到 filter 就跳过（execve 会让构造函数重跑，避免每层叠加） */
  if (!dp_env_flag("DSHAGO_SECCOMP_FORCE", 0)) {
    long st = dp_syscall6(__NR_prctl, PR_GET_SECCOMP, 0, 0, 0, 0, 0);
    if (st == 2 || st == 1) {
      g.seccomp_result = 3;
      return 0;
    }
  }

  long nrs[128];
  int n = 0;
  char listcopy[512];
  snprintf(listcopy, sizeof listcopy, "%s", spec);
  char unknown[256];
  unknown[0] = '\0';
  char *p = listcopy;
  while (p && *p && n < (int)(sizeof nrs / sizeof nrs[0])) {
    char *sep = strchr(p, ',');
    if (sep) *sep = '\0';
    while (*p == ' ' || *p == '\t') p++;
    if (*p) {
      long nr = dp_syscall_number(p);
      if (nr < 0) {
        if (unknown[0]) strncat(unknown, ",", sizeof unknown - strlen(unknown) - 1);
        strncat(unknown, p, sizeof unknown - strlen(unknown) - 1);
      } else {
        int dup = 0;
        for (int i = 0; i < n; i++)
          if (nrs[i] == nr) dup = 1;
        if (!dup) nrs[n++] = nr;
      }
    }
    p = sep ? sep + 1 : NULL;
  }
  g.seccomp_rules = n;

  if (unknown[0] && g.verbose) {
    char msg[400];
    snprintf(msg, sizeof msg, "[deep-preload] WARN unknown-syscall %s\n", unknown);
    dp_emit(msg);
  }
  if (n == 0) {
    g.seccomp_result = -1;
    return -1;
  }

  struct sock_filter *insns = calloc((size_t)(5 + 2 * n), sizeof *insns);
  if (!insns) {
    g.seccomp_result = -1;
    return -1;
  }
  struct sock_filter *q = insns;
  *q++ = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch));
  *q++ = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, DP_AUDIT_ARCH, 1, 0);
  *q++ = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);
  *q++ = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr));
  unsigned int deny = dp_env_flag("DSHAGO_SECCOMP_KILL", 0)
                          ? SECCOMP_RET_KILL_PROCESS
                          : (SECCOMP_RET_ERRNO | (EACCES & SECCOMP_RET_DATA));
  for (int i = 0; i < n; i++) {
    *q++ = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (unsigned int)nrs[i], 0, 1);
    *q++ = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, deny);
  }
  *q++ = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);

  struct sock_fprog fprog;
  fprog.len = (unsigned short)(q - insns);
  fprog.filter = insns;

  long rc = dp_syscall6(__NR_prctl, PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0, 0);
  if (rc < 0) g.seccomp_raw_errno = rc;

  int want_tsync = dp_env_flag("DSHAGO_SECCOMP_TSYNC", 1);
  long ret = -1;
  if (want_tsync) {
    ret = dp_syscall6(__NR_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_TSYNC,
                      (long)&fprog, 0, 0, 0);
    if (ret >= 0) {
      g.seccomp_result = 1;
    } else {
      g.seccomp_raw_errno = ret;
    }
  }
  if (g.seccomp_result != 1) {
    ret = dp_syscall6(__NR_prctl, PR_SET_SECCOMP, SECCOMP_MODE_FILTER, (long)&fprog, 0, 0, 0);
    if (ret >= 0) g.seccomp_result = 2;
    else {
      if (g.seccomp_result != 1) g.seccomp_result = -1;
      g.seccomp_raw_errno = ret;
    }
  }
  free(insns);

  if (g.verbose) {
    char msg[256];
    const char *how = g.seccomp_result == 1 ? "seccomp(TSYNC)" : (g.seccomp_result == 2 ? "prctl" : "FAILED");
    snprintf(msg, sizeof msg, "[deep-preload] seccomp path=%s rules=%d errno=%ld list=%s\n", how, n,
             g.seccomp_raw_errno, g.seccomp_list);
    dp_emit(msg);
  }
  return g.seccomp_result == 1 || g.seccomp_result == 2 ? 0 : -1;
}

/* ────────────────────────────────────────────────────────── 构造函数 */

static void dp_init(void) {
  if (g.initialized) return;
  g.initialized = 1;
  g.audit_fd = -1;
  g.tag = getenv("DSHAGO_TAG");

  {
    const char *r = getenv("DSHAGO_RESOLVE");
    g.resolve_canonical = !(r && strcmp(r, "lexical") == 0);
  }

  dplist_init(&g.read_allow, "DSHAGO_READ_ALLOW");
  dplist_init(&g.read_deny, "DSHAGO_READ_DENY");
  dplist_init(&g.write_allow, "DSHAGO_WRITE_ALLOW");
  dplist_init(&g.write_deny, "DSHAGO_WRITE_DENY");
  dplist_init_sep(&g.connect_allow, "DSHAGO_CONNECT_ALLOW", ',', 0);
  dplist_init_sep(&g.connect_deny, "DSHAGO_CONNECT_DENY", ',', 0);
  dplist_init(&g.exec_allow, "DSHAGO_EXEC_ALLOW");
  dplist_init(&g.exec_deny, "DSHAGO_EXEC_DENY");

  g.audit_allow = dp_env_flag("DSHAGO_AUDIT_ALLOW", 0);
  g.stats = dp_env_flag("DSHAGO_STATS", 0);
  g.verbose = dp_env_flag("DSHAGO_VERBOSE", 0);

  const char *af = getenv("DSHAGO_AUDIT_FILE");
  if (af && *af) {
    long fd = dp_raw_openat(AT_FDCWD, af, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
    if (fd < 0) {
      /* 裸 syscall 看不到容器 hook 的路径视图：本容器里 /home/… 与
       * /data/user/0/…/cortex/home/… 是同一目录，但只有 libc 层的 hook 会转译。
       * 退回链上的 open（经 hook），仍失败才放弃审计文件。 */
      int r = dp_real_open(af, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
      if (r >= 0) fd = r;
    }
    if (fd >= 0) g.audit_fd = (int)fd;
  }

  dp_install_seccomp(); /* 早装：构造函数跑在 main/线程池之前 */
}

__attribute__((constructor)) static void dp_ctor(void) { dp_init(); }

__attribute__((destructor)) static void dp_dtor(void) {
  if (!g.stats) return;
  char line[512];
  const char *how = g.seccomp_result == 1 ? "seccomp-tsync"
                    : g.seccomp_result == 2 ? "prctl"
                    : g.seccomp_result == 3 ? "inherited-skip"
                    : g.seccomp_result == -2 ? "disabled"
                                             : "failed";
  snprintf(line, sizeof line,
           "[deep-preload] STATS tag=%s opens=%lu deny_read=%lu deny_write=%lu "
           "connects=%lu deny_connect=%lu execs=%lu deny_exec=%lu seccomp=%s rules=%d\n",
           g.tag ? g.tag : "-", g.n_open_checked, g.n_open_denied, g.n_write_denied,
           g.n_connect_checked, g.n_connect_denied, g.n_exec_checked, g.n_exec_denied, how,
           g.seccomp_rules);
  dp_emit(line);
}

/* ────────────────────────────────────────────────────────── 真实函数解析
 *
 * 用 RTLD_NEXT 调「链上的下一个」实现（容器里的 libcortex-hook.so 会做路径转译，
 * 直接裸 syscall 会绕过它），解析失败再退回裸 syscall。
 */
static void *dp_next(const char *sym) {
  static __thread int in_dlsym;
  if (in_dlsym) return NULL;
  in_dlsym = 1;
  void *p = dlsym(RTLD_NEXT, sym);
  in_dlsym = 0;
  return p;
}

typedef int (*dp_openat_fn)(int, const char *, int, ...);
typedef int (*dp_open_fn)(const char *, int, ...);
typedef int (*dp_connect_fn)(int, const struct sockaddr *, socklen_t);
typedef int (*dp_execve_fn)(const char *, char *const[], char *const[]);

static int dp_real_openat(int dfd, const char *path, int flags, int mode) {
  static dp_openat_fn f;
  dp_openat_fn p = __atomic_load_n(&f, __ATOMIC_RELAXED);
  if (!p) {
    p = (dp_openat_fn)dp_next("openat");
    if (!p) return (int)dp_raw_openat(dfd, path, flags, mode);
    __atomic_store_n(&f, p, __ATOMIC_RELAXED);
  }
  return p(dfd, path, flags, mode);
}

static int dp_real_open(const char *path, int flags, int mode) {
  static dp_open_fn f;
  dp_open_fn p = __atomic_load_n(&f, __ATOMIC_RELAXED);
  if (!p) {
    p = (dp_open_fn)dp_next("open");
    if (!p) return (int)dp_raw_openat(AT_FDCWD, path, flags, mode);
    __atomic_store_n(&f, p, __ATOMIC_RELAXED);
  }
  return p(path, flags, mode);
}

/* ────────────────────────────────────────────────────────── 策略判定 */

static int dp_is_write_flags(int flags) {
  if ((flags & O_ACCMODE) != O_RDONLY) return 1;
  if (flags & (O_CREAT | O_TRUNC | O_APPEND | O_TMPFILE)) return 1;
  return 0;
}

/* 返回 1 允许 / 0 拒绝（拒绝已写审计） */
static int dp_check_open(const char *fn, int dfd, const char *path, int flags) {
  dp_init();
  if (!path) return 1;
  int write = dp_is_write_flags(flags);
  if (!write && !g.read_allow.present && !g.read_deny.n) return 1;
  if (write && !g.write_allow.present && !g.write_deny.n) return 1;

  char resolved[PATH_MAX];
  int follow = !(flags & O_NOFOLLOW);
  dp_resolve(dfd, path, follow, resolved, sizeof resolved);
  g.n_open_checked++;

  int ok = write ? dp_path_verdict(&g.write_allow, &g.write_deny, resolved)
                 : dp_path_verdict(&g.read_allow, &g.read_deny, resolved);
  if (!ok) {
    g.n_open_denied++;
    if (write) g.n_write_denied++;
    dp_audit("DENY", write ? "write" : "read", "%s path=%s resolved=%s flags=0x%x", fn, path,
             resolved, (unsigned)flags);
  } else if (g.audit_allow) {
    dp_audit("ALLOW", write ? "write" : "read", "%s path=%s resolved=%s flags=0x%x", fn, path,
             resolved, (unsigned)flags);
  }
  return ok;
}

static int dp_check_connect(const struct sockaddr *addr, socklen_t len, char *desc,
                            size_t descsz) {
  dp_init();
  desc[0] = '\0';
  if (!addr) return 1;
  sa_family_t fam = addr->sa_family;
  char host[INET6_ADDRSTRLEN + 8];
  host[0] = '\0';
  unsigned port = 0;

  if (fam == AF_INET) {
    if (len < (socklen_t)sizeof(struct sockaddr_in)) return 1;
    const struct sockaddr_in *s = (const struct sockaddr_in *)addr;
    port = ntohs(s->sin_port);
    if (!inet_ntop(AF_INET, &s->sin_addr, host, sizeof host)) return 1;
    snprintf(desc, descsz, "%s:%u", host, port);
  } else if (fam == AF_INET6) {
    if (len < (socklen_t)sizeof(struct sockaddr_in6)) return 1;
    const struct sockaddr_in6 *s = (const struct sockaddr_in6 *)addr;
    port = ntohs(s->sin6_port);
    if (!inet_ntop(AF_INET6, &s->sin6_addr, host, sizeof host)) return 1;
    snprintf(desc, descsz, "[%s]:%u", host, port);
  } else if (fam == AF_UNIX) {
    if (len < (socklen_t)sizeof(sa_family_t)) return 1;
    const struct sockaddr_un *s = (const struct sockaddr_un *)addr;
    size_t maxp = len > (socklen_t)offsetof(struct sockaddr_un, sun_path)
                      ? (size_t)(len - offsetof(struct sockaddr_un, sun_path))
                      : 0;
    if (maxp > sizeof s->sun_path) maxp = sizeof s->sun_path;
    size_t plen = 0;
    while (plen < maxp && s->sun_path[plen]) plen++;
    if (plen == 0) snprintf(desc, descsz, "unix:@"); /* 抽象：只要 family+len */
    else snprintf(desc, descsz, "unix:%.*s%s", (int)plen, s->sun_path,
                  ((size_t)plen < maxp && s->sun_path[0] == '\0') ? "" : "");
    if (s->sun_path[0] == '\0' && maxp > 1)
      snprintf(desc, descsz, "unix:@%.*s", (int)(plen ? 0 : 0), s->sun_path);
  } else {
    return 1; /* 其它 family（netlink 等）不在本层策略范围 */
  }

  g.n_connect_checked++;
  if (g.connect_deny.n) {
    char pat[PATH_MAX];
    for (int i = 0; i < g.connect_deny.n; i++) {
      rule_normalize(g.connect_deny.item[i], pat, sizeof pat);
      if (strcasecmp(pat, desc) == 0 || dp_prefix(pat, desc)) return 0;
    }
  }
  if (g.connect_allow.present) {
    char pat[PATH_MAX], hh[INET6_ADDRSTRLEN + 8];
    for (int i = 0; i < g.connect_allow.n; i++) {
      rule_normalize(g.connect_allow.item[i], pat, sizeof pat);
      if (strcasecmp(pat, desc) == 0) return 1;
      /* "*:port" / "unix:*" */
      if (pat[0] == '*' && pat[1] == ':') {
        const char *colon = strrchr(desc, ':');
        if (colon && strcmp(colon + 1, pat + 2) == 0) return 1;
        if (pat[2] == '*' && (fam == AF_INET || fam == AF_INET6)) return 1;
      }
      if (strcmp(pat, "*:*") == 0 && (fam == AF_INET || fam == AF_INET6)) return 1;
      if (strcmp(pat, "unix:*") == 0 && fam == AF_UNIX) return 1;
      /* host:* */
      if (fam != AF_UNIX) {
        snprintf(hh, sizeof hh, fam == AF_INET6 ? "[%s]:*" : "%s:*", host);
        if (strcasecmp(pat, hh) == 0) return 1;
      }
    }
    return 0;
  }
  return 1;
}

static int dp_check_exec(const char *path, char *resolved, size_t rsz) {
  dp_init();
  if (!path) return 1;
  if (!g.exec_allow.present && !g.exec_allow.n && !g.exec_deny.n) return 1;
  dp_resolve(AT_FDCWD, path, 1, resolved, rsz);
  g.n_exec_checked++;
  int ok = dp_path_verdict(&g.exec_allow, &g.exec_deny, resolved);
  if (!ok) {
    g.n_exec_denied++;
    dp_audit("DENY", "exec", "execve path=%s resolved=%s", path, resolved);
  } else if (g.audit_allow) {
    dp_audit("ALLOW", "exec", "execve path=%s resolved=%s", path, resolved);
  }
  return ok;
}

/* ────────────────────────────────────────────────────────── 拦截点 */

int openat(int dfd, const char *path, int flags, ...) {
  mode_t mode = 0;
  if (flags & (O_CREAT | O_TMPFILE)) {
    va_list ap;
    va_start(ap, flags);
    mode = (mode_t)va_arg(ap, int);
    va_end(ap);
  }
  if (!dp_check_open("openat", dfd, path, flags)) {
    errno = EACCES;
    return -1;
  }
  return dp_real_openat(dfd, path, flags, (int)mode);
}

int openat64(int dfd, const char *path, int flags, ...) {
  mode_t mode = 0;
  if (flags & (O_CREAT | O_TMPFILE)) {
    va_list ap;
    va_start(ap, flags);
    mode = (mode_t)va_arg(ap, int);
    va_end(ap);
  }
  if (!dp_check_open("openat64", dfd, path, flags)) {
    errno = EACCES;
    return -1;
  }
  return dp_real_openat(dfd, path, flags, (int)mode);
}

int open(const char *path, int flags, ...) {
  mode_t mode = 0;
  if (flags & (O_CREAT | O_TMPFILE)) {
    va_list ap;
    va_start(ap, flags);
    mode = (mode_t)va_arg(ap, int);
    va_end(ap);
  }
  if (!dp_check_open("open", AT_FDCWD, path, flags)) {
    errno = EACCES;
    return -1;
  }
  return dp_real_open(path, flags, (int)mode);
}

int open64(const char *path, int flags, ...) {
  mode_t mode = 0;
  if (flags & (O_CREAT | O_TMPFILE)) {
    va_list ap;
    va_start(ap, flags);
    mode = (mode_t)va_arg(ap, int);
    va_end(ap);
  }
  if (!dp_check_open("open64", AT_FDCWD, path, flags)) {
    errno = EACCES;
    return -1;
  }
  return dp_real_openat(AT_FDCWD, path, flags, (int)mode);
}

int creat(const char *path, mode_t mode) {
  if (!dp_check_open("creat", AT_FDCWD, path, O_CREAT | O_WRONLY | O_TRUNC)) {
    errno = EACCES;
    return -1;
  }
  return dp_real_openat(AT_FDCWD, path, O_CREAT | O_WRONLY | O_TRUNC, (int)mode);
}

int connect(int fd, const struct sockaddr *addr, socklen_t len) {
  static dp_connect_fn f;
  char desc[128];
  if (!dp_check_connect(addr, len, desc, sizeof desc)) {
    g.n_connect_denied++;
    dp_audit("DENY", "connect", "connect fd=%d dest=%s", fd, desc);
    errno = EACCES;
    return -1;
  }
  if (g.audit_allow && desc[0]) dp_audit("ALLOW", "connect", "connect fd=%d dest=%s", fd, desc);
  dp_connect_fn p = __atomic_load_n(&f, __ATOMIC_RELAXED);
  if (!p) {
    p = (dp_connect_fn)dp_next("connect");
    if (!p) {
      long r = dp_syscall6(__NR_connect, fd, (long)addr, len, 0, 0, 0);
      if (r < 0) {
        errno = (int)-r;
        return -1;
      }
      return 0;
    }
    __atomic_store_n(&f, p, __ATOMIC_RELAXED);
  }
  return p(fd, addr, len);
}

int execve(const char *path, char *const argv[], char *const envp[]) {
  static dp_execve_fn f;
  char resolved[PATH_MAX];
  if (!dp_check_exec(path, resolved, sizeof resolved)) {
    errno = EACCES;
    return -1;
  }
  dp_execve_fn p = __atomic_load_n(&f, __ATOMIC_RELAXED);
  if (!p) {
    p = (dp_execve_fn)dp_next("execve");
    if (!p) {
      long r = dp_syscall6(__NR_execve, (long)path, (long)argv, (long)envp, 0, 0, 0);
      if (r < 0) {
        errno = (int)-r;
        return -1;
      }
      return (int)r;
    }
    __atomic_store_n(&f, p, __ATOMIC_RELAXED);
  }
  return p(path, argv, envp);
}
