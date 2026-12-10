# bash 工具 `spawn bash EACCES` 修复报告

> 环境：Android redroid 云手机（aarch64，`tsu` root）。设备 dsh.log：`/data/data/com.dshago/files/dsh.log`。
> 结论先行：把 `<runtime>/bin` 前置到 dsh 子进程 PATH，并在该目录放一个 `bash` 包装脚本
> （`#!/system/bin/sh` + `exec /system/bin/sh "$@"`），bash 工具不再 EACCES，P1 基准首次真正跑通。
> 零修改 vendor/app；只改 `server/start.js`（自愈式生成 shim + PATH 前置），不 commit。

## 一、根因（shell 解析调研）

bash 工具链路的可执行文件解析分两条，本任务命中的是**非持久化 bash 工具**：

1. **`dsh-tool-bash` → `dsh-bash-local`（`LocalBashExecutor`）**
   - `execute()` 固定 `argv = ["bash", "-c", spec.command]`，**shell 路径不可配置**（无 shellPath 选项）。
   - 交给 `ctx.subprocess.spawn()` → `dsh-subprocess-local`：裸名 `"bash"` 走 libuv `execvp` 的 PATH 查找
     （`resolveExecutable()` 会先 `access(X_OK)` 逐个候选探测，找不到抛 `SUBPROCESS_EXECUTABLE_NOT_FOUND`）。
   - 真机 PATH = `/sbin:/system/sbin:/product/bin:/apex/com.android.runtime/bin:/system/bin:/system/xbin:/odm/bin:/vendor/bin:/vendor/xbin`，
     **没有任何一个目录有 `bash`**（Android 只有 `/system/bin/sh` = mksh）→ 沿 PATH 逐个 execve 全落空 → 报 `spawn bash EACCES`。
   - 旧日志证据（ptrace 层 execve 追踪）：依次尝试 `/sbin/bash` `/system/sbin/bash` `/product/bin/bash`
     `/apex/.../bash` `/system/bin/bash` `/system/xbin/bash` `/odm/bin/bash`(deny) `/vendor/bin/bash` `/vendor/xbin/bash`，全部失败。

2. **`dsh-terminal-bash`（持久化 PTY，`dsh-tool-bash-persistent` 的后端）**
   - `shellPath` 默认 `"/bin/bash"`（**绝对路径**，可经 config 配 `shellPath`/`shellArgs`）。
   - 真机 `/bin/bash` 属 cortex 终端私有目录（uid 10099），com.dshago(uid 10102) exec 被拒 → 同样 EACCES。
   - 本次基准用的是**非持久化** bash 工具（execve 追踪里是 PATH 序列而非绝对 `/bin/bash`），故修 PATH 即可。

## 二、修法（零改 vendor/app）

1. **`runtime/bin/bash` 包装脚本**（node 同目录，自愈式生成）：
   ```sh
   #!/system/bin/sh
   exec /system/bin/sh "$@"
   ```
   内核 shebang 语义：execve 该脚本 → `/system/bin/sh` 收到 argv=`[sh, <shim>, -c, cmd]`，脚本 `$@`=`-c cmd`，
   `exec /system/bin/sh -c cmd` 落到 mksh 执行。已真机验证 `bash -c "echo ok"` → `ok`。

2. **`server/start.js` PATH 前置**（新增 `ensureBashShim()` + `buildDshEnv()` 里前置）：
   - `ensureBashShim()` 仅在 `process.platform === 'android'` 时把上述 shim 写到 `path.dirname(process.execPath)`（= `<runtime>/bin`），
     内容一致则不重写，补一次 chmod（失败忽略，不因此丢 PATH 前置）。
   - `buildDshEnv()`：`env.PATH = "<runtime>/bin" + ":" + env.PATH`，dsh 子进程继承后 `execvp("bash")` 首命中 shim。
   - 容器/Linux 有真 bash，`process.platform !== 'android'` 直接跳过 → 不覆盖真 bash。

   部署后实测 dsh 子进程（bin.js）environ：
   `PATH=/data/data/com.dshago/files/runtime/bin:/sbin:/system/sbin:/product/bin:/apex/com.android.runtime/bin:/system/bin:/system/xbin:/odm/bin:/vendor/bin:/vendor/xbin`。

## 三、真机验证

- `bash -c "echo SHIM_OK value=$(printf ok)"` → `SHIM_OK value=ok`（root + app 命名空间均验）。
- agent 会话（thinking 档，DeepSeek-V4.1-Flash）调用 bash 工具：**不再 EACCES**，命令真实执行、文件写/读正常。
  - 首次 workspace-write 调用仍报 `no sandbox backend is usable on this host`（无 bubblewrap/Landlock，属另一条环境限制，非本次 bash 修复范围）；
  - 模型改走 danger-full-access 后 bash 正常执行（这是既有行为，详见 benchmark-report 遗留问题）。
  - 文件写读验证：`/tmp` 在 app 命名空间是 `drwx------ root root`（普通 uid 写不进），模型经 `su` 提权写入 `/tmp/bench.txt` 并读回 `ok`；
    同时在可写的 `$TMPDIR`（`<runtime>/tmp`）写入 bench.txt 读回 `ok` —— 两条链路都验证「写入→读回」正常。

## 四、改动清单

| 文件 | 改动 | md5 |
|---|---|---|
| `server/start.js` | `ensureBashShim()` + `buildDshEnv()` PATH 前置（仅 Android） | `21b6a9b4a1e442932e42087d100af5cd` |
| `<runtime>/bin/bash` | shim 包装脚本（由 start.js 自愈生成 / 本次已预置） | 内容 `#!/system/bin/sh` + `exec /system/bin/sh "$@"` |

不 commit；不改 vendor/app；不碰 3080。设备 `start.js` 与 shim 均已部署并重启生效。
