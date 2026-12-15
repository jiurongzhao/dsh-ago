// @dshago/dshago-skills — offline skill/experience library (zero-dependency ESM)

function tokenize(text) {
  if (!text) return [];
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9_\-\u4e00-\u9fff]+/)
    .filter(Boolean);
}

function jaccard(a, b) {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size === 0 && sb.size === 0) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

export class SkillStore {
  #filePath;
  #skills = [];
  #clock = 0;

  constructor(filePath) {
    this.#filePath = filePath ?? null;
  }

  get skills() {
    return this.#skills;
  }

  #nextId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return 'skill-' + (this.#skills.length + 1) + '-' + Date.now();
  }

  #tokens(sk) {
    return tokenize(
      [sk.name, sk.description, ...(sk.steps || []), ...(sk.tags || [])].join(' ')
    );
  }

  #docFreq(term) {
    let n = 0;
    for (const sk of this.#skills) {
      if (this.#tokens(sk).includes(term)) n++;
    }
    return n;
  }

  #touch(sk) {
    sk._lastTouch = this.#clock;
  }

  score(sk) {
    const age = this.#clock - (sk._lastTouch ?? 0);
    return (sk.successCount - sk.failCount) * Math.pow(0.95, age);
  }

  addSkill(name, description, steps, tags) {
    const stepsArr = Array.isArray(steps) ? steps : [];
    const tagsArr = Array.isArray(tags) ? tags : [];
    const newTokens = tokenize(
      [name, description, ...stepsArr, ...tagsArr].join(' ')
    );

    let best = null;
    let bestSim = 0;
    for (const sk of this.#skills) {
      const sim = jaccard(newTokens, this.#tokens(sk));
      if (sim > bestSim) {
        bestSim = sim;
        best = sk;
      }
    }

    if (best && bestSim > 0.75) {
      best.name = name || best.name;
      best.description = description || best.description;
      best.steps = Array.from(new Set([...(best.steps || []), ...stepsArr]));
      best.tags = Array.from(new Set([...(best.tags || []), ...tagsArr]));
      this.#touch(best);
      return { id: best.id, merged: true };
    }

    const skill = {
      id: this.#nextId(),
      name,
      description,
      steps: stepsArr,
      tags: tagsArr,
      successCount: 0,
      failCount: 0,
      _lastTouch: this.#clock,
    };
    this.#skills.push(skill);
    return { id: skill.id, merged: false };
  }

  searchSkills(query, k = 3, opts = {}) {
    const qTokens = tokenize(query);
    const results = this.#skills.map((sk) => {
      const fTokens = this.#tokens(sk);
      const tf = {};
      for (const t of fTokens) tf[t] = (tf[t] || 0) + 1;
      let bm25 = 0;
      for (const t of qTokens) {
        const f = tf[t] || 0;
        if (f > 0) {
          const idf = Math.log(
            1 + (this.#skills.length + 1) / (this.#docFreq(t) + 1)
          );
          bm25 += idf * ((f * 2.2) / (f + 1.2));
        }
      }
      let keywordHits = 0;
      for (const t of new Set(qTokens)) {
        const lower = sk.name.toLowerCase();
        const dLower = (sk.description || '').toLowerCase();
        if (
          lower.includes(t) ||
          dLower.includes(t) ||
          (sk.tags || []).some((tag) => tag.toLowerCase().includes(t))
        ) {
          keywordHits++;
        }
      }
      let score = bm25 * 2 + keywordHits * 3 + this.score(sk);
      if (typeof opts.vectors === 'function') score += opts.vectors(sk);
      return { id: sk.id, name: sk.name, score };
    });
    results.sort((a, b) => b.score - a.score);
    return results.slice(0, k);
  }

  recordOutcome(id, ok) {
    this.#clock++;
    const sk = this.#skills.find((s) => s.id === id);
    if (!sk) return false;
    if (ok) sk.successCount++;
    else sk.failCount++;
    this.#touch(sk);
    return true;
  }

  toJson() {
    return JSON.stringify({ skills: this.#skills, clock: this.#clock }, null, 2);
  }

  fromJson(json) {
    const data = typeof json === 'string' ? JSON.parse(json) : json;
    this.#skills = Array.isArray(data?.skills) ? data.skills : [];
    this.#clock = typeof data?.clock === 'number' ? data.clock : 0;
    return this;
  }

  async save() {
    if (!this.#filePath) return false;
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    await fs.mkdir(path.dirname(this.#filePath), { recursive: true });
    await fs.writeFile(this.#filePath, this.toJson(), 'utf8');
    return true;
  }

  async load() {
    if (!this.#filePath) return false;
    const fs = await import('node:fs/promises');
    try {
      const txt = await fs.readFile(this.#filePath, 'utf8');
      this.fromJson(txt);
      return true;
    } catch {
      return false;
    }
  }
}

export function extractSkill(transcript) {
  const text = Array.isArray(transcript)
    ? transcript
        .map((m) => (typeof m === 'string' ? m : m?.content || ''))
        .join('\n')
    : String(transcript);
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  let targetIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/目标|任务|build|fix|implement|实现|完成|添加|修复/i.test(lines[i])) {
      targetIdx = i;
      break;
    }
  }
  if (targetIdx < 0 && lines.length > 0) targetIdx = 0;

  let description = '';
  let name = '';
  if (targetIdx >= 0) {
    description = lines[targetIdx];
    name = description.replace(/[`$#>*]/g, '').trim().slice(0, 48);
  }

  const steps = [];
  let inBash = false;
  for (const l of lines) {
    if (l.startsWith('```')) {
      inBash = !inBash;
      continue;
    }
    if (inBash && l) {
      steps.push(l);
      continue;
    }
    if (/^\$\s+/.test(l)) {
      steps.push(l.replace(/^\$\s+/, '').trim());
      continue;
    }
    if (/^(npm|node|bash|curl|git|python|pnpm|yarn|npx)\b/i.test(l)) {
      steps.push(l);
    }
  }

  let result = '';
  for (const l of lines) {
    if (/结果|成功|失败|完成|输出|error|pass|fail|done|built/i.test(l)) {
      result = l;
      break;
    }
  }
  if (result && result !== description && !steps.includes(result)) {
    steps.push(result);
  }

  const tags = new Set();
  let m;
  const tagRe = /#(\w[\w-]*)/g;
  while ((m = tagRe.exec(text))) tags.add(m[1]);
  for (const t of ['build', 'fix', 'task', 'python', 'node', 'git', 'npm', 'bash']) {
    if (text.toLowerCase().includes(t)) tags.add(t);
  }

  return {
    name: name || 'extracted-skill',
    description: description || '',
    steps,
    tags: [...tags],
  };
}

export function renderSkillPrompt(skills, maxChars = 600) {
  const arr = Array.isArray(skills) ? skills : skills?.skills || [];
  let out = '';
  for (const sk of arr) {
    const line = `[${sk.name}] ${(sk.description || '').slice(0, 120)} -> ${(sk.steps || [])
      .slice(0, 3)
      .join('; ')}`;
    if ((out + line + '\n').length > maxChars) break;
    out += line + '\n';
  }
  return out;
}

// ---------------------------------------------------------------------------
// DSH Host 工具注册：把离线 skill/经验库暴露为真正的 DSH 工具。共享一个模块级
// SkillStore 实例，工具调用间经验可累积。命名导出保持不变，供 AGO 管线直接 import。
// ---------------------------------------------------------------------------

const skillStore = new SkillStore();

const skillAddTool = {
  name: 'skill_add',
  description: '向共享技能库添加或合并一条技能（name/description/steps/tags），返回其 id。',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: '技能名（必填）' },
      description: { type: 'string', description: '技能描述' },
      steps: { type: 'array', items: { type: 'string' }, description: '执行步骤列表' },
      tags: { type: 'array', items: { type: 'string' }, description: '标签列表' },
    },
    required: ['name'],
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '技能 id' },
        merged: { type: 'boolean', description: '是否合并进已有技能' },
      },
      required: ['id', 'merged'],
    },
    render: (args, value) => [{ type: 'text', text: `${value?.merged ? 'merged into' : 'added'} skill ${value?.id ?? ''}` }],
  },
  execute: async (args) => {
    const name = String(args?.name ?? '').trim();
    if (!name) throw new Error('name is required');
    return skillStore.addSkill(
      name,
      String(args?.description ?? ''),
      Array.isArray(args?.steps) ? args.steps.map(String) : [],
      Array.isArray(args?.tags) ? args.tags.map(String) : []
    );
  },
};

