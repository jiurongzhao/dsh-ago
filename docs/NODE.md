# node 版本升级记录（NODE）

> 目标：把本机 node 升到满足 dsh `engines` 的版本
> 记录日期：2026-12-09

## 结论

| 项 | 值 |
|---|---|
| 安装路径 | **`/opt/node26`** |
| 版本 | **v26.14.0**（LTS「Lithium」，2026-11-30 发布） |
| npm | 11.21.3 |
| 旧版本（保留回退） | `/opt/node24`（v24.11.1） |
| ABI（`process.versions.modules`） | node24 → **137**；node26 → **147** |

dsh 的 `engines.node` 为 **`^24.22.3 || >=26.13.1`**：
- v24.11.1 ❌ 不满足（正是升级原因）
- v26.14.0 ✅ 满足

## 验证（真实输出）

```text
$ /opt/node26/bin/node -v
v26.14.0

$ /opt/node26/bin/npm -v
11.21.3

$ /opt/node26/bin/node /home/sfghhb/work/dsh-real/node_modules/@deepseek-ai/dsh/lib/bin.js --version
0.2.2-rc.5

$ /opt/node24/bin/node -p "process.versions.modules"
137
$ /opt/node26/bin/node -p "process.versions.modules"
147
```

## 关键后果：ABI 从 137 变成 147

`node-pty` 这类原生模块**绑死 ABI**，node24 编出来的 `pty.node` 在 node26 下会报
`NODE_MODULE_VERSION 137 vs 147`。因此换 node 必须配套做一件事（二选一）：

1. **重编**：`cd server && npm_config_nodedir=/opt/node26 /opt/node26/bin/npm install`
2. **预置**：把对应 ABI 的 `pty.node` 放进 `server/prebuilt/pty-147.node`，运行时按 ABI 选

这正是「node 与 vendor 必须成对更新」的原因，详见 `docs/NODE-UPDATE.md`。

## 版本谱系（官方 index.json 实测，2026-12）

| 版本线 | 最高版本 | 类型 |
|---|---|---|
| v26.14.0 | 最新稳定 | LTS Lithium |
| v25.9.0 | 25 线终结 | Current |
| v24.23.0 | 24 线最高 | LTS Krypton |
| v27.0.0-alpha.0.2.0 | 27 线 | alpha（不可用） |

## 下载源

- 官方：`nodejs.org/dist/index.json`（可达）
- 清华镜像：`mirrors.tuna.tsinghua.edu.cn/nodejs-release/`（可达）
- 校验：同目录 `SHASUMS256.txt`
