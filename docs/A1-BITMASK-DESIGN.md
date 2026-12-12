# A1 位集掩码加速约束解码：可行性设计与实现草图

> 目标：把 GBNF/JSON Schema 约束解码的 25–30% 开销（真机 21.4 vs 30.2 tok/s）压到 ~5%。
> 参考：llguidance、XGrammar、RESTRICT、Outlines index；本设计只针对 llama.cpp
> `src/llama-grammar.cpp` 当前实现（a96a04d，已核对行号）。

## 1. 现状瓶颈（已读源码确认）

`llama_grammar_apply_impl`（llama-grammar.cpp:1680）每步对**全部 128256 个词表 token**：

1. `token_to_piece` 取字节串；
2. `llama_grammar_decode_utf8` 解码 UTF-8；
3. `llama_grammar_reject_candidates` 对每个 token 做**文法栈前向模拟**（多栈 × 多规则）。

这是 O(V · S · R) 每步。上游已知 mask 是最大开销（`grammar_first` 注释标 slower 同理）。
**结论：除非把「每 token 全量模拟」换成「查表/位测试」，否则 25–30% 的税无法消除。**

## 2. A1 方案：状态化字节位集（llguidance 思路的 CPU 版）

关键观察：文法在「某一步允许的**下一个字节集合**」是有限状态机的函数。
预编译一次（配合已交付的 P3 缓存），把文法变成 DFA + 位集表：

```
compile(schema) →
  (a) byte-DFA：状态 × 256 位 → 下一状态（或拒绝）
  (b) 每个 DFA 状态一个 256-bit 允许字节位集（4×NEON uint8x16 或 2×uint64x4）
```

运行时每步：

```
mask_state = dfa.initial
for tok in vocab:                      # 仍是 O(V)，但每 token 成本骤降
    piece = vocab[tok]
    ok = advance_mask(mask_state, piece)   # 仅字节位测试 + 状态转移，无规则栈递归
    if !ok: logit = -INF
```

`advance_mask` 用 NEON：piece 字节作为索引做 4 次位测试（`tbl`/移位）再转移状态；
128k 词表 16 字节分块并行处理。

### 与词表级掩码的差异与兼容

- 多字节 UTF-8 需要**字节位置滚动状态**（3 状态机：起始/续字节/结束），llguidance 的
  `ByteTokenizer` 同款做法；
- trigger tokens（`awaiting_trigger` 路径）与 opaque tokens 保留原逻辑，位集只覆盖普通路径；
- 接受 token 后状态转移：`llama_grammar_accept_impl` 同样换成 DFA 转移。

## 3. 预期收益（保守）

- 每 token 检查从「UTF-8 解码 + 栈模拟」降为「位测试」，估计 apply 路径提速 5–10×；
- 约束 decode 21.4 → **26–30 tok/s**（此前真机数据外推）；
- 附加收益：位集可跨请求缓存（同一 grammar），与 P3 LRU 组合。

## 4. 实现点（改动范围）

| 文件 | 改动 |
|---|---|
| `src/llama-grammar.cpp` | 新增 `grammar_dfa` 编译结构 + `apply_impl` 走位集路径；保留旧路径做正确性对照 |
| `src/llama-grammar.h` | DFA/位集类型声明 |
| `ggml` 无需改动 | 位测试用 std 位运算先验证正确性，NEON 优化后置 |

## 5. 验证计划

1. 正确性：同一 prompt + 同一 grammar，新旧路径采样输出分布一致（固定 seed 逐 token 对比）；
2. 性能：`llama-bench` 扩展或 server 压测，约束 decode tok/s 前后对比；
3. 内存：DFA 表大小随文法规模（我们 oneOf 小 schema 预计 <1MB）。

## 6. 结论

**可行，且是约束解码路径上唯一的大头。** 建议排在 ALGO-EXTRA 第一批实施，
由子代理在 /tmp/llama-src（基线 a96a04d）上实现并产出 patch，进入 llama-build CI 的
补丁目录（tools/llama/patches/）。风险点已识别（UTF-8 滚动状态、trigger/opaque 兼容）。
