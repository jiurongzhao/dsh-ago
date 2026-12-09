# 静态资源

此目录由 `start.js` 通过 `/__dsh/*` 提供。需要准备以下三个文件：

- `xterm.css`：xterm.js 的样式
- `xterm.js`：xterm.js 的 UMD 浏览器构建
- `fit.js`：xterm-addon-fit 的 UMD 浏览器构建

`panel.js` 由 `start.js` 从 `server/panel.js` 读取，通过 `/__dsh/panel.js` 提供，不需要复制到本目录。

本机网络不可用时，可在有网络的机器上执行：

```sh
mkdir /tmp/dsh-term-assets
cd /tmp/dsh-term-assets
npm pack xterm@5
npm pack xterm-addon-fit
tar -xzf xterm-5.*.tgz
mv package xterm-package
tar -xzf xterm-addon-fit-*.tgz
mv package fit-package
cp xterm-package/lib/xterm.js /path/to/server/static/xterm.js
cp xterm-package/css/xterm.css /path/to/server/static/xterm.css
cp fit-package/lib/xterm-addon-fit.js /path/to/server/static/fit.js
```

把生成的三个文件传到 Android 上本目录后，再启动 `node start.js`。

安全提示：终端使用 root PTY，token 是唯一防线，服务仅绑定 `127.0.0.1`。不要将端口暴露到其它网卡，不要在日志中打印 token。
