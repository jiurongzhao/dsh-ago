/*
 * seccomp_shim.c — Phase B: syscall-level blocking via a static seccomp BPF filter.
 *
 * 硬约束（务必先读）:
 *   静态 seccomp BPF 过滤器 **不能解引用用户指针**（BPF 校验器只允许
 *   BPF_LD | BPF_W | BPF_ABS 读取 struct seccomp_data，禁止任何内存解引用）。
 *   因此 filter 只能按「syscall 号 + 参数数值（标量）」决策，
 *   **无法**按路径字符串（如 "/etc/passwd"）过滤。
 *   按路径过滤需要 SECCOMP_RET_USER_NOTIF + 一个 supervisor 进程来读路径
 *   （见 docs/SECCOMP-SHIM.md 的下一步设计），本 addon 不实现。
 *
 * 本 addon 提供:
 *   installSeccomp({ denySyscalls: ["execve","ptrace",...], killOnViolation?: bool,
 *                    errnoName?: string })
 *     prctl(PR_SET_NO_NEW_PRIVS, 1) → prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog)
 *     命中 deny 的 syscall 返回 SECCOMP_RET_ERRNO | errno（默认 EACCES），
 *     或 SECCOMP_RET_KILL_PROCESS（killOnViolation: true）。
 *   getSeccompStatus()      → prctl(PR_GET_SECCOMP) / PR_GET_NO_NEW_PRIVS
 *   syscallNumberFor(name)  → 该名字在当前架构上的 syscall 号（找不到返回 undefined）
 *   listKnownSyscalls()     → 编译进本 addon 的 syscall 名表
 *
 * 过滤器一旦装上就不可撤销，且被 fork/clone 出的子进程继承（execve 后依然继承）。
 * 同一个进程重复调用 = 叠加多层过滤器（每一层独立生效）。
 */

#include <node_api.h>

#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

#include <errno.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>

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
#ifndef PR_SET_NO_NEW_PRIVS
#define PR_SET_NO_NEW_PRIVS 38
#endif
#ifndef PR_GET_NO_NEW_PRIVS
#define PR_GET_NO_NEW_PRIVS 39
#endif
#ifndef PR_SET_SECCOMP
#define PR_SET_SECCOMP 22
#endif
#ifndef PR_GET_SECCOMP
#define PR_GET_SECCOMP 21
#endif

#define MAX_DENY_RULES 200

/*
 * syscallPath:
 *   "prctl" — 走 libc 的 prctl()（标准做法；平台/容器可以按自己的策略拦截它）
 *   "raw"   — aarch64 上用 `svc #0` 直接发 __NR_prctl，绕过任何 LD_PRELOAD/符号
 *             插入层（本机 Cortex 容器的 libcortex-hook.so 会伪造 prctl，
 *              只有 raw 路径能真正装上过滤器）
 */
#define SHIM_PATH_PRCTL 0
#define SHIM_PATH_RAW 1

#if defined(__aarch64__)
#define SHIM_HAS_RAW_PRCTL 1
#define SHIM_NR_prctl 167
static long shim_raw_prctl(long op, long a1, long a2, long a3, long a4) {
  register long x8 __asm__("x8") = SHIM_NR_prctl;
  register long x0 __asm__("x0") = op;
  register long x1 __asm__("x1") = a1;
  register long x2 __asm__("x2") = a2;
  register long x3 __asm__("x3") = a3;
  register long x4 __asm__("x4") = a4;
  register long x5 __asm__("x5") = 0;
  __asm__ volatile("svc #0"
                   : "+r"(x0)
                   : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5)
                   : "memory");
  return x0; /* >=0 成功；<0 时其值即 -errno（内核原始返回） */
}
#else
#define SHIM_HAS_RAW_PRCTL 0
#endif

#if defined(__aarch64__)
#define SHIM_AUDIT_ARCH AUDIT_ARCH_AARCH64
#elif defined(__x86_64__)
#define SHIM_AUDIT_ARCH AUDIT_ARCH_X86_64
#elif defined(__arm__)
#define SHIM_AUDIT_ARCH AUDIT_ARCH_ARM
#elif defined(__i386__)
#define SHIM_AUDIT_ARCH AUDIT_ARCH_I386
#else
#error "unsupported architecture for seccomp_shim"
#endif

