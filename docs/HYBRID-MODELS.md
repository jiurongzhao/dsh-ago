# 混合/线性注意力模型候选清单：Android 云手机（CPU）

> 检索时间：2026-12-13 · 数据源：hf-mirror.com API（/api/models 搜索 + /api/models/{repo}/tree/main 取文件与体积；
> 架构与 tokenizer 由 GGUF 头元数据实测 + 原始仓库 config.json/tokenizer.json 比对得出）
> 目标设备：Android 10 云手机 · 8GB 内存（可用约 4.5GB）· 8 核 ARM 3.0GHz（i8mm/dotprod/bf16/sve2）· 无 GPU · NVMe · 纯 CPU 推理
> 引擎：llama.cpp Android 静态构建。已确认架构：`MAMBA`、`MAMBA2`、`JAMBA`、`RWKV6`、`RWKV6QWEN2`（另有常规 transformer 全系）。
> 预算：量化后 ≤ 2.5GB（越小越优）。线性注意力类模型 KV/状态为 O(层数×常数)，长上下文几乎不增内存——这是本清单的核心优势。

## 0. 一句话结论

1.9GB 的 **AI21-Jamba-Reasoning-3B Q4_K_M**（256K 上下文）是最佳质量/内存平衡点，先测它；
2.2GB 的 **RWKV-6-Finch-3B Q5_K_S** 是零架构风险的保底长上下文模型；**Zamba2-2.7B q4_0** 是"架构未确认、值得一赌"的候补。

## 1. 候选总表

