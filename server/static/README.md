# 静态资源

此目录由 `start.js` 通过 `/__dsh/*` 提供。以下文件已随仓库入库（真实产物，非占位）：

| 文件 | 内容 | 来源包 | 版本 |
| --- | --- | --- | --- |
| `xterm.css` | xterm.js 样式 | `xterm` | 5.3.0 |
| `xterm.js` | xterm.js UMD 浏览器构建 | `xterm` | 5.3.0 |
| `fit.js` | FitAddon UMD 浏览器构建（`lib/xterm-addon-fit.js`） | `xterm-addon-fit` | 0.8.0 |
| `webgl.js` | WebglAddon UMD 浏览器构建（`lib/xterm-addon-webgl.js`） | `xterm-addon-webgl` | 0.16.0 |

`panel.js` 由 `start.js` 从 `server/panel.js` 读取，通过 `/__dsh/panel.js` 提供，不需要复制到本目录。

## 重新生成

本机网络不可用时，可在有网络的机器上执行：

```sh
mkdir /tmp/dsh-term-assets && cd /tmp/dsh-term-assets
npm pack xterm@5 xterm-addon-fit@0.8 xterm-addon-webgl@0.16
tar -xzf xterm-5.*.tgz    && mv package xterm-pkg
tar -xzf xterm-addon-fit-0.8.*.tgz   && mv package fit-pkg
tar -xzf xterm-addon-webgl-0.16.*.tgz && mv package webgl-pkg
cp xterm-pkg/lib/xterm.js     /path/to/server/static/xterm.js
cp xterm-pkg/css/xterm.css    /path/to/server/static/xterm.css
cp fit-pkg/lib/xterm-addon-fit.js   /path/to/server/static/fit.js
cp webgl-pkg/lib/xterm-addon-webgl.js /path/to/server/static/webgl.js
```

UMD 全局名：`window.Terminal`、`window.FitAddon.FitAddon`、`window.WebglAddon.WebglAddon`。

## 渲染器说明

`panel.js` 优先加载 `WebglAddon`（GPU 渲染，大幅降低大面积滚动的 CPU 占用）；初始化失败或运行中 WebGL 上下文丢失时自动回退到 xterm 默认 DOM 渲染器。`scrollback` 默认 2000，可通过 `window.__TERM_OPTIONS__` 覆盖（在注入脚本之后、`panel.js` 之前设置）。

安全提示：终端使用 root PTY，token 是唯一防线，服务仅绑定 `127.0.0.1`。不要将端口暴露到其它网卡，不要在日志中打印 token。
