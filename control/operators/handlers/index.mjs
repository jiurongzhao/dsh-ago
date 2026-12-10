// handlers/index.mjs — 汇总所有 L0/L1 handler（不含 manager.* L1 handler）。
// createL0Handlers(deps) 返回 { opId -> handler } 映射，由内核注入到 operator-runtime。
import { create as toolBash } from './tool-bash.mjs';
import { create as memory } from './memory.mjs';
import { create as contextAssemble } from './context-assemble.mjs';
import { create as retrievalWeb } from './retrieval-web.mjs';
import { create as verificationCheck } from './verification-check.mjs';
// task-57 能力算子（统一 OperatorResult + 依赖注入 + FeedbackBus 接入）
import { create as verificationAI } from './verification-ai.mjs';
import { create as thinking } from './thinking.mjs';
import { create as reflection } from './reflection.mjs';
import { create as retrievalPipeline } from './retrieval-pipeline.mjs';
import { create as memoryPaging } from './memory-paging.mjs';
import { create as contextPack } from './context-pack.mjs';
import { create as skills } from './skills.mjs';

export function createL0Handlers(deps) {
  const out = {};
  for (const factory of [
    toolBash,
    memory,
    contextAssemble,
    retrievalWeb,
    verificationCheck,
    verificationAI,
    thinking,
    reflection,
    retrievalPipeline,
    memoryPaging,
    contextPack,
    skills,
  ]) {
    Object.assign(out, factory(deps));
  }
  return out;
}
