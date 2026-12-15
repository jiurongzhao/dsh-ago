# DSH-030 升级记录：runtime 内置 DSH 0.2.3-alpha.4 → 0.3.0-rc.2

> **状态：已实施（2026-12-15）**——按本报告应用 `scripts/gen-atoms.mjs` 改名（exec-host-rename）+ 重新生成 `control/atoms.json`（863 条，原 860），vendor 换为 0.3.0-rc.2 并重建 runtime/APK。原生 install-scripts（koffi/node-pty）与 ARM64+bionic 验证在真机复测中确认；残留风险见文末。

## 结论
**可升级，低风险。** 试跑 `npm install @deepseek-ai/dsh@0.3.0-rc.2` 成功（665 包，`--version`=0.3.0-rc.2）。
唯一实质代码改动 = `scripts/gen-atoms.mjs` 2 个改名包 + 重新生成 `control/atoms.json`。
主要阻塞 = 4 个 npm install-scripts 未允许，原生绑定（koffi/node-pty）可能未构建。

## 试跑环境
- 产物：`/home/444/work/dsh030/vendor-0.3.0-rc.2/`（全新 install）
- `dsh --version` → `0.3.0-rc.2`；命令 `web/headless/tui/rescue/plugin` 全在
- 21 vulns：15 moderate / 6 high

## 破坏面（升级指南语义：vT 节 = 离开版本的主破坏面）
需审计 = `v0.2.3-alpha.4`(22) + `v0.3.0-alpha.1`(1) + `v0.3.0-rc.1`(1) = 24 条。
（`v0.3.0-rc.2` 自身 1 条 `cua-native-cleanup` 属「离开 rc.2」，不涉及目标。）

### 实际影响 dsh-ago：仅 1 条
- **exec-host-rename**（v0.2.3-alpha.4）：`dsh-tool-environment`→`dsh-tool-exec-host`、
  `dsh-fs-env`→`dsh-fs-exec-host`。仓库 `scripts/gen-atoms.mjs` 硬编码这 2 个旧包名
  （L91/L165/L360/L441），`control/atoms.json` 相应有 8+1 条 stale atom。
  **不处理 → 通用膜（genericIndex）对这 2 包的导出静默失效（不报错、不包裹）。**
  修复：改 4 处包名 + 重跑 `node scripts/gen-atoms.mjs` 再生 atoms.json。
  补丁见 `patches/gen-atoms-rename.patch`。

### 其余 23 条：对 dsh-ago 无直接冲击（已 grep 确认）
- repo 无 `ctx.agents`/`config.agents`/`createAgent`/`exec-env`/`workspace-root`/
  `working-directory`/`chat-import`/`rewind`/`cua`/`computer`/`app-cast`/`projection` 引用。
- session 相关包 `dsh-session-data`/`dsh-session-projection(-cache)` 等在 rc.2 仍存在；
  export 级改名（session-data-service-binding / session-state-map / session-projection-*）
  由 gen-atoms 动态枚举导出自动吸收，无需手改 atoms.json。
- cua/forge/ptc/pi-ai/app-cast 条目属 web gateway 不启用的特性。

## 已实测零回归（无需改动）
- web app flags 全兼容：`--host/--port/--no-open/--public-url/--trusted-host`(repeat)/
  `--tls-cert/--tls-key`，`--port 0` = OS 自选端口。
- `dsh web --port 0` 实测打印 `dsh web: http://127.0.0.1:<port>/?token=…`，
  `server/start.js` L1921 端口回填格式完全匹配。
- 4 个 web bundle（dsh-base/dsh-web-app/dsh-read-aloud-bundle/
  dsh-experimental-voice-input-bundle）全部存在于 rc.2。
- client slot `settings.general.group.display.item` 仍存在；插件
  `ctx.slots.inject(SLOT, () => ctx.slots.register({name,id,order}, Row))` 签名兼容。
- 膜 WRAP_TABLE 9 包 14 binding 全部 `declared()` 命中、方法在 prototype；
  `executeToolBatch` 在 `dsh-tools/pipeline` 子路径 re-export、`async function` 声明命中。

## 阻塞 / 风险
1. ⚠ 4 个 install-scripts 未允许（环境禁用 approval）：`@deepseek-ai/dsh-subprocess-local`、
   `koffi`(FFI)、`node-pty`(原生)、`protobufjs`。→ koffi/node-pty 原生绑定可能未构建，
   影响终端/IM/Computer Use；基础 web boot 已实测不受影响。
   需在允许 install-scripts 的环境重装，并在 ARM64+bionic 上验证原生绑定加载。
2. 21 vulns（15 moderate/6 high）需安全评审。
3. `--profile web` 在空 DSH_HOME 报「select a profile only once」= 测试产物（无 profile），
   真实 DSH_HOME 已装 web profile，非 flag 兼容问题。

## 需改文件（仅 2 个）
- `scripts/gen-atoms.mjs`：L91/L165/L360/L441 包名改名（exec-host-rename）
- `control/atoms.json`：重跑 gen-atoms.mjs 再生（自动）

## 工作量估算
- gen-atoms 改名 + 再生 atoms.json：0.5h
- 重装（允许 install-scripts）+ 原生绑定/终端/IM/CUA 验证：1–2h
- 全量回归（web boot + 会话/子代理/工具 + 膜策略 + 端口回填）：2–4h
- **合计约 4–6.5h（≤1 人日）**

## 其它
- 不 commit/push、不改 runtime/、不改 repo 现有文件、不重建 APK（本任务约束）。
- 旧版对照 tarball：`/home/444/work/dsh030/old-023/package/lib/index.js`（0.2.3-alpha.4）。
