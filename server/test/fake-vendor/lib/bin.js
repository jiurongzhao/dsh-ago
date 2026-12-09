// 假 dsh：模拟 `dsh web --port 7070`，用于离线验证反向代理链路。
// 只模拟真实 dsh 与本次链路相关的三件事：
//   1. 官方 UI 页面带 window.__DSH_BOOT__（上游真返回，反代不得改写）；
//   2. 启动时打印带 token 的 URL（供 start.js 捕获）；
//   3. 鉴权：带 token 或 dsh-auth-* cookie 才放行，否则 401。
const http = require('node:http');
const args = process.argv.slice(2);
const idx = args.indexOf('--port');
const port = idx >= 0 ? Number(args[idx + 1]) : 7070;

const PAGE = '<!doctype html><html><head><title>fake dsh</title>'
  + '<script>window.__DSH_BOOT__={"port":' + port + ',profile":"web"};</script>'
  + '</head><body><div id="app">fake</div><div id="sidebar"></div></body></html>';

http.createServer((req, res) => {
  // 反代会追加 ?token=，因此按 pathname 判断，不能比较完整 req.url
  const pathname = (req.url || '/').split('?')[0];
  const query = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
  if (pathname === '/api/ping') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, from: 'fake-dsh' }));
    return;
  }
  if (pathname === '/auth-probe') {
    // 与真实 dsh 一致：token 或已下发的 dsh-auth-* cookie 均可放行。
    const hasCookie = /dsh-auth-/.test(req.headers.cookie || '');
    const hasToken = query.has('token');
    if (hasCookie || hasToken) {
      const headers = { 'content-type': 'application/json' };
      if (hasToken && !hasCookie) headers['set-cookie'] = ['dsh-auth-fake=1; Path=/; HttpOnly'];
      res.writeHead(200, headers);
      res.end(JSON.stringify({ ok: true, via: hasCookie ? 'cookie' : 'token' }));
      return;
    }
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('Unauthorized');
    return;
  }
  if (pathname === '/' || pathname.endsWith('.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
}).listen(port, '127.0.0.1', () => {
  // 模拟真实 dsh web 的输出：打印带 token 的 URL，供 start.js 捕获。
  // 真实 dsh 自己生成 token 并打印；这里用 smoke 指定的固定值便于断言。
  const token = process.env.FAKE_DSH_TOKEN || process.env.TERM_TOKEN || 'fake-token';
  console.log(`[fake-dsh] listening ${port}`);
  console.log(`dsh web: http://127.0.0.1:${port}/?token=${token}`);
});
