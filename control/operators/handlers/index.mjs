// handlers/index.mjs — 汇总所有 L0 handler（不含 manager.* L1 handler）。
// createL0Handlers(deps) 返回 { opId -> handler } 映射，由内核注入到 operator-runtime。
import { create as toolBash } from './tool-bash.mjs';
import { create as memory } from './memory.mjs';
import { create as contextAssemble } from './context-assemble.mjs';
import { create as retrievalWeb } from './retrieval-web.mjs';
import { create as verificationCheck } from './verification-check.mjs';

export function createL0Handlers(deps) {
  const out = {};
  for (const factory of [toolBash, memory, contextAssemble, retrievalWeb, verificationCheck]) {
    Object.assign(out, factory(deps));
  }
  return out;
}
