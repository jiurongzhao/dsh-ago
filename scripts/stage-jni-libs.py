#!/usr/bin/env python3
"""把 runtime 里的 node 与它真正需要的共享库整理成 jniLibs 布局。

背景（真机验证过）：
- Android 的 PackageManager 只解压 `lib*.so`；`libcrypto.so.3`、`libz.so.1`
  这类带点号版本的名字会被直接丢弃。
- 照官方 DSH 文档的做法：把版本号并进主名（下划线），例如
  `libcrypto.so.3` → `libcrypto_3.so`，再用 patchelf 同步 SONAME 与依赖方
  的 DT_NEEDED。只改依赖不改 SONAME 会在运行时被 linker 拒绝
  （cannot find "…" from verneed）。

本脚本只负责“复制 + 改名 + 输出映射”，patchelf 由 CI 执行。

用法：
  python3 scripts/stage-jni-libs.py <runtime目录> <输出目录>
"""
import os
import re
import shutil
import sys

SONAME_RE = re.compile(rb'lib[A-Za-z0-9_+.\-]*\.so(?:\.[0-9]+)*')


def needed_libs(path: str) -> set[str]:
    data = open(path, 'rb').read()
    return {os.path.basename(m.group(0).decode()) for m in SONAME_RE.finditer(data)}


def android_name(soname: str) -> str:
    """lib<name>.so[.N...] -> lib<name>_<N...>.so，满足 Android 的 lib*.so 规则。"""
    if soname.endswith('.so'):
        return soname
    base, _, version = soname.partition('.so.')
    return f'{base}_{version.replace(".", "_")}.so'


def main() -> int:
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    runtime, out = sys.argv[1], sys.argv[2]
    node = os.path.join(runtime, 'bin/node')
    libs = os.path.join(runtime, 'lib')
    if not os.path.isfile(node):
        print(f'缺少 {node}', file=sys.stderr)
        return 1
    os.makedirs(out, exist_ok=True)

    shutil.copy2(node, os.path.join(out, 'libnode.so'))
    print(f'libnode.so  {os.path.getsize(node)/1048576:.1f} MB')

    total = os.path.getsize(node)
    copied, missing, mapping = [], [], {}
    pending = [(name, node) for name in sorted(needed_libs(node))]
    seen = set()
    while pending:
        name, _ = pending.pop(0)
        if name in seen:
            continue
        seen.add(name)
        src = os.path.join(libs, name)
        if not os.path.isfile(src):
            missing.append(name)
            continue
        safe = android_name(name)
        mapping[name] = safe
        dst = os.path.join(out, safe)
        shutil.copy2(src, dst)  # 跟随符号链接
        size = os.path.getsize(dst)
        total += size
        copied.append(f'{name} -> {safe}  {size/1048576:.1f} MB')
        pending.extend((n, dst) for n in sorted(needed_libs(dst)) if n not in seen)

    for line in copied:
        print(line)
    if missing:
        print('未找到（跳过）：' + ', '.join(missing), file=sys.stderr)
    with open(os.path.join(out, 'soname-map.txt'), 'w') as fh:
        for old, new in mapping.items():
            if old != new:
                fh.write(f'{old} {new}\n')
    print(f'合计 {total/1048576:.1f} MB；需改写 soname 的库：{sum(1 for o, n in mapping.items() if o != n)} 个')
    return 0


if __name__ == '__main__':
    sys.exit(main())
