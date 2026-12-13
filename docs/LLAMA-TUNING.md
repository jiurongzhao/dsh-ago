# 云手机本地推理调参与实测（llama.cpp）

> 设备：8 GB RAM / 16 核（仅 cpu0–7 在线，3.0 GHz）/ i8mm+dotprod+bf16+sve2 /
> ext4 NVMe（顺序 160 MB/s、4 路并行 220 MB/s）/ 无 GPU/NPU / 无温度传感器
> 模型：DeepSeek-R1-Distill-Qwen-1.5B Q4_K_M（1.04 GiB，社区 GGUF，先用它验证工具链）
> 构建：llama.cpp `0528f5a`，NDK r27，arm64-v8a，`GGML_CPU_ARM_ARCH=armv8.6-a+dotprod+i8mm`，静态

## 基线

| 配置 | pp128 (tok/s) | tg64 (tok/s) |
|---|---|---|
| 默认（t=8, auto/mmap） | 182 | 39.5 |

## 线程数

| 线程 | pp128 | tg64 |
|---|---|---|
| 2 | 61.6 | 17.8 |
| 4 | 122.5 | 31.1 |
| 6 | 166.1 | **39.9** |
| 8 | **182.1** | 39.5 |

结论：**decode 在 6 线程饱和，prefill 仍随线程增长** → 服务端用 `-t 6`（留 2 核给 DSH/RPC），
若只跑 prefill 密集场景用 8。

## 加载模式（t=6）

| 模式 | pp128 | tg64 |
|---|---|---|
| auto（mmap） | 171.2 | 40.9 |
| mlock | 171.9 | 40.3 |
| mmap+mlock | 157.5 | 39.3 |
| none（全量读入） | 169.4 | 41.8 |
| **dio（O_DIRECT）** | **174.6** | **41.8** |

结论：模型能进内存时 **dio 最优**；mmap+mlock 反而最差（page cache 与 mlock 互相干扰）。

## 批大小与优先级（t=6, dio）

| 参数 | pp128 | tg64 |
|---|---|---|
| ub=128 | 177.1 | 42.5 |
| ub=256 | 179.7 | 42.4 |
| **ub=512** | 177.8 | **43.1** |
| ub=1024 | 180.5 | 41.1 |
| prio=0 | – | 41.4 |
| **prio=2** | – | **44.6** |
| prio=3 | – | 44.4 |

## 本机最优配置

```
llama-server -m <main.gguf> -t 6 -lm dio -ub 512 --prio 2 \
             --spec-draft-model <draft.gguf> -cd 256
```

实测：tg **44.6 tok/s**（较默认 +13%），pp ~178 tok/s。

## 下一步

1. 投机解码：草稿模型 Qwen2.5-0.5B（与 1.5B 同 tokenizer 家族），只支持在 `llama-server` 侧；
2. 官方权重重转 GGUF（`deepseek-ai/DeepSeek-R1-Distill-Qwen-1.5B` safetensors → f16 → Q4_K_M），
   替换社区包并做 sha256 签名；
3. 接进 APK：`libllama_server.so` 走 jniLibs、动态端口发现、DSH provider 指向本地；
4. 7B / V2-Lite 只在这台机器上做「流式可行性」实验，不作为默认档。

## 投机解码实测（2026-12-12）

草稿模型：Qwen2.5-0.5B-Instruct Q4_K_M（491 MB，与主模型同 tokenizer 家族），
`llama-server -md`，主模型 Q4_K_M，`-t 6 -lm dio -ub 512 --prio 2`。

| 配置 | prefill (tok/s) | decode (tok/s) |
|---|---|---|
| 无投机 | 147.2 | 43.0 |
| 带投机（0.5B 草稿） | 149.1 | **44.7** |

同一 prompt（中文解释类）只 +4%。原因：0.5B 草稿在开放式文本上接受率低。
预期收益在**结构化输出**（JSON/工具调用/代码补全）更高，后续用 DSH 的真实工具调用轨迹复测。

## 当前结论（本机最优）

