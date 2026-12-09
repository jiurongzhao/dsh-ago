/* target-threads.c — 取证「多线程也被跟」：N 个 pthread 各自 open 同一路径，逐个报 errno。 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static const char *g_path;
static int g_write;

static void *worker(void *arg) {
  long id = (long)arg;
  errno = 0;
  int fd = open(g_path, g_write ? (O_WRONLY | O_CREAT | O_TRUNC) : O_RDONLY, 0600);
  int err = errno;
  printf("thread=%ld path=%s fd=%d errno=%d\n", id, g_path, fd, err);
  fflush(stdout);
  if (fd >= 0) close(fd);
  return (void *)(long)err;
}

int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s <path> [threads] [w]\n", argv[0]); return 2; }
  g_path = argv[1];
  int n = argc > 2 ? atoi(argv[2]) : 4;
  g_write = argc > 3 && argv[3][0] == 'w';
  if (n <= 0 || n > 64) n = 4;
  pthread_t tids[64];
  for (int i = 0; i < n; i++) {
    if (pthread_create(&tids[i], NULL, worker, (void *)(long)i) != 0) { perror("pthread_create"); return 1; }
  }
  int denied = 0, allowed = 0;
  for (int i = 0; i < n; i++) {
    void *ret = NULL;
    pthread_join(tids[i], &ret);
    long err = (long)ret;
    if (err == EACCES) denied++;
    else if (err == 0) allowed++;
  }
  printf("threads=%d denied=%d allowed=%d\n", n, denied, allowed);
  fflush(stdout);
  return denied == n ? 13 : 0;
}
