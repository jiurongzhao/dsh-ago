# control/ — L2 数据膜（data membrane）

用 Node ESM 模块加载钩子（`module.registerHooks`）在**不改 vendor/app 一个字节**的前提下，
对 DSH 内部模块的导出函数/类方法做**字段级控制**（audit / deny / redact）。

> 详细设计、包装表、实测数字与复现命令见 [`docs/DATA-MEMBRANE.md`](../docs/DATA-MEMBRANE.md)。

## 文件

- `hook.mjs` — 唯一实现。经 `NODE_OPTIONS=--import` 在进程最早阶段加载，维护「模块名 → 导出名」
  包装表（覆盖 `docs/CONTROL-INVENTORY.md` Top 10），按 `policy.json` 规则决定 audit/deny/redact。
- `policy.json` — 唯一配置。`{ logPath, rules: [{ module, export, action, pattern }] }`；
  热更新（`fs.watch`），文件不存在 = kill switch（全部放行）。
- `audit.jsonl` — 运行时自动产生的 append-only 审计（事件只追加，无删除/改写接口）。

## 用法

```bash
cd /home/sfghhb/work/dsh-ago

NODE_OPTIONS="--import $PWD/control/hook.mjs" \
  /opt/node26/bin/node vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js web --port 3081 --no-open
```

环境变量：`MEMBRANE_LOG`（审计路径，覆盖 policy.logPath）、`MEMBRANE_SUMMARY_MAX`（单条摘要字符上限）。

## 两条硬约束

1. 审计 append-only；2. `rm control/policy.json` 后下一轮热更新即全部放行。