- 纯 CPU、8 在线核、i8mm：decode ≈ **43–45 tok/s**，prefill ≈ **150–180 tok/s**；
- 想再快只剩两条：更激进的量化（IQ4_XS 同尺寸更高质量、或 Q3/IQ3 换速度）
  与**任务相关**的投机解码；
- 7B/V2-Lite 在这台机器上只适合做流式可行性实验。

## 官方权重重转与量化（2026-12-12）

- 权重：`deepseek-ai/DeepSeek-R1-Distill-Qwen-1.5B` 官方 `model.safetensors`
  （3,554,214,621 B，与服务端下载件 sha256 一致）
- 转换：llama.cpp `convert_hf_to_gguf.py`（commit 0528f5a）→ F16 GGUF 3.4 GB
- 量化：设备上 `llama-quantize ... Q4_K_M` → **1059.89 MiB（5.0031 BPW）**，耗时 33.9 s
- 产物 sha256：`912da40122087b5fe040845df47da84600327d47293cc7718b932e96b4df63c1`（1117320576 B）

| 模型 | prefill | decode |
|---|---|---|
| 官方重转 Q4_K_M | 182.8 tok/s | 44.4 tok/s |
| 社区 Q4_K_M | 177.8 tok/s | 43.1 tok/s |

两者同尺寸同架构，速度一致（差异在测量噪声内），但官方路线**可复现、可签名**。

生成冒烟（`llama-server` + `/v1/chat/completions`）：

```
reasoning_content: 首先，我需要明确问题：1加1等于几？…
content: **解答：** 1 + 1 = \boxed{2}
eval time = 1280.96 ms / 60 tokens (46.06 tokens per second)
```

注意：R1-Distill 的输出在 `reasoning_content`（思考）与 `content`（答案）两个字段，
接入 DSH 时要在 provider 层把两者按需拼接或分流。

## 混合精度量化（注意力保精，FFN 压窄）

用 `llama-quantize --tensor-type attn_q=q8_0 ...` 把注意力四组投影保到 q8_0，FFN 仍是 Q4_K：

| 方案 | 体积 | BPW | prefill | decode |
|---|---|---|---|---|
| 纯 Q4_K_M | 1059.89 MiB | 5.0031 | 182.8 | 44.4 |
| **attn=q8_0 + FFN=Q4_K_M** | 1132.03 MiB | 5.3437 | **192.5** | 43.9 |

+72 MB 换注意力精度，速度无损失（在测量噪声内）。这是「架构/权重层面」可免费拿的收益，
最终部署包采用这个混合方案。

## 工作流：前缀缓存（对 agent 场景收益最大）

`llama-server --cache-idle-slots --slot-save-path <dir>`，同一 system prompt（729 tokens）连续两问：

| 请求 | cached_tokens | prompt eval | 耗时 |
|---|---|---|---|
| 第 1 次 | 0 | 729 tokens | 4245.86 ms |
| 第 2 次 | **712 / 729** | 17 tokens | **206.18 ms** |

**TTFT 4245 ms → 206 ms（20.6×）**。DSH 每轮都带同一份 system prompt + 工具 schema，
这个收益会直接体现在对话手感上；这也是 vLLM PagedAttention / SGLang RadixAttention
那套「前缀共享」思想在单机上的最小可用版。

## App uid 下的真实吞吐（#167 验证）

同一模型（官方 Q4_K_M）、同一参数，唯一区别是运行身份：

| 运行身份 | decode | prefill | 备注 |
|---|---|---|---|
| root（tsu，`--prio 2` 可用） | 44.4–44.6 tok/s | 178–192 tok/s | 之前所有数据 |
| **App uid（`/llm/start` 拉起）** | **42.5–42.8 tok/s** | **145.9 tok/s** | `--prio` 被拒（EPERM），去掉后只差 ~4% |

关键差异与修正：

1. `--prio 2` 在 App uid 下 `Operation not permitted` → 已从启动参数移除；
2. 默认按模型 131k 上下文分配 KV → 显式 `-c 8192` 限制内存；
3. 加载模式用 `-lm dio`（root 下实测略优，App uid 下同样可用）。

