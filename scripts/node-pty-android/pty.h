// pty.h —— bionic/NDK 缺失的 <pty.h> 替身。
// 构建时以 `-I scripts/node-pty-android` 让 pty.cc 的 `#include <pty.h>` 命中本文件；
// 对应实现见同目录 android-pty-shim.cc。仅声明 glibc <pty.h> 中 node-pty 用到的
// 三个函数，签名与 glibc 一致（const 限定亦相同）。

#ifndef DSH_ANDROID_PTY_SHIM_H
#define DSH_ANDROID_PTY_SHIM_H

#include <sys/types.h>
#include <termios.h>

struct winsize;  // <sys/ioctl.h> 提供定义；此处前置声明避免重复包含。

#ifdef __cplusplus
extern "C" {
#endif

int openpty(int *amaster, int *aslave, char *name,
            const struct termios *termp, const struct winsize *winp);

int login_tty(int fd);

pid_t forkpty(int *amaster, char *name,
              const struct termios *termp, const struct winsize *winp);

#ifdef __cplusplus
}  // extern "C"
#endif

#endif  // DSH_ANDROID_PTY_SHIM_H
