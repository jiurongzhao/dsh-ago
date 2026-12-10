# 能力算子报告（capability operators, task-57）

> 范围：v0.2.0 能力算子，接 `control/feedback-bus.mjs`（FeedbackBus）正负反馈。
> 只写 `control/operators/handlers/`、`control/operators/registry.json`（追加）、本报告与测试；
> 不改 runtime / aios / start.js / pack / vendor / app，不 commit。

## 0. 交付概览

| 项 | 值 |
|---|---|
| 能力算子数 | **19**（17 新增 registry 条目 + `verification.check`/`context.prune` 两处既有条目接线） |
| registry 最终规模 | **106 条目**（L0 73 / L1 33 / 32 域；新增 `thinking`/`memory`/`skills` 三域） |
| 自测 | `control/operators/capability-ops.test.mjs` → **102 PASS / 0 FAIL**（fake model/fetch/judge/verifier/verify/scorer/store） |
| 既有回归 | `control/aios-kernel.test.mjs` → 33 PASS（`verification.check` 向后兼容） |
| 反馈接入 | 每个 handler 通过注入的 `feedback`（FeedbackBus）`submit()` 归一化 OperatorResult |

统一返回契约 **OperatorResult**：

```json
{ "status": "ok|fail|partial", "score": 0..1|null, "confidence": 0..1|null,
  "cost": {"tokens": 0, "ms": 0}, "artifacts": {}, "error": null }
```

`status/score/confidence/cost/error` 与 `feedback-bus.mjs` 的 FeedbackUnit 字段一一对应，
`emitFeedback(bus, opId, result, ctx)` 直接把结果归一为 FeedbackUnit 提交（`bus` 未注入则跳过，
不落盘、不抛错）。

---

## 1. verification 域

### 1.1 verification.check（结构化断言，L0）
- 论文引用：受 DSPy Assertions（Khattab et al., 2023）与可验证输出「结构化校验」启发；属确定性检查，无模型调用。
- 输入：`{content, criteria:{minLength?,maxLength?,contains?,notContains?,regex?}}`。
- 输出：OperatorResult；`artifacts = {ok, violations[], checks[]}`；顶层额外暴露 `ok/violations/checks`（向后兼容 `aios-kernel.test.mjs`）。
- 评分：无 violation → `score=1`；有 n 条 violation → `score=max(0, 1-0.2n)`（`status=fail`）。
- 反馈接入：`emitFeedback` → FeedbackBus（ok/fail 信号由 score 导出）。
- 测试证据：通过/失败两分支、六字段契约、violations 非空（capability-ops.test §1）；aios-kernel.test 33 PASS。
- 限制：仅字符串断言；不支持语义等价判定（语义判定交给 `verification.llm_judge`）。

### 1.2 verification.llm_judge（LLM 判定器，L0）
- 论文引用：LLM-as-a-Judge（MT-Bench，Zheng et al., 2023）。
- 输入：`{statement, question?, groundTruth?}`；`judge({statement,question,groundTruth}) -> {verdict,score,rationale}`（**注入 judge 函数，默认 stub**）。
- 输出：`artifacts = {verdict, score, rationale}`。
- 评分：`score = judge.score`（verdict 为真时 clamp 到 ≥0.5，否则 ≤0.5）；`confidence = judge.confidence ?? 0.8`。
- 反馈接入：emitFeedback（verdict 决定 ok/fail 信号）。
- 测试证据：fake judge（含 "4" 判真）→ verdict=true。
- 限制：默认 stub 恒判真；判定质量取决于注入 judge，无 position bias 校正。

### 1.3 verification.self_consistency（自洽投票，L0）
- 论文引用：Self-Consistency（Wang et al., ICLR 2023）。
- 输入：`{question, samples?}`；`model({prompt,sample,samples}) -> string`（**注入 model**）采样 n 次（默认 3）。
- 输出：`artifacts = {answer, samples[], votes{}, agreement, n}`。
- 评分：`score = agreement`（多数占比）；`confidence = agreement`。
- 反馈接入：emitFeedback。
- 测试证据：fake model 三采样全同 → answer 一致、agreement=1、score=1。
- 限制：仅多数投票，未做答案归一化/加权；采样成本随 n 线性增长。

---

## 2. thinking 域（新域）

### 2.1 thinking.best_of_n（N 选最优，L0）
- 论文引用：Best-of-N 采样（Inference-time scaling，Stiennon et al., 2020 / Lightman et al. 过程奖励）。
- 输入：`{prompt, n?}`；`model({prompt,i,n}) -> string` + `scorer({text,prompt,i}) -> number|{score}`（均可注入）。
- 输出：`artifacts = {best, candidates[{text,score}], n}`。
- 评分：`score = best.score`；`confidence = 0.5 + (best.score - 次佳.score)`（差距越大越自信，clamp）。
- 反馈接入：emitFeedback。
- 测试证据：fake model 生成含 "gold" 候选、fake scorer 给高分 → 选到含 gold 的候选、3 候选。
- 限制：scorer 与 generator 分离时需保证打分一致性；默认 stub scorer 恒 0.5。