| 模型 | 参数量 | GGUF 架构(实测) | GGUF 仓库 · 文件名 | 体积 | tokenizer 家族 | llama.cpp 支持 | 用途建议 |
|---|---|---|---|---|---|---|---|
| AI21-Jamba-Reasoning-3B | 3B(dense) | `jamba` ✓ | bartowski/ai21labs_AI21-Jamba-Reasoning-3B-GGUF · `...-Q4_K_M.gguf`（Q5_K_M 同仓） | 1.93GB / 2.27GB | AI21 私有 BPE 65k，eos=`<\|im_end\|>` | 支持（Jamba2 布局需较新构建，见 §2 风险） | **★主模型**/推理/长上下文(256K) |
| AI21-Jamba2-3B | 3B(dense) | `jamba` ✓ | bartowski/ai21labs_AI21-Jamba2-3B-GGUF · `...-Q4_K_M.gguf` | 1.93GB | 同上 | 同上 | 主模型备选（非推理版） |
| RWKV-6-Finch-3B | 3.1B | `rwkv6` ✓ | latestissue/rwkv-6-finch-3b-gguf · `rwkv-6-finch-3b-Q5_K_S.gguf`（Q4_K_S 同仓） | 2.25GB / 1.88GB | RWKV World 65k（rwkv_vocab_v20230424） | **支持（确认清单内）** | **★长上下文摘要/降级备用**（中英皆可） |
| RWKV-6-World-1.6B | 1.6B | `rwkv6` ✓ | latestissue/rwkv-6-world-1b6-gguf · `rwkv-6-world-1.6b-Q8_0.gguf` | 1.75GB | 同上 | 支持 | 路由/意图分类/轻量助手 |
| Zamba2-2.7B-Instruct-v2 | 2.7B | `zamba2` ✗风险 | EchoLabs33/Zamba2-2.7B-Instruct-v2-GGUF · `zamba2-2.7b-instruct-v2-q4_0.gguf` | 2.23GB | 自有 SentencePiece 32k（≠Llama≠Mistral，实测） | **不在确认清单（LLM_ARCH_ZAMBA）→ 需实测** | 质量候补主模型（仅 4K 上下文） |
| Zamba2-1.2B-Instruct-v2 | 1.2B | `zamba2` ✗风险 | EchoLabs33/Zamba2-1.2B-Instruct-v2-GGUF · `...-q8_0.gguf` / `...-q4_0.gguf` | 1.91GB / 1.03GB | 同上 | 同上 | 路由/草稿实验 |
| Mamba-Codestral-7B-v0.1 | 7.3B | `mamba2` ✓ | gabriellarson/Mamba-Codestral-7B-v0.1-GGUF · `...-IQ2_XS.gguf` / `...-IQ2_M.gguf` | 2.18GB / 2.41GB | 32k SentencePiece（≠Mistral-7B 词表，实测） | 支持（确认清单内） | 代码补全/长代码理解（256K，2-bit 质量折损） |
| Falcon3-Mamba-7B-Instruct | 7.2B | `mamba` ✓ | tiiuae/Falcon3-Mamba-7B-Instruct-GGUF · `Falcon3-Mamba-7B-Instruct-q2_k.gguf` | 2.57GB(边缘) | Falcon BPE 65k，eos=`<\|end_of_text\|>` | 支持（QRoPE 需较新构建，见 §2） | 长上下文摘要实验（q3/q4 均超预算） |
| Falcon-Mamba-7B-Instruct | 7.2B | `mamba` ✓ | tiiuae/falcon-mamba-7b-instruct-Q4_K_M-GGUF · `falcon-mamba-7B-instruct-Q4_K_M.gguf`；Q8_0 同系列官方仓 | 4.20GB / 8.60GB | Falcon BPE 65k | 支持（确认清单内） | **超预算**：Q4 4.2GB≈可用内存上限，Q8/F16 不可行 → 不推荐常规使用 |
| Jamba-900M（pszemraj v0.13） | 0.9B | `jamba` ✓(v0.1 布局，兼容性最高) | bartowski/pszemraj_jamba-900M-v0.13-KIx2-GGUF · `...-Q8_0.gguf`（Q4_K_M 0.54GB 同仓） | 0.95GB | GPT-2/Falcon 系 65k | 支持 | 路由/分类；可试作 Falcon-Mamba 系草稿（同词表，见 §3） |
| Severian Jamba-900M / Jamba-1B | 0.9B/1B | `jamba` ✓ | Severian/Jamba-900M-GGUF · `jamba-900M.bf16.gguf`；Severian/Jamba-UltraInteract-Instruct-1B-gguf · `Jamba-1B.bf16.gguf` | 1.80GB / 2.06GB(仅bf16) | GPT-2/Falcon 系 65k | 支持 | 设备端量化的现成原料（bf16→Q4≈0.6GB）+ 路由 |
| RWKV-7-g1h-1.5B | 1.5B | `rwkv7` ✗风险 | RemySkye/rwkv7-g1h-1.5b-i1-GGUF · `...-Q4_K_M.gguf`（Q6_K 1.34GB 同仓） | 1.09GB | RWKV World 65k | **不在确认清单（LLM_ARCH_RWKV7）→ 需实测** | 长上下文候补（ctx 10240） |
| RWKV-7-g1h-2.9B | 2.9B | `rwkv7` ✗风险 | RemySkye/rwkv7-g1h-2.9b-i1-GGUF · `...-Q4_K_M.gguf` / `...-Q5_K_M.gguf` | 2.05GB / 2.30GB | 同上 | 同上 | 长上下文候补 |
| RWKV-6-World-7B | 7.3B | `rwkv6` ✓ | bartowski/rwkv-6-world-7b-GGUF（Q2_K 3.08GB 起） | ≥3.01GB | RWKV World 65k | 支持 | **排除**：全部超预算 |
| AI21-Jamba-Mini-1.7 | 1.7B 激活/12B 总 | `jamba` ✓ | bartowski/ai21labs_AI21-Jamba-Mini-1.7-GGUF | Q4_K_M 31.2GB | AI21 65k | 支持 | **排除**：MoE 总参数 12B，量化体积爆炸 |

