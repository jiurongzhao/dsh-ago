import test from 'node:test';
import assert from 'node:assert/strict';
import { SkillStore, extractSkill, renderSkillPrompt } from '../index.js';

test('dedup merge via Jaccard > 0.75', () => {
  const store = new SkillStore();
  const a = store.addSkill('fix build error', 'how to fix a build error', ['npm run build'], ['build', 'fix']);
  const b = store.addSkill('fix build error', 'how to fix a build error', ['npm run build', 'npm test'], ['build', 'fix', 'ci']);
  assert.equal(b.merged, true);
  assert.equal(b.id, a.id);
  const skill = store.skills.find((s) => s.id === a.id);
  assert.equal(skill.steps.length, 2);
});

test('search hit', () => {
  const store = new SkillStore();
  store.addSkill('deploy with git', 'deploy using git push', ['git push origin main'], ['git']);
  store.addSkill('build frontend', 'build the frontend app', ['npm run build'], ['build']);
  store.addSkill('python test', 'run python tests', ['python -m pytest'], ['python']);
  const res = store.searchSkills('how to build the frontend', 1);
  assert.equal(res[0].name, 'build frontend');
});

test('success/fail counts', () => {
  const store = new SkillStore();
  const { id } = store.addSkill('a', 'b', ['c'], ['d']);
  store.recordOutcome(id, true);
  store.recordOutcome(id, true);
  store.recordOutcome(id, false);
  const sk = store.skills.find((s) => s.id === id);
  assert.equal(sk.successCount, 2);
  assert.equal(sk.failCount, 1);
});

test('extractSkill', () => {
  const t = [
    { role: 'user', content: '目标：fix the build error' },
    { role: 'assistant', content: '```bash\nnpm run build\n```\nresult: build passed' },
  ];
  const s = extractSkill(t);
  assert.ok(s.name);
  assert.ok(s.steps.includes('npm run build'));
  assert.ok(s.tags.length > 0);
});

test('render length', () => {
  const skills = Array.from({ length: 10 }, (_, i) => ({
    name: `skill${i}`,
    description: 'x'.repeat(100),
    steps: ['step'],
  }));
  const out = renderSkillPrompt(skills, 600);
  assert.ok(out.length <= 600);
});