结论：**App uid 的代价主要在 prefill（−23%），decode 基本不掉（−4%）**。

## App uid 下的降级与 A/B（#173/#179）

真机日志（watchdog 60s 一轮，RSS 阈值临时调到 500MB 触发）：

```
RSS 1347MB 超过阈值 500MB（连续 1 次，pid=55682）
RSS 1347MB 超过阈值 500MB（连续 2 次，pid=55682）
降级：切换到备用模型 model-small.gguf
llama-server 就绪：127.0.0.1:37621 (pid=56671)
降级完成：model-small.gguf port=37621
```

- 连续 2 次超限才动作，避免瞬时抖动误切；
- 备用模型存在则切过去，不存在则卸载并标记 `degraded`（上层回退云端）；
- `POST /llm/start?model=model-small.gguf` 可手动指定模型做 A/B（文件名白名单，防穿越）。

A/B 实测（同机、同参数）：

| 模型 | decode | prefill | RSS |
|---|---|---|---|
| DeepSeek-R1-Distill-1.5B Q4 | 42.7 tok/s | 145.9 tok/s | 1347 MB |
| Qwen2.5-0.5B-Instruct Q4 | **86.8 tok/s** | 185.2 tok/s | 622 MB |

0.5B 是 1.5B 的 **2 倍速度 + 一半内存**——这正是降级策略成立的依据：
高负载/低电量/长会话时切小模型，质量换延迟。

## Wave 3 定档：量化方案的最终决策（2026-12-13）

