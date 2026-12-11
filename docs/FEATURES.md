# 功能导航（改码用）

> 一行定位：功能 → 入口文件 → 关键类/函数 → 最小验证命令。
> 规则：官方 DSH vendor 不改；所有改动落在 app/、server/、scripts/、payload。

| 功能 | 入口 | 关键实现 | 验证 |
|---|---|---|---|
| APK 启动/就绪 | `app/.../InitActivity.kt` | `FirstRunInitializer.run`、`waitReady` | `am start` 后 `curl -s -o /dev/null -w '%{http_code}' 127.0.0.1:8080` |
| 首启/升级解压 | `app/.../FirstRunInitializer.kt` | `doInit`、`extractRuntimeAsset`、`.initialized` 长度标记 | logcat `[init] 解压完成` / `已换入新 runtime` |
| 事务升级 + 回滚 | `FirstRunInitializer.kt` | `runtime.next`/`runtime.prev` 换入、健康检查、回滚 | 坏包注入：见 `docs/ENGINE-UPGRADE.md` |
| 引擎目录/用户数据 | `app/.../EngineLayout.kt` | `dshHome`、`migrateUserData` | `ls files/dsh-home`；进程 env `DSH_HOME` |
| tar 解压（并行） | `app/.../TarGzExtractor.kt` | `extractStream` 3 写线程、`writerLoop` | `[init] 解压完成 <2s` |
| node 启动/看门狗 | `app/.../RootNodeLauncher.kt`、`DshServerService.kt` | `launch`、`hasRoot`、5s 监控 | `kill -9 node` → 5s 内 8080 恢复 |
| 开机预热 | `app/.../BootReceiver.kt` | `DshServerService.start` | 重启设备后直接开 App 秒进 |
| 反代/token/cookie | `server/start.js` | 7070→8080 反代、bridge.json | `curl 127.0.0.1:8080/__dshago/bridge.json` |
| 深控膜/档位 | `control/hook.mjs`、`server/start.js` | 四档、`/__dshago/mode`、审计 | `GET/POST /__dshago/mode`；`tail membrane-audit.jsonl` |
| 审计轮转 | `control/audit-rotate.mjs` | 16MB×3，env 覆盖 | `node --test control/audit-rotate.test.mjs` |
| 控制面 v1 | `app/.../UpdateControlServer.kt` | `/v1/capabilities`、`/status`、`/apk-check` | token 后 `curl /v1/capabilities` |
| APK 自更新 | `app/.../AppUpdater.kt`、`UpdateActivity.kt` | check/download/installerIntent | `/apk-check` 返回 JSON |
| Linux 环境/rootfast | `app/.../LinuxEnvironment.kt`、`scripts/rootfast/*` | `ensure`、`rootfastd`、`tune.sh` | `/linux-probe` 输出 `PWD=/`、node 版本 |
| 公网/远程 | `server/start.js` + `web-access.json` | trusted host、7070 LAN | `ss -ltn`、`curl public:3080` |
| 构建/发布 | `scripts/manual-build.sh`、`pack-runtime.sh`、`pack-linux.sh` | 资产打包 | `bash scripts/manual-build.sh` |

## 常见验证命令

```bash
# 运行状态
curl -s 127.0.0.1:8080/__dshago/bridge.json
# 深控档位
curl -s 127.0.0.1:8080/__dshago/mode
# linux 探测（需先取 token/port）
curl -s -H "X-DSHAGO-TOKEN: $T" http://127.0.0.1:$P/linux-probe
# 单测
node --test control/audit-rotate.test.mjs
```
