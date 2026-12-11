# 回归记录（v0.3.34，2026-12-11）

设备：云手机 Android 29，/data 34G 空闲（36G 构建垃圾已清理）。
构建：`apkbuild-v334/com.dshago.apk`，**222,755,867 B**，sha256 `ed3421fb442090359c621a62193861e3305f3d2891dbc79c0e37e6a7e3d15951`。

| # | 项 | 结果 |
|---|---|---|
| 1 | 安装 + 冷启动 | 200，boot 12.9s（安装后 ART/页缓存冷） |
| 2 | `/v1/capabilities` | ✅ control_version=1，features 全 true（engine_upgrade/transactional/rootfast/membrane/apk_update/deep_tier） |
| 3 | `/__dshago/mode` GET/POST | ✅ pro→thinking 热切换，审计 `policy-reload` |
| 4 | `/linux-probe` | ✅ Alpine 3.20.3 + node v20.15.1，`PWD=/`（rootfast 生效） |
| 5 | `/apk-check` | ✅ 正确拒绝 GitHub 残片（5786651B）→ `Release APK 资产疑似残片` |
| 6 | 看门狗 | ✅ kill node 后 8.9s 恢复 200 |
| 7 | 审计轮转 | ✅（前一轮真机验证：3280B→.1，新文件 270B） |
| 8 | 事务升级换入 | ✅ 解压 1.6s → 换入 → 健康检查通过 → boot 4.4s（v0.3.33 轮次） |
| 9 | 磁盘 ENOSPC 场景 | ✅ 解压不完整 → 健康检查失败 → 自动回滚，服务不中断 |

## 发布前待办

1. 修复 GitHub v0.3.22 残片 APK（5.7MB）→ 用 `scripts/publish-github.sh` 发 v0.3.34；
2. 发布后校验 APK size=222,755,867、sha256 一致；
3. 用 `/v1/apk-check` 在设备上验证“可更新”状态。

## deep 档 + root 授予验证（v0.3.36）

- 新增 `GET/POST /v1/root-probe`（用户触发一次 su，更新 RootBootstrap 状态；不主动探测）；
- 实测：`{"granted":true,"state":"GRANTED","output":"uid=0(root)..."}`；
- 切 deep-research 重启后：
  ```
  tier=deep-research pm=on root=GRANTED cgroup=on rlimit=on(sh 包装) seccomp=on ptrace=on fuse=skip
  cgroup：su -c 把 pid 放入 dsh-cgroup（pids 512 / memory 1G / cpu 50%）
  ```
- fuse 仍 skip：fuse-guard 以 App uid 运行，mount 需 CAP_SYS_ADMIN（EPERM）；后续可用 su 包装 mount 解决（记录为已知限制）。
- 验证后已把 tier 恢复 thinking。

## deep 档六层全开（v0.3.39）

- `control/fuse-su.enabled`（或持久位置 `dsh-home/fuse-su.enabled`）存在时，FUSE 探测/守护进程改走 `su -c`：
  ```
  [start] 控制膜：tier=deep-research ... cgroup=on rlimit=on seccomp=on ptrace=on fuse=on(.../fuse-view)
  [deep] fuse=su 模式（root 挂载视图）
  [deep] fuse=on（raw /dev/fuse 路径级视图 …/fuse-view → …/runtime；pid=…）
  ```
- 验证：App 的 su 具备完整 caps（`CapEff=000001ffffffffff`），手动 probe `mounted=1`；开关放 dsh-home 可跨升级保留。
- 新增 `POST /v1/root-exec`（token 保护的本机 root 执行，诊断用，输出截断）。
- 六层：**ptrace / seccomp / rlimit / cgroup / fuse / 膜（pm+audit）全部 on**。
- 验证后 tier 恢复 thinking，boot 200。

## 发布验证（v0.3.39，2026-12-11）

- GitHub Release：https://github.com/jiurongzhao/dsh-ago/releases/tag/v0.3.39
- 资产：`com.dshago.apk 222,776,347B`、`runtime.tar.zst 182,562,964B`、INSTALL、SHA256SUMS；
- 设备 `/apk-check` 实测：
  ```json
  {"ok":true,"installed":"0.3.39","latest":"0.3.39","size":222776347}
  ```
- 修复发布脚本：改为流式上传（`scripts/gh-upload-asset.py`），上传前删同名残片资产并回读校验 size。

## 可观测性指标（#71，v0.3.40）

`GET http://127.0.0.1:8080/__dshago/metrics` 返回：
```json
{"ok":true,"pid":394,"uptimeSec":7,"node":"v26.14.0","ports":{"dsh":7070,"proxy":8080},
 "tier":"thinking","rootState":"GRANTED","dsh":{"pid":447,"alive":true},
 "boot":{"dshSpawnMs":293,"proxyListeningMs":302,"upstreamReadyMs":5769,"elapsedMs":6445},
 "audit":{"bytes":4062438},"memory":{"rssMB":65,"heapUsedMB":9}}
```
- 量化：start.js 自身启动 293ms、dsh 子进程冷启动到可服务 **5.77s**（与 #1 快照阻断结论一致）、内存 RSS 65MB。

## v0.3.41 发布（2026-12-11）

- Release：https://github.com/jiurongzhao/dsh-ago/releases/tag/v0.3.41
- 资产：APK `222,764,059B`（sha `37a04b57…`）、runtime `182,550,883B`、INSTALL、SHA256SUMS；
- 设备 `/apk-check`：`{"installed":"0.3.41","latest":"0.3.41","size":222764059}` ✅
- 修复上传脚本：改为 `http.client` 文件体流式上传（curl/分块send 在本机网络下会 408/422），先删同名残片并回读校验。

## 下载重试 + 幂等（#75/#76，v0.3.42）

- `AppUpdater.downloadTo`：3 次重试、指数退避 + 抖动、size 校验、已存在同大小文件直接复用；
- 本机测试服务器（首次请求 500，之后 200）实测：
  ```
  server log: req 1 500 → req 2 200
  result: {"ok":true,"size":222764059,"sha256":"7ac698eb…"}（与源 APK 一致）
  ```

## v0.3.44（E/F 完成版，2026-12-11）

- Release：https://github.com/jiurongzhao/dsh-ago/releases/tag/v0.3.44
- APK 222,792,731B（sha `f6de2f70…`），runtime 182,578,197B；
- 设备：boot 200、MCP eval 4/4、session 路由链路通、apk-check size 一致；
- 发布脚本修复：Python 3.14 `http.client` 对 file 对象会截断（5.79MB），改为读入内存 bytes 上传后正常。
