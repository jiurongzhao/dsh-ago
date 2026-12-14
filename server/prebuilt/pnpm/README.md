# prebuilt/pnpm

自包含的 pnpm bundle（`dist/pnpm.cjs`，pnpm 9.15.9，v9 稳定末版），供 App 内以 bionic node 执行。

> 大文件（pnpm.cjs ≈ 8.4MB）**不入库**。用 `scripts/fetch-pnpm.sh` 从 npm registry 一键重建，
> 本目录只保留本说明；重建后生成 `SHA256SUMS` 供校验。

## 一键重建

```bash
scripts/fetch-pnpm.sh
# 可选：换镜像
MIRROR=https://registry.npmmirror.com/pnpm/- scripts/fetch-pnpm.sh
```

## 用途

`pack-runtime.sh` 会把 `pnpm.cjs` 打进 `<runtime>/bin/pnpm.cjs`；`start.js` 启动时在
`<runtime>/bin` 幂等写 `pnpm` shim（`exec node pnpm.cjs "$@"`），使 dsh 插件安装的
`spawn pnpm` 命中 shim，规避设备 PATH 无 pnpm 时 spawn 报 `EACCES` 的问题。

版本兼容：pnpm 9.15.9 要求 node >= 18.12，与 bionic node 26.14.0 兼容。
