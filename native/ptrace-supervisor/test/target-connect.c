/* target-connect.c — 取证 connect(203) 拦截：带超时地连一个数字地址 host:port，
 * 打印 connect() 的返回值与 errno（EACCES=13 即被 supervisor 拒）。 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc < 3) { fprintf(stderr, "usage: %s <ipv4> <port> [unixpath]\n", argv[0]); return 2; }
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) { perror("socket"); return 1; }
  struct sockaddr_in sa;
  memset(&sa, 0, sizeof(sa));
  sa.sin_family = AF_INET;
  sa.sin_port = htons((uint16_t)atoi(argv[2]));
  if (inet_pton(AF_INET, argv[1], &sa.sin_addr) != 1) { fprintf(stderr, "bad ipv4\n"); return 2; }
  struct timeval tv = { 2, 0 };
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
  errno = 0;
  int rc = connect(fd, (struct sockaddr *)&sa, sizeof(sa));
  int err = errno;
  printf("connect target=%s:%s rc=%d errno=%d(%s)\n", argv[1], argv[2], rc, err, strerror(err));
  fflush(stdout);
  close(fd);
  if (rc == 0) return 0;
  return err > 0 && err < 126 ? err : 1;
}
