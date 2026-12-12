#!/usr/bin/env python3
"""把 runtime 里的 node 与它真正需要的共享库，整理成 jniLibs 布局。

为什么需要它：runtime/lib 里有大量「同一文件 + 多个版本名」的符号链接
（libicudata.so、.so.79、.so.79.1 都是同 32 MB），直接 cp -r 会把 APK 撑到 184 MB。
这里只取 node 的 DT_NEEDED 名字（从 ELF 字符串表里提取，再核对文件确实存在），
按 soname 原样复制，保证 $ORIGIN 下能找到。

用法：
  python3 scripts/stage-jni-libs.py <runtime目录> <输出目录>
"""
import os
import re
import shutil
import sys

SONAME_RE = re.compile(rb'lib[A-Za-z0-9_+.\-]*\.so(?:\.[0-9]+)*')


def needed_libs(node_path: str) -> set[str]:
    """从 ELF 的字符串表里挑出形如库名的字符串（DT_NEEDED 就在 .dynstr 里）。"""
    data = open(node_path, 'rb').read()
    return {os.path.basename(m.group(0).decode()) for m in SONAME_RE.finditer(data)}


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

    # node 本体：改名为 libnode.so（jniLibs 只认 lib*.so）
    shutil.copy2(node, os.path.join(out, 'libnode.so'))
    print(f'libnode.so  {os.path.getsize(node)/1048576:.1f} MB')

    total = os.path.getsize(node)
    copied, missing, rename = [], [], {}
    # 传递依赖：node → 各 .so 的 DT_NEEDED 也要带上（例如 libicuuc → libicudata）
    pending = [(name, node) for name in sorted(needed_libs(node))]
    seen = set()
    while pending:
        name, source_bin = pending.pop(0)
        if name in seen:
            continue
        seen.add(name)
        src = os.path.join(libs, name)
        if not os.path.isfile(src):
            missing.append(name)
            continue
        # Android 只解压 lib*.so：libz.so.1 / libicudata.so.79 会被丢掉，
        # 因此统一改名为 lib<name>.so，并记录映射交给 patchelf 改写 DT_NEEDED。
        safe = name if name.endswith('.so') else name.split('.so')[0] + '.so'
        rename[name] = safe
        dst = os.path.join(out, safe)
        shutil.copy2(src, dst)  # 跟随符号链接，按 soname 保存
        size = os.path.getsize(dst)
        total += size
        copied.append(f'{name}  {size/1048576:.1f} MB')
        pending.extend((n, dst) for n in sorted(needed_libs(dst)) if n not in seen)
    for line in copied:
        print(line)
    if missing:
        print('未找到（跳过）：' + ', '.join(missing), file=sys.stderr)
    # 写出 soname 映射，CI 用 patchelf 把二进制里的 DT_NEEDED 改到新名字
    with open(os.path.join(out, 'soname-map.txt'), 'w') as fh:
        for old, new in rename.items():
            if old != new:
                fh.write(f'{old} {new}\n')
    print('soname 重命名：', ', '.join(f'{o}->{n}' for o, n in rename.items() if o != n) or '无')
    print(f'合计 {total/1048576:.1f} MB')
    return 0


if __name__ == '__main__':
    sys.exit(main())
