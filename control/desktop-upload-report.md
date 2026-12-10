# Desktop 包上传报告 — GitHub Release v0.2.0

- 日期：2026-12-10
- 仓库：`jiurongzhao/dsh-ago`
- Release：`v0.2.0`（release id `476426890`，tag `v0.2.0`）
- 上传方式：GitHub API `uploads.github.com`（token 来自 `/tmp/gh-token`，已完成并删除）

## 结果

5 个资产全部上传/更新成功，`state=uploaded`，`size` 与本地文件一致。

## 资产清单

| 资产 | 大小 (bytes) | state | asset id | 校验 |
|------|-------------:|-------|----------|------|
| dsh-ago-linux-x64.tar.gz | 345,116,241 | uploaded | 859645130 | size ✓ / sha256 ✓ |
| dsh-ago-darwin-x64.tar.gz | 340,956,308 | uploaded | 859653898 | size ✓ / sha256 ✓ |
| dsh-ago-darwin-arm64.tar.gz | 339,412,676 | uploaded | 859662888 | size ✓ / sha256 ✓ |
| dsh-ago-win-x64.tar.gz | 322,720,495 | uploaded | 859678518 | size ✓ / sha256 ✓ |
| SHA256SUMS.txt | 540 | uploaded | 859690989 | 替换旧版（旧 id 859612384，已 DELETE 204）✓ |

> 新增 4 个 tar.gz 合计约 1.31 GB；`SHA256SUMS.txt` 原 174 字节（仅 apk + linux-arm64）已替换为覆盖全部 6 个发布资产的 540 字节版本。

## SHA256 校验

| 文件 | sha256 |
|------|--------|
| com.dshago.apk | cd0696d11cdf537515a7b6a9f18332ec97fa0c263670f13e2d13d863172fbfcc |
| dsh-ago-linux-arm64.tar.gz | 8de180a988388473ea0fafaf30c8c77e4da9352a153d9c44feff2f7a537bb720 |
| dsh-ago-linux-x64.tar.gz | 175ced4382461ce0e182121ae5a8d9969f4e7f88ba3a79d8a9c1cd2164722330 |
| dsh-ago-darwin-x64.tar.gz | f96c777af625f31b6ddbc992aa6aaf457be548fc3c168412b15e2c5788886a25 |
| dsh-ago-darwin-arm64.tar.gz | ab6cfa6580011149746de5bd8f67a3afe130f64c065e230e1fe45bd77ed8342d |
| dsh-ago-win-x64.tar.gz | c0fae58ec3e001421ae179861a4ae5b54c7b5d9dac9aac50d1ef515460be556d |

本地 `sha256sum` 与上传 `SHA256SUMS.txt` 内容一致（linux-arm64 与既有 hash 一致）。

## 其它

- `.gitignore` 已新增 `dist/desktop/`（防误提交大文件），未 commit 大文件。
- 未改 `vendor/`、`app/`，未触碰端口 3080/8080。
- `/tmp/gh-token` 已删除。