**不在表格内的方向**：
- **HGRN2 / GLA**（fla-hub hgrn2-1.3B-100B、gla-1.3B-100B 等）：经 tree 检查**无任何 GGUF 产物**（仅 safetensors），且 `HGRN2`/`GLA` 架构不在确认清单 → 跳过。
- **RWKV6QWEN2**：`RWKV6QWEN2` 架构在确认清单内，但搜索**无现成 GGUF**（仅 safetensors 与 0 下载实验仓）→ 若后续需要，须用 convert_hf_to_gguf.py 在 PC 端自转换，暂列观察。
- **Zamba2 架构风险提示（任务要求标注）**：本构建确认列表**不含 LLM_ARCH_ZAMBA**。llama.cpp 主线支持 zamba2，但该静态构建是否编译了该架构未确认——Zamba2 系列必须先跑冒烟测试再下结论。

### 1.1 速度预估（8 核 ARM 纯 CPU，Q4/Q5 档；**粗估，必须以 llama-bench 实测校准**）

| 模型文件 | 预估生成速度 | 预估 prompt 处理 | 备注 |
|---|---|---|---|
| Jamba-900M Q8_0 | 25–45 t/s | 60–120 t/s | 路由/分类绰绰有余 |
| RWKV-6-World-1.6B Q8_0 | 15–30 t/s | 40–80 t/s | — |
| Jamba-Reasoning-3B Q4_K_M | 8–16 t/s | 25–50 t/s | 混合层 CPU 并行度高 |
| RWKV-6-Finch-3B Q5_K_S | 8–15 t/s | 30–60 t/s | 循环结构 pp 便宜 |
| Zamba2-2.7B q4_0 | 7–14 t/s | 20–45 t/s | 受 shared-attention 层影响 |
| Codestral-Mamba IQ2_XS | 6–11 t/s | 25–50 t/s | 2-bit 解量化开销小 |
| Falcon3-Mamba q2_k | 5–9 t/s | 20–40 t/s | 7B 级受内存带宽约束 |

### 1.2 直接可用的下载 URL（PC 侧 wget -c，hf-mirror）

```bash
# 首测（约 1.9GB）
wget -c "https://hf-mirror.com/bartowski/ai21labs_AI21-Jamba-Reasoning-3B-GGUF/resolve/main/ai21labs_AI21-Jamba-Reasoning-3B-Q4_K_M.gguf"
# 保底（约 2.2GB）
wget -c "https://hf-mirror.com/latestissue/rwkv-6-finch-3b-gguf/resolve/main/rwkv-6-finch-3b-Q5_K_S.gguf"
# 风险探索（约 2.2GB）
wget -c "https://hf-mirror.com/EchoLabs33/Zamba2-2.7B-Instruct-v2-GGUF/resolve/main/zamba2-2.7b-instruct-v2-q4_0.gguf"
# 路由/草稿实验（约 0.95GB）
wget -c "https://hf-mirror.com/bartowski/pszemraj_jamba-900M-v0.13-KIx2-GGUF/resolve/main/pszemraj_jamba-900M-v0.13-KIx2-Q8_0.gguf"
# 设备端量化原料（约 1.8GB，bf16 → Q4_K_M ≈ 0.6GB）
wget -c "https://hf-mirror.com/Severian/Jamba-900M-GGUF/resolve/main/jamba-900M.bf16.gguf"
# 代码场景（约 2.2GB）
wget -c "https://hf-mirror.com/gabriellarson/Mamba-Codestral-7B-v0.1-GGUF/resolve/main/Mamba-Codestral-7B-v0.1-IQ2_XS.gguf"
# 长上下文实验（约 2.6GB，超预算边缘，仅实验用）
wget -c "https://hf-mirror.com/tiiuae/Falcon3-Mamba-7B-Instruct-GGUF/resolve/main/Falcon3-Mamba-7B-Instruct-q2_k.gguf"
```

## 2. 架构兼容性风险分级（依实测 GGUF 头 `general.architecture`）

