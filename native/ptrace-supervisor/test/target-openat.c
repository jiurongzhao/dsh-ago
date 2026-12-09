/* target-openat.c — 静态链接的取证目标：按 argv 打开一个路径，把 errno 打到 stderr 并以 errno 退出。
 * 静态链接是为了让「拒绝」的证据来自**目标自己那次 open**（EACCES），而不是动态加载器被拦导致的
 * 启动失败。用法: target-openat <path> [r|w|rw]  （默认 r；rw = O_RDWR） */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s <path> [r|w|rw]\n", argv[0]); return 2; }
  const char *mode = argc > 2 ? argv[2] : "r";
  int flags = O_RDONLY;
  if (strcmp(mode, "w") == 0) flags = O_WRONLY | O_CREAT | O_TRUNC;
  else if (strcmp(mode, "rw") == 0) flags = O_RDWR;
  errno = 0;
  int fd = open(argv[1], flags, 0600);
  int err = errno;
  printf("openat path=%s mode=%s fd=%d errno=%d(%s)\n", argv[1], mode, fd, err, strerror(err));
  fflush(stdout);
  if (fd >= 0) close(fd);
  return fd >= 0 ? 0 : (err > 0 && err < 126 ? err : 1);
}
