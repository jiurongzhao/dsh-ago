// retrieval.web — L0 handler：fetch URL，带超时（AbortController）与字节预算（maxBytes 截断）。
// 支持 http(s):// 与 data: URL（后者离线确定，供测试/离线环境使用）。
import { OperatorError, ERR } from '../../operator-runtime.mjs';

export const id = 'retrieval.web';
export const level = 'L0';

export function create(/* deps */) {
  return { 'retrieval.web': async (input) => ({ result: await webFetch(input) }) };
}

function truncateBytes(str, maxBytes) {
  const buf = Buffer.from(String(str), 'utf8');
  if (buf.length <= maxBytes) return { text: String(str), truncated: false };
  return { text: buf.slice(0, maxBytes).toString('utf8'), truncated: true };
}

async function webFetch(input = {}) {
  const url = input?.url;
  if (typeof url !== 'string' || !url.trim()) {
    throw new OperatorError(ERR.IMPL_FAILED, 'retrieval.web: `url` is required');
  }
  const timeoutMs = Number.isFinite(input.timeoutMs) ? input.timeoutMs : 5000;
  const maxBytes = Number.isFinite(input.maxBytes) ? input.maxBytes : 65536;

  // data: URL — 离线确定，无需网络（测试/离线环境）
  if (/^data:/i.test(url)) {
    const m = url.match(/^data:([^,]*),(.*)$/s);
    if (!m) throw new OperatorError(ERR.IMPL_FAILED, 'retrieval.web: malformed data URL');
    const meta = m[1] || '';
    const body = m[2] || '';
    const text = meta.endsWith(';base64')
      ? Buffer.from(body, 'base64').toString('utf8')
      : decodeURIComponent(body);
    const cut = truncateBytes(text, maxBytes);
    return { ok: true, status: 200, bytes: Buffer.byteLength(cut.text), text: cut.text, truncated: cut.truncated, url };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' });
    const raw = await res.text();
    const cut = truncateBytes(raw, maxBytes);
    return { ok: res.ok, status: res.status, bytes: Buffer.byteLength(cut.text), text: cut.text, truncated: cut.truncated, url };
  } catch (e) {
    throw new OperatorError(ERR.IMPL_FAILED, `retrieval.web: ${e?.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : e?.message ?? String(e)}`);
  } finally {
    clearTimeout(timer);
  }
}
