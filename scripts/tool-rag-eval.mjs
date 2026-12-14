import { toolIndex, selectTools } from '../plugin/dshago-tool-rag/index.js';

const TOOLS = [
  { name: 'bash/ls', description: '运行 shell 命令查看目录和文件列表' },
  { name: 'readFile', description: '读取本地文本文件内容' },
  { name: 'writeFile', description: '写入或创建文本文件到磁盘' },
  { name: 'webSearch', description: '联网搜索获取最新信息和新闻' },
  { name: 'webFetch', description: '抓取指定 URL 的网页内容' },
  { name: 'python', description: '执行 Python 代码进行计算和数据处理' },
  { name: 'gitCommit', description: '提交代码变更到 git 仓库' },
  { name: 'sqlQuery', description: '对数据库执行 SQL 查询' },
  { name: 'imageGen', description: '根据文字描述生成图片' },
  { name: 'translate', description: '把文本翻译成其他语言' },
];

const TASKS = [
  { task: '运行 ls 查看目录', gold: 'bash/ls' },
  { task: '读取 config.json 的内容', gold: 'readFile' },
  { task: '把结果写入 output.txt', gold: 'writeFile' },
  { task: '搜索今天的最新新闻', gold: 'webSearch' },
  { task: '执行 python 计算矩阵乘法', gold: 'python' },
];

const k = 3;
const idx = toolIndex(TOOLS);
const rows = TASKS.map(({ task, gold }) => {
  const top = selectTools(task, idx, k).map((x) => x.name);
  const rank = top.indexOf(gold);
  return { task, gold, top, rank: rank + 1, hit: rank >= 0 };
});

const hits = rows.filter((r) => r.hit).length;
const hitRate = hits / TASKS.length;

const fullTokens = TOOLS.length * 120;
const topTokens = k * 120;
const savedTokens = fullTokens - topTokens;
const savedPct = (savedTokens / fullTokens) * 100;

console.log('# Tool RAG 评估\n');
console.log('| 任务 | 目标工具 | top-3 预测 | 命中排名 | 命中 |');
console.log('| --- | --- | --- | --- | --- |');
for (const r of rows) {
  console.log(`| ${r.task} | ${r.gold} | ${r.top.join(', ')} | ${r.rank > 0 ? r.rank : '未命中'} | ${r.hit ? '✅' : '❌'} |`);
}
console.log('\n## 指标\n');
console.log(`- top-${k} 命中率：${hits}/${TASKS.length} = ${(hitRate * 100).toFixed(1)}%`);
console.log(`- 全量 token：${fullTokens}（每工具约 120 token × ${TOOLS.length}）`);
console.log(`- top-${k} token：${topTokens}`);
console.log(`- token 节省：${savedTokens}（${savedPct.toFixed(1)}%）`);