/* ---------------------------------------------------------------- syscall 名表 */

typedef struct {
  const char* name;
  long nr;
} syscall_entry;

/*
 * 只列「安全策略里真正可能用到」的名字，并且每条都用 #ifdef 保护，
 * 这样同名 syscall 在某个架构上不存在时直接不参与编译（不会拿到错的号）。
 */
static const syscall_entry kSyscalls[] = {
#ifdef SYS_execve
    {"execve", SYS_execve},
#endif
#ifdef SYS_execveat
    {"execveat", SYS_execveat},
#endif
#ifdef SYS_ptrace
    {"ptrace", SYS_ptrace},
#endif
#ifdef SYS_mount
    {"mount", SYS_mount},
#endif
#ifdef SYS_umount2
    {"umount2", SYS_umount2},
#endif
#ifdef SYS_pivot_root
    {"pivot_root", SYS_pivot_root},
#endif
#ifdef SYS_chroot
    {"chroot", SYS_chroot},
#endif
#ifdef SYS_reboot
    {"reboot", SYS_reboot},
#endif
#ifdef SYS_kexec_load
    {"kexec_load", SYS_kexec_load},
#endif
#ifdef SYS_init_module
    {"init_module", SYS_init_module},
#endif
#ifdef SYS_finit_module
    {"finit_module", SYS_finit_module},
#endif
#ifdef SYS_delete_module
    {"delete_module", SYS_delete_module},
#endif
#ifdef SYS_swapon
    {"swapon", SYS_swapon},
#endif
#ifdef SYS_swapoff
    {"swapoff", SYS_swapoff},
#endif
#ifdef SYS_bpf
    {"bpf", SYS_bpf},
#endif
#ifdef SYS_perf_event_open
    {"perf_event_open", SYS_perf_event_open},
#endif
#ifdef SYS_userfaultfd
    {"userfaultfd", SYS_userfaultfd},
#endif
#ifdef SYS_keyctl
    {"keyctl", SYS_keyctl},
#endif
#ifdef SYS_add_key
    {"add_key", SYS_add_key},
#endif
#ifdef SYS_request_key
    {"request_key", SYS_request_key},
#endif
#ifdef SYS_unshare
    {"unshare", SYS_unshare},
#endif
#ifdef SYS_setns
    {"setns", SYS_setns},
#endif
#ifdef SYS_open_by_handle_at
    {"open_by_handle_at", SYS_open_by_handle_at},
#endif
#ifdef SYS_name_to_handle_at
    {"name_to_handle_at", SYS_name_to_handle_at},
#endif
#ifdef SYS_sethostname
    {"sethostname", SYS_sethostname},
#endif
#ifdef SYS_setdomainname
    {"setdomainname", SYS_setdomainname},
#endif
#ifdef SYS_settimeofday
    {"settimeofday", SYS_settimeofday},
#endif
#ifdef SYS_clock_settime
    {"clock_settime", SYS_clock_settime},
#endif
#ifdef SYS_adjtimex
    {"adjtimex", SYS_adjtimex},
#endif
#ifdef SYS_acct
    {"acct", SYS_acct},
#endif
#ifdef SYS_quotactl
    {"quotactl", SYS_quotactl},
#endif
#ifdef SYS_mknod
    {"mknod", SYS_mknod},
#endif
#ifdef SYS_mknodat
    {"mknodat", SYS_mknodat},
#endif
#ifdef SYS_process_vm_readv
    {"process_vm_readv", SYS_process_vm_readv},
#endif
#ifdef SYS_process_vm_writev
    {"process_vm_writev", SYS_process_vm_writev},
#endif
#ifdef SYS_personality
    {"personality", SYS_personality},
#endif
#ifdef SYS_io_uring_setup
    {"io_uring_setup", SYS_io_uring_setup},
#endif
#ifdef SYS_io_uring_enter
    {"io_uring_enter", SYS_io_uring_enter},
#endif
#ifdef SYS_kcmp
    {"kcmp", SYS_kcmp},
#endif
#ifdef SYS_pidfd_send_signal
    {"pidfd_send_signal", SYS_pidfd_send_signal},
#endif
#ifdef SYS_kill
    {"kill", SYS_kill},
#endif
#ifdef SYS_tkill
    {"tkill", SYS_tkill},
#endif
#ifdef SYS_tgkill
    {"tgkill", SYS_tgkill},
#endif
#ifdef SYS_socket
    {"socket", SYS_socket},
#endif
#ifdef SYS_connect
    {"connect", SYS_connect},
#endif
#ifdef SYS_openat
    {"openat", SYS_openat},
#endif
#ifdef SYS_openat2
    {"openat2", SYS_openat2},
#endif
#ifdef SYS_open
    {"open", SYS_open},
#endif
#ifdef SYS_statx
    {"statx", SYS_statx},
#endif
#ifdef SYS_faccessat
    {"faccessat", SYS_faccessat},
#endif
#ifdef SYS_faccessat2
    {"faccessat2", SYS_faccessat2},
#endif
#ifdef SYS_chmod
    {"chmod", SYS_chmod},
#endif
#ifdef SYS_fchmodat
    {"fchmodat", SYS_fchmodat},
#endif
#ifdef SYS_chown
    {"chown", SYS_chown},
#endif
#ifdef SYS_fchownat
    {"fchownat", SYS_fchownat},
#endif
#ifdef SYS_unlink
    {"unlink", SYS_unlink},
#endif
#ifdef SYS_unlinkat
    {"unlinkat", SYS_unlinkat},
#endif
#ifdef SYS_rename
    {"rename", SYS_rename},
#endif
#ifdef SYS_renameat
    {"renameat", SYS_renameat},
#endif
#ifdef SYS_renameat2
    {"renameat2", SYS_renameat2},
#endif
#ifdef SYS_truncate
    {"truncate", SYS_truncate},
#endif
#ifdef SYS_link
    {"link", SYS_link},
#endif
#ifdef SYS_linkat
    {"linkat", SYS_linkat},
#endif
#ifdef SYS_symlink
    {"symlink", SYS_symlink},
#endif
#ifdef SYS_symlinkat
    {"symlinkat", SYS_symlinkat},
#endif
#ifdef SYS_mkdir
    {"mkdir", SYS_mkdir},
#endif
#ifdef SYS_mkdirat
    {"mkdirat", SYS_mkdirat},
#endif
#ifdef SYS_ioctl
    {"ioctl", SYS_ioctl},
#endif
#ifdef SYS_clone
    {"clone", SYS_clone},
#endif
#ifdef SYS_clone3
    {"clone3", SYS_clone3},
#endif
#ifdef SYS_fork
    {"fork", SYS_fork},
#endif
#ifdef SYS_vfork
    {"vfork", SYS_vfork},
#endif
#ifdef SYS_seccomp
    {"seccomp", SYS_seccomp},
#endif
#ifdef SYS_prctl
    {"prctl", SYS_prctl},
#endif
#ifdef SYS_memfd_create
    {"memfd_create", SYS_memfd_create},
#endif
#ifdef SYS_madvise
    {"madvise", SYS_madvise},
#endif
};