const skillSearchTool = {
  name: 'skill_search',
  description: '在共享技能库中用 BM25 + 关键字 + 经验分检索最相关的 top-k 技能。',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '检索查询（必填）' },
      k: { type: 'number', description: '返回条数，默认 3' },
    },
    required: ['query'],
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        matches: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '技能 id' },
              name: { type: 'string', description: '技能名' },
              score: { type: 'number', description: '综合得分' },
            },
            required: ['id', 'name', 'score'],
          },
        },
      },
      required: ['matches'],
    },
    render: (args, value) => {
      const matches = Array.isArray(value?.matches) ? value.matches : [];
      const text = matches.length
        ? matches.map((m) => `${m?.name}\t(${Number(m?.score ?? 0).toFixed(3)})`).join('\n')
        : '(no skills yet — try skill_add first)';
      return [{ type: 'text', text }];
    },
  },
  execute: async (args) => {
    const query = String(args?.query ?? '');
    const k = args?.k != null ? Math.max(1, args.k | 0) : 3;
    return { matches: skillStore.searchSkills(query, k) };
  },
};

const skillExtractTool = {
  name: 'skill_extract',
  description: '从一段对话/操作记录中启发式抽取可复用技能（name/description/steps/tags）。',
  parameters: {
    type: 'object',
    properties: {
      transcript: { type: 'string', description: '要抽取技能的原始文本（必填）' },
    },
    required: ['transcript'],
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        steps: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['name', 'description', 'steps', 'tags'],
    },
    render: (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  },
  execute: async (args) => {
    return extractSkill(String(args?.transcript ?? ''));
  },
};

export const inject = ['tools'];

export function apply(ctx) {
  if (typeof ctx?.tools?.register !== 'function') return;
  ctx.tools.register(skillAddTool);
  ctx.tools.register(skillSearchTool);
  ctx.tools.register(skillExtractTool);
}
