/*
 * probe_libc.c — 走 libc 符号（PLT → LD_PRELOAD 拦截点）的策略探针。
 *
 * 用法:
 *   probe_libc read  PATH             open(PATH, O_RDONLY)
 *   probe_libc write PATH TEXT        open(PATH, O_WRONLY|O_CREAT|O_TRUNC, 0644)
 *   probe_libc fopen PATH             fopen(PATH, "r")   ← glibc 内部调用，不经 PLT
 *   probe_libc connect HOST PORT      connect() 到数值地址
 *   probe_libc exec  PATH             execve(PATH, ...)
 *   probe_libc stat  PATH             stat()  ← 本层策略不覆盖，作为反例
 *
 * 输出一行 JSON，便于脚本抓取：{"op":..., "target":..., "ok":..., "errno":..., "code":"..."}
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

extern char **environ;

static const char *errname(int e) { return strerror(e); }

static void emit(const char *op, const char *target, int ok, int e) {
  printf("{\"op\":\"%s\",\"target\":\"%s\",\"ok\":%s,\"errno\":%d,\"code\":\"%s\"}\n", op, target,
         ok ? "true" : "false", ok ? 0 : -e, ok ? "-" : errname(e));
  fflush(stdout);
}

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "usage: probe_libc {read|write|fopen|connect|exec|stat} TARGET [ARG]\n");
    return 2;
  }
  const char *op = argv[1];
  const char *tgt = argv[2];

  if (strcmp(op, "read") == 0) {
    int fd = open(tgt, O_RDONLY);
    if (fd < 0) { emit("read", tgt, 0, errno); return 1; }
    char buf[64];
    ssize_t n = read(fd, buf, sizeof buf - 1);
    if (n < 0) { emit("read", tgt, 0, errno); close(fd); return 1; }
    buf[n] = '\0';
    for (ssize_t i = 0; i < n; i++) if (buf[i] == '\n') buf[i] = ' ';
    close(fd);
    printf("{\"op\":\"read\",\"target\":\"%s\",\"ok\":true,\"errno\":0,\"code\":\"-\",\"data\":\"%s\"}\n",
           tgt, buf);
    return 0;
  }
  if (strcmp(op, "write") == 0) {
    int fd = open(tgt, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) { emit("write", tgt, 0, errno); return 1; }
    ssize_t n = write(fd, "dshago\n", 7);
    close(fd);
    emit("write", tgt, n == 7, n == 7 ? 0 : errno);
    return n == 7 ? 0 : 1;
  }
  if (strcmp(op, "fopen") == 0) {
    FILE *f = fopen(tgt, "r");
    if (!f) { emit("fopen", tgt, 0, errno); return 1; }
    char buf[64];
    size_t n = fread(buf, 1, sizeof buf - 1, f);
    buf[n] = '\0';
    for (size_t i = 0; i < n; i++) if (buf[i] == '\n') buf[i] = ' ';
    fclose(f);
    printf("{\"op\":\"fopen\",\"target\":\"%s\",\"ok\":true,\"errno\":0,\"code\":\"-\",\"data\":\"%s\"}\n",
           tgt, buf);
    return 0;
  }
  if (strcmp(op, "connect") == 0) {
    if (argc < 4) { fprintf(stderr, "connect 需要 PORT\n"); return 2; }
    int port = atoi(argv[3]);
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) { emit("connect", tgt, 0, errno); return 1; }
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_port = htons((unsigned short)port);
    if (inet_pton(AF_INET, tgt, &sa.sin_addr) != 1) { fprintf(stderr, "bad addr\n"); return 2; }
    char desc[128];
    snprintf(desc, sizeof desc, "%s:%d", tgt, port);
    if (connect(fd, (struct sockaddr *)&sa, sizeof sa) != 0) {
      int e = errno;
      emit("connect", desc, 0, e);
      close(fd);
      return 1;
    }
    close(fd);
    emit("connect", desc, 1, 0);
    return 0;
  }
  if (strcmp(op, "exec") == 0) {
    char *args[] = {(char *)tgt, NULL};
    execve(tgt, args, environ);
    emit("exec", tgt, 0, errno);
    return 1;
  }
  if (strcmp(op, "stat") == 0) {
    struct stat st;
    if (stat(tgt, &st) != 0) { emit("stat", tgt, 0, errno); return 1; }
    printf("{\"op\":\"stat\",\"target\":\"%s\",\"ok\":true,\"errno\":0,\"code\":\"-\",\"size\":%lld}\n",
           tgt, (long long)st.st_size);
    return 0;
  }
  fprintf(stderr, "未知 op: %s\n", op);
  return 2;
}
