/*
 * 安全提示：本面板连接的是 root 权限 PTY，token 是唯一的访问防线。
 * 服务端必须仅绑定 127.0.0.1；不要在日志或截图中泄露 token。
 *
 * 性能优化（与 server/start.js 的 PTY/WS 段、docs/TERM-PERF.md 配套）：
 *  - 输出批量：单条队列 + requestAnimationFrame 合并 term.write（避免同帧多次重排）
 *  - WebGL 渲染：优先 WebglAddon，失败/上下文丢失自动回退默认 DOM 渲染器
 *  - 二进制帧：连接后发 {t:'p',v:2} 协商，输出帧为 ArrayBuffer，直接喂 term.write(Uint8Array)
 *  - 输入合并：键盘输入 ~8ms 合并成一次 {t:'i'} 发送
 *  - resize 防抖：100ms 防抖后再发 {t:'r'}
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

  // 可调参数：scrollback 默认 2000，其余参数可由 window.__TERM_OPTIONS__ 覆盖。
  var INPUT_BATCH_MS = 8;
  var RESIZE_DEBOUNCE_MS = 100;

  var term = new window.Terminal(Object.assign({
    cursorBlink: true,
    fontSize: 14,
    fontFamily: 'monospace',
    scrollback: 2000,
    theme: { background: '#11151a' }
  }, window.__TERM_OPTIONS__ || {}));

  var fitAddon = new window.FitAddon.FitAddon();
  term.loadAddon(fitAddon);

  // WebGL 渲染器：优先启用，失败或上下文丢失自动回退默认渲染器。
  var webglActive = false;
  var webglAddon = null;
  if (window.WebglAddon && window.WebglAddon.WebglAddon) {
    try {
      webglAddon = new window.WebglAddon.WebglAddon();
      term.loadAddon(webglAddon);
      webglActive = true;
      if (typeof webglAddon.onContextLoss === 'function') {
        webglAddon.onContextLoss(function () {
          webglActive = false;
          try { webglAddon.dispose(); } catch (error) { /* ignore */ }
        });
      }
    } catch (error) {
      webglActive = false;
      webglAddon = null;
      console.warn('WebGL 渲染器初始化失败，回退默认渲染器：', error && error.message);
    }
  }

  term.open(terminalElement);

  // 输出队列：把 term.write 合并到下一帧，减少同一帧内的重复重排。
  var pendingChunks = [];
  var pendingBytes = 0;
  var rafScheduled = false;
  var encoder = window.TextEncoder ? new window.TextEncoder() : null;

  function toBytes(data) {
    if (typeof data === 'string') {
      if (encoder) return encoder.encode(data);
      // 无 TextEncoder 的兜底（老内核）：按码点手动编码 UTF-8。
      var out = [];
      for (var i = 0; i < data.length; i += 1) {
        var code = data.charCodeAt(i);
        if (code < 0x80) out.push(code);
        else if (code < 0x800) {
          out.push(0xC0 | (code >> 6), 0x80 | (code & 0x3F));
        } else if (code >= 0xD800 && code <= 0xDBFF) {
          var next = data.charCodeAt(i + 1);
          if (next >= 0xDC00 && next <= 0xDFFF) {
            i += 1;
            var cp = 0x10000 + ((code - 0xD800) << 10) + (next - 0xDC00);
            out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
          } else {
            out.push(0xEF, 0xBF, 0xBD);
          }
        } else {
          out.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F));
        }
      }
      return new Uint8Array(out);
    }
    return data; // 已是 Uint8Array
  }

  function flushOutput() {
    rafScheduled = false;
    if (!pendingChunks.length) return;
    var chunks = pendingChunks;
    pendingChunks = [];
    pendingBytes = 0;
    var merged;
    if (chunks.length === 1) {
      merged = chunks[0];
    } else {
      var total = 0;
      for (var i = 0; i < chunks.length; i += 1) total += chunks[i].length;
      merged = new Uint8Array(total);
      var offset = 0;
      for (var j = 0; j < chunks.length; j += 1) {
        merged.set(chunks[j], offset);
        offset += chunks[j].length;
      }
    }
    try { term.write(merged); } catch (error) { /* term 已销毁 */ }
  }

  function queueOutput(data) {
    var chunk = toBytes(data);
    if (!chunk || !chunk.length) return;
    pendingChunks.push(chunk);
    pendingBytes += chunk.length;
    if (!rafScheduled) {
      rafScheduled = true;
      if (window.requestAnimationFrame) requestAnimationFrame(flushOutput);
      else setTimeout(flushOutput, 0);
    }
  }

  var socket = new WebSocket('ws://127.0.0.1:8081/term?token=' + encodeURIComponent(token));
  socket.binaryType = 'arraybuffer';

  socket.addEventListener('open', function () {
    // 协商二进制输出协议（老服务端会忽略此消息，仍回退 JSON 输出）。
    try { socket.send(JSON.stringify({ t: 'p', v: 2 })); } catch (error) { /* ignore */ }
    term.focus();
    fitAddon.fit();
    sendSize();
  });

  socket.addEventListener('message', function (event) {
    if (typeof event.data === 'string') {
      var message;
      try { message = JSON.parse(event.data); } catch (error) { return; }
      if (message.t === 'o' && typeof message.d === 'string') {
        queueOutput(message.d);
      } else if (message.t === 'exit') {
        queueOutput('\r\n[进程已退出：' + (message.code == null ? 0 : message.code) + ']\r\n');
      }
    } else if (event.data instanceof ArrayBuffer) {
      // 二进制输出帧：直接交给 term.write(Uint8Array)，不做字符串中转。
      queueOutput(new Uint8Array(event.data));
    }
  });

  socket.addEventListener('close', function (event) {
    queueOutput('\r\n[终端连接已关闭：' + event.code + ']\r\n');
  });
  socket.addEventListener('error', function () {
    queueOutput('\r\n[终端连接错误]\r\n');
  });

  // 输入合并：~8ms 内的按键合并成一次 {t:'i'}，降低消息往返。
  var inputPending = '';
  var inputTimer = null;
  function flushInput() {
    inputTimer = null;
    var data = inputPending;
    inputPending = '';
    if (data && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ t: 'i', d: data }));
    }
  }
  term.onData(function (data) {
    inputPending += data;
    if (!inputTimer) inputTimer = setTimeout(flushInput, INPUT_BATCH_MS);
  });

  // resize 防抖：100ms 后再发尺寸，避免连续缩放刷屏。
  var resizeTimer = null;
  function debouncedResize(size) {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      resizeTimer = null;
      sendSize(size);
    }, RESIZE_DEBOUNCE_MS);
  }
  term.onResize(function (size) {
    debouncedResize(size);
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
    if (inputPending) flushInput();
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ t: 's' }));
      socket.close();
    }
  });

  // 暴露少量只读状态，供调试/基准脚本通过浏览器控制台确认渲染路径。
  window.__DSH_TERM__ = {
    webglActive: function () { return webglActive; },
    pendingBytes: function () { return pendingBytes; }
  };
})();
