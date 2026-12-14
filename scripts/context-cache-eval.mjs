// Context cache evaluation: "stable prefix + append" vs "reorder every turn".
// Simulates 10/20/40 turn dialogues and reports prefix hit-rate + estimated
// token savings as a Markdown table.
import { RadixTree } from '../plugin/dshago-context-curator/index.js';

const SYSTEM = 'You are a precise assistant. Keep answers short and factual.';
const FACTS = Array.from({ length: 20 }, (_, i) => `Fact ${i}: item-${i} has value ${i * 7}.`);
const STABLE_PREFIX = [SYSTEM, ...FACTS].join('\n');

function buildTurns(turns, reorder) {
  const turnTexts = [];
  for (let n = 0; n < turns; n++) {
    const user = `Turn ${n}: compute total for ${n} and ${n + 1}.`;
    const assistant = `Total is ${n + (n + 1)}.`;
    if (reorder) {
      // Reorder every turn: user task interleaves with facts, so the leading
      // string differs each turn -> the radix cache cannot reuse the prefix.
      turnTexts.push([SYSTEM, user, ...FACTS, assistant].join('\n'));
    } else {
      // Stable prefix + append: identical leading prefix, new turns appended.
      turnTexts.push(`${STABLE_PREFIX}\n${user}\n${assistant}`);
    }
  }
  return turnTexts;
}

function evalStrategy(turns, reorder) {
  const turnTexts = buildTurns(turns, reorder);
  const tree = new RadixTree();
  let hitChars = 0;
  let totalChars = 0;
  for (const t of turnTexts) {
    hitChars += tree.longestPrefix(t);
    totalChars += t.length;
    tree.insert(t);
  }
  const ratio = totalChars === 0 ? 0 : hitChars / totalChars;
  return { ratio, tokens: Math.round(hitChars / 4) };
}

console.log('| 轮数 | 稳定前缀命中率 | 稳定估算节省 token | 每轮重排命中率 | 重排节省 token |');
console.log('|---:|---:|---:|---:|---:|');
for (const turns of [10, 20, 40]) {
  const stable = evalStrategy(turns, false);
  const reorder = evalStrategy(turns, true);
  const p = (x) => (x * 100).toFixed(1) + '%';
  console.log(
    `| ${turns} | ${p(stable.ratio)} | ${stable.tokens} | ${p(reorder.ratio)} | ${reorder.tokens} |`
  );
}
