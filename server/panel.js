/*
 * 安全提示：本面板连接的是 root 权限 PTY，token 是唯一的访问防线。
 * 服务端必须仅绑定 127.0.0.1；不要在日志或截图中泄露 token。
 */
(function () {
  'use strict';

  var token = window.__TERM_TOKEN__;
  if (!token || !window.Terminal || !window.FitAddon) {
    console.error('终端面板初始化失败：token 或 xterm 组件缺失。');
    return;
  }

  // 悬浮按钮和底部面板样式，避免修改 DSH 原有页面结构。
  var style = document.createElement('style');
  style.textContent = [
    '#dsh-term-button{position:fixed;right:20px;bottom:20px;z-index:2147483646;',
    'width:48px;height:48px;border:0;border-radius:50%;background:#20242a;color:#7ee787;',
    'font:20px monospace;cursor:pointer;box-shadow:0 3px 14px rgba(0,0,0,.35)}',
    '#dsh-term-panel{display:none;position:fixed;left:0;right:0;bottom:0;height:42vh;',
    'min-height:220px;z-index:2147483645;background:#11151a;border-top:1px solid #39404a;',
    'box-sizing:border-box;padding:8px}',
    '#dsh-term-panel.open{display:block}',
    '#dsh-terminal{width:100%;height:100%}'
  ].join('');
  document.head.appendChild(style);

  var button = document.createElement('button');
  button.id = 'dsh-term-button';
  button.type = 'button';
  button.textContent = '❯_';
  button.title = '展开/收起终端';
  document.body.appendChild(button);

  var panel = document.createElement('div');
  panel.id = 'dsh-term-panel';
  var terminalElement = document.createElement('div');
  terminalElement.id = 'dsh-terminal';
  panel.appendChild(terminalElement);
  document.body.appendChild(panel);

  var term = new window.Terminal({
    cursorBlink: true,
    fontSize: 14,
    fontFamily: 'monospace',
    theme: { background: '#11151a' }
  });
  var fitAddon = new window.FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  term.open(terminalElement);

  var socket = new WebSocket('ws://127.0.0.1:8081/term?token=' + encodeURIComponent(token));
  socket.addEventListener('open', function () {
    term.focus();
    fitAddon.fit();
    sendSize();
  });
  socket.addEventListener('message', function (event) {
    var message;
    try { message = JSON.parse(event.data); } catch (error) { return; }
    if (message.t === 'o' && typeof message.d === 'string') term.write(message.d);
  });
  socket.addEventListener('close', function (event) {
    term.write('\r\n[终端连接已关闭：' + event.code + ']\r\n');
  });
  socket.addEventListener('error', function () {
    term.write('\r\n[终端连接错误]\r\n');
  });

  term.onData(function (data) {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ t: 'i', d: data }));
    }
  });
  term.onResize(function (size) {
    sendSize(size);
  });

  function sendSize(size) {
    size = size || { cols: term.cols, rows: term.rows };
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ t: 'r', cols: size.cols, rows: size.rows }));
    }
  }

  button.addEventListener('click', function () {
    panel.classList.toggle('open');
    if (panel.classList.contains('open')) {
      requestAnimationFrame(function () {
        fitAddon.fit();
        term.focus();
        sendSize();
      });
    }
  });
  window.addEventListener('resize', function () {
    if (panel.classList.contains('open')) fitAddon.fit();
  });
  window.addEventListener('beforeunload', function () {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ t: 's' }));
      socket.close();
    }
  });
})();