- **零风险（确认清单内且布局老）**：`mamba`（Falcon-Mamba-7B）、`mamba2`（Codestral-Mamba）、`rwkv6`、`jamba` v0.1 布局（Jamba-900M）。
- **低风险但依赖构建新旧**：`jamba` 的 Jamba2 张量布局（AI21-Jamba2-3B / Jamba-Reasoning-3B，2025 年才进 llama.cpp）；Falcon3-Mamba 虽报 `mamba` 但用 QRoPE（同样依赖新版本）。冒烟测试 1 分钟即可判定：`llama-cli -m xxx.gguf -p "hi" -n 4`，报 "unknown architecture"/tensor 错误即不支持。
- **未确认（列表外）**：`zamba2`、`rwkv7`。跑不起来就退回 §1 中的零风险项。

| 冒烟现象 | 结论 | 处置 |
|---|---|---|
| `unknown model arch 'zamba2' / 'rwkv7'` | 构建未编译该架构 | 放弃该家族，退零风险项 |
| `unknown model arch 'jamba'` 或 tensor 尺寸错误（Jamba2/Reasoning-3B） | 构建版本早于 Jamba2 支持 | 换 Jamba-900M（v0.1 布局） |
| Falcon3-Mamba 加载即崩/输出乱码 | 构建缺 QRoPE 支持 | 换 tiiuae/falcon-mamba-7b（老 mamba） |
| 正常出字 | 支持 | 进入 bench/PPL |

## 3. 投机解码（draft）可行性

投机解码要求草稿与目标**词表 id 映射完全一致**。本清单内所有 32k "llama 类" tokenizer 已做实测比对（tokenizer.json 词表签名互不相同）：

- Mamba-Codestral 32k ≠ Mistral-7B 32k ≠ Zamba2 32k（Zamba2：`[PAD]=0,<s>=1,</s>=2`；Mistral：`<unk>=0`）→ **三者互不能作草稿**；
- RWKV World 65k、AI21 65k、Falcon 65k 也各不相同；
- 唯一同词表配对：**Jamba-900M（GGUF 元数据 tokenizer.ggml.model=gpt2）与 Falcon-Mamba/Falcon3-Mamba 同为 Falcon 65k GPT-2 系** → 理论上 Jamba-900M 可作 Falcon-Mamba-7B 的草稿，但跨架构（jamba→mamba）speculative 与草稿实际速度需设备实测；
- RWKV-6-Qwen2 系（若有 GGUF）与 Qwen2.5 同词表，可作其草稿——但目前无 GGUF 可下。

结论：混合模型在本机的定位是**主模型 / 长上下文摘要 / 路由**，不是投机草稿。

### 3.1 场景-模型矩阵（√ 推荐 / ○ 可选 / × 不适合）

| 场景 | Jamba-Reasoning-3B | RWKV-6-Finch-3B | RWKV-6-1.6B | Zamba2-2.7B | Jamba-900M | Codestral-IQ2_XS | Falcon3-q2_k |
|---|---|---|---|---|---|---|---|
| 主模型（对话/工具/推理） | √ | ○ | × | ○(风险) | × | × | ○ |
| 长上下文摘要（>8K） | √(256K) | √(循环) | √(循环) | ×(仅4K) | ○(16K) | √(256K) | √(QRoPE) |
| 路由/意图分类 | ○ | ○ | √ | ○ | √ | × | × |
| 代码补全/长代码 | ○ | × | × | × | × | √ | × |
| 投机草稿 | ×(词表无匹配) | × | × | × | ○(对Falcon系,需实测) | × | × |
| 内存余量 | 充裕(1.93GB) | 适中(2.25GB) | 充裕(1.75GB) | 适中(2.23GB) | 最充裕(0.95GB) | 偏紧(2.18GB) | 偏紧(2.57GB) |

## 4. 设备验证流程（下载 → 量化 → bench → PPL）

二进制在 `/data/local/tmp/llama/`（llama-cli、llama-quantize、llama-bench、llama-perplexity），模型目录 `/data/local/tmp/llama/models/`。