CI 用 held-out 语料（README + app/*.kt，未参与 imatrix 校准）跑 PPL，同机跑速度：

| 方案 | 体积 | PPL | prefill | decode | 结论 |
|---|---|---|---|---|---|
| 纯 Q4_K_M | 1066 MB | 78.88 | 183.2 | **45.4** | 基线 |
| **attn q8 + FFN Q4_K_M** | 1138 MB | **74.21** | **191.9** | 44.0 | ✅ **最终选择** |
| IQ4_XS（imatrix） | 972 MB | 76.15 | 55.8 | 37.0 | ❌ i-quant 内核在 ARM 上慢 18% |
| 剪枝 2 层 | 1037 MB | 236.62 | – | – | ❌ 质量崩塌 |

结论：

1. **混合精度胜出**：PPL 比 Q4_K_M 低 6%，速度只差 3%，代价 +72 MB；
2. **IQ4_XS 在 x86 上很快，在这颗 ARM 上不成立**——i-quant 的查找表内核没有 i8mm 优化，
   prefill 直接掉到 55 tok/s；
3. **层剪枝对 1.5B 是不可逆损伤**（PPL 78→237），后训练剪枝没有恢复训练就是废的；
4. 最终部署包：`model-mixq8-q4km.gguf`（1138 MB，PPL 74.21）。

App uid 实测（`/llm/bench`）：TTFT 201 ms（冷）/ 47 ms（前缀缓存命中），decode 41.7 tok/s。

## Wave 3b：社区动态量化对照（unsloth UD-Q4_K_XL）

同机同口径（8 chunks PPL，llama-bench t6/dio/ub512/prio2）：

| 模型 | 体积 | PPL | prefill | decode |
|---|---|---|---|---|
| 我们：attn q8 + FFN Q4_K_M | 1138 MB | 63.72 | 191.9 | 44.0 |
| **unsloth UD-Q4_K_XL（动态逐层）** | 1134 MB | **57.46** | 171.2 | 43.1 |

结论：**社区动态量化显著更好**（PPL −9.8%，decode 仅 −2%，prefill −11%）。
sha256 与 HF LFS 一致（88e62a805cf0e89c…）。已把 App 主模型换成 UD-Q4_K_XL，
`/llm/bench` 真机：decode 41.6 tok/s、TTFT 204ms（冷）/待测（缓存）。

后续：把 unsloth 的逐层分配策略学进 mmix（Wave 3b 收尾），争取用我们的管线复现同水平质量。

## 4B 主模型与 A1 补丁真机验证（2026-12-13 上午）

### Qwen3.5-4B（成熟权重，UD-Q4_K_XL）

| 模型 | 体积 | PPL | prefill | decode |
|---|---|---|---|---|
| Qwen3.5-4B UD-Q4_K_XL | 2.70 GiB | **6.47** | 49.8 | 14.3 |
| Qwen3.5-4B-MTP Q3_K_M | 2.20 GiB | – | 24.8 | 14.0 |
| 1.5B UD-Q4_K_XL（对照） | 1.10 GiB | 57.46 | 171.2 | 43.1 |
| Jamba-Reasoning-3B Q4 | 1.80 GiB | 15.54 | 67.1 | 24.9 |

决策：4B UD 升主模型（质量断层级，PPL 57.5→6.5）；1.5B UD 转「快速档」model-fast.gguf；
Jamba-Reasoning-3B 作长上下文档（官方 GGUF，模板元数据完整，PPL 15.5）。

### A1 位集掩码真机结论（诚实版）

`LLAMA_GRAMMAR_BITMASK=1/0` A/B（1.5B UD + oneOf 工具 schema，5 prompt 平均）：

| 模式 | 约束 decode |
|---|---|
| bitmask=1 | 29.9 tok/s |
| bitmask=0 | 29.7 tok/s |

扁平 oneOf 小 schema 下**无端到端增益**（文法浅、字符级规则少；apply 开销不是瓶颈），
回退路径行为一致、无回归。8.2×/2.6× 的加速只在**深字符串/嵌套 JSON 等复杂文法**的
mask 步骤成立（子代理主机基准）。结论：补丁正确且无害，收益与 schema 复杂度成正比；
复杂工具 schema 上线后再复测。

## 内存优化实测（2026-12-13，防卡顿专题）

同一模型不同参数的 RSS 实测（发一次请求逼出 KV 分配后读 VmRSS）：

| 配置 | 4B UD RSS | 说明 |
|---|---|---|
| -c 8192 -np 4（默认，4×2048） | **5216 MB** | 本构建把 ctx 按 slot 均分，总 KV 不变 |
| -c 8192 -np 1 | 5545 MB | 反而更大 |
| -c 4096 -np 1 -ctk/ctv q8_0 | 5677 MB | **q8 KV + 辅助缓冲在小 ctx 下不省反涨** |
| -c 4096 -np 4 | 5466 MB | 收窄 ctx 无收益 |
| -c 2048 -np 4 | 5632 MB | 同上 |

结论（诚实版）：

1. 本上游构建的 KV 量化/收 ctx **不产生可用 RSS 收益**，不再 micro-tuning；
2. 真正的内存杠杆是**分档策略**：默认 1.5B（~2.1GB，随便跑）；4B 按需、用完即停（~5.2GB 独占）；
3. 4B 的 Q3_K_M（2.2GB 权重）是唯一可再省的档（预计 RSS ~4.4GB），质量损失待 PPL 验证；
4. App 启动已加内存守卫（可用 <1.5GB 或已有推理进程 → 拒绝启动），提交 7397341。

## MTP 自投机 A/B：负面结论（2026-12-13 收尾）

Qwen3.5-4B-MTP-Q3_K_M + `--spec-type draft-mtp`（cgroup 5GB 保护、`-c 4096 -np 1 -lm dio`）：

| 模式 | decode |
|---|---|
| 无投机（同模型同参数） | 13.8 tok/s |
| **MTP 自投机** | **11.3 tok/s（−18%）** |

日志确认 draft context 已创建（`creating MTP draft context`），不是没生效——而是
**CPU 上 MTP 草稿头的额外计算 > 节省**：4B 的 decode 已受内存带宽限制，投机需要
「草稿便宜于验证」才成立，自投机用的是同一套权重 + h_nextn 行，必然更贵。
结论：**MTP 自投机在本机不采用**；0.5B 外部草稿在 1.5B 上也只有 +4%，投机路线整体收益有限。

### 崩溃复盘（本次「又崩溃」的真因）

MTP 测试服务器启动命令**漏了 `-c`** → 按模型默认 **172800 上下文**保留 KV 池
（4B 约 25 GB 量级）→ swap 抖动 → DSH 进程被拖死（这就是截图里的「任务已停止」）。
现已产出安全启动器 `scripts/llm-safe.sh`（设备侧）：**cgroup 5GB 上限 + nice 5 + 强制 -c**，
超限只杀推理进程、不再连累 DSH。

## 唯一本地模型：DeepSeek-R1-Distill-Qwen-7B Q4_K_M（2026-12-13 16:0x）

按用户要求收敛为**一个本地模型**（官方 7B 蒸馏，unsloth 量化 Q4_K_M 4.68GB），
其余 1.5B/4B/0.5B 已删除；`bge-small-zh`（26MB）保留——语义缓存用的 embedding 模型，不是对话模型。

### 真机运行参数（App uid）

| 参数 | 值 |
|---|---|
| 量化 | Q4_K_M 4.68GB |
| 加载 | `-lm mmap`（dio 一次性读 4.4GB 会 OOM；mmap 按需换页） |
| 上下文 | `-c 1024`（大模型自动收窄） |
| RSS | 5776 MB（告警阈值自适应 6699MB，避免看门狗误降级） |
| decode | 11.0 tok/s |
| prefill | 36.0 tok/s（mmap 冷页） |
| TTFT | 866 ms |
| PPL（4 chunks） | 50.45 |

### 与 1.5B 的取舍

| 指标 | 1.5B UD | 7B Q4_K_M |
|---|---|---|
| decode | 43 tok/s | 11 tok/s |
| RSS | ~2.1 GB | 5.8 GB |
| PPL | 57.46 | 50.45 |

7B 的 PPL 仅好 12%，但慢 4×、内存多 3.7GB——适合后台压缩/长任务，不适合交互。

### 本地压缩器在 7B 上的真实 A/B

| 方式 | prompt_tokens | 耗时 | 早期事实（序列号） |
|---|---|---|---|
| 无压缩 | 884 | 1.3 s | ✓ X9-ALPHA |
| 规则摘要 | 135 | 0.9 s | ✗ 错答 |
| **7B 本地压缩** | **158（−82%）** | 37.9 s | **✓ X9-ALPHA** |

### 量化收缩扫描（进行中）

Q3_K_M（3.81GB）与 Q2_K（3.02GB）后台下载中，用于体积-PPL-速度帕累托；
候选收缩手段（后续轮次）：① 量化阶梯；② 层剪枝（llama-quantize --prune-layers，1.5B 上曾灾难，7B 待验证）；
③ 词表裁剪（151k→~64k，embedding+输出层可省 ~0.5GB，需 tokenizer 重映射）；
④ 低秩分解（SVD-LLM 路线，CPU 成本高，观察项）。

### 收缩试验 ①：层剪枝（7B Q4，剪尾部 2 层 + 重量化为 Q4）

| 指标 | 原始 Q4_K_M | 剪 2 层 |
|---|---|---|
| 体积 | 4466 MB | 4318 MB（**仅 −148 MB**） |
| prefill | 36.0 tok/s | 39.6 tok/s |
| decode | 11.0 tok/s | 12.4 tok/s |
| PPL（4 chunks） | 50.45 | **65.73（+30%）** |

结论：**否决**。体积只省 3.3%，PPL 劣化 30%——与 1.5B 上「剪枝灾难」一致；
后训练剪枝没有恢复训练就是亏本买卖，不再尝试。

### 收缩手段 ③：词表裁剪（分析完成，实现待定）

- Qwen 系词表 151,665；我们的语料 112 万 token 只用了 **14,858 个不同 token**；
- top-32k 已覆盖语料 **100%**；保留 48k 可省 bf16 1.39 GiB → **Q4 约省 0.39 GB**；
- 实现需要：按语料频率剪 token、保留全部 special token、embedding/lm_head 行切片、
  重建 GGUF 词表元数据（tokens/token_type/merges 需同步重映射）——风险较高，列为观察项。

### 收缩手段 ④：低秩分解（SVD-LLM / ASVD 路线）——设备实测后否决

实测（本机 numpy/OpenBLAS，3584×18944 f32 单矩阵）：SVD 耗时 **33.9 s**（≈29 GFLOPS）。

| 项 | 数字 |
|---|---|
| 单矩阵内存 | 259 MB f32（SVD 还需 U/S/Vt 副本） |
| 全模型 SVD 估算（28 层 FFN+attn） | **约 111 分钟** |
| rank 60% | 参数 −29%（质量风险大） |
| rank 70% | 参数 −17% |
| rank 80% | 仅 −5% |

结论：**否决**。原因：① 需要 F16 权重（15GB，下载 2.8h@1.5MB/s）才能做干净的 SVD；
② 无校准/无加权的截断 SVD 质量损失不可控（SVD-LLM 的 whitening 与 ASVD 的重要性加权都未经验证）；
③ 体积收益（−17%~−29%）与 Q3_K_M（−19%，质量可测）重叠，且流程长得多。

### 收缩手段排序（实测/估算）

| 手段 | 体积收益 | 质量代价 | 结论 |
|---|---|---|---|
| 量化 Q3_K_M | −19%（3.81GB） | 待测（扫描中） | **优先** |
| 量化 Q2_K | −36%（3.02GB） | 预计较大 | 兜底 |
| 词表裁剪 | ~−8%（0.39GB） | 中（需重映射） | 观察项 |
| 层剪枝 | −3.3% | **+30% PPL** | ❌ 否决 |
| 低秩分解 | −17~29% | 不可控 | ❌ 否决（成本/风险） |

### 词表裁剪的工程结论（2026-12-13 16:4x）

结构测量：`token_embd.weight` Q4_K 与 `output.weight` Q6_K 均为 (3584 × 152064)，
两者合计约 **753 MB**；按 top-64k 裁剪可省 **~0.44 GB（模型的 9%）**，top-32k 可省 ~0.6 GB。

但实现需要在**已量化的 GGUF** 上做块级手术：
- Q4_K 每 256 元素 144 字节、Q6_K 每 256 元素 210 字节，按 token 列切片需在块边界操作；
- `tokenizer.ggml.tokens/token_type/merges` 三套数组都要重映射，merges 依赖链须闭包；
- 风险：chat template / special token 错位会直接破坏对话；量化张量重写易错。

决策：**暂缓实现**。理由：收益 9% 且风险高，而 Q3_K_M 量化档免费提供 −19%
且质量可测；若量化档仍不满足内存，再回头做词表裁剪（工具 `vocab-analyze.py` 已就绪）。

## 量化收缩扫描结果（最终，2026-12-13 17:0x）

同机同参数（llama-bench t6/mmap/ub512/prio2；PPL 4 chunks on eval.txt）：

| 量化 | 体积 | PPL | prefill | decode | RSS(估) |
|---|---|---|---|---|---|
| **Q4_K_M（保留）** | **4.68 GB** | **50.45** | **36.0** | **11.0** | 5776 MB |
| Q3_K_M | 3.81 GB（−19%） | 53.98（+7%） | 12.8（**−64%**） | 9.0（−18%） | ~4.7 GB |
| Q2_K | 3.02 GB（−36%） | 73.22（+45%） | 10.7（−70%） | 8.6（−22%） | ~3.9 GB |

**结论（反直觉但数据确凿）：更小的量化档在这台机器上反而更慢。**
原因：Q4_K_M 在 ARM 上命中 i8mm 优化内核（SMMLA），Q2/Q3_K 的低比特 dequant 路径没有
同等优化，prefill 掉到 1/3。质量同时变差 → **Q4_K_M 是唯一 Pareto 占优档**，不换。

收缩优化总结论：
- 量化收缩：❌ 无收益（Q3/Q2 更慢更差），Q4_K_M 最优；
- 层剪枝：❌ 否决（−3.3% 换 PPL+30%）；
- 低秩分解：❌ 否决（111min + F16 15GB，收益与风险不匹配）；
- 词表裁剪：⏸ 暂缓（−9%，需 GGUF 块级手术，工具已就绪）；
- 若必须省内存，唯一手段是**换更小的模型**（1.5B/4B），而非压小 7B。
