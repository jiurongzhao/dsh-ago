# A1 文法状态化字节位集掩码 —— 0002 补丁说明

- 上游基线：llama.cpp master a96a04d（/tmp/llama-src，工作树已含 0001 补丁）
- 交付：`0002-grammar-bitmask.patch`（784 行，仅 `src/llama-grammar.cpp` / `src/llama-grammar.h`）+ 本 NOTES.md
- 原则：不改变任何输出概率分布（掩码逐位等价）；不动 kernel；保留旧路径做正确性对照；编译不过不交付

---

## 1. 结论

**完成（可交付）**。位集快路径在全部测试（3721 次全词表掩码新旧对照 + 5 个既有测试套件）下与旧实现逐位一致；
结构位（期待 `{`、`"`、`,` 等）掩码提速 **8.2×**（1.28ms vs 10.47ms @128256 词表），
宽容位（字符串内部 `[^"]*`，几乎所有 token 合法）提速 **2.6×**（7.58ms vs 19.63ms）。

与设计稿的一处实现差异（见 §2）：不预编译「一次性 DFA」（递归文法栈集无限，DFA 不存在），
而是**惰性编译 + 跨步记忆化**的字节自动机，行为等价且内存有界；正确性由「参考门控」保证而非近似。

## 2. 与 A1-BITMASK-DESIGN 的对应与差异

| 设计要点 | 实现 |
|---|---|
| 状态 × 256 位 → 下一状态 | ✅ `bitmask state`：每状态 `allowed[8]`（256-bit 首字节掩码）+ `next[256]`（惰性转移，编码状态号或歧义标志） |
| compile(schema) → DFA | ⚠️ 改为**运行时惰性编译**：状态 = 去重后的栈集（canonical stack set），转移在首个 token 用到时用既有 `llama_grammar_match_char` + `llama_grammar_advance_stack` 算出并记忆化；同一步/后续步复用（重复位置天然命中） |
| 每 token 仅字节位测试 + 状态转移 | ✅ `bitmask_walk`（L1832）：每字节 = 1 次位测试 + 表查转移，无 UTF-8 解码、无每 token 栈模拟 |
| UTF-8 滚动状态（3 状态机） | ✅ 行走内联 (value, n_remain) 汇编器（§4），与 `llama_grammar_decode_utf8` 的宽松语义逐位一致 |
| trigger/opaque 保留原逻辑 | ✅ §5 |
| 接受路径换 DFA | ⚠️ 未改：`llama_grammar_accept_token` 原样（每 token 一次，O(栈×码点)，非热点） |
| NEON 位测试 | ⚠️ 按设计稿「先 std 位运算验证正确性」暂缓；位测试本身已只占 1–2ms |
| 保留旧路径做对照 | ✅ 旧函数改名 `llama_grammar_apply_impl_reference`（L2205，**逻辑逐字未动**），快路径 `llama_grammar_apply_impl_bitmask`（L2255）经 L2317 分发器二选一 |

**为什么不是预编译 DFA**：GBNF 递归规则（`S' ::= S S' |`）的栈集无限，语言非常规（配对的 `{}`/`[]`），
精确 byte-DFA 不存在。惰性记忆化自动机在有限状态预算内取得同样效果：状态跨步复用（重复位置免费），
超预算退化到「全通过态」（只慢不误杀）。

**正确性结构**（掩码逐位等价，非近似）：
1. 行走**拒绝**是精确的：仅当「无任何栈可接续该字节/码点」才置 -INF（mask 位 = ∃栈匹配；转移空 = 全栈拒绝）；
2. 每步**恰好 1 个栈匹配**（`exact`）时，行走与参考的逐栈窄化路径完全一致，终点由 `bitmask_terminal_accept`
   （L1935，复用 `llama_grammar_match_partial_char`）做终态判定——不再跑参考；
3. 多栈同时匹配（歧义，转移带 0x1000 标志）时行走是参考路径的超集 → 幸存 token 交参考门控定夺；
4. 参考路径只在「证明确实需要」时运行，其输出与旧实现逐位相同。

## 3. 改动清单（行号为补丁后）

**src/llama-grammar.h**
- L7–15：新增 `<cstdint>/<deque>/<mutex>/<unordered_map>`。
- L144–176：新增 `struct llama_grammar_bitmask_cache`（状态表、hash 索引、completions 记忆化表、互斥锁；`deque` 保证 push_back 不失效元素引用，克隆共享缓存时行走可无锁读）。
- L203–204：`llama_grammar` 新增 `std::shared_ptr<llama_grammar_bitmask_cache> bitmask_cache`（克隆共享同一缓存）。