```bash
# 0) 一次性准备：确认二进制可执行、建目录
adb shell 'ls -l /data/local/tmp/llama/ && mkdir -p /data/local/tmp/llama/models'

# 1) 下载：推荐 PC 侧走 hf-mirror 再 adb push（Android toybox wget 对 HTTPS 大文件不稳）
wget -c "https://hf-mirror.com/bartowski/ai21labs_AI21-Jamba-Reasoning-3B-GGUF/resolve/main/ai21labs_AI21-Jamba-Reasoning-3B-Q4_K_M.gguf"
adb push ai21labs_AI21-Jamba-Reasoning-3B-Q4_K_M.gguf /data/local/tmp/llama/models/
# 设备端直下备选（Termux curl，支持断点续传）：
#   curl -L -C - -o /data/local/tmp/llama/models/x.gguf "https://hf-mirror.com/<user>/<repo>/resolve/main/<file>"

# 2) 冒烟测试：1 分钟判定架构支持（zamba2/rwkv7/Jamba2 都先跑这步）
adb shell '/data/local/tmp/llama/llama-cli -m /data/local/tmp/llama/models/xxx.gguf -p "你好" -n 64 -t 8 -c 4096'

# 3) 量化：仅当下载的是高精度 GGUF（如 Severian 的 bf16）。注意内存：输入+输出+工作区 ≈ 2×文件体积，
#    所以 7B 级 f16(14GB) 在设备上不可量化；只有 ≤2GB 的 bf16 源可行。
adb shell '/data/local/tmp/llama/llama-quantize /data/local/tmp/llama/models/jamba-900M.bf16.gguf \
  /data/local/tmp/llama/models/jamba-900M-Q4_K_M.gguf Q4_K_M'

# 4) bench：常规（-p 512）+ 长上下文压测（线性注意力的核心卖点，-p 16384 看 pp 斜率与内存）
adb shell '/data/local/tmp/llama/llama-bench -m /data/local/tmp/llama/models/xxx.gguf -t 8 -n 128 -p 512 -r 5'
adb shell '/data/local/tmp/llama/llama-bench -m /data/local/tmp/llama/models/xxx.gguf -t 8 -n 64 -p 16384 -r 2'

# 5) PPL：先推测试语料（wikitext-2-raw 约 12MB 即可），与同模型高精度 GGUF 对照相对劣化
adb push wiki.test.raw /data/local/tmp/llama/
adb shell '/data/local/tmp/llama/llama-perplexity -m /data/local/tmp/llama/models/xxx.gguf -f /data/local/tmp/llama/wiki.test.raw -t 8 -c 2048'
# 判定标准：Q4 相对 f16 劣化 ≤ ~4%、Q2/IQ2 ≤ ~10% 可接受；IQ1 不建议。

# 6) 内存监控（跑模型时另开终端；Android 会先杀高 RSS 进程，观察杀没杀）
adb shell 'while :; do grep -E "MemAvailable|MemFree" /proc/meminfo; sleep 3; done'
```

注意：混合架构全部纯 CPU（无 `-ngl` 概念），`-t 8` 用满核心；**不要用 `--mlock`**（4.5GB 可用内存下会直接失败）；Mamba/RWKV 系不支持 `--rope-scaling` 类参数。

## 5. 内存预算速查（mmap 驻留 ≈ 文件体积 + 约 0.4–0.8GB 运行时/缓冲）

