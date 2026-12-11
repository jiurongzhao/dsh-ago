#!/usr/bin/env python3
"""把 Alpine 包（含依赖）安装进 rootfs（无需 root/chroot）。

用法: alpine-install.py <rootfs> <pkg...>
数据源: 清华 Alpine v3.20 main/aarch64 APKINDEX + apk 文件。
"""
import sys, os, tarfile, urllib.request, gzip, io, tempfile, pathlib

MIRROR = 'https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.20'
REPO = 'main'
ARCH = 'aarch64'

def fetch(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=60) as r:
        return r.read()

def load_index():
    data = fetch(f'{MIRROR}/{REPO}/{ARCH}/APKINDEX.tar.gz')
    raw = gzip.decompress(data)
    tar = tarfile.open(fileobj=io.BytesIO(raw))
    text = tar.extractfile('APKINDEX').read().decode()
    pkgs = {}
    provides = {}
    for block in text.split('\n\n'):
        f = {}
        for line in block.splitlines():
            if len(line) > 2 and line[1] == ':':
                f[line[0]] = line[2:]
        if 'P' not in f or 'V' not in f:
            continue
        deps = []
        for d in f.get('D', '').split():
            if d.startswith(('cmd:', '!')):
                continue
            d = d.split('=')[0].split('>')[0].split('<')[0]
            deps.append(d)
        pkgs[f['P']] = {'v': f['V'], 'deps': deps}
        for prov in f.get('p', '').split():
            key = prov.split('=')[0]
            if key.startswith('so:'):
                provides[key] = f['P']
    return pkgs, provides

def resolve(pkgs, provides, wanted):
    need, seen, order = list(wanted), set(), []
    while need:
        name = need.pop()
        if name.startswith('so:') and name in provides:
            name = provides[name]
        if name in seen or name not in pkgs:
            continue
        seen.add(name)
        order.append(name)
        need.extend(pkgs[name]['deps'])
    return order

def install(rootfs: pathlib.Path, order, pkgs):
    for name in order:
        ver = pkgs[name]['v']
        url = f'{MIRROR}/{REPO}/{ARCH}/{name}-{ver}.apk'
        data = fetch(url)
        with tempfile.NamedTemporaryFile(suffix='.apk') as tmp:
            tmp.write(data); tmp.flush()
            with tarfile.open(tmp.name, 'r:gz') as tar:
                for m in tar.getmembers():
                    if m.name.startswith(('.PKGINFO', '.SIGN')) or m.name in ('.', './'):
                        continue
                    dest = rootfs / m.name.lstrip('./')
                    if m.isdir():
                        dest.mkdir(parents=True, exist_ok=True)
                    elif m.issym():
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        if dest.exists() or dest.is_symlink(): dest.unlink()
                        os.symlink(m.linkname, dest)
                    elif m.isfile():
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        with tar.extractfile(m) as src, open(dest, 'wb') as out:
                            out.write(src.read())
                        os.chmod(dest, m.mode)
        print(f'installed {name}-{ver}')

def main():
    rootfs = pathlib.Path(sys.argv[1])
    pkgs, provides = load_index()
    order = resolve(pkgs, provides, sys.argv[2:])
    print('plan:', ', '.join(order))
    install(rootfs, order, pkgs)

if __name__ == '__main__':
    main()
