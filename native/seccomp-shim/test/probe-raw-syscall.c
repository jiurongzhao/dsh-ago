/*
 * probe-raw-syscall.c — 绕过 glibc/预加载 hook 的「裸内核」探针。
 *
 * 背景：本机容器的 glibc 层被 LD_PRELOAD=/.../libcortex-hook.so 注入（该 hook 导出
 * prctl / seccomp / syscall 三个符号）。要区分「内核拒绝了过滤器」与「hook 伪造了
 * 结果」，必须完全不经过 glibc 与预加载：本探针用静态链接 + aarch64 `svc #0`
 * 直接发起 syscall。
 *
 * 注意：prctl 的 5 个参数每个都会被内核校验（例如 PR_SET_NO_NEW_PRIVS 要求
 * arg2..arg5 恰好为 (1,0,0,0)），所以 asm 里必须把 x0..x5 全部显式置零，
 * 否则拿到的是假的 EINVAL。
 *
 * 编译: gcc -O2 -static -o build/probe-raw-syscall test/probe-raw-syscall.c
 */

#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>

#if !defined(__aarch64__)
#error "probe-raw-syscall is aarch64-only (svc #0 asm)"
#endif

#define NR_prctl 167
#define NR_seccomp 277
#define NR_execve 221

#define PROBE_ARCH AUDIT_ARCH_AARCH64

#define PR_SET_NO_NEW_PRIVS_ 38
#define PR_GET_NO_NEW_PRIVS_ 39
#define PR_SET_SECCOMP_ 22
#define PR_GET_SECCOMP_ 21

#define SECCOMP_SET_MODE_FILTER_ 1
#define SECCOMP_GET_ACTION_AVAIL_ 2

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

static void raw_report(const char* tag) {
  long rc = raw3(NR_prctl, PR_GET_SECCOMP_, 0, 0);
  printf("[%s] RAW prctl(PR_GET_SECCOMP)      -> %ld%s\n", tag, rc,
         rc < 0 ? " (kernel -errno)" : "");
  rc = raw3(NR_prctl, PR_GET_NO_NEW_PRIVS_, 0, 0);
  printf("[%s] RAW prctl(PR_GET_NO_NEW_PRIVS) -> %ld%s\n", tag, rc,
         rc < 0 ? " (kernel -errno)" : "");
}

static void dump_status(const char* tag) {
  FILE* f = fopen("/proc/self/status", "r");
  if (!f) return;
  char line[256];
  while (fgets(line, sizeof(line), f)) {
    if (!strncmp(line, "Seccomp:", 8) || !strncmp(line, "NoNewPrivs:", 11) ||
        !strncmp(line, "Seccomp_filters:", 16)) {
      printf("[%s] %s", tag, line);
    }
  }
  fclose(f);
}

int main(void) {
  printf("== probe-raw-syscall (static link + svc #0, bypasses LD_PRELOAD hook) ==\n");
  printf("arch=0x%lx NR_prctl=%d NR_seccomp=%d NR_execve=%d\n", (unsigned long)PROBE_ARCH,
         NR_prctl, NR_seccomp, NR_execve);
  raw_report("000-before");
  dump_status("000-before");

  /* 1) seccomp(2) 是否存在：SECCOMP_GET_ACTION_AVAIL 不改状态 */
  unsigned int action = SECCOMP_RET_ERRNO;
  long rc = raw3(NR_seccomp, SECCOMP_GET_ACTION_AVAIL_, 0, (long)&action);
  printf("1) RAW seccomp(SECCOMP_GET_ACTION_AVAIL, 0, ERRNO) -> %ld%s\n", rc,
         rc < 0 ? " (kernel -errno)" : "");

  /* 2) PR_SET_NO_NEW_PRIVS(1) */
  rc = raw3(NR_prctl, PR_SET_NO_NEW_PRIVS_, 1, 0);
  printf("2) RAW prctl(PR_SET_NO_NEW_PRIVS, 1) -> %ld%s\n", rc,
         rc < 0 ? " (kernel -errno)" : "");
  raw_report("002-after-nnp");

  struct sock_filter filter[] = {
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PROBE_ARCH, 1, 0),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NR_execve, 0, 1),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (13 & SECCOMP_RET_DATA)),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog prog = {
      .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
      .filter = filter,
  };

  /* 3) prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER) */
  rc = raw3(NR_prctl, PR_SET_SECCOMP_, SECCOMP_MODE_FILTER, (long)&prog);
  printf("3) RAW prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, len=%u) -> %ld%s\n", prog.len,
         rc, rc < 0 ? " (kernel -errno)" : "  <-- INSTALLED");
  if (rc < 0) printf("   kernel errno = %ld (%s)\n", -rc, strerror((int)-rc));

  /* 4) seccomp(SECCOMP_SET_MODE_FILTER) 兜底 */
  long rc2 = raw3(NR_seccomp, SECCOMP_SET_MODE_FILTER_, 0, (long)&prog);
  printf("4) RAW seccomp(SECCOMP_SET_MODE_FILTER, 0, len=%u) -> %ld%s\n", prog.len, rc2,
         rc2 < 0 ? " (kernel -errno)" : "  <-- INSTALLED");
  if (rc2 < 0) printf("   kernel errno = %ld (%s)\n", -rc2, strerror((int)-rc2));

  raw_report("005-after-install");
  dump_status("005-after-install");

  /* D) 若已成功装上，execve 必须被拦（用裸 syscall 观察） */
  if (rc >= 0 || rc2 >= 0) {
    long x = raw3(NR_execve, (long)"/bin/ls", 0, 0);
    printf("5) RAW execve(\"/bin/ls\") -> %ld%s\n", x,
           x < 0 ? "  <-- BLOCKED by static filter" : "  <-- not blocked");
  } else {
    printf("5) 过滤器未安装，无法验证 execve 拦截\n");
  }

  /*
   * 6) asm 管道自检：证明 svc #0 的号是对的（不是我们把号传错了）。
   *    __NR_getpid = 172（aarch64 generic table），应该返回 >0 的 pid；
   *    不存在的号 9999 应该返回 -ENOSYS。
   */
  long pid = raw3(172, 0, 0, 0);
  long bogus = raw3(9999, 0, 0, 0);
  printf("6) RAW getpid(172) -> %ld (>0 说明 svc 管道正确)   RAW bogus(9999) -> %ld (应为 -38 ENOSYS)\n",
         pid, bogus);

  /* 邻号验证：asm-generic 表里 __NR_getrandom=278 紧邻 __NR_seccomp=277。
     278 正常、277 返回 ENOSYS ⇒ 是内核裁掉了 seccomp(2)，不是我们把号传错。 */
  char rndbuf[8] = {0};
  long gr = raw6(278, (long)rndbuf, 8, 0, 0, 0, 0);
  printf("7) RAW getrandom(278) -> %ld (>0 说明 277 的邻号正常，ENOSYS 是内核真实缺 syscall)\n",
         gr);
  return 0;
}
