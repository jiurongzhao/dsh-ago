/* 静态启动器：execv(argv[1], &argv[1])；顺手清掉容器注入的 LD_*（会让 bionic 找错 libc）。 */
#include <unistd.h>
#include <stdlib.h>
#include <stdio.h>
int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s <prog> [args...]\n", argv[0]); return 2; }
  unsetenv("LD_LIBRARY_PATH");
  unsetenv("LD_PRELOAD");
  execv(argv[1], &argv[1]);
  perror("execv");
  return 127;
}