#define KSYSCALLS_COUNT ((long)(sizeof(kSyscalls) / sizeof(kSyscalls[0])))

static long syscall_nr_for_name(const char* name) {
  for (long i = 0; i < KSYSCALLS_COUNT; i++) {
    if (strcmp(kSyscalls[i].name, name) == 0) return kSyscalls[i].nr;
  }
  return -1;
}

/* ---------------------------------------------------------------- errno 名表 */

typedef struct {
  const char* name;
  int value;
} errno_entry;

static const errno_entry kErrnos[] = {
    {"EACCES", EACCES}, {"EPERM", EPERM},   {"ENOENT", ENOENT},
    {"EINVAL", EINVAL}, {"ENOSYS", ENOSYS}, {"EIO", EIO},
    {"ENOTSUP", 95},    {"ENOMSG", 42},
};

static int errno_for_name(const char* name) {
  for (long i = 0; i < (long)(sizeof(kErrnos) / sizeof(kErrnos[0])); i++) {
    if (strcmp(kErrnos[i].name, name) == 0) return kErrnos[i].value;
  }
  return -1;
}

/* ---------------------------------------------------------------- BPF 组装 */

typedef struct {
  struct sock_filter insns[5 + 2 * MAX_DENY_RULES];
  size_t len;
} shim_prog;

