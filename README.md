# dsh-ago

> 状态：**非官方衍生仓库**（2026-12-09 创建）。内含 DeepSeek Harness（DSH）全部已发布包。

## 这是什么

本仓库把 **DeepSeek Harness 的 370 个已发布 npm 包**（`@deepseek-ai/*`）整体复制到
`vendor/deepseek-ai/` 下，用于阅读、参考与实验。

**这不是官方仓库**，与 DeepSeek 官方无关。

## 内容

```
vendor/deepseek-ai/     370 个包，约 103 MB
  dsh/                  dsh 主包
  dsh-base/             bundle 基础层（含 cordis.patch.yml）
  dsh-agent-loop/       Agent 循环
  cordis/               Cordis 依赖注入/插件内核
  dsh-client-ui-*/      Web 客户端插件
  ...                   共 370 个
LICENSE                 MIT（第三方代码的许可证全文）
NOTICE                  来源、版本、复制日期与非官方声明
```

## 重要限制

1. **只有发布产物，没有源码**：`lib/` 里是转译/打包后的 JavaScript，不含 TypeScript 源文件、
   构建脚本与测试。可以运行与阅读，但修改会很困难。
2. **版本是 alpha**：主版本 `0.2.3-alpha.3`，API 不稳定。
3. **不含第三方依赖**：`react`、`zod` 等外部依赖没有复制（它们是 DSH 的依赖，不是 DSH 本身）。
4. **许可证**：第三方代码遵循 MIT，见 `LICENSE` 与 `NOTICE`。

## 为什么会有这个仓库

占位 + 归档用途。后续是否在其上开发，取决于方向是否确定；在确定前本仓库不承诺任何 API。

---

创建于 2026-12-09。
