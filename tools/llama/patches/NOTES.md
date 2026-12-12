# llama.cpp 约束解码优化补丁说明

- 上游基线：llama.cpp master a96a04d（http://39.106.131.12/llamacpp-master.tgz，41304815 字节）
- 目标设备：Android 10 云手机，纯 CPU ARM（i8mm/dotprod），llama.cpp 静态构建；约束解码 21.4 vs 自由解码 30.2 tok/s
- 本目录交付：`0001-json-schema-grammar-lru-cache.patch`（唯一代码补丁）+ 本 NOTES.md
- 原则：不改变任何输出概率分布；不动 kernel；每个补丁尽量 <200 行；编译不过不交付

---

## P1 采样器 top-k 换 quickselect —— 结论：不改代码，仅文档说明（无 patch）

**现状（上游 master，`src/llama-sampler.cpp`）：**

- `llama_token_data_array_partial_sort_inplace`：L194–216。
  - `npartial <= 128` 分支（L199–206）：`std::partial_sort`（小堆选，k 常见默认值 40 走这里）。
  - `npartial > 128` 分支（L208–215）：调用 `llama_token_data_array_partial_sort`（L136–191），直方图分桶（128 桶、logit∈[-10,10]）后仅对完整桶全排序、边界桶部分排序——近线性。
- `llama_sampler_top_k_impl`：L322–339，k 截断到 size 后调用上述函数，结果标记 `sorted = true`；下游 softmax/dist 依赖「降序 + data[0] 为最大值」。

**任务要求的改动（nth_element / Floyd–Rivest）实测为性能倒退，故按任务兜底条款不交付代码：**

在目标同款 aarch64 CPU 上用真实 `llama_token_data`（12 字节结构，n=128256 词表规模）微基准（`/tmp/bench_topk2.cpp`，-O2）：

| k | std::partial_sort（现状） | std::nth_element + sort(k) | 上游分桶路径 | nth/partial |
|---|---|---|---|---|
| 40（默认） | 140.3 µs | 572.6 µs | 446.7 µs | **4.08x 变慢** |
| 128 | 155.3 µs | 575.9 µs | 468.4 µs | **3.71x 变慢** |
| 4000 | 1282.1 µs | 731.8 µs | 1214.5 µs | 0.57x（仅大 k 时 nth 更快） |

- 原因：k 很小时 partial_sort 的堆选在随机 logits 上近似 O(n)（每个元素平均一次比较即被拒绝，流式顺序访问、缓存友好）；nth_element 的 introselect 反复分区写密集、随机访问、常数大。这是上游把该函数写成 partial_sort/分桶而非 nth_element 的原因。
- 行为等价性（供参考）：三者对互异 logits 给出完全相同的 top-k 集合与降序；浮点精确平局时任选子集（当前上游实现同样任意，且 -INF 平局项概率为 0，不影响分布）。quickselect 方案本身行为等价，仅性能不成立。
- 预期收益：**不改**（避免了默认配置 4x 的 top-k 阶段倒退）。

## P2 约束掩码先于 softmax —— 结论：上游已有该机制且默认关闭（更慢），跳过（无 patch）

**衔接处（上游 master）：**

- `common/sampling.cpp` `common_sampler_sample`：L614–696。`grammar_first` 参数控制两种模式；`common/sampling.h` L65 上游注释明确：`// if grammar_first is true, the grammar is applied before the samplers (slower)`。
- server 调用默认 `grammar_first = false`（`tools/server/server-context.cpp` L4874 等调用点）。
- grammar 掩码实现 `src/llama-grammar.cpp` `llama_grammar_apply_impl`：L1680–1722，只对传入候选逐个 `decode_utf8` + `llama_grammar_reject_candidates` 拒绝检查，复杂度 O(候选数 × 栈深)。

**两种模式与「先过滤 logits 再 softmax」的关系：**

1. `grammar_first = false`（默认，rejection 采样）：整链（softmax、top-k、top-p 全词表）采样 → 对单候选（1 元素数组）做 grammar 检查 → 仅当被拒时重采样（此时先对全词表施加 grammar 掩码再跑链，`common/sampling.cpp` L681–689）。
2. `grammar_first = true`：即任务提议的「先过滤 logits（置 -INF）再 softmax/top-k」，上游已实现（L654–656 / L685–687）。

**分布等价性证明：** 模式 1 第一次抽样服从无条件分布、命中无效时按条件分布重抽，边际分布为 P(t | t∈允许集)；模式 2 直接给出同一条件分布。两者 token 分布完全一致（恒等式，非近似）。但两种模式消耗 RNG 次数不同，同 seed 下输出 token 序列会变——即「行为」并非逐位不变。

