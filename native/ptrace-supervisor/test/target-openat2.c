/* target-openat2.c — 用裸 syscall 走 openat2(437)，取证「openat2 也被拦」。 */
#define _GNU_SOURCE
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <sys/syscall.h>
#include <stdint.h>

struct open_how_min { uint64_t flags; uint64_t mode; uint64_t resolve; };

int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s <path>\n", argv[0]); return 2; }
  struct open_how_min how = { 0, 0, 0 };
  errno = 0;
#if defined(__aarch64__)
  long fd = syscall(437, -100 /*AT_FDCWD*/, argv[1], &how, sizeof(how));
#else
  long fd = syscall(437, -100, argv[1], &how, sizeof(how));
#endif
  int err = errno;
  printf("openat2 path=%s fd=%ld errno=%d(%s)\n", argv[1], fd, err, strerror(err));
  fflush(stdout);
  if (fd >= 0) close((int)fd);
  return fd >= 0 ? 0 : (err > 0 && err < 126 ? err : 1);
}