| 候选文件 | 体积 | 预计驻留 | 4.5GB 下 |
|---|---|---|---|
| Jamba-Reasoning-3B Q4_K_M | 1.93GB | ~2.4GB | ✅ 余量充裕（可再压 8K 上下文工作区） |
| Jamba-Reasoning-3B Q5_K_M | 2.27GB | ~2.8GB | ✅ 可行 |
| RWKV-6-Finch-3B Q5_K_S | 2.25GB | ~2.8GB | ✅ 可行 |
| RWKV-6-World-1.6B Q8_0 | 1.75GB | ~2.2GB | ✅ 轻松 |
| Jamba-900M Q8_0 | 0.95GB | ~1.4GB | ✅ 可常驻 + 路由 |
| Zamba2-2.7B q4_0 | 2.23GB | ~2.7GB | ✅ 可行 |
| Zamba2-1.2B q8_0 | 1.91GB | ~2.4GB | ✅ 可行 |
| Codestral-Mamba IQ2_XS / IQ2_M | 2.18/2.41GB | ~2.7/2.9GB | ✅ 可行但余量小 |
| Falcon3-Mamba q2_k | 2.57GB | ~3.0GB | ⚠️ 边缘，先压测内存再上 |
| Falcon-Mamba-7B Q4_K_M（官方） | 4.20GB | ~4.7GB+ | ❌ 超可用内存，OOM 风险高 |

## 6. 结论：先测谁（推荐顺序）

1. **AI21-Jamba-Reasoning-3B Q4_K_M（1.93GB）** — 首测。理由：3B dense 混合架构是本清单质量/速度/内存的最佳平衡（Q4 后仍有 ~2.5GB 内存余量）；256K 上下文配线性层，长文档摘要与工具调用场景全覆盖；bartowski 量化成熟、下载量最高。唯一风险是构建的 llama.cpp 是否带 Jamba2 布局支持，冒烟测试 1 分钟定生死——不支持则换同尺寸的 Jamba2-3B，再不行退守 Jamba-900M（v0.1 布局，兼容性最高，但质量仅够路由/轻量任务）。
2. **RWKV-6-Finch-3B Q5_K_S（2.25GB）** — 第二测，零架构风险保底。理由：`rwkv6` 在确认清单内、GGUF 元数据干净；World/Finch 语料中英皆可；循环结构长上下文几乎不增内存，是摘要/降级备用的确定性选择；Q5_K_S 是 2.25GB 预算内的质量甜点（Q4_K_S 1.88GB 可再让内存）。
3. **Zamba2-2.7B-Instruct-v2 q4_0（2.23GB）** — 第三测，"低成本博高收益"。理由：Zamba2 在 2.7B 档的对话质量口碑好、q4_0 体积恰好入预算；但 `zamba2` 不在确认清单（任务已要求标注风险），若冒烟即失败则直接放弃，改测 **RWKV-7-g1h-1.5B Q4_K_M（1.09GB，同样未确认）** 作为长上下文小模型探索。

**不建议优先投入**：Falcon-Mamba-7B 官方 GGUF（Q8/F16 远超预算、Q4 4.2GB 触及内存上限）；Codestral-Mamba 仅在有真实代码补全需求时测 IQ2_XS（2-bit 质量需 PPL 把关）；HGRN2/GLA 无 GGUF 直接跳过。

## 7. 附录：检索方法与数据来源

```bash
# 检索示例（hf-mirror API，github 未依赖）
python3 - <<'EOF'
import urllib.request, urllib.parse, json
def get(url):
    req = urllib.request.Request(url, headers={"User-Agent":"Mozilla/5.0"})
    return json.loads(urllib.request.urlopen(req, timeout=60).read())
print([m["id"] for m in get("https://hf-mirror.com/api/models?search=falcon-mamba&limit=10")])
print([f["path"] for f in get("https://hf-mirror.com/api/models/tiiuae/falcon-mamba-7b-instruct-Q4_K_M-GGUF/tree/main?recursive=true")])
EOF
```

数据事实来源：
- GGUF 文件体积：hf-mirror `/api/models/{repo}/tree/main?recursive=true` 的 LFS size 字段；
- `general.architecture` 与 `tokenizer.ggml.model`：对每个 GGUF 做 `Range: bytes=0-8191` 请求解析头元数据（实测值已写入 §1 表格）；
- vocab_size / 层数 / 上下文：各原始仓库 `config.json`；tokenizer 家族：`tokenizer_config.json` + `tokenizer.json` 词表签名比对（§3 的 32k 互异结论由此得出）。
