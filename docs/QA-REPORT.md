# QA 全仓扫描报告

- 日期：2026-12-15（Asia/Shanghai）
- 仓库：/home/444/dsh-ago @ git `553d314`
- 环境：Node v24.22.3（/home/444/node-v24.22.3-linux-arm64/bin/node），bash

## 汇总表

| 检查项 | 结果 | 数量 | 说明 |
| --- | --- | --- | --- |
| node --check | ✅ 通过 | 72/72 | server/scripts/control/plugin |
| bash -n | ✅ 通过 | 38/38 | scripts/*.sh |
| node --test | ⚠️ 1 失败 | 11/12 | ast-instrument 缺 acorn（预期） |
| eval/bench dry-run | ✅ 通过 | 14/14 | 全部离线脚本 |
| check-app-compile.sh | ✅ 通过 | 1 次 | 215 个 class |
| package.json ↔ cordis.patch.yml | ✅ 一致 | 6/6 | 6 个插件 |
| 敏感信息扫描 | ⚠️ 1 命中 | — | 测试夹具假密钥，非真实泄露 |
| docs 数量 vs INDEX | ❌ 不一致 | — | 96 vs 声明 94，差 1 |

## 失败明细

1. `control/ast-instrument.test.mjs`（rc=1）：`ERR_MODULE_NOT_FOUND: Cannot find package 'acorn'`，源自 `control/ast/instrument.mjs` import acorn。属预期缺失依赖，非代码错误。
2. `control/test/capability-engine.test.mjs` ✅ 全绿（无失败）。

## 敏感信息扫描结果

- 命令命中 1 处：`scripts/verifier-eval.mjs:173`，值为 `sk-abcdefghijklmnopqrstuvwx`（`expectBlock: true`），是"应拦截密钥"的**测试夹具假密钥**，非真实 token。
- `8f6b4500` / `ghp_` / `github_pat_` 均 0 命中。

## 其他发现

- `git status`：未跟踪 4 个（`scripts/bench/reports/*`，dry-run 产物）；已修改 2 个（`scripts/evals/reports/eval-dryrun.json` = dry-run 产物；`server/start.js` +75 行 = 疑似并发改动，最终以 root 复测为准）。
- `plugin-sdk/` 不存在；`scripts/plugin-bundle-test.mjs` 不存在（均跳过）。

## 待办建议

1. 安装 `acorn` 依赖或移除 `control/ast-instrument.test.mjs` 对它的硬依赖（否则该测试恒红）。
2. 更新 `docs/INDEX.md` 顶部文档数声明：实际非索引文档 95 篇，声明 94 篇（差 1）。
3. `server/start.js` 的 +75 行改动需 root 确认是否预期（并发编辑）。
4. 将 dry-run 产物目录（`scripts/bench/reports/`、`scripts/evals/reports/`）加入 .gitignore 或作为产物提交策略确认。
