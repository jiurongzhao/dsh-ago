// plugin-tools-test.mjs — 零依赖验证 dsh-ago 4 个离线库插件已注册真正的 DSH 工具。
// 用 mock ctx.tools 模拟 DSH Host 的 ToolsService，验证 apply 注册 + execute 调用 + output.schema。
// 运行：node scripts/plugin-tools-test.mjs

import * as rag from '../plugin/dshago-tool-rag/index.js';
import * as skills from '../plugin/dshago-skills/index.js';
import * as team from '../plugin/dshago-team/index.js';
import * as curator from '../plugin/dshago-context-curator/index.js';

// ---- 最小 JSON Schema 子集校验（对齐 DSH dsh-tools 运行时语义） ----
function validateSchema(node, value, path) {
  if (node == null) return;
  if (Array.isArray(node.oneOf)) {
    for (const sub of node.oneOf) {
      try { validateSchema(sub, value, path); return; } catch (_) { /* try next */ }
    }
    throw new Error(`${path}: 不匹配 oneOf 任一分支`);
  }
  const t = node.type;
  if (t === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${path}: 期望 object`);
    if (Array.isArray(node.required)) {
      for (const k of node.required) {
        if (value[k] === undefined) throw new Error(`${path}: 缺少 required 键 "${k}"`);
      }
    }
    if (node.properties) {
      for (const [k, sub] of Object.entries(node.properties)) {
        if (value[k] !== undefined) validateSchema(sub, value[k], `${path}.${k}`);
      }
    }
  } else if (t === 'array') {
    if (!Array.isArray(value)) throw new Error(`${path}: 期望 array`);
    if (node.items) for (let i = 0; i < value.length; i++) validateSchema(node.items, value[i], `${path}[${i}]`);
  } else if (t === 'string') {
    if (typeof value !== 'string') throw new Error(`${path}: 期望 string`);
  } else if (t === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${path}: 期望 number`);
  } else if (t === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`${path}: 期望 integer`);
  } else if (t === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`${path}: 期望 boolean`);
  } else if (t === 'null') {
    if (value !== null) throw new Error(`${path}: 期望 null`);
  }
}

// ---- mock ctx.tools（只实现 register，返回假 disposer） ----
function makeCtx() {
  const registry = new Map();
  const ctx = {
    tools: {
      register(tool) {
        if (!tool || typeof tool.name !== 'string') throw new Error('register: tool.name 缺失');
        if (typeof tool.execute !== 'function') throw new Error(`register: ${tool.name}.execute 缺失`);
        if (typeof tool.output?.render !== 'function') throw new Error(`register: ${tool.name}.output.render 缺失`);
        registry.set(tool.name, tool);
        return () => {}; // 假 disposer
      },
    },
  };
  return { ctx, registry };
}

function collect(mod) {
  const { ctx, registry } = makeCtx();
  mod.apply(ctx);
  return registry;
}

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.error(`FAIL  ${name}: ${e.message}`); }
}

async function runTool(registry, name, args) {
  const tool = registry.get(name);
  if (!tool) throw new Error(`未注册工具 ${name}`);
  const value = await tool.execute(args ?? {});
  if (tool.output?.schema) validateSchema(tool.output.schema, value, name);
  const blocks = tool.output.render(args ?? {}, value);
  if (!Array.isArray(blocks) || !blocks.every((b) => b && b.type === 'text' && typeof b.text === 'string')) {
    throw new Error(`${name}.render 未返回 [{type:'text',text}] 块数组`);
  }
  return value;
}

// =====================================================================
console.log('== tool-rag ==');
{
  const reg = collect(rag);
  check('注册 tool_rag_select / tool_rag_plan_dag', () => {
    if (!reg.has('tool_rag_select') || !reg.has('tool_rag_plan_dag')) throw new Error('工具名缺失');
  });
  check('无 ctx.tools 时 apply 不抛（保持空 apply 契约）', () => { rag.apply(); rag.apply({}); });

  const sel = await runTool(reg, 'tool_rag_select', {
    task: 'build a web scraper',
    tools: [
      { name: 'web_search', description: 'search the web for results' },
      { name: 'python_exec', description: 'run python code' },
      { name: 'http_fetch', description: 'fetch a url and return html' },
    ],
    k: 2,
  });
  check('tool_rag_select 返回 ≤k 条且含 name/score', () => {
    if (!Array.isArray(sel.matches) || sel.matches.length === 0 || sel.matches.length > 2) throw new Error(JSON.stringify(sel));
    if (!sel.matches.every((m) => typeof m.name === 'string' && typeof m.score === 'number')) throw new Error('字段类型');
  });

  const dag = await runTool(reg, 'tool_rag_plan_dag', {
    toolCalls: [
      { id: 'a', name: 'http_fetch' },
      { id: 'b', name: 'parse', dependsOn: ['a'] },
    ],
  });
  check('tool_rag_plan_dag 返回 2 层无环', () => {
    if (dag.hasCycle !== false) throw new Error('hasCycle 应为 false');
    if (!Array.isArray(dag.layers) || dag.layers.length !== 2) throw new Error(JSON.stringify(dag.layers));
    if (!Array.isArray(dag.order) || dag.order.length !== 2) throw new Error('order');
  });
}

