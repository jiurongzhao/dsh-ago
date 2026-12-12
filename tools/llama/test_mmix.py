#!/usr/bin/env python3
"""mmix 离线自测：合成一个 imatrix，验证分配器行为（无需真模型/真校准）。"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from gguf import GGUFReader, GGUFWriter, GGUFValueType

HERE = Path(__file__).resolve().parent
MODEL = Path(sys.argv[1] if len(sys.argv) > 1 else '/home/444/work/models/community-q4km.gguf')
assert MODEL.is_file(), f"需要模型文件: {MODEL}"

def make_fixture(path: Path):
    reader = GGUFReader(str(MODEL))
    writer = GGUFWriter(str(path), 'imatrix')
    for t in reader.tensors[:64]:
        arr = np.abs(np.random.rand(8).astype(np.float32))
        writer.add_tensor(t.name, arr)
    writer.write_header_to_file(); writer.write_kv_data_to_file(); writer.write_tensors_to_file(); writer.close()

tmp = Path(tempfile.mkdtemp())
fixture = tmp / 'fake-imatrix.dat'
out = tmp / 'tensor-types.txt'
report = tmp / 'report.json'
make_fixture(fixture)

cp = subprocess.run(
    [sys.executable, str(HERE / 'mmix.py'), '--model', str(MODEL), '--imatrix', str(fixture),
     '--budget-mb', '60', '--out', str(out), '--json', str(report)],
    capture_output=True, text=True)
assert cp.returncode == 0, cp.stderr
lines = [l for l in out.read_text().splitlines() if l.strip()]
assert lines, "没有输出张量类型"

types = [l.split('=')[1] for l in lines]
names = [l.split('=')[0] for l in lines]
assert not any('norm' in n or 'bias' in n for n in names), "不应升级 norm/bias"
assert set(types) <= {'q4_K', 'q5_K', 'q6_K', 'q8_0'}, types

rep = json.loads(report.read_text())
assert rep['used_mb'] <= 60 + 1e-6, f"超预算: {rep['used_mb']}"
assert rep['tensors'] == len(lines), (rep['tensors'], len(lines))
assert 0 < rep['upgraded'] <= len(lines), (rep['upgraded'], len(lines))
assert rep['steps'] >= rep['upgraded']
print(f"PASS mmix: {len(lines)} tensors, used {rep['used_mb']}MB / budget 60MB, types={sorted(set(types))}")
