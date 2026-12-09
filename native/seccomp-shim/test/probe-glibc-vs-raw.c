/*
 * probe-glibc-vs-raw.c — 归因实验：同一个 prctl 调用，走 glibc 符号 vs 走裸 svc。
 *
 * 本容器（Cortex glibc 用户态）在环境里注入了 LD_PRELOAD=libcortex-hook.so，
 * 该 hook 导出了 prctl / seccomp / syscall 符号。本探针用 dladdr 判断 `prctl`
 * 到底绑定到了哪个共享库，并把「glibc 路径」和「裸 svc 路径」的结果并排打印，
 * 从而判断 seccomp 安装失败究竟来自内核还是来自容器 hook。
 *
 * 编译: gcc -O2 -o build/probe-glibc-vs-raw test/probe-glibc-vs-raw.c -ldl
 */

#define _GNU_SOURCE
#include <errno.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>

#if defined(__aarch64__)
#include <dlfcn.h>
#include <linux/audit.h>
#define PROBE_ARCH AUDIT_ARCH_AARCH64
#define NR_prctl 167
#else
#error "probe-glibc-vs-raw is aarch64-only"
#endif

static long raw6(long nr, long a0, long a1, long a2, long a3, long a4, long a5) {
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
}

#define raw3(nr, a0, a1, a2) raw6((nr), (a0), (a1), (a2), 0, 0, 0)

static long raw_get_seccomp(void) { return raw3(NR_prctl, PR_GET_SECCOMP, 0, 0); }
static long raw_get_nnp(void) { return raw3(NR_prctl, PR_GET_NO_NEW_PRIVS, 0, 0); }

int main(void) {
  /* 这个 `prctl` 调用会绑定到哪个库？ */
  void* self = (void*)(uintptr_t)&prctl;
  Dl_info info;
  if (dladdr(self, &info)) {
    printf("dladdr(prctl) -> %s | symbol=%s | base=%p\n", info.dli_fname ? info.dli_fname : "?",
           info.dli_sname ? info.dli_sname : "?", info.dli_fbase);
  } else {
    printf("dladdr(prctl) failed\n");
  }

  struct sock_filter filter[] = {
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PROBE_ARCH, 1, 0),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 221, 0, 1),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (13 & SECCOMP_RET_DATA)),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog prog = {
      .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
      .filter = filter,
  };

  printf("kernel truth before: RAW PR_GET_SECCOMP=%ld RAW PR_GET_NO_NEW_PRIVS=%ld\n",
         raw_get_seccomp(), raw_get_nnp());

  /* A) glibc 路径：先 SET_NO_NEW_PRIVS，再 SET_SECCOMP */
  errno = 0;
  long rc = prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
  printf("A1 glibc prctl(PR_SET_NO_NEW_PRIVS,1) -> %ld errno=%d(%s)\n", rc, errno,
         strerror(errno));
  printf("A2 kernel 侧真实 no_new_privs = %ld  <- 若为 0 则 glibc 路径没有真正生效\n",
         raw_get_nnp());
  errno = 0;
  rc = prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog);
  printf("A3 glibc prctl(PR_SET_SECCOMP,FILTER) -> %ld errno=%d(%s)\n", rc, errno,
         strerror(errno));
  printf("A4 kernel 侧真实 seccomp mode = %ld  <- 若为 0 则 glibc 路径没有真正生效\n",
         raw_get_seccomp());

  /* B) 裸 svc 路径：重新来一遍（若 A 已装成功则这次会叠加第二层 filter，仍然合法） */
  rc = raw3(NR_prctl, PR_SET_NO_NEW_PRIVS, 1, 0);
  printf("B1 raw  prctl(PR_SET_NO_NEW_PRIVS,1) -> %ld\n", rc);
  rc = raw3(NR_prctl, PR_SET_SECCOMP, SECCOMP_MODE_FILTER, (long)&prog);
  printf("B2 raw  prctl(PR_SET_SECCOMP,FILTER) -> %ld%s\n", rc,
         rc < 0 ? " (kernel -errno)" : "  <-- INSTALLED");
  printf("B3 kernel 侧真实 seccomp mode = %ld\n", raw_get_seccomp());

  FILE* f = fopen("/proc/self/status", "r");
  if (f) {
    char line[256];
    while (fgets(line, sizeof(line), f)) {
      if (!strncmp(line, "Seccomp", 7) || !strncmp(line, "NoNewPrivs", 10))
        printf("B4 %s", line);
    }
    fclose(f);
  }
  return 0;
}