// =====================================================================
console.log('== skills ==');
{
  const reg = collect(skills);
  check('注册 skill_add / skill_search / skill_extract', () => {
    if (!reg.has('skill_add') || !reg.has('skill_search') || !reg.has('skill_extract')) throw new Error('工具名缺失');
  });

  const added = await runTool(reg, 'skill_add', {
    name: 'Deploy Service',
    description: 'build and push a docker image then deploy',
    steps: ['npm run build', 'docker push', 'kubectl apply'],
    tags: ['ci', 'deploy'],
  });
  check('skill_add 返回 {id, merged:false}', () => {
    if (typeof added.id !== 'string' || !added.id) throw new Error('id');
    if (added.merged !== false) throw new Error('merged 应为 false');
  });

  const found = await runTool(reg, 'skill_search', { query: 'deploy docker', k: 3 });
  check('skill_search 命中刚加入的技能', () => {
    if (!Array.isArray(found.matches) || found.matches.length === 0) throw new Error(JSON.stringify(found));
    if (!found.matches.some((m) => m.id === added.id)) throw new Error('未命中新技能');
  });

  const extracted = await runTool(reg, 'skill_extract', {
    transcript: 'Build the deploy pipeline\n$ npm run build\n$ docker push myimage\n$ kubectl apply -f deploy.yaml',
  });
  check('skill_extract 返回 name/steps/tags', () => {
    if (typeof extracted.name !== 'string' || !extracted.name) throw new Error('name');
    if (!Array.isArray(extracted.steps) || extracted.steps.length === 0) throw new Error('steps');
    if (!Array.isArray(extracted.tags)) throw new Error('tags');
  });
}

// =====================================================================
console.log('== team ==');
{
  const reg = collect(team);
  check('注册 team_dispatch', () => { if (!reg.has('team_dispatch')) throw new Error('工具名缺失'); });

  const ok = await runTool(reg, 'team_dispatch', {
    tasks: [
      { id: 't1', cost: 1, requires: { x: 1 } },
      { id: 't2', deps: ['t1'], cost: 1, requires: { x: 1 } },
    ],
    workers: [{ id: 'w1', skills: { x: 2 }, cost: 1, load: 0, budget: 10 }],
  });
  check('team_dispatch 全部分配，2 层、0 未分配', () => {
    if (!Array.isArray(ok.layers) || ok.layers.length !== 2) throw new Error(JSON.stringify(ok.layers));
    if (!Array.isArray(ok.unassigned) || ok.unassigned.length !== 0) throw new Error(JSON.stringify(ok.unassigned));
  });

  const nb = await runTool(reg, 'team_dispatch', {
    tasks: [{ id: 't9', cost: 5 }],
    workers: [{ id: 'w0', cost: 1, load: 0, budget: 1 }],
  });
  check('team_dispatch 预算不足 → unassigned reason=no-budget', () => {
    if (!Array.isArray(nb.unassigned) || nb.unassigned.length !== 1) throw new Error(JSON.stringify(nb));
    if (nb.unassigned[0].reason !== 'no-budget') throw new Error(nb.unassigned[0].reason);
  });
}

// =====================================================================
console.log('== context-curator ==');
{
  const reg = collect(curator);
  check('注册 cache_savings / stable_prefix_check', () => {
    if (!reg.has('cache_savings') || !reg.has('stable_prefix_check')) throw new Error('工具名缺失');
  });

  const s = await runTool(reg, 'cache_savings', { texts: ['hello world', 'hello world again', 'hello world again and more'] });
  check('cache_savings 返回省字数字段且 saved>0', () => {
    if (!(s.savedChars > 0)) throw new Error(JSON.stringify(s));
    if (typeof s.totalChars !== 'number' || typeof s.estimatedTokens !== 'number' || typeof s.ratio !== 'number') throw new Error('字段缺失');
  });

  const same = await runTool(reg, 'stable_prefix_check', {
    prevMessages: [{ role: 'system', content: 'You are helpful.' }, { role: 'user', content: 'hello' }],
    curMessages: [{ role: 'system', content: 'You are helpful.' }, { role: 'user', content: 'hello' }],
  });
  check('stable_prefix_check 相同前缀 → stable=true', () => {
    if (same.stable !== true) throw new Error(JSON.stringify(same));
  });

  const diff = await runTool(reg, 'stable_prefix_check', {
    prevMessages: [{ role: 'system', content: 'You are helpful.' }, { role: 'user', content: 'hello' }],
    curMessages: [{ role: 'system', content: 'You are helpful.' }, { role: 'user', content: 'world' }],
  });
  check('stable_prefix_check 不同前缀 → stable=false 且 changedAt≥0', () => {
    if (diff.stable !== false) throw new Error(JSON.stringify(diff));
    if (!(diff.changedAt >= 0)) throw new Error(JSON.stringify(diff));
  });
}

// =====================================================================
console.log(failed === 0 ? '\n全部通过 ✔' : `\n${failed} 项失败 ✘`);
process.exit(failed === 0 ? 0 : 1);
