/*
 * probe-static-filter.c — 不依赖 addon 的 ground truth 探针。
 *
 * 直接用一个静态 seccomp BPF 过滤器在本进程上禁掉 execve/execveat，然后：
 *   1. 打印安装前后的 Seccomp / NoNewPrivs 状态
 *   2. 调用 execl("/bin/ls") 观察真实返回的 errno
 *   3. 验证非目标 syscall（open/read）仍然可用
 *
 * 编译: gcc -O2 -o /tmp/probe-static-filter test/probe-static-filter.c
 */

#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

#if defined(__aarch64__)
#define PROBE_ARCH AUDIT_ARCH_AARCH64
#elif defined(__x86_64__)
#define PROBE_ARCH AUDIT_ARCH_X86_64
#else
#error "unsupported arch in probe"
#endif

static void dump_status(const char* tag) {
  FILE* f = fopen("/proc/self/status", "r");
  if (!f) {
    printf("[%s] /proc/self/status open failed: %s\n", tag, strerror(errno));
    return;
  }
  char line[256];
  while (fgets(line, sizeof(line), f)) {
    if (strncmp(line, "Seccomp:", 8) == 0 || strncmp(line, "NoNewPrivs:", 11) == 0 ||
        strncmp(line, "Seccomp_filters:", 16) == 0) {
      printf("[%s] %s", tag, line);
    }
  }
  fclose(f);
}

static void report_prctl(const char* tag) {
  int rc = prctl(PR_GET_SECCOMP, 0, 0, 0, 0);
  if (rc < 0) {
    printf("[%s] prctl(PR_GET_SECCOMP) = -1 errno=%d (%s)\n", tag, errno, strerror(errno));
  } else {
    printf("[%s] prctl(PR_GET_SECCOMP) = %d\n", tag, rc);
  }
  errno = 0;
  rc = prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0);
  if (rc < 0) {
    printf("[%s] prctl(PR_GET_NO_NEW_PRIVS) = -1 errno=%d (%s)\n", tag, errno,
           strerror(errno));
  } else {
    printf("[%s] prctl(PR_GET_NO_NEW_PRIVS) = %d\n", tag, rc);
  }
  errno = 0;
}

int main(void) {
  printf("== probe-static-filter ==\n");
  printf("arch constant: 0x%lx\n", (unsigned long)PROBE_ARCH);
  report_prctl("before");
  dump_status("before");

  struct sock_filter filter[] = {
      /* arch check */
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PROBE_ARCH, 1, 0),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
      /* nr */
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
      /* deny execve */
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_execve, 0, 1),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EACCES & SECCOMP_RET_DATA)),
#ifdef SYS_execveat
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_execveat, 0, 1),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EACCES & SECCOMP_RET_DATA)),
#endif
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog prog = {
      .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
      .filter = filter,
  };

  errno = 0;
  int rc = prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
  printf("prctl(PR_SET_NO_NEW_PRIVS, 1) = %d errno=%d (%s)\n", rc, errno, strerror(errno));
  if (rc != 0) {
    printf("RESULT: cannot set NO_NEW_PRIVS -> seccomp install impossible\n");
    return 2;
  }

  errno = 0;
  rc = prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog);
  printf("prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, len=%u) = %d errno=%d (%s)\n",
         prog.len, rc, errno, strerror(errno));
  if (rc != 0) {
    printf("RESULT: seccomp filter installation REJECTED (errno=%d %s)\n", errno,
           strerror(errno));
    dump_status("after-failed");
    return 3;
  }
  printf("RESULT: seccomp filter installed OK\n");
  report_prctl("after");
  dump_status("after");

  /* 非目标 syscall 必须仍然可用 */
  errno = 0;
  int fd = open("/proc/self/status", O_RDONLY);
  printf("open(\"/proc/self/status\") = %d errno=%d (%s)\n", fd, errno, strerror(errno));
  if (fd >= 0) close(fd);

  /* 目标 syscall: execve 应被拦下 */
  errno = 0;
  execl("/bin/ls", "ls", (char*)NULL);
  printf("execl(\"/bin/ls\") returned errno=%d (%s)  <- if EACCES, filter worked\n", errno,
         strerror(errno));
  return (errno == EACCES) ? 0 : 4;
}
