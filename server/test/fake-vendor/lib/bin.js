// 假 dsh：模拟 `dsh web --port 7070`，用于离线验证反向代理链路。
const http = require('node:http');
const args = process.argv.slice(2);
const idx = args.indexOf('--port');
const port = idx >= 0 ? Number(args[idx + 1]) : 7070;

http.createServer((req, res) => {
  if (req.url === '/api/ping') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, from: 'fake-dsh' }));
    return;
  }
  if (req.url === '/' || req.url.endsWith('.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>fake dsh</title></head><body><div id="app">fake</div></body></html>');
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
}).listen(port, '127.0.0.1', () => {
  console.log(`[fake-dsh] listening ${port}`);
});