### 2.2 thinking.tot（思维树搜索，L1/meta）
- 论文引用：Tree of Thoughts（Yao et al., NeurIPS 2023）。
- 输入：`{problem, maxNodes?, maxDepth?, branchFactor?, threshold?}`；`model({problem,path,branch}) -> string` 生成分支，`verifier({problem,path}) -> {score,...}` 打分。
- 输出：`artifacts = {best(path[]), bestScore, terminal, nodes, maxNodes, maxDepth, branchFactor, threshold, budgetExhausted}`。
- 评分：`score = clamp(bestScore)`；`confidence = terminal ? 0.7 : 0.4`。
- 算法：best-first 展开 + `threshold` 剪枝 + `maxNodes/maxDepth` 预算。
- 反馈接入：emitFeedback。
- 测试证据：fake verifier 偏爱 "step-A" 分支、threshold=0.5 → 最佳路径含 step-A、节点数 ≤ maxNodes。
- 限制：剪枝阈值固定（未做自适应）；不回溯已剪枝分支（可能漏掉需先差后好的路径）。

---

## 3. reflection / meta

### 3.1 reflection.reflect（反思 + plan patch，L0）
- 论文引用：Reflexion（Shinn et al., NeurIPS 2023）；ReAct 后的自我纠错。
- 输入：`{error, trace?, plan?, attempt?}`；`model({error,trace,plan,attempt}) -> {reflection,patch,learnings}|string`。
- 输出：`artifacts = {reflection, patch, learnings[], error}`。
- 评分：有 patch → 0.7，否则 0.5；`confidence=0.6`。
- 反馈接入：emitFeedback（失败→反思信号，供下游 replan）。
- 测试证据：fake model 产出反思文本。
- 限制：反思文本未持久化（未接长期记忆）；patch 与 plan 的结构校验在 `meta.replan` 侧。

### 3.2 meta.replan（错误 → 新 plan，L1/meta）
- 论文引用：自我重规划（ReAct / Reflexion 的 replan 步骤；AIOS 的 plan 修订）。
- 输入：`{error, goal?, plan?}`；`model({error,goal,plan,task:'replan'})`。
- 输出：`artifacts = {plan:{goal, steps[]}, error, reason}`（归一化：接受 `{plan}|{steps}|数组|{goal,steps}`）。
- 评分：有非空 steps → 0.7，否则 0.4；`confidence=0.6`。
- 反馈接入：emitFeedback。
- 测试证据：fake model 返回 `{goal,steps}` → `artifacts.plan.steps` 为数组。
- 限制：plan 作为数据返回（不自动执行），由调度器另行消费；默认 stub plan 仅回环自身。

---

## 4. retrieval 域

### 4.1 retrieval.query_rewrite（查询改写，L0）
- 论文引用：RAG 的 query rewriting（Ma et al., 2023；HyDE 思路的变体）。
- 输入：`{query, history?}`；`model({query,history,task:'rewrite'}) -> string|{rewrites[]}`。
- 输出：`artifacts = {original, rewrites[], chosen}`。
- 评分：改写后有变化 → 0.8，否则 0.5；`confidence=0.7`。
- 反馈接入：emitFeedback。
- 测试证据：fake model 返回 2 条改写。
- 限制：未做改写质量的检索召回对比（需接真实索引才可评）。

### 4.2 retrieval.retrieve（检索取回，L0）
- 论文引用：RAG（Lewis et al., 2020）检索器。
- 输入：`{query, k?, corpus?}`；`fetch(query,corpus) -> [{id,text,score}]`（**注入 fetch 函数**）。
- 输出：`artifacts = {query, hits[], k, total}`（按 score 降序取前 k）。
- 评分：有命中 → `max(0.3, hits[0].score)`，否则 0；`confidence = hits?0.6:0.3`。
- 反馈接入：emitFeedback。
- 测试证据：fake fetch 返回 2 条 → d0(0.9) 排第一。
- 限制：仅注入式检索，未接向量索引/真实语料。

### 4.3 retrieval.rerank（重排，L0）
- 论文引用：RAG reranking（cross-encoder 重排；Nogueira & Cho, 2019）。
- 输入：`{query, candidates[{id,text}], k?}`；`model({query,candidate,task:'rerank'}) -> number|{score}`。
- 输出：`artifacts = {query, ranked[], all[], k}`。
- 评分：`score = ranked[0].score`；`confidence = 0.5 + (top1 - top2)`。
- 反馈接入：emitFeedback。
- 测试证据：fake model 给含 "gold" 的候选 0.95 → 排第一。
- 限制：逐条打分成本 O(n)；默认退化为候选自带 score。

