# dshago Skills Library

Offline skill/experience library (`@dshago/dshago-skills`), zero-dependency ESM.

## Inspirations
- **Voyager**: skill as (name, description, code/steps); progressive library growth.
- **ExpeL**: success/failure experience accumulation per skill.
- **AWM**: retrieval of past experience for new tasks.
- **Reflexion**: success/failure signals shape future behavior.

## Data structures
- **Skill**: `{ id, name, description, steps[], tags[], successCount, failCount }`.
- **BM25 (simplified)**: bag-of-words term scoring over name+description+steps+tags.
- **SimHash/Jaccard**: token-set Jaccard > 0.75 merges duplicates; counts preserved.
- **Decay**: score = `(success - fail) * 0.95^age`; age = clock - last touch.
- **Optional vector**: `searchSkills(q, k, { vectors: sk => n })` adds an embedding signal.

## API
- `new SkillStore(filePath?)` — pure memory unless filePath given (Node fs only).
- `addSkill(name, description, steps, tags) -> { id, merged }`
- `searchSkills(query, k=3, opts?) -> [{ id, name, score }]`
- `recordOutcome(id, ok) -> bool`
- `toJson() / fromJson(json)`, `save() / load()`
- `extractSkill(transcript) -> { name, description, steps, tags }` (heuristic, no LLM)
- `renderSkillPrompt(skills, maxChars=600) -> string`

## Wire into DSH agent (offline library; wiring left to root)
1. Place `plugin/dshago-skills/` under the plugin tree (cordis patch registers it).
2. Import `SkillStore` in an agent tool/service.
3. On task start: `store.searchSkills(goal)`; inject `renderSkillPrompt(topK)` into context.
4. On task end: `extractSkill(transcript)` then `store.addSkill(...)`; `recordOutcome(id, ok)`.
5. Persist with `save()` when a filePath is configured.

## Metrics
- Merge precision (Jaccard threshold), top-k hit rate, success rate per skill.
- `scripts/skills-eval.mjs` prints hit rate + merge table.

## Limitations
- Lexical BM25/Jaccard, no semantic embeddings by default (opt-in vector hook).
- Heuristic extraction may miss or mislabel steps; no LLM refinement.
- No feedback weighting beyond success/fail; no cross-task composition yet.
