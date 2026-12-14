# MULTIAGENT-TEAM — 契约网 + 黑板任务分配

## 1. 定位与借鉴

- **Contract Net（Smith, 1980）**：任务广播 → 多 worker 竞标 → 评标授予。本实现用 `ContractNet.bid/award`。
- **Blackboard（Hearsay-II）**：共享状态板记录任务/结果，`Blackboard` 负责就绪判定与解锁。
- **Anthropic multi-agent**：子代理各司其职 + 编排者路由，此处把「路由」建模为离线竞标调度。
- **MetaGPT**：SOP/流水线 + 角色分工，此处以 DAG 依赖表达工序约束。

## 2. 数据结构

| 结构 | 用途 |
| --- | --- |
| DAG（邻接表 + 入度） | 表达任务依赖，Kahn 拓扑分层 |
| 优先队列（数组排序） | `readyTasks` 按 priority 降序 + 插入序 |
| 令牌桶 `BudgetBucket` | 每 worker 限流/预算，拒绝超额任务 |
| 打分函数 | `能力0..1×0.5 + 成本反比×0.3 + 负载反比×0.2` |

## 3. API

```js
import { Blackboard, ContractNet, BudgetBucket, dispatch } from '@dshago/dshago-team';

const bb = new Blackboard();
bb.addTask({ id, deps?, priority? });   // 加任务
bb.readyTasks();                         // 就绪列表（deps 全完成）
bb.complete(id, result); bb.fail(id, err);
bb.hasCycle();                           // Kahn 环检测

const cn = new ContractNet();
cn.bid(task, worker);                    // 打分
cn.award(task, workers);                 // → { workerId, score }

const bucket = new BudgetBucket(capacity, refillPerSec);
bucket.tryConsume(n);                    // 每 worker 一个

dispatch(tasks, workers);
// → { layers: [{ layer: [{ task, worker }] }], unassigned: [] }
```

worker 字段：`{ id, skills/abilities, cost, load, budget, refillPerSec }`；
task 字段：`{ id, deps, priority, requires, cost }`。

## 4. 接入 DSH agent team（接线留 root）

1. 安装 bundle：`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`（insert `dshago-team` 服务）。
2. root/编排者从对话或 plan 生成 `tasks[]`（含 deps/priority/requires/cost）。
3. root 为每个 DSH 子代理构造 `worker`（skills=可用工具/角色，cost=预算单价，budget=`BudgetBucket`）。
4. root 调 `dispatch(tasks, workers)` 得到分层分配，按 `layers` 顺序 `subagent` 派活。
5. worker 完成后回填 `Blackboard.complete(id, result)`，失败走 `fail(id, error)` 触发重排。
6. 结果聚合与 token/成本核算由 root 完成。

## 5. 指标

- 完成时间 makespan、总成本、未分配任务数、平均负载、预算拒绝率。
- `scripts/team-eval.mjs` 输出「静态均分 vs Contract Net」Markdown 表。

## 6. 局限

- 离线静态：不感知运行时动态失败、worker 中途退出或实时负载。
- 打分权重固定 0.5/0.3/0.2，未做学习/标定。
- 令牌桶缺真实时钟下测试需注入 clock；无持久化与并发安全（单进程内存模型）。
- 能力匹配只做技能集覆盖，不支持技能等级加权或软约束。