### 4.4 retrieval.verify（groundedness 校验，L0）
- 论文引用：Self-RAG（Asai et al., 2023）/ CRAG（Yan et al., 2024）的 groundedness 检查。
- 输入：`{claim, evidence?}`；`verify({claim,evidence}) -> {verdict,supported,score,rationale}`（**注入 verify 函数**）。
- 输出：`artifacts = {claim, verdict, supported, score, rationale}`。
- 评分：verdict 真 → `max(0.5, score)`，否则 `min(0.5, score)`；`confidence = verify.confidence ?? 0.7`。
- 反馈接入：emitFeedback。
- 测试证据：fake verify 对含 "true" 的 claim 判真。
- 限制：默认 stub 恒判真；未做证据引用定位（citation span）。

---

## 5. memory 域（新域，MemGPT 分页）

### 5.1 memory.page_in（页入短期，L0）
- 论文引用：MemGPT（Packer et al., 2023）主上下文载入。
- 输入：`{key, content}`；写入注入的 `store`（默认进程内 Map），`page:'short'`。
- 输出：`artifacts = {key, page:'short', stored, size, content(截断 200)}`。
- 评分：`score=1, confidence=1`（确定性）。
- 反馈接入：emitFeedback。
- 测试证据：page_in 后 `store.get(k).page === 'short'`。

### 5.2 memory.page_out（驱逐到长期，L0）
- 论文引用：MemGPT 的 context window 腾挪（eviction）。
- 输入：`{key}`；`page:'long'` + `evictedAt`。
- 输出：`artifacts = {key, page:'long', evicted, content}`。
- 评分：`score=1, confidence=1`；key 不存在 → fail(score 0)。
- 反馈接入：emitFeedback。
- 测试证据：page_out 后 `page === 'long'`。

### 5.3 memory.consolidate（合并长期记忆，L1/meta）
- 论文引用：MemGPT / Generative Agents（Park et al., 2023）的记忆合并与更高层反思。
- 输入：`{keys?|items?}`；`model({items,task:'consolidate'}) -> summary`。
- 输出：`artifacts = {consolidated, merged[], count}`。
- 评分：有摘要 → 0.8，否则 0.4；`confidence=0.7`。
- 反馈接入：emitFeedback。
- 测试证据：fake model 返回 `{summary:'merged-summary'}` → consolidated 命中。
- 限制：默认 store 进程内、不持久化；合并项未从 store 删除（仅返回摘要）。

---

## 6. context 域

### 6.1 context.pack（Lost-in-Middle 打包，L0）
- 论文引用：Lost in the Middle（Liu et al., TACL 2023）。
- 输入：`{items[{id,text,relevance}], maxTokens?}`；token 估算 `ceil(len/4)`。
- 输出：`artifacts = {packed[], dropped[], tokens, maxTokens, order:'lost-in-middle'}`。
- 排序：相关性降序后，最高放首位、次高放末位、再次位次前、…… 最低沉入中段；再按 `maxTokens` 截断。
- 评分：有 packed → 1，否则 0；`confidence=0.8`。
- 反馈接入：emitFeedback。
- 测试证据：`relevance 0.99/0.1` → 高相关排首位、低相关超预算被丢。
- 限制：token 为字符/4 估算（非真实 tokenizer）；未做重叠/去重。

### 6.2 context.prune（裁剪，L1/meta）
- 论文引用：LLMLingua / LongLLMLingua（Jiang et al., 2023）的 token 预算压缩。
- 输入：`{items[], maxTokens?, keep?}`；按相关性降序保留，超预算/超 `keep` 丢弃。
- 输出：`artifacts = {kept[], dropped[], tokens, maxTokens, keep}`。
- 评分：有 kept → 1，否则 0；`confidence=0.8`。
- 反馈接入：emitFeedback。
- 测试证据：低相关超预算项被丢弃。
- 限制：仅按相关性/预算裁剪，不做语义压缩；原有 manifest 里为 L1（canCall 引用 working-memory.compact/retrieval.rank），本实现为纯函数终态（不递归）。

---

## 7. skills 域（新域，Voyager 技能库）

### 7.1 skills.record（记录技能，L0）
- 论文引用：Voyager（Wang et al., 2023）技能库写入。
- 输入：`{name, code?, description?, strength?}`；写入注入 `store`（name 唯一，覆盖更新）。
- 输出：`artifacts = {name, stored, size, description, strength}`。
- 评分：`score=1, confidence=1`。
- 反馈接入：emitFeedback。
- 测试证据：record 后 lookup 命中。

