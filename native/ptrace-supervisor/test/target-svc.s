// 裸 svc 目标：不链接 libc、没有动态 loader，自己直接 svc #0 发 openat。
// 退出码：openat 成功后为 0（被拒则为 errno，例如 13=EACCES），用来证明
// supervisor 拦的是**内核 syscall 入口**本身（跟 libc 包装、静态/动态链接都无关）。
    .section .text
    .global _start
_start:
    mov     x0, #-100               // AT_FDCWD
    adr     x1, path
    mov     x2, #0                  // O_RDONLY
    mov     x3, #0
    mov     x8, #56                 // __NR_openat
    svc     #0
    tbnz    x0, #63, 1f             // 负数 = -errno
    mov     x0, #0
    b       2f
1:  neg     x0, x0
2:  mov     x8, #93                 // __NR_exit
    svc     #0
    .section .rodata
path:
    .asciz "/etc/hostname"