static void emit(shim_prog* p, struct sock_filter ins) {
  p->insns[p->len++] = ins;
}

static void emit_ld(shim_prog* p, unsigned int off) {
  emit(p, (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, off));
}

static void emit_ret(shim_prog* p, unsigned int k) {
  emit(p, (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, k));
}

/*
 * jeq k, jt=0 jf=1  →  命中时执行下一条（即 ret），未命中时跳过 ret。
 */
static void emit_jeq(shim_prog* p, unsigned int k) {
  emit(p, (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, k, 0, 1));
}

/* ---------------------------------------------------------------- prctl 两条路径 */

/* 返回 0 表示成功；<0 表示 -errno（内核或 hook 报出的 errno）。 */
static long shim_prctl_value(int path, long op, long a1, long a2, long a3, long a4) {
  if (path == SHIM_PATH_RAW) {
#if SHIM_HAS_RAW_PRCTL
    return shim_raw_prctl(op, a1, a2, a3, a4);
#else
    (void)op; (void)a1; (void)a2; (void)a3; (void)a4;
    return -ENOTSUP;
#endif
  }
  errno = 0;
  long rc = (long)prctl((int)op, a1, a2, a3, a4);
  return rc < 0 ? -(long)errno : rc;
}

static const char* shim_path_name(int path) {
  return path == SHIM_PATH_RAW ? "raw-svc" : "prctl";
}

/* ---------------------------------------------------------------- napi 辅助 */

static napi_value throw_error(napi_env env, const char* msg, int err) {
  char buf[1024];
  if (err != 0) {
    snprintf(buf, sizeof(buf), "%s (errno=%d %s)", msg, err, strerror(err));
  } else {
    snprintf(buf, sizeof(buf), "%s", msg);
  }
  napi_throw_error(env, NULL, buf);
  return NULL;
}

static napi_value make_bool(napi_env env, bool v) {
  napi_value out = NULL;
  napi_get_boolean(env, v, &out);
  return out;
}

static napi_value make_int(napi_env env, int32_t v) {
  napi_value out = NULL;
  napi_create_int32(env, v, &out);
  return out;
}

static napi_value make_num(napi_env env, double v) {
  napi_value out = NULL;
  napi_create_double(env, v, &out);
  return out;
}

static napi_value make_str(napi_env env, const char* s) {
  napi_value out = NULL;
  napi_create_string_utf8(env, s, NAPI_AUTO_LENGTH, &out);
  return out;
}

/* ---------------------------------------------------------------- exports */

static const char* seccomp_mode_name(int mode) {
  switch (mode) {
    case 0: return "disabled";
    case 1: return "strict";
    case 2: return "filter";
    default: return "unknown";
  }
}

/* 解析 options.syscallPath（"prctl" 默认 / "raw"） */
static bool parse_syscall_path(napi_env env, napi_value options, int* out_path, char* err,
                               size_t errlen) {
  *out_path = SHIM_PATH_PRCTL;
  bool has = false;
  napi_has_named_property(env, options, "syscallPath", &has);
  if (!has) return true;
  napi_value v = NULL;
  napi_get_named_property(env, options, "syscallPath", &v);
  napi_valuetype t = napi_undefined;
  napi_typeof(env, v, &t);
  if (t != napi_string) {
    snprintf(err, errlen, "syscallPath must be a string (\"prctl\" | \"raw\")");
    return false;
  }
  char s[32];
  napi_get_value_string_utf8(env, v, s, sizeof(s), NULL);
  if (strcmp(s, "prctl") == 0) {
    *out_path = SHIM_PATH_PRCTL;
    return true;
  }
  if (strcmp(s, "raw") == 0 || strcmp(s, "raw-svc") == 0) {
    if (!SHIM_HAS_RAW_PRCTL) {
      snprintf(err, errlen, "syscallPath \"raw\" is only implemented for aarch64");
      return false;
    }
    *out_path = SHIM_PATH_RAW;
    return true;
  }
  snprintf(err, errlen, "unknown syscallPath '%s' (expected \"prctl\" | \"raw\")", s);
  return false;
}

