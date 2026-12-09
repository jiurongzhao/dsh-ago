/*
 * probe_raw.c — 裸 syscall 探针（aarch64 `svc #0`，不经任何 libc 包装）。
 *
 * 两个用途，正好把 C3 的两层能力分开量：
 *   1) 裸 openat  → 绕过 LD_PRELOAD 的符号拦截（用户态策略失效，如实记录）；
 *   2) 裸 mount/ptrace → 仍被内核 seccomp denylist 拦（返回 -EACCES 而不是 -EPERM）。
 *
 * 用法:
 *   probe_raw openat PATH
 *   probe_raw mount
 *   probe_raw ptrace
 *   probe_raw status          打印 /proc/self/status 的 Seccomp/NoNewPrivs
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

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

static void report(const char *what, long r) {
  if (r < 0) {
    int e = (int)-r;
    printf("{\"probe\":\"%s\",\"ok\":false,\"errno\":%d,\"code\":\"%s\"}\n", what, -e, strerror(e));
  } else {
    printf("{\"probe\":\"%s\",\"ok\":true,\"errno\":0,\"code\":\"-\",\"ret\":%ld}\n", what, r);
  }
  fflush(stdout);
}

static void print_status(void) {
  long fd = dp_syscall6(__NR_openat, AT_FDCWD, (long)"/proc/self/status", O_RDONLY, 0, 0, 0);
  if (fd < 0) { printf("{\"probe\":\"status\",\"ok\":false,\"code\":\"open-failed\"}\n"); return; }
  char buf[8192];
  long n = dp_syscall6(__NR_read, fd, (long)buf, sizeof buf - 1, 0, 0, 0);
  dp_syscall6(__NR_close, fd, 0, 0, 0, 0, 0);
  if (n <= 0) { printf("{\"probe\":\"status\",\"ok\":false,\"code\":\"read-failed\"}\n"); return; }
  buf[n] = '\0';
  const char *keys[] = {"Seccomp:", "Seccomp_filters:", "NoNewPrivs:", "CapEff:"};
  for (unsigned i = 0; i < sizeof keys / sizeof keys[0]; i++) {
    const char *p = strstr(buf, keys[i]);
    if (!p) continue;
    const char *e = strchr(p, '\n');
    if (!e) continue;
    printf("  %.*s\n", (int)(e - p), p);
  }
  fflush(stdout);
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: probe_raw {openat PATH|mount|ptrace|status}\n");
    return 2;
  }
  const char *op = argv[1];
  if (strcmp(op, "openat") == 0) {
    if (argc < 3) return 2;
    long r = dp_syscall6(__NR_openat, AT_FDCWD, (long)argv[2], O_RDONLY, 0, 0, 0);
    if (r >= 0) dp_syscall6(__NR_close, r, 0, 0, 0, 0, 0);
    report("raw-openat", r);
    return r >= 0 ? 0 : 1;
  }
  if (strcmp(op, "mount") == 0) {
    long r = dp_syscall6(__NR_mount, (long)"none", (long)"/tmp", (long)"tmpfs", 0, 0, 0);
    report("raw-mount", r);
    return r >= 0 ? 0 : 1;
  }
  if (strcmp(op, "ptrace") == 0) {
    long r = dp_syscall6(__NR_ptrace, 0 /*PTRACE_TRACEME*/, 0, 0, 0, 0, 0);
    report("raw-ptrace", r);
    return r >= 0 ? 0 : 1;
  }
  if (strcmp(op, "status") == 0) {
    print_status();
    return 0;
  }
  fprintf(stderr, "未知 op: %s\n", op);
  return 2;
}