### 7.2 skills.lookup（检索技能，L0）
- 论文引用：Voyager 技能检索（名称/描述关键词相关度）。
- 输入：`{query}`；对 name/description 关键词打分 × strength。
- 输出：`artifacts = {query, matched, score, description, size}`。
- 评分：`score = 最佳相关度`；`confidence = clamp(score)`；无匹配 → fail(score 0)。
- 反馈接入：emitFeedback。
- 测试证据：query "write file" 命中 "write_file"。
- 限制：关键词匹配（无 embedding）；`lastUsed` 未用于遗忘策略。

### 7.3 skills.decay（技能衰减/遗忘，L0）
- 论文引用：Voyager 技能库的遗忘（strength 衰减）。
- 输入：`{decay?(默认0.1), threshold?(默认0.05)}`；`strength -= decay`，低于阈值删除。
- 输出：`artifacts = {decay, threshold, decayed[], forgotten[], size}`。
- 评分：`score=1, confidence=1`。
- 反馈接入：emitFeedback。
- 测试证据：strength 0.4 → decay 0.2 → 0.2 ≤ 0.3 → forgotten 命中。
- 限制：线性衰减，未按 lastUsed 做时间加权；默认 store 不持久化。

---

## 8. 依赖注入与 stub

所有 handler 经 `create(deps)` 工厂构造，`deps` 可注入：

| 依赖 | 用途 | 默认 stub（`_opresult.mjs#STUB`） |
|---|---|---|
| `model` | 采样/生成/摘要/改写/重排 | 返回 `stub:<prompt前40>` |
| `judge` | llm_judge | `{verdict:true,score:1,rationale:'stub judge'}` |
| `verifier` | tot 剪枝打分 | `{score:0.5,verdict:true}` |
| `verify` | retrieval.verify | `{verdict:true,supported:true,score:0.5}` |
| `scorer` | best_of_n 打分 | `0.5` |
| `fetch` | retrieve 取回 | `[{id:'stub-0',text,score:0.5}]` |
| `store` | memory/skills 存储 | 进程内 `Map` |
| `feedback` | FeedbackBus 接入 | 无（跳过） |

`pick(deps,key)` 在未注入时回落 stub，保证真实内核（只注入 `managers`）也能安全运行。

## 9. FeedbackBus 接入路径

`emitFeedback(bus, opId, result, meta)` 把 OperatorResult 归一为 FeedbackUnit：

```
bus.submit({ opId, status:result.status, score:result.score, confidence:result.confidence,
             cost:result.cost, errorType:result.error, sessionId/planId/parentId: meta })
```

测试证据（capability-ops.test §8）：注入 `FeedbackBus({jsonlPath:null})` 后连跑
`verification.check` 成功/失败各一次 → `aggregate('opId')` 得 `calls=2, ok=1, fail=1`，
且每条 unit 含 `opId/cost`。总线不落盘、不改全局状态（测试用内存总线）。

## 10. registry 追加与校验

- 新增 17 条目（均 `status:"wired"`、`canCall:[]`——纯注入依赖，不递归其它算子）。
- 新增 3 域：`thinking`(2)、`memory`(3)、`skills`(3)；扩展 5 域：`verification`(3→5)、`reflection`(3→4)、`meta`(3→4)、`retrieval`(3→7)、`context`(3→4)。
- `counts`/`domains[].entryCount/l0/l1/entryIds` 全量重算，保持自洽。
- 校验（`node` + 内联 Python）：
  - JSON parse OK；`loadRegistry` 不抛（id 唯一、level∈{L0,L1}、domain∈domains）。
  - canCall：`danglingRefs=0, deadWildcards=0`（106 条全检）。
  - `domains=32, entries=106, l0=73, l1=33, withTokens=32`。

## 11. 限制汇总

1. 所有模型/fetch 依赖为注入函数；未接真实 LLM/检索后端（默认 stub 为离线确定性占位）。
2. token 成本为 `ceil(len/4)` 估算，非真实 tokenizer。
3. memory/skills 默认 store 为进程内 Map，不持久化、不跨会话。
4. `meta.replan`/`thinking.tot`/`memory.consolidate` 虽标 L1（meta），但以 `{result}` 终态返回，不递归调度其它算子。
5. `context.prune` 沿用 manifest 的 L1 定位，但本实现为纯函数终态（未递归 `working-memory.compact`/`retrieval.rank`）。
6. 评分/置信度阈值（0.5/0.7/0.8 等）为启发式默认，未做校准。
7. 遗留：`control/operator-runtime.test.mjs`（task-53 所有，非本任务写范围）仍有 4 处硬编码 `entries=89 / L0=59 / L1=30 / domains=29` 断言，需其 owner 按新规模（106/73/33/32）更新；功能断言全部仍通过。