static void put_status(napi_env env, napi_value obj, const char* key, int path) {
  napi_value sub = NULL;
  napi_create_object(env, &sub);
  long mode = shim_prctl_value(path, PR_GET_SECCOMP, 0, 0, 0, 0);
  long nnp = shim_prctl_value(path, PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0);
  napi_set_named_property(env, sub, "path", make_str(env, shim_path_name(path)));
  if (mode < 0) {
    napi_set_named_property(env, sub, "seccompMode", make_int(env, -1));
    napi_set_named_property(env, sub, "seccompModeErrno", make_int(env, (int32_t)-mode));
    napi_set_named_property(env, sub, "seccompModeName",
                            make_str(env, strerror((int)-mode)));
  } else {
    napi_set_named_property(env, sub, "seccompMode", make_int(env, (int32_t)mode));
    napi_set_named_property(env, sub, "seccompModeName",
                            make_str(env, seccomp_mode_name((int)mode)));
  }
  if (nnp < 0) {
    napi_set_named_property(env, sub, "noNewPrivs", make_int(env, -1));
    napi_set_named_property(env, sub, "noNewPrivsErrno", make_int(env, (int32_t)-nnp));
  } else {
    napi_set_named_property(env, sub, "noNewPrivs", make_int(env, (int32_t)nnp));
  }
  napi_set_named_property(env, obj, key, sub);
}

/*
 * getSeccompStatus() — 同时给出两条路径看到的值。
 * 本机 Cortex 容器的 libcortex-hook.so 会让 libc 路径说谎（PR_SET_NO_NEW_PRIVS
 * 假装成功、PR_SET_SECCOMP 直接 EINVAL），因此只有 raw 路径反映真实内核状态。
 */
static napi_value GetSeccompStatus(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value obj = NULL;
  napi_create_object(env, &obj);

  put_status(env, obj, "viaLibc", SHIM_PATH_PRCTL);
  if (SHIM_HAS_RAW_PRCTL) {
    put_status(env, obj, "viaRaw", SHIM_PATH_RAW);
  } else {
    napi_value nul = NULL;
    napi_get_null(env, &nul);
    napi_set_named_property(env, obj, "viaRaw", nul);
  }

  /* 顶层字段 = 真值优先：aarch64 用 raw，否则用 libc */
  long mode = shim_prctl_value(SHIM_HAS_RAW_PRCTL ? SHIM_PATH_RAW : SHIM_PATH_PRCTL,
                               PR_GET_SECCOMP, 0, 0, 0, 0);
  napi_set_named_property(env, obj, "seccompMode", make_int(env, (int32_t)mode));
  napi_set_named_property(env, obj, "seccompModeName",
                          make_str(env, mode < 0 ? strerror((int)-mode)
                                                 : seccomp_mode_name((int)mode)));
  napi_set_named_property(env, obj, "rawPrctlSupported", make_bool(env, SHIM_HAS_RAW_PRCTL));
  return obj;
}

static napi_value SyscallNumberFor(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) return throw_error(env, "syscallNumberFor(name): name required", 0);

  char name[128];
  if (napi_get_value_string_utf8(env, argv[0], name, sizeof(name), NULL) != napi_ok) {
    return throw_error(env, "syscallNumberFor(name): name must be a string", 0);
  }
  long nr = syscall_nr_for_name(name);
  if (nr < 0) {
    napi_value undef = NULL;
    napi_get_undefined(env, &undef);
    return undef;
  }
  return make_num(env, (double)nr);
}

static napi_value ListKnownSyscalls(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value arr = NULL;
  napi_create_array_with_length(env, (size_t)KSYSCALLS_COUNT, &arr);
  for (long i = 0; i < KSYSCALLS_COUNT; i++) {
    napi_value entry = NULL;
    napi_create_object(env, &entry);
    napi_set_named_property(env, entry, "name", make_str(env, kSyscalls[i].name));
    napi_set_named_property(env, entry, "nr", make_num(env, (double)kSyscalls[i].nr));
    napi_set_element(env, arr, (uint32_t)i, entry);
  }
  return arr;
}

