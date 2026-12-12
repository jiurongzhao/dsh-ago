# 启动性能实测与取舍（2026-12-12）

> 设备：云手机 Android 10 / arm64，App uid 运行，targetSdk 28，无 root。

## 实测数据

| 场景 | 耗时 | 说明 |
|---|---|---|
| 冷启解压 runtime（182 MB → ~600 MB，20938 条目） | **1570–1601 ms** | zstd 原生解码 |
| 冷启解压 linux payload（4.6 MB） | 与 runtime 并发时刷屏 EACCES | 已修：串行 + 原子换入 |
| 热启 | **~0 ms** | `.initialized` 版本标记一致，跳过解压 |
| 首次安装 APK | 180 MB（bundled）/ **5.6 MB**（download 模式） | download 模式 APK 只含清单 |

## 已修的问题（都在真机上复现过）

1. **三处并发 `LinuxEnvironment.ensure()`**（onCreate / onResume / MainActivity），
   每处都 `deleteRecursively()` 再解压 → 互删、满屏 `EACCES`、marker 写不上 →
   每次启动都重解压。现在锁内双检 + 解压到 `linux.next` 再原子换入，且延后到启动完成之后。
2. **8080 探测只看端口通不通** → 被别的 App 占用时误判「start.js 已在运行」，
   跳过启动后干等 20 s 健康检查。现在要求响应带 `__DSH_BOOT__`。
3. **首次安装健康检查失败会把唯一 runtime 改名 `runtime.bad`** → App 变成无 runtime，
   下次又重解压。现在没有 prev 时跳过回滚。
4. **健康检查固定等 20 s** → 改成 node 子进程一退出就立刻判失败。

## runtime 下载模式（OBB 思路的侧载版）

CI 新增 `runtime_mode=download`：APK 5.6 MB，assets 只有 `runtime-source.json`
（url + sha256），首启下载、校验后解压。

**实测问题**：本机到 GitHub 的下载约 20 KB/s（90 s 只下了 1.8 MB），182 MB 要两小时。
所以这个模式只适合「有国内 CDN / 镜像」的场景；默认仍是 bundled（本地解压 1.6 s 更快）。

## 放弃的方案：node 放进 jniLibs

目标：让系统安装时解压 node 与依赖库（省 49 MB 首启解压）。真机验证失败：

- `PackageManager` 只解压 `lib*.so`，`libz.so.1`、`libicudata.so.79`、`libcrypto.so.3`
  这些带版本号的库**被直接丢弃**（安装后 nativeLibraryDir 里只有 5 个库）；
- 把 soname 改成 `.so` 并用 `patchelf --replace-needed` 改写后，`.gnu.version_r`
  里的库名不会跟着改，linker 报
  `cannot find "libcrypto.so" from verneed[1] in DT_NEEDED list`。

结论：除非重新编译 node（统一 soname）或换 loader shim，这条路走不通。
已完成的部分（slim staging 脚本）已回退，避免死代码。
