#!/usr/bin/env python3
"""敏感度驱动的混合精度分配（sensitivity-aware mixed precision）。

思路（借鉴 HAWQ-V2 / GPTQ / AdaRound 的「逐张量敏感度」思想，用 imatrix 做代理）：
  1. imatrix 给出每个张量每列的平均激活平方（`llama-imatrix` 产物，本质是 GGUF）；
  2. 敏感度 score(t) = 该张量重要性均值（激活越大的权重，量化误差影响越大）；
  3. 初始全部用低比特（Q4_K），按「收益/成本」贪心升级到 Q6_K / Q8_0，
     直到 体积增量 达到预算；
  4. 输出 llama-quantize 的 `--tensor-type-file` 格式。

用法:
  python mmix.py --model f16.gguf --imatrix imatrix.dat --budget-mb 100 \
                 --out tensor-types.txt [--json report.json]
"""
import argparse
import json
import sys

import numpy as np

try:
    from gguf import GGUFReader
except ImportError:
    print("需要 gguf（pip install gguf）", file=sys.stderr)
    sys.exit(2)

# 每 256 权重块的字节数（llama.cpp Q_K 系列）
BPW = {
    "q4_K": 4.5,
    "q5_K": 5.5,
    "q6_K": 6.5625,
    "q8_0": 8.5,
    "f16": 16.0,
}
# 升级顺序与质量增益（粗估，用于排序；实际质量由 perplexity 验证）
TIERS = [("q4_K", "q6_K", 2.0), ("q6_K", "q8_0", 1.5)]


# 真实 imatrix（llama-imatrix 新格式）是 GGUF，每条权重被拆成带后缀的几条：
#   blk.0.attn_k.weight.in_sum / .in_sum2 / .counts / .stats
# 重要性取「均方激活」= mean(in_sum2) / counts（llama.cpp 内部同口径）。
IMATRIX_SUFFIXES = (".in_sum2", ".in_sum", ".counts", ".stats", ".out_sum2", ".out_sum")


def load_imatrix(path: str) -> dict[str, float]:
    """读取 imatrix（GGUF 新格式或 legacy 二进制），返回 {tensor: 重要性}。"""
    scores: dict[str, float] = {}
    try:
        reader = GGUFReader(path)
        parts: dict[str, dict[str, np.ndarray]] = {}
        for t in reader.tensors:
            data = np.asarray(t.data, dtype=np.float64)
            if data.size == 0:
                continue
            name = t.name
            base = name
            kind = None
            for suf in IMATRIX_SUFFIXES:
                if name.endswith(suf):
                    base = name[: -len(suf)]
                    kind = suf.lstrip(".")
                    break
            parts.setdefault(base, {})[kind or "raw"] = data
        for base, kinds in parts.items():
            count = float(kinds["counts"].ravel()[0]) if "counts" in kinds and kinds["counts"].size else 1.0
            if "in_sum2" in kinds:
                score = float(np.mean(kinds["in_sum2"])) / max(count, 1.0)
            elif "in_sum" in kinds:
                score = float(np.mean(np.abs(kinds["in_sum"]))) / max(count, 1.0)
            else:
                raw = kinds.get("raw")
                score = float(np.mean(np.abs(raw))) if raw is not None else 0.0
            if score > 0:
                scores[base] = score
        return scores
    except Exception:
        pass
    # legacy 格式：magic + version + n_entries，随后 (namelen,name,ncall,nval,floats)
    with open(path, "rb") as f:
        magic = np.fromfile(f, dtype=np.int32, count=1)
        if magic.size == 0:
            return scores
        np.fromfile(f, dtype=np.int32, count=1)  # version
        n = int(np.fromfile(f, dtype=np.int32, count=1)[0])
        for _ in range(n):
            ln = int(np.fromfile(f, dtype=np.int32, count=1)[0])
            name = f.read(ln).decode("utf-8", "replace")
            np.fromfile(f, dtype=np.int32, count=1)  # ncall
            nval = int(np.fromfile(f, dtype=np.int32, count=1)[0])
            vals = np.fromfile(f, dtype=np.float32, count=nval)
            if vals.size:
                scores[name] = float(np.mean(np.abs(vals)))
    return scores