static napi_value InstallSeccomp(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);

  if (argc < 1) {
    return throw_error(
        env,
        "installSeccomp(options): options object required, e.g. "
        "{ denySyscalls: [\"execve\"] }",
        0);
  }

  napi_valuetype t = napi_undefined;
  napi_typeof(env, argv[0], &t);
  if (t != napi_object) {
    return throw_error(env, "installSeccomp(options): options must be an object", 0);
  }

  /* --- denySyscalls --- */
  napi_value deny_val = NULL;
  bool has_deny = false;
  napi_has_named_property(env, argv[0], "denySyscalls", &has_deny);
  if (!has_deny) {
    return throw_error(
        env, "installSeccomp(options): denySyscalls is required", 0);
  }
  napi_get_named_property(env, argv[0], "denySyscalls", &deny_val);
  bool is_arr = false;
  napi_is_array(env, deny_val, &is_arr);
  if (!is_arr) {
    return throw_error(env, "installSeccomp(options): denySyscalls must be an array", 0);
  }
  uint32_t deny_len = 0;
  napi_get_array_length(env, deny_val, &deny_len);
  if (deny_len == 0) {
    return throw_error(env, "installSeccomp(options): denySyscalls must not be empty", 0);
  }
  if (deny_len > MAX_DENY_RULES) {
    char buf[256];
    snprintf(buf, sizeof(buf),
             "installSeccomp(options): denySyscalls has %u entries, max is %d",
             deny_len, MAX_DENY_RULES);
    return throw_error(env, buf, 0);
  }

  /* --- killOnViolation --- */
  bool kill_on_violation = false;
  napi_value kv = NULL;
  bool has_kv = false;
  napi_has_named_property(env, argv[0], "killOnViolation", &has_kv);
  if (has_kv) {
    napi_get_named_property(env, argv[0], "killOnViolation", &kv);
    napi_value tv = NULL;
    napi_coerce_to_bool(env, kv, &tv);
    napi_get_value_bool(env, tv, &kill_on_violation);
  }

  /* --- errnoName --- */
  int errno_code = EACCES;
  char errno_name[64] = "EACCES";
  napi_value ev = NULL;
  bool has_ev = false;
  napi_has_named_property(env, argv[0], "errnoName", &has_ev);
  if (has_ev) {
    napi_get_named_property(env, argv[0], "errnoName", &ev);
    napi_valuetype et = napi_undefined;
    napi_typeof(env, ev, &et);
    if (et == napi_string) {
      napi_get_value_string_utf8(env, ev, errno_name, sizeof(errno_name), NULL);
      int v = errno_for_name(errno_name);
      if (v < 0) {
        char buf[256];
        snprintf(buf, sizeof(buf),
                 "installSeccomp(options): unknown errnoName '%s'", errno_name);
        return throw_error(env, buf, 0);
      }
      errno_code = v;
    } else if (et == napi_number) {
      double d = 0;
      napi_get_value_double(env, ev, &d);
      errno_code = (int)d;
      snprintf(errno_name, sizeof(errno_name), "%d", errno_code);
    } else {
      return throw_error(
          env, "installSeccomp(options): errnoName must be a string or number", 0);
    }
  }

  /* --- syscallPath --- */
  int path = SHIM_PATH_PRCTL;
  {
    char perr[256];
    if (!parse_syscall_path(env, argv[0], &path, perr, sizeof(perr))) {
      return throw_error(env, perr, 0);
    }
  }

  /* --- resolve names → syscall numbers --- */
  long nrs[MAX_DENY_RULES];
  const char* names[MAX_DENY_RULES];
  uint32_t n_rules = 0;
  napi_value unknown = NULL;
  napi_create_array(env, &unknown);
  uint32_t unknown_len = 0;

  for (uint32_t i = 0; i < deny_len; i++) {
    napi_value el = NULL;
    napi_get_element(env, deny_val, i, &el);
    char name[128];
    if (napi_get_value_string_utf8(env, el, name, sizeof(name), NULL) != napi_ok) {
      char buf[256];
      snprintf(buf, sizeof(buf),
               "installSeccomp(options): denySyscalls[%u] must be a string", i);
      return throw_error(env, buf, 0);
    }
    long nr = syscall_nr_for_name(name);
    if (nr < 0) {
      napi_set_element(env, unknown, unknown_len++, make_str(env, name));
      continue;
    }
    nrs[n_rules] = nr;
    names[n_rules] = kSyscalls[0].name; /* placeholder, replaced below */
    n_rules++;
    /* 保存稳定字符串指针：从 kSyscalls 表里取同名条目 */
    for (long k = 0; k < KSYSCALLS_COUNT; k++) {
      if (kSyscalls[k].nr == nr && strcmp(kSyscalls[k].name, name) == 0) {
        names[n_rules - 1] = kSyscalls[k].name;
        break;
      }
    }
  }

  if (n_rules == 0) {
    return throw_error(
        env,
        "installSeccomp(options): no known syscall names in denySyscalls", 0);
  }

  /* 默认对未知 syscall 名报错：安全策略里静默丢弃一条规则是危险的 */
  uint32_t unknown_count = 0;
  napi_get_array_length(env, unknown, &unknown_count);
  if (unknown_count > 0) {
    char unknown_names[512] = {0};
    bool ignore_unknown = false;
    napi_value ov = NULL;
    bool has_ov = false;
    napi_has_named_property(env, argv[0], "onUnknownSyscall", &has_ov);
    if (has_ov) {
      napi_get_named_property(env, argv[0], "onUnknownSyscall", &ov);
      char s[32] = {0};
      napi_get_value_string_utf8(env, ov, s, sizeof(s) - 1, NULL);
      ignore_unknown = (strcmp(s, "ignore") == 0);
      if (!ignore_unknown && strcmp(s, "error") != 0) {
        return throw_error(env,
                           "installSeccomp(options): onUnknownSyscall must be "
                           "\"error\" or \"ignore\"",
                           0);
      }
    }
    for (uint32_t i = 0; i < unknown_count; i++) {
      napi_value el = NULL;
      napi_get_element(env, unknown, i, &el);
      char nm[128] = {0};
      napi_get_value_string_utf8(env, el, nm, sizeof(nm) - 1, NULL);
      if (i > 0) strncat(unknown_names, ",", sizeof(unknown_names) - strlen(unknown_names) - 1);
      strncat(unknown_names, nm, sizeof(unknown_names) - strlen(unknown_names) - 1);
    }
    if (!ignore_unknown) {
      char buf[768];
      snprintf(buf, sizeof(buf),
               "installSeccomp(options): unknown syscall name(s) for this arch: %s "
               "(pass onUnknownSyscall: \"ignore\" to skip them)",
               unknown_names);
      return throw_error(env, buf, 0);
    }
  }

  /* --- 组装 BPF 程序 --- */
  shim_prog prog;
  prog.len = 0;

  unsigned int violation_ret =
      kill_on_violation ? (unsigned int)SECCOMP_RET_KILL_PROCESS
                        : (unsigned int)(SECCOMP_RET_ERRNO |
                                         ((unsigned int)errno_code & SECCOMP_RET_DATA));

  /* 0: 校验 arch；不匹配则杀进程（syscall 号在不同架构上语义不同，不能放行） */
  emit_ld(&prog, (unsigned int)offsetof(struct seccomp_data, arch));
  emit(&prog, (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K,
                                           SHIM_AUDIT_ARCH, 1, 0));
  emit_ret(&prog, (unsigned int)SECCOMP_RET_KILL_PROCESS);
  /* 3: 取 syscall 号 */
  emit_ld(&prog, (unsigned int)offsetof(struct seccomp_data, nr));
  /* 4..: 每条 deny 两个 insn */
  for (uint32_t i = 0; i < n_rules; i++) {
    emit_jeq(&prog, (unsigned int)nrs[i]);
    emit_ret(&prog, violation_ret);
  }
  emit_ret(&prog, (unsigned int)SECCOMP_RET_ALLOW);

  napi_value ret = NULL;
  napi_create_object(env, &ret);
  napi_set_named_property(env, ret, "programLength", make_num(env, (double)prog.len));
  napi_set_named_property(env, ret, "arch",
                          make_num(env, (double)(unsigned long)SHIM_AUDIT_ARCH));
  napi_set_named_property(env, ret, "syscallPath", make_str(env, shim_path_name(path)));

  struct sock_fprog fprog;
  fprog.len = (unsigned short)prog.len;
  fprog.filter = prog.insns;

  /* --- 1) PR_SET_NO_NEW_PRIVS --- */
  long rc = shim_prctl_value(path, PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
  if (rc < 0) {
    char buf[256];
    snprintf(buf, sizeof(buf),
             "prctl(PR_SET_NO_NEW_PRIVS, 1) failed via %s", shim_path_name(path));
    return throw_error(env, buf, (int)-rc);
  }

  /* --- 2) PR_SET_SECCOMP --- */
  rc = shim_prctl_value(path, PR_SET_SECCOMP, SECCOMP_MODE_FILTER, (long)&fprog, 0, 0);
  if (rc < 0) {
    char buf[256];
    snprintf(buf, sizeof(buf),
             "prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER) failed via %s",
             shim_path_name(path));
    return throw_error(env, buf, (int)-rc);
  }

  /* --- 结果 --- */
  napi_set_named_property(env, ret, "installed", make_bool(env, true));
  napi_set_named_property(env, ret, "ruleCount", make_int(env, (int32_t)n_rules));
  napi_set_named_property(env, ret, "killOnViolation", make_bool(env, kill_on_violation));
  napi_set_named_property(env, ret, "errnoName", make_str(env, errno_name));
  napi_set_named_property(env, ret, "errnoCode", make_int(env, errno_code));
  napi_set_named_property(env, ret, "action",
                          make_str(env, kill_on_violation
                                            ? "SECCOMP_RET_KILL_PROCESS"
                                            : "SECCOMP_RET_ERRNO"));
  napi_set_named_property(env, ret, "unknownSyscalls", unknown);

  napi_value applied = NULL;
  napi_create_array_with_length(env, (size_t)n_rules, &applied);
  for (uint32_t i = 0; i < n_rules; i++) {
    napi_value entry = NULL;
    napi_create_object(env, &entry);
    napi_set_named_property(env, entry, "name", make_str(env, names[i]));
    napi_set_named_property(env, entry, "nr", make_num(env, (double)nrs[i]));
    napi_set_element(env, applied, i, entry);
  }
  napi_set_named_property(env, ret, "appliedRules", applied);

  int mode_libc = (int)shim_prctl_value(SHIM_PATH_PRCTL, PR_GET_SECCOMP, 0, 0, 0, 0);
  int mode_raw = SHIM_HAS_RAW_PRCTL
                     ? (int)shim_prctl_value(SHIM_PATH_RAW, PR_GET_SECCOMP, 0, 0, 0, 0)
                     : -1;
  napi_set_named_property(env, ret, "seccompModeAfter",
                          make_int(env, mode_raw >= 0 ? mode_raw : mode_libc));
  napi_set_named_property(
      env, ret, "seccompModeAfterName",
      make_str(env, seccomp_mode_name(mode_raw >= 0 ? mode_raw : mode_libc)));
  napi_set_named_property(env, ret, "seccompModeViaLibc", make_int(env, mode_libc));
  napi_set_named_property(env, ret, "seccompModeViaRaw", make_int(env, mode_raw));
  napi_set_named_property(
      env, ret, "note",
      make_str(env,
               "filter is irreversible and inherited by fork/clone children; "
               "path-based filtering is NOT possible with a static filter"));

  return ret;
}

NAPI_MODULE_INIT() {
  napi_value fn = NULL;
  napi_create_function(env, "installSeccomp", NAPI_AUTO_LENGTH, InstallSeccomp, NULL, &fn);
  napi_set_named_property(env, exports, "installSeccomp", fn);
  napi_create_function(env, "getSeccompStatus", NAPI_AUTO_LENGTH, GetSeccompStatus, NULL, &fn);
  napi_set_named_property(env, exports, "getSeccompStatus", fn);
  napi_create_function(env, "syscallNumberFor", NAPI_AUTO_LENGTH, SyscallNumberFor, NULL, &fn);
  napi_set_named_property(env, exports, "syscallNumberFor", fn);
  napi_create_function(env, "listKnownSyscalls", NAPI_AUTO_LENGTH, ListKnownSyscalls, NULL, &fn);
  napi_set_named_property(env, exports, "listKnownSyscalls", fn);
  napi_set_named_property(env, exports, "version", make_str(env, "phase-b-1"));
  return exports;
}
