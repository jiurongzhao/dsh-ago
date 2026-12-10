// skills.record / lookup / decay — 技能库（Voyager 思路，task-57）。
// 统一返回 OperatorResult；store 可注入（默认进程内 Map）。
// 参考：Voyager（Wang et al., 2023）—— 可复用技能库的写入、检索与遗忘衰减。
import { ok, fail, emitFeedback } from './_opresult.mjs';

export const id = ['skills.record', 'skills.lookup', 'skills.decay'];
export const level = 'L0';

export function create(deps = {}) {
  const store = deps.store ?? new Map();
  const now = deps.now ?? (() => Date.now());

  return {
    // 记录：写入/更新一个可复用技能（name 唯一）。
    'skills.record': async (input, ctx) => {
      const name = input?.name;
      if (!name) return { result: fail('skills.record: `name` is required') };
      const prev = store.get(name);
      const skill = {
        name,
        code: input?.code ?? prev?.code ?? null,
        description: input?.description ?? prev?.description ?? '',
        strength: Number.isFinite(input?.strength) ? clamp(input.strength) : (prev?.strength ?? 1),
        lastUsed: now(),
      };
      store.set(name, skill);
      const artifacts = { name, stored: true, size: store.size, description: skill.description, strength: skill.strength };
      const result = ok(artifacts, { score: 1, confidence: 1 });
      emitFeedback(deps.feedback, 'skills.record', result, ctx);
      return { result };
    },

    // 查找：按 query 对 name/description 做关键词相关度打分，返回最佳。
    'skills.lookup': async (input, ctx) => {
      const query = input?.query ?? '';
      if (!query) return { result: fail('skills.lookup: `query` is required') };
      const tokens = String(query).toLowerCase().split(/\s+/).filter(Boolean);
      let best = null;
      let bestScore = 0;
      for (const s of store.values()) {
        const hay = `${s.name} ${s.description ?? ''}`.toLowerCase();
        let score = 0;
        if (tokens.length) {
          for (const t of tokens) if (hay.includes(t)) score += 1 / tokens.length;
        }
        if (s.name.toLowerCase() === String(query).toLowerCase()) score = 1;
        score *= clamp(s.strength ?? 1);
        if (score > bestScore) { bestScore = score; best = s; }
      }
      if (!best) {
        return { result: fail('skills.lookup: no skill matched', { score: 0, artifacts: { query, matched: null, score: 0 } }) };
      }
      if (best) best.lastUsed = now();
      const artifacts = { query, matched: best.name, score: bestScore, description: best.description, size: store.size };
      const result = ok(artifacts, { score: bestScore, confidence: clamp(bestScore) });
      emitFeedback(deps.feedback, 'skills.lookup', result, ctx);
      return { result };
    },

    // 衰减：对技能 strength 衰减，低于阈值遗忘（返回被遗忘项）。
    'skills.decay': async (input, ctx) => {
      const decay = Number.isFinite(input?.decay) ? clamp(input.decay) : 0.1;
      const threshold = Number.isFinite(input?.threshold) ? clamp(input.threshold) : 0.05;
      const decayed = [];
      const forgotten = [];
      for (const [name, s] of [...store.entries()]) {
        s.strength = clamp((s.strength ?? 1) - decay);
        s.lastUsed = now();
        if (s.strength <= threshold) {
          store.delete(name);
          forgotten.push(name);
        } else {
          decayed.push({ name, strength: s.strength });
        }
      }
      const artifacts = { decay, threshold, decayed, forgotten, size: store.size };
      const result = ok(artifacts, { score: 1, confidence: 1 });
      emitFeedback(deps.feedback, 'skills.decay', result, ctx);
      return { result };
    },
  };
}

function clamp(v) {
  if (!Number.isFinite(v)) return 0.5;
  return Math.min(1, Math.max(0, v));
}