**src/llama-grammar.cpp**（+516 行，无删除的旧逻辑）
- L8–14：新增 include。
- L1460–1503：A1 设计与正确性论证注释。
- L1505–1512：常量（`BITMASK_MAX_STATES=2048`、`BITMASK_MAX_COMPLETIONS=65536`、转移编码 `0x0FFF 状态号 | 0x1000 歧义`）与 UTF-8 lead 查找表（与 `llama_grammar_decode_utf8` 同表）。
- L1527 `bitmask_canonicalize` / L1535 `bitmask_hash_stacks`：栈集排序去重 + FNV-1a 哈希。
- L1554 `bitmask_class_intersects`：字符类（含 `[^...]` 补集、区间、ALT 链）与区间 `[lo,hi]` 相交判定，栈上 32 区间缓冲避免热路径分配。
- L1624 `bitmask_stacks_accept_cp`：单码点精确接受判定（直接复用 `llama_grammar_match_char`）。
- L1636 `bitmask_stacks_accept_range`：区间接受判定（mask 构造用）。
- L1665 `bitmask_accept_cp`：全部栈按码点前移（= `llama_grammar_reject_step` 的 "next" 计算），返回幸存栈集与**匹配栈数**。
- L1696 `bitmask_build_mask`：新状态 256-bit 首字节掩码；7-bit 字节按单码点、多字节 lead 按完成区间 `[v<<6n, v<<6n|2^6n-1]`（与参考解码宽松语义精确一致）。
- L1725 `bitmask_get_state_locked` / L1751 `bitmask_get_state`：栈集 → 状态（新建或命中；超 2048 状态返回 0 号全通过态）。
- L1766 `bitmask_resolve_transition` / L1791 `bitmask_resolve_completion`：惰性转移/完成转移计算 + 记忆化（含歧义标志）。
- L1817/1832 `bitmask_walk`：字节行走（§4）。
- L1935 `bitmask_terminal_accept`：精确行走的终态判定。
- L1956 缓存构造函数（0 号全通过态）。
- L2049–2050 / 2171–2172 + L2064 / 2186：两个 `llama_grammar_init_impl` 聚合初始化增加 rules shared_ptr 与缓存（struct 字段顺序一致）。
- L2205 `llama_grammar_apply_impl_reference`：**旧 `llama_grammar_apply_impl` 原函数体改名，逐字保留**。
- L2255 `llama_grammar_apply_impl_bitmask`：快路径（EOG/空 piece 判定同参考；行走拒绝 → -INF；exact 行走 → 终态判定；歧义/含内嵌 '\0' 的 piece → 参考门控）。
- L2317 `llama_grammar_apply_impl`：分发器（`awaiting_trigger` 早退、无 token 规则 + `LLAMA_GRAMMAR_BITMASK!=0` 才启用快路径；`LLAMA_GRAMMAR_BITMASK_VERIFY=1` 时先跑参考再跑快路径，逐位比对，不一致 `GGML_ABORT`）。

**未改**：`llama_grammar_accept_impl/accept_token/accept_str`、`llama_grammar_clone_impl`（拷贝构造共享缓存）、common/sampling.cpp（接口签名未变）。

## 4. UTF-8 滚动状态处理

行走内联 `(value, n_remain)` 汇编器，逐字节复刻 `llama_grammar_decode_utf8` 的（刻意宽松的）语义：
- 起始字节查 lead 表：0x00–0x7F 单码点；0x80–0xBF 非法 lead（=参考 invalid→必拒）→ 掩码位清除；0xC0–0xFF 2/3/4 字节（含参考同样接受的超长序列 0xC0/0xC1 与 0xF8–0xFF）。
- piece 内续字节**不校验**（参考语义：任意字节 `& 0x3F`），掩码按完成区间 `[v<<6n, v<<6n|2^6n-1]` 判定 lead 是否存在可行完成。
- 跨 token 边界的续字节（grammar.partial_utf8 带入）**逐一校验** `(b>>6)==2`（`strict` 标志，L1845 起），与参考跨 piece 校验精确一致；校验不过=精确拒绝。
- piece 含内嵌 '\0'（参考按 C 字符串截断解码）→ 交参考门控。
- 序列完成即对当前栈集做精确接受 + 状态转移（`bitmask_accept_cp`）。

## 5. trigger / opaque 兼容

