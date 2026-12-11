# PRoot 深度优化设计（Termux 底层）

> 状态：设计稿 v2（2026-12-11）。基于 P1 跑通结果，面向"深度优化 Termux 底层"。
> 原则：先测量、再优化；所有优化可回退。

## 1. 当前链路（P1 实测）

```
App(uid 10104)
 └─ proot（Termux 5.1.107, bionic）
     ├─ loader（libexec/proot/loader, TRACEE 注入）
     ├─ ptrace 拦截 syscall
     ├─ 路径翻译（guest /bin/x → rootfs/bin/x）
     └─ execve("/bin/busybox") → Alpine 3.20.3 (musl)
```

- 端到端（HTTP→proot→sh→uname→cat）：**~111ms**；
- 失败根因已排除：loader 缺失、绝对符号链接、PATH 空。

## 2. PRoot 开销构成（待实测拆分）

| 开销 | 说明 | 优化方向 |
|---|---|---|
| loader 启动 | TRACEE 注入 + ptrace attach | 减少注入步骤、预热 |
| syscall trap | 每条被拦截 syscall 两次上下文切换 | seccomp 预过滤，只 trap 路径类 |
| 路径翻译 | canonicalize + 哈希查找 | 缓存调优、减少字符串操作 |
| execve | 动态 loader 解析 + 路径重写 | 静态 busybox、减少 exec 次数 |
| 文件 IO | 每次 open/stat 翻译 | 绑定目录、相对链接 |
| 输出/终端 | pty 代理 | 静态 shim |

## 3. 可借鉴的系统/论文