**为什么「先过滤再 softmax」不减少计算（任务前提不成立）：** grammar 掩码本身是对全词表 n_vocab 个候选逐个 UTF-8 解码 + 语法栈拒绝扫描的全量 O(n_vocab) 操作，是单 token 最贵的步骤；softmax/top-k 对置 -INF 的元素仍然全量遍历，不因掩码变便宜。因此 grammar_first 让**每个 token** 都付一次全量掩码（上游注释 "slower" 即此意）；默认 rejection 模式只在被拒重采样时付一次全量掩码。把 server 改为 grammar_first 是减速而非加速。

**25–30% 差距的真实来源与后续方向（超出本批最小补丁范围）：** 约束解码的额外成本 ≈ P(拒绝) × (全量掩码 + 第二次全链采样)。严格 schema（const/enum/必填键）拒绝率高时该成本显著。真正有效且行为不变的方向是：重采样路径上把允许集 compact 后再跑链（掩码计算无法省，但链的 O(n_vocab) 变 O(允许集)）；需处理 n_probs 上报、min_keep 类采样器边界，属于更大改动，建议单独立项。

## P3 json_schema→grammar LRU 缓存 —— 已实现（0001 补丁）

**上游现状：** 无缓存。每次请求重新编译：
- 主聊天路径：`common/chat.cpp` L1896–1897 `json_schema_to_grammar(json::parse(inputs.json_schema))`；
- realtime 工具：`tools/server/server-realtime.cpp` L84；
- CLI：`common/arg.cpp` L2279/L2297。

**改动（`common/json-schema-to-grammar.cpp`，共 58 行新增）：**

- 入口 `json_schema_to_grammar(const common_json &, bool force_gbnf)`（补丁后 L1125–1127）包装为 `json_schema_to_grammar_cached`（补丁后 L1067–1123）：
  - key = `force_gbnf` 标志 + `schema.dump()`（序列化字符串，nlohmann 对象键有序 → 同字符串解析结果 key 一致）；
  - `std::mutex` + `std::list` + `std::unordered_map` 的简单 LRU，容量 64；命中移到队首；未命中在**锁外**转换（不同 schema 可并行），仅第一个完成者插入；转换抛异常不缓存；
  - 语义等价：转换是 (schema, force_gbnf) 的纯确定性函数，缓存命中返回字节相同的 grammar。
- 全部直接调用点（server legacy 路径、realtime tools、CLI）统一受益；jinja/autoparser 工具调用路径经 peg-parser 的 `build_grammar` 生成约束，不走本函数，不受影响。

**行为差异清单：** 仅一处——同一 schema 第二次起不再重复打印转换 warning（`check_errors` 的 stderr 日志）。采样分布、grammar 内容、错误抛出路径均不变。

**预期收益：** 相同 schema 的重复请求（tool-call / response_format 场景的常态）免去每请求 schema 解析 + grammar 编译（典型 0.1–10 ms/请求，随 schema 大小增长）；对 per-token 吞吐无直接影响，属请求级延迟优化。

---

## 编译与测试验证

- 环境：Android 云手机 proot Ubuntu 26.04 aarch64，g++ 15.2.0，cmake 4.2.3，8 GiB RAM，16 核。
- 命令：`cmake -B build -DLLAMA_CURL=OFF -DLLAMA_BUILD_SERVER=ON -DLLAMA_BUILD_TESTS=ON -DCMAKE_BUILD_TYPE=Release && cmake --build build --target llama-server test-sampling test-json-schema-to-grammar -j4`
- 结果：**构建通过（exit 0）**；强制重编译 `src/llama-sampler.cpp`、`common/json-schema-to-grammar.cpp` 后重链同样通过，`build/bin/llama-server` 时间戳晚于全部改动源文件。
- 测试运行：
  - `./build/bin/test-sampling` → 全部队列用例 **OK**（exit 0）；其内建 perf 显示 `llama_sampler_init_top_k (40) = 147.8 µs/iter`。
  - `./build/bin/test-json-schema-to-grammar` → **exit 0**（含 expected-failure 用例全部符合预期）。
  - 缓存路径直测（`/tmp/test_schema_cache.cpp`，链接本构建 libllama-common.so）：命中返回相同 grammar、100 个不同 schema 触发淘汰后重算结果一致、失败转换不被缓存且每次都抛异常、force_gbnf 进 key —— 全部通过。
  - 真实 API 基准（链接本构建 `libllama.so`，n=128256，k=40）：`llama_sampler top_k = 130.7 µs/op`，与微基准 partial_sort 140.3 µs 一致，佐证微基准代表性。
- 补丁完整性：`0001-json-schema-grammar-lru-cache.patch`（90 行）在基线干净副本上 `git apply --check` 通过、应用后与交付树逐字节一致。
- 交付树 = 基线 a96a04d + 仅 0001 补丁（未动 sampler、未动 kernel）。