- `awaiting_trigger`（lazy grammar 等待触发）在分发器最先早退，与旧行为相同；触发后正常进入快路径。
- **含 token 规则的文法（`opaque_tokens` 非空）整体走参考路径**（`grammar.opaque_tokens.empty()` 门控）：栈顶只有字符类、无 opaque token，快路径判定才与参考等价。token 规则文法（如 `root ::= "pre" <[0,1]> "post"`）验证走参考路径、掩码不变。
- EOG/空 piece 判定与参考共用同一逻辑；`allow_eog`（空栈存在）不受影响。

## 6. 测试结果（本容器，x86-64 g++ 15.2.0，Release）

构建：`cmake -B build -G Ninja -DLLAMA_CURL=OFF -DLLAMA_BUILD_SERVER=ON -DLLAMA_BUILD_TESTS=ON -DCMAKE_BUILD_TYPE=Release` +
`cmake --build build --target llama-server test-sampling test-json-schema-to-grammar test-grammar-integration test-llama-grammar test-grammar-parser -j4` → **exit 0**（含 llama-server；全部二进制时间戳晚于最终源码）。

回归（全部 exit 0）：`test-sampling`、`test-json-schema-to-grammar`、`test-grammar-integration`、`test-grammar-parser`、`test-llama-grammar`。

对照测试（独立程序 `/tmp/a1-test/test-a1-compare.cpp`，不在补丁内；加载真实词表 `models/ggml-vocab-llama-bpe.gguf`，128256 tokens）：
- 15 条文法 × 最长 400 步随机行走（真实 token 接受，含字节级续片 token 造成的跨 token UTF-8 部分状态、3/4 字节序列、CHAR_NOT、递归 JSON、重叠字符类歧义文法）+ 每 3 步一次 1–32 元素小子集 apply（rejection 重采样模式）；
- `LLAMA_GRAMMAR_BITMASK_VERIFY=1` 下每步 apply 内部同时运行参考与快路径并逐位比对：**3721 步零不一致**；
- `LLAMA_GRAMMAR_BITMASK=0`（强制参考路径）同样全部通过，证明回退无回归；
- 含 token 规则文法确认走参考路径。

## 7. 性能（n_vocab=128256，同机 30 次全词表 apply 均值）

| 位置 | 参考（旧） | 位集（新） | 提速 |
|---|---|---|---|
| JSON 起始（期待 `{`，结构位） | 10.47 ms | **1.28 ms** | **8.2×** |
| JSON 字符串内部 `[^"]*`（宽容位） | 19.63 ms | 7.58 ms | 2.6× |
| 递归 JSON 字符串内部 | 20.17 ms | 7.61 ms | 2.7× |

- 结构位收益来自：掩码位测试一步杀掉约 128k 中的 ~128k 无效 token，参考栈模拟完全不跑。
- 宽容位（字符串内部）残留成本 = 每 token 字节表查（~3ms）+ 多字节完成码点检查/记忆化查表（~3ms，`unordered_map`+mutex）+ EOG/piece 检查（~1ms）；这是已知优化空间（见 §9）。
- 目标手机外推（掩码约占约束解码 25–30% 步时）：掩码成本降为旧 12–40%，预估 21.4 → 约 25–27 tok/s（设计稿目标 26–30 附近；NEON 化后可再进）。

## 8. 内存占用

- 状态行 = 栈集拷贝（典型 <64B）+ `allowed[8]`(32B) + `next[256]`(512B) ≈ 0.6KB/状态；上限 2048 状态 ≈ 1.3MB；
- completions 记忆化表上限 65536 项（满则整体清空重建，安全）≈ 3MB；
- **实测**：400 步 JSON 行走后 4–28 状态 + 0–8550 completions（< 0.5MB）；典型请求 <100KB。
- 缓存随 llama_grammar 释放；克隆共享同一缓存（mutex 串行化写入；行走只读已有行，与写入的竞争为「同值幂等写」，deque 保证引用稳定）。

## 9. 局限与后续方向

1. **宽容位 2.6× 是当前下限**：completions 记忆化（unordered_map+mutex）可用每状态稠密 2 字节完成表
   （56×64×4B≈14KB/状态，仅按需分配）换掉，预计宽容位再提 ~1.5×；
2. NEON 位测试/16 字节分块（设计稿原案）可直接叠加在 `bitmask_walk` 上，不改语义；
3. 跨请求缓存（同 grammar 共享缓存）可与 P3 LRU 组合；当前每请求独立缓存（安全优先）；
4. 上限 2048 状态触顶后新状态退化为「全通过态」（只慢不误杀）；超长自由文本输出的后段自动回退参考路径。
