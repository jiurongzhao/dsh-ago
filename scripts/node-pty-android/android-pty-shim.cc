// android-pty-shim.cc —— bionic/NDK 缺失的 openpty/login_tty/forkpty 实现。
//
// 背景：glibc 的 <pty.h> 提供 openpty(3)/forkpty(3)/login_tty(3)，Android bionic
// 没有 <pty.h>，libc.so 也不导出这三个符号（posix_openpt/grantpt/unlockpt/
// ptsname 从 API 21 起可用）。node-pty 的 src/unix/pty.cc 在 __linux__（含
// __ANDROID__）路径下调用 forkpty/openpty，因此用本 shim 补齐。
//
// 语义严格对齐 glibc：
//   openpty(amaster, aslave, name, termp, winp)
//     posix_openpt(O_RDWR|O_NOCTTY) → grantpt → unlockpt → ptsname_r →
//     open(slave, O_RDWR|O_NOCTTY) → tcsetattr(slave, termp) → TIOCSWINSZ。
//   login_tty(fd)
//     setsid → ioctl(fd, TIOCSCTTY, 0) → dup2 到 0/1/2 → close(fd)。
//   forkpty(amaster, name, termp, winp)
//     openpty → fork；子进程 close(master) + login_tty(slave) 后返回 0；
//     父进程 close(slave)、*amaster=master、返回 pid；失败时关闭两端返回 -1。
//
// 注意：fork 之后、exec 之前的子进程只允许 async-signal-safe 调用，本实现只用
// setsid/ioctl/dup2/close/write/_exit，不分配内存、不碰 stdio 缓冲。
//
// 编译时以 -I 本目录方式让 pty.cc 的 `#include <pty.h>` 命中随附的 pty.h。

#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/types.h>
#include <termios.h>
#include <unistd.h>

#include "pty.h"

extern "C" {

int openpty(int *amaster, int *aslave, char *name,
            const struct termios *termp, const struct winsize *winp) {
  if (amaster == nullptr || aslave == nullptr) {
    errno = EINVAL;
    return -1;
  }

  char slave_name[128];
  int master = posix_openpt(O_RDWR | O_NOCTTY);
  if (master == -1) return -1;
  if (grantpt(master) == -1 || unlockpt(master) == -1 ||
      ptsname_r(master, slave_name, sizeof(slave_name)) != 0) {
    int saved = errno;
    close(master);
    errno = saved ? saved : ENOENT;
    return -1;
  }

  int slave = open(slave_name, O_RDWR | O_NOCTTY);
  if (slave == -1) {
    int saved = errno;
    close(master);
    errno = saved;
    return -1;
  }

  if (termp != nullptr && tcsetattr(slave, TCSANOW, termp) == -1) {
    int saved = errno;
    close(master);
    close(slave);
    errno = saved;
    return -1;
  }
  if (winp != nullptr && ioctl(slave, TIOCSWINSZ, winp) == -1) {
    int saved = errno;
    close(master);
    close(slave);
    errno = saved;
    return -1;
  }

  if (name != nullptr) strcpy(name, slave_name);
  *amaster = master;
  *aslave = slave;
  return 0;
}

int login_tty(int fd) {
  if (setsid() == -1) return -1;
  if (ioctl(fd, TIOCSCTTY, 0) == -1) return -1;
  if (dup2(fd, STDIN_FILENO) == -1 || dup2(fd, STDOUT_FILENO) == -1 ||
      dup2(fd, STDERR_FILENO) == -1) {
    return -1;
  }
  if (fd > STDERR_FILENO) close(fd);
  return 0;
}

pid_t forkpty(int *amaster, char *name,
              const struct termios *termp, const struct winsize *winp) {
  int master = -1, slave = -1;
  if (openpty(&master, &slave, name, termp, winp) == -1) return -1;

  pid_t pid = fork();
  if (pid == -1) {
    int saved = errno;
    close(master);
    close(slave);
    errno = saved;
    return -1;
  }
  if (pid == 0) {
    // 子进程：slave 成为控制终端并占住 0/1/2；失败时把错误写到 slave（父进程
    // 可从 master 读到），再以非零码退出，与 glibc forkpty 的失败行为一致。
    close(master);
    if (login_tty(slave) == -1) {
      static const char msg[] = "forkpty: login_tty failed\n";
      ssize_t n = write(STDERR_FILENO, msg, sizeof(msg) - 1);
      (void)n;
      _exit(1);
    }
    return 0;
  }
  close(slave);
  if (amaster != nullptr) *amaster = master;
  return pid;
}

}  // extern "C"
