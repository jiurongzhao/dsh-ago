import { SkillStore } from '../plugin/dshago-skills/index.js';

const store = new SkillStore();
const defs = [
  ['build frontend', 'build the frontend with npm', ['npm run build'], ['build', 'npm']],
  ['fix build error', 'fix a build error', ['npm install', 'npm run build'], ['build', 'fix']],
  ['deploy with git', 'deploy using git push', ['git add .', 'git push origin main'], ['git', 'deploy']],
  ['run python tests', 'run python test suite', ['python -m pytest'], ['python', 'test']],
  ['curl api', 'call an api with curl', ['curl -X GET https://api.example.com'], ['curl', 'api']],
];
const mergedIds = new Set();
for (const [n, d, s, t] of defs) {
  const r = store.addSkill(n, d, s, t);
  if (r.merged) mergedIds.add(r.id);
}

const dup = store.addSkill('build frontend', 'build the frontend with npm', ['npm run build', 'npm test'], ['build', 'npm']);
if (dup.merged) mergedIds.add(dup.id);

const queries = [
  ['how to build the frontend', 'build frontend'],
  ['fix the build error', 'fix build error'],
  ['deploy to production with git', 'deploy with git'],
  ['run python unit tests', 'run python tests'],
  ['call an api with curl', 'curl api'],
];

let hits = 0;
const rows = [];
for (const [q, expect] of queries) {
  const r = store.searchSkills(q, 1)[0];
  const ok = r && r.name === expect;
  if (ok) hits++;
  rows.push({ q, expected: expect, got: r?.name || '(none)', ok });
}

console.log('## Skills Eval');
console.log('');
console.log('| query | expected | got | hit |');
console.log('|---|---|---|---|');
for (const r of rows) {
  console.log(`| ${r.q} | ${r.expected} | ${r.got} | ${r.ok ? '✓' : '✗'} |`);
}
console.log('');
console.log(`**Hit rate: ${hits}/${queries.length} = ${((hits / queries.length) * 100).toFixed(0)}%**`);
console.log('');
console.log('## Merge table');
console.log('');
console.log('| skill | merged | steps |');
console.log('|---|---|---|');
for (const s of store.skills) {
  console.log(`| ${s.name} | ${mergedIds.has(s.id) ? 'yes' : 'no'} | ${s.steps.length} |`);
}
