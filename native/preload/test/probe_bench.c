/*
 * probe_bench.c — 开销量测：同一路径 openat+close 循环。
 *
 *   probe_bench libc PATH N   经 libc 符号（被 LD_PRELOAD 拦截 + 策略判定 + realpath）
 *   probe_bench raw  PATH N   裸 svc（无拦截；对照基线）
 *   probe_bench realpath PATH N  只跑 realpath（拆出解析成本）
 *
 * 输出: 每行 {"mode":...,"n":...,"total_ns":...,"ns_per_op":...}，最后一行 summary。
 */
#define _GNU_SOURCE
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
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

static long now_ns(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1000000000L + ts.tv_nsec;
}

int main(int argc, char **argv) {
  if (argc < 4) {
    fprintf(stderr, "usage: probe_bench {libc|raw|realpath} PATH N\n");
    return 2;
  }
  const char *mode = argv[1];
  const char *path = argv[2];
  long n = atol(argv[3]);
  if (n <= 0) return 2;

  long t0 = now_ns();
  long ok = 0, fail = 0;
  for (long i = 0; i < n; i++) {
    if (strcmp(mode, "libc") == 0) {
      int fd = open(path, O_RDONLY);
      if (fd >= 0) { ok++; close(fd); } else fail++;
    } else if (strcmp(mode, "raw") == 0) {
      long fd = dp_syscall6(__NR_openat, AT_FDCWD, (long)path, O_RDONLY, 0, 0, 0);
      if (fd >= 0) { ok++; dp_syscall6(__NR_close, fd, 0, 0, 0, 0, 0); } else fail++;
    } else if (strcmp(mode, "realpath") == 0) {
      char buf[PATH_MAX];
      if (realpath(path, buf)) ok++; else fail++;
    } else {
      fprintf(stderr, "未知 mode: %s\n", mode);
      return 2;
    }
  }
  long dt = now_ns() - t0;
  printf("{\"mode\":\"%s\",\"n\":%ld,\"ok\":%ld,\"fail\":%ld,\"total_ns\":%ld,"
         "\"ns_per_op\":%.1f}\n",
         mode, n, ok, fail, dt, (double)dt / (double)n);
  return 0;
}