| 来源 | 借鉴点 | 落地 |
|---|---|---|
| **gVisor / Sentry** | syscall dispatch table、用户态内核、地址空间隔离 | 设计参考，不移植 |
| **Dune (OSDI'12)** | 进程级特权 CPU 特性、轻量隔离 | 思路参考 |
| **seccomp user notification** | 内核把 syscall 交给用户态，替代 ptrace 双切换 | 重点 PoC |
| **fakechroot / LD_PRELOAD** | 用户态路径改写，命中即绕过 ptrace | 高频路径 shim |
| **proot-rs** | Rust 重写，减少解释器开销 | 备选实现 |
| **Landlock LSM** | 无 root 文件限制 | 安全增强（可选） |
| **musl static** | 无动态 loader、启动快 | 热工具静态化 |
| **Page cache / readahead** | rootfs 首次访问慢 | 预读、预热 |

## 4. 优化清单（按收益/风险）

### O1. seccomp 预过滤（收益高，风险中）
- 让 proot 只 ptrace 必要 syscall（open/stat/exec/access/readlink…）；
- 其他 syscall 直接放行（PRoot 已支持部分过滤器；需确认版本行为）；
- 目标：trap 次数下降 50%+。

### O2. 路径翻译缓存调优（收益中，风险低）
- 正/负缓存、LRU、避免重复 canonicalize；
- 统计命中率（proot `PROOT_VERBOSE`/自建 patch）。

### O3. 相对符号链接 + 静态热工具（收益中，风险低）
- rootfs 全量符号链接相对化（打包脚本）；
- busybox 静态版 / musl 静态核心工具，减少 loader exec。

### O4. 绑定目录减少翻译（收益中，风险低）
- `-b /proc -b /dev -b /sys -b /sdcard`；
- 常用数据目录绑定，避免深层路径翻译。

### O5. execve 优化（收益中，风险中）
- shell 用静态 busybox；避免每次命令走动态 loader；
- 合并脚本、减少 fork/exec 次数。

### O6. CPU/调度（收益低，风险低）
- 前台服务 + 大核亲和（taskset）；
- 关闭省电限制。

### O7. IO 优化（收益中，风险低）
- rootfs 放内部存储；首次访问预热（cat 全量）；
- 避免 F2FS 同步抖动。

### O8. 用户态路径 shim（收益视命中率，风险高）
- LD_PRELOAD 拦截 open/stat/execve，命中高频路径直接改写；
- 与 proot 共存需谨慎（符号冲突/递归）。

## 5. 基准方法

### 微基准
- syscall 延迟：`open/stat/execve/fork` 各 10k 次，proot vs 原生；
- 路径翻译命中率。

### 宏基准
- `busybox sh -c true` 启动 ×100；
- Alpine `node -v` / `apk add` / 小 C 编译；
- IO：dd 1GB 写/读、tar 解压；
- 与 bionic 原生对比。

### 变量控制
- 固定 CPU、关省电、10 次取中位数、置信区间。

## 6. 预期指标

| 指标 | 目标 |
|---|---|
| proot sh 启动 | ≤200ms（当前端到端 111ms 含 HTTP） |
| 路径翻译命中率 | ≥90% |
| syscall trap 减少 | ≥50% |
| proot 内 node 启动 | ≤2× bionic |
| IO | ≥60% 原生 |

## 7. 阶段

- P2.1 拆分 proot 开销（loader/trap/翻译/exec）；
- P2.2 O1+O2+O3 实现并对比；
- P2.3 O4~O7；
- P3 集成 APK（proot+loader+libs+rootfs，前台服务）。

> 若 O1/O8 收益不足，接受 Termux 级性能，不再深入内核级改造。

## 8. P2.1 基准结果（2026-12-11，App uid，云手机）

方法：App 内 `/linux-bench` 接口，ProcessBuilder 计时，取 5–10 次中位数。

| 项 | 中位数 |
|---|---|
| 直接运行静态 hello（基线进程启动） | 101 ms |
| proot + busybox true | 107 ms |
| proot + busybox uname | 107 ms |
| 原生静态 busybox `find rootfs -type f` | 103 ms |
| proot 内 `find / -type f` | 121 ms |

### 解读
- **纯启动开销很小**：proot 比直接执行只多 ~6ms（约 6%），因为 Android 进程创建本身 ~100ms；
- **syscall 密集负载有明显翻译成本**：同一棵树 find，扣除 ~101ms 进程启动后，
  - 原生实际工作 ≈ 2ms；
  - proot 实际工作 ≈ 20ms；
  - 即路径翻译使 syscall 密集小任务慢约 **10×**（绝对时间 +18ms）。
- 结论：**优化应聚焦 syscall/路径翻译（O1/O2/O4），而不是启动**；
  产品上应尽量**复用长驻 shell/daemon**，避免每次命令 100ms 进程启动。

### 下一步
- O1 seccomp 预过滤：目标 trap 次数 -50%；
- O2 路径缓存调优；
- O3 静态热工具 + 相对链接（已部分做）；
- 重跑本基准对比。

## 9. P2.2 基准：seccomp 加速验证（2026-12-11）

| 配置 | `find / -type f` 中位数 |
|---|---|
| proot 默认（seccomp 加速启用） | **121 ms** |
| `PROOT_NO_SECCOMP=1`（关闭） | **133 ms** |

- 结论：**PRoot 自带 seccomp 加速默认开启**，关闭后慢约 **9%**；
- 因此 O1 不是"新增优化"，而是**确保不误关**；进一步下降需要改 PRoot 源码（调整 syscall 过滤集/缓存），成本高；
- 路径缓存：该 PRoot 版本无对外开关（只在源码内部），暂不做；
- 已验证 O3：静态 busybox 原生 find 103ms vs proot 121ms，静态工具可降低 exec/loader 开销。

### P2 小结
1. proot 启动开销低（+6ms），主要成本在 **Android 进程创建（~100ms）**；
2. syscall 密集任务翻译开销 ~10×（小任务绝对 +18ms）；
3. seccomp 默认已启用，再优化需改源码；
4. 产品层最有效：**长驻 daemon/复用 shell** + **静态热工具** + **绑定目录**。

### 下一步（P3）
- 集成：assets 放 `proot`、`loader/loader32`、`libtalloc`、`libandroid-shmem`、`rootfs.tar.zst`；
- App 首启解压（app 自己解压 → 正确 SELinux 上下文）；
- 启动环境：`LD_LIBRARY_PATH`、`PROOT_LOADER`、`TMPDIR/PROOT_TMP_DIR`、`PATH`；
- 前台服务保活 + 设置页 Linux 环境管理（状态/重装/换源）。

## 10. P3 集成完成（2026-12-11）

### 实现
- 新增 `scripts/pack-linux.sh`：可复现地下载 Alpine 3.20.3 + Termux proot/libtalloc/shmem + busybox-static，
  生成 `app/src/main/assets/linux-payload.tar.gz`（**4.6MB**）；
  - rootfs 内所有绝对符号链接**统一改写为相对链接**；
- 新增 `app/src/main/java/com/dshago/LinuxEnvironment.kt`：
  - 首启在后台解压 `linux-payload.tar.gz` → `files/linux/`；
  - `.ready` 版本标记，资产升级会重新解压；
  - App 自己解压 → SELinux 上下文天然正确（无需 root/chcon）；
- 调试接口改为优先使用 `files/linux`（保留 linux-poc 回退）；
- 环境变量：`PROOT_LOADER`、`LD_LIBRARY_PATH=<dir>/lib:<dir>`、`TMPDIR/PROOT_TMP_DIR`。

### 实测（云手机，App uid 10104，无 root）
```
Linux localhost 5.10.134-... aarch64 Linux
3.20.3
uid=10104 gid=10104 groups=3003,9997,20104,50104
```
- APK：190,561,307 → **191,220,763 B**（+4.6MB payload）；
- 解压后：`files/linux/{proot,busybox-static,lib/,libexec/proot/,rootfs/}`。

### 已具备
- proot + Alpine 完整 Linux 环境随 APK 分发；
- 前台服务 `DshServerService` 已存在（dataSync 类型），保活 node；
- 剩余：设置页"Linux 环境"管理 UI（状态/重装/换源）、把 Linux 环境接入 DSH 终端/工具链。

## 11. P3.1 设置页管理（2026-12-11）

- `server/start.js` 新增同源路由 `GET/POST /__dshago/linux`：
  - GET：返回 `{ready,version,proot,rootfs,dir}`；
  - POST：删除 `.ready` 标记（下次启动 App 重新解压）；
- 新增插件 `plugin/dshago-linux`：官方设置页「Linux 环境」行，显示状态 + 重置按钮；
- 验证：`curl /__dshago/linux` → `{"ok":true,"ready":true,"version":"2","proot":true,"rootfs":true}`；
- APK v0.3.4：191,224,859 B。
