// Context cache evaluation: "stable prefix + append" vs "reorder every turn".
// Simulates 10/20/40 turn dialogues and reports prefix hit-rate + estimated
// token savings as a Markdown table.
import { RadixTree, estimateSavings } from '../plugin/dshago-context-curator/index.js';

const SYSTEM = 'You are a precise assistant. Keep answers short and factual.';
const FACTS = Array.from({ length: 20 }, (_, i) => `Fact ${i}: item-${i} has value ${i * 7}.`);

function makeDialogue(turns, reorder) {
  const msgs = [];
  const turnTexts = [];
  let prevPrefix = SYSTEM;
  for (let n = 0; n < turns; n++) {
    const user = `Turn ${n}: compute total for ${n} and ${n + 1}.`;
    const assistant = `Total is ${n + (n + 1)}.`;
    if (reorder) {
      // Reorder every turn: user task forced to the tail, prefix changes.
      const body = [SYSTEM, ...FACTS, user, assistant];
      turnTexts.push(body.join('\n'));
      msgs.push(...[user, assistant]);
    } else {
      // Stable prefix + append: prefix never changes, new turns appended.
      const body = prevPrefix + '\n' + user + '\n' + assistant;
      turnTexts.push(body);
      msgs.push(user, assistant);
      // Prefix remains fixed for the stable strategy.
      prevPrefix = prevPrefix; // unchanged
    }
  }
  return { turnTexts, msgs };
}

function evalStrategy(turns, reorder) {
  const { turnTexts } = makeDialogue(turns, reorder);
  // Simulate sequential requests through a prefix cache.
  const tree = new RadixTree();
  let hitChars = 0;
  let totalChars = 0;
  for (const t of turnTexts) {
    hitChars += tree.longestPrefix(t);
    totalChars += t.length;
    tree.insert(t);
  }
  const ratio = totalChars === 0 ? 0 : hitChars / totalChars;
  const tokens = Math.round(hitChars / 4);
  return { ratio, tokens, totalChars };
}

const rows = [];
for (const turns of [10, 20, 40]) {
  const stable = evalStrategy(turns, false);
  const reorder = evalStrategy(turns, true);
  rows.push({ turns, stable, reorder });
}

console.log('| 轮数 | 稳定前缀命中率 | 稳定估算节省 token | 每轮重排命中率 | 重排节省 token |');
console.log('|---:|---:|---:|---:|---:|');
for (const r of rows) {
  const p = (x) => (x * 100).toFixed(1) + '%';
  console.log(
    `| ${r.turns} | ${p(r.stable.ratio)} | ${r.stable.tokens} | ${p(r.reorder.ratio)} | ${r.reorder.tokens} |`
  );
}
