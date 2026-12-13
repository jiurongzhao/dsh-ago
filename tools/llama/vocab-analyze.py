#!/usr/bin/env python3
"""词表裁剪分析（收缩手段③，不修改权重）。

统计语料 token 频率，给出：
  - top-K 覆盖率（K=32k/48k/64k/96k）
  - 必须保留的 special tokens（chat template 用到的控制符）
  - embedding/lm_head 的节省估算（Qwen2-7B: vocab 151936, hidden 3584, untied）
用法: vocab-analyze.py <tokenizer.json> <corpus.txt> [--report out.md]
"""
import argparse
import json
import os
import sys
from collections import Counter

def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("tokenizer")
    ap.add_argument("corpus")
    ap.add_argument("--vocab", type=int, default=151936)
    ap.add_argument("--hidden", type=int, default=3584)
    ap.add_argument("--report")
    args = ap.parse_args()

    try:
        from tokenizers import Tokenizer
    except ImportError:
        print("需要 tokenizers（pip install tokenizers）", file=sys.stderr)
        return 2

    tk = Tokenizer.from_file(args.tokenizer)
    text = open(args.corpus, errors="ignore").read()
    ids = []
    for i in range(0, len(text), 20000):
        ids.extend(tk.encode(text[i : i + 20000]).ids)
    c = Counter(ids)
    total = len(ids) or 1

    lines = []
    lines.append("# 词表裁剪分析报告\n")
    lines.append(f"- tokenizer: `{args.tokenizer}`（{tk.get_vocab_size()} 个 token）")
    lines.append(f"- 语料: `{args.corpus}`（{total} token，{len(c)} 个不同 token）\n")
    lines.append("| 保留 K | 覆盖率 | embedding+lm_head(Q4) 节省 |")
    lines.append("|---|---|---|")
    for K in (32000, 48000, 64000, 96000):
        cover = sum(v for _, v in c.most_common(K)) / total
        frac = K / args.vocab
        save_bf16 = 2 * args.vocab * args.hidden * 2 * (1 - frac)
        save_q4 = save_bf16 * (4.5 / 16)
        lines.append(f"| {K} | {cover:.2%} | {save_q4 / 2**30:.2f} GiB |")

    # special tokens：从 tokenizer 元数据里找 added_tokens（chat 模板控制符）
    meta = tk.to_str() and json.loads(tk.to_str())
    specials = [t["content"] for t in meta.get("added_tokens", [])]
    lines.append(f"\n## 必须保留的 special tokens（{len(specials)} 个）\n")
    lines.append(", ".join(f"`{s}`" for s in specials[:40]))
    lines.append("\n\n## 实现要点\n")
    lines.append("1. 选定保留集合 = top-K + 全部 special tokens + tokenizer 合并链依赖的中间 token；")
    lines.append("2. embedding / lm_head 行切片，其它张量原样复制；")
    lines.append("3. GGUF 元数据 `tokenizer.ggml.tokens/token_type/merges` 需同步重映射；")
    lines.append("4. 重映射后必须跑 PPL + 工具调用回归，确认 chat template 仍可解析。")

    out = "\n".join(lines) + "\n"
    if args.report:
        open(args.report, "w").write(out)
        print(f"report -> {args.report}")
    else:
        print(out)
    return 0

if __name__ == "__main__":
    sys.exit(main())