def tensor_elements(model_path: str) -> dict[str, int]:
    reader = GGUFReader(model_path)
    out: dict[str, int] = {}
    for t in reader.tensors:
        shape = tuple(t.shape) if t.shape is not None else ()
        out[t.name] = int(np.prod(shape)) if len(shape) > 0 else 0
    return out


def size_mb(elements: int, typ: str) -> float:
    return elements * BPW[typ] / 8 / (1024 ** 2)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--imatrix", required=True)
    ap.add_argument("--budget-mb", type=float, default=100.0)
    ap.add_argument("--base", default="q4_K")
    ap.add_argument("--out", required=True)
    ap.add_argument("--json")
    args = ap.parse_args()

    elems = tensor_elements(args.model)
    imp = load_imatrix(args.imatrix)
    if not imp:
        print("imatrix 为空或无法解析", file=sys.stderr)
        return 1

    # 只考虑可量化的权重：跳过 norm/bias（llama.cpp 对它们有专门处理，
    # 用 --tensor-type-file 覆盖容易让量化器行为异常）
    import re as _re
    skip = _re.compile(r"(norm|bias|rope|rotary)", _re.IGNORECASE)
    cand = {n: e for n, e in elems.items() if e >= 1024 and n in imp and not skip.search(n)}
    if not cand:
        print("没有可分配的张量", file=sys.stderr)
        print(f"model tensors={len(elems)} imatrix entries={len(imp)}", file=sys.stderr)
        print("model 样例:", list(elems)[:5], file=sys.stderr)
        print("imatrix 样例:", list(imp)[:5], file=sys.stderr)
        # 尝试宽松匹配：去掉常见后缀/前缀再对一次
        norm = lambda n: n.replace(".weight", "").replace("blk.", "blk.")
        imp_by_norm = {norm(k): v for k, v in imp.items()}
        loose = {n: e for n, e in elems.items() if e >= 1024 and norm(n) in imp_by_norm}
        if not loose:
            return 1
        print(f"宽松匹配命中 {len(loose)} 个张量", file=sys.stderr)
        cand = loose
        imp = {n: imp_by_norm[norm(n)] for n in loose}

    types = {n: args.base for n in cand}
    # 归一化敏感度
    scores = {n: imp[n] for n in cand}
    max_s = max(scores.values()) or 1.0
    scores = {n: v / max_s for n, v in scores.items()}

    used_mb = 0.0
    log = []
    # 贪心：每轮挑「收益/成本」最高的升级
    while True:
        best = None
        for n in cand:
            cur = types[n]
            for lo, hi, gain in TIERS:
                if cur != lo:
                    continue
                cost = size_mb(cand[n], hi) - size_mb(cand[n], lo)
                if cost <= 0 or used_mb + cost > args.budget_mb:
                    continue
                benefit = scores[n] * gain
                ratio = benefit / cost
                if best is None or ratio > best[0]:
                    best = (ratio, n, hi, cost)
        if best is None:
            break
        _, n, hi, cost = best
        types[n] = hi
        used_mb += cost
        log.append({"tensor": n, "to": hi, "cost_mb": round(cost, 3), "score": round(scores[n], 4)})

    with open(args.out, "w") as f:
        for n in sorted(types):
            f.write(f"{n}={types[n]}\n")

    report = {
        "budget_mb": args.budget_mb,
        "used_mb": round(used_mb, 2),
        # upgraded = 最终类型高于 base 的张量个数；steps = 升级动作次数（同一张量可升两档）
        "upgraded": sum(1 for v in types.values() if v != args.base),
        "steps": len(log),
        "tensors": len(types),
        "detail": log,
    }
    if args.json:
        with open(args.json, "w") as f:
            json.dump(report, f, ensure_ascii=False, indent=2)
    print(json.dumps({k: report[k] for k in ("budget_mb", "used_mb", "upgraded", "tensors")}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
