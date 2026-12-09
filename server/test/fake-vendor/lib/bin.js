// 假 dsh：模拟 `dsh web --port 7070`，用于离线验证反向代理链路。
const http = require('node:http');
const args = process.argv.slice(2);
const idx = args.indexOf('--port');
const port = idx >= 0 ? Number(args[idx + 1]) : 7070;

http.createServer((req, res) => {
  // 反代会追加 ?token=，因此按 pathname 判断，不能比较完整 req.url
  const pathname = (req.url || '/').split('?')[0];
  if (pathname === '/api/ping') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, from: 'fake-dsh' }));
    return;
  }
  if (pathname === '/' || pathname.endsWith('.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>fake dsh</title></head><body><div id="app">fake</div></body></html>');
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
}).listen(port, '127.0.0.1', () => {
  // 模拟真实 dsh web 的输出：打印带 token 的 URL，供 start.js 捕获。
  const token = process.env.TERM_TOKEN || 'fake-token';
  console.log(`[fake-dsh] listening ${port}`);
  console.log(`dsh web: http://127.0.0.1:${port}/?token=${token}`);
});
