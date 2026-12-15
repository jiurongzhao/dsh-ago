# CI 测试流水线（Offline Tests）

本仓库的离线 CI 测试集中在 `.github/workflows/tests.yml`，只跑**无需真机/设备、无需联网调模型或官方 API**的检查。真机/网关类测试仍在 `ci.yml` 之外的脚本里，需人工按需执行。

## 触发方式

- push 到 `master`、针对 `master` 的 PR、或被 `workflow_call` 复用。

## Jobs 与命令

| Job | 步骤 | 命令 |
| --- | --- | --- |
| `offline-tests` | server 语法 | `node --check server/*.js` |
| | scripts/control/plugin 语法 | `find ... -name '*.mjs' -print0 \| xargs node --check` + `node --check plugin/**/index.js` |
| | shell 语法 | `bash -n scripts/*.sh` |
| | 装 acorn | `npm install --no-save --no-audit --no-fund acorn@8.11.3 acorn-walk@8.3.4` |
| | 单测 | `node --test plugin/*/test/*.test.mjs control/test/*.test.mjs control/operators/*.test.mjs control/*.test.mjs plugin-sdk/test/*.test.mjs` |
| | 离线评测（无参） | `node scripts/{raptor,queryaware,submodular,cache-index,verifier,sprt,sentinel-bandit,team,skills,tool-rag,context-cache}-eval.mjs` |
| | 离线评测（带参） | `run-eval --dataset all --dry-run`、`bench --suite all --dry-run`、`run-security-eval --mode static`、`--mode membrane`、`obs-eval`、`plugin-bundle-test`、`docs-lint`、`check-control-api` |
| | 产物上传 | `scripts/{evals,bench,security-eval,gateway-contract}/reports/` + `logs/` |
| `gateway-contract-mock` | 网关契约 | `node scripts/gateway-contract/contract.mjs --mock`（内置零依赖 HTTP mock） |

## 覆盖矩阵

| 模块 | 覆盖方式 |
| --- | --- |
| control/ 运行内核 | `node --test control/*.test.mjs` + `control/operators/*.test.mjs` + `control/test/*.test.mjs`（含 ast-instrument 真实断言，需 acorn） |
| plugin/ 6 插件 | 有 test 的 4 个走 `plugin/*/test/*.test.mjs`；6 个 `index.js` 全做 `node --check` |
| plugin-sdk | `node --test plugin-sdk/test/*.test.mjs` |
| 评测/基准 | `--dry-run` 全量离线；安全评测 static+membrane 两种模式 |
| 文档/契约 | `docs-lint.mjs`、`check-control-api.mjs`、`gateway-contract --mock` |

## 本地复跑

```bash
export PATH=/home/444/node-v24.22.3-linux-arm64/bin:$PATH   # 本地若缺 node
cd dsh-ago
# 语法
node --check server/*.js
find scripts control -name '*.mjs' -not -path '*/reports/*' -not -path '*/node_modules/*' -print0 | xargs -0 -r -n1 node --check
find plugin -name 'index.js' -print0 | xargs -0 -r -n1 node --check
bash -n scripts/*.sh
# acorn + 单测
npm install --no-save --no-audit --no-fund acorn@8.11.3 acorn-walk@8.3.4
node --test plugin/*/test/*.test.mjs control/test/*.test.mjs control/operators/*.test.mjs control/*.test.mjs plugin-sdk/test/*.test.mjs
# 评测（逐条）
node scripts/evals/run-eval.mjs --dataset all --dry-run
node scripts/bench/bench.mjs --suite all --dry-run
node scripts/security-eval/run-security-eval.mjs --mode static
node scripts/security-eval/run-security-eval.mjs --mode membrane
node scripts/gateway-contract/contract.mjs --mock
```

## 如何扩展

- 新增无参离线评测脚本：加进 `Offline eval scripts (no flags)` 步骤，并同步本文档矩阵。
- 新增带参脚本：先 `--help` 或读源码确认参数真实存在，再写入 `parameterized` 步骤。
- 新增测试文件：直接放进对应 `test/` 目录，`node --test` 的 glob 会自动纳入。

## 已知缺口（有意排除）

- `bench-local-eval.mjs` / `bench-local-infer.mjs`：需本地 llama-server（真机），CI 不跑。
- `scripts/e2e/e2e.mjs`：需启动完整服务 + 鉴权票据，真机回归用，CI 不跑。
- `scripts/gen-atoms.mjs`：需 `vendor-current/node_modules`（发布期产物，仓库不携带），CI 不跑。
- `security-eval --mode remote`：占位，不执行真机/网关。
