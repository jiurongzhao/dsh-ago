#!/usr/bin/env python3
"""把重复内容的文件替换成硬链接（按 size+mode 分组 + sha256 确认），不改内容、不改权限。
用法: python3 scripts/dedupe-hardlinks.py <dir> [--dry-run]
输出: 去重组数/文件数/节省字节。
"""
import hashlib, os, sys, collections

def main():
    if len(sys.argv) < 2:
        print("usage: dedupe-hardlinks.py <dir> [--dry-run]"); return 2
    root = sys.argv[1]
    dry = "--dry-run" in sys.argv
    groups = collections.defaultdict(list)
    for dp, dn, fn in os.walk(root, followlinks=False):
        dn[:] = [d for d in dn if not os.path.islink(os.path.join(dp, d))]
        for f in fn:
            p = os.path.join(dp, f)
            try:
                st = os.lstat(p)
            except OSError:
                continue
            if not os.path.isfile(p) or os.path.islink(p) or st.st_nlink > 1:
                continue
            groups[(st.st_size, st.st_mode)].append(p)
    saved = files = links = 0
    for (size, mode), paths in groups.items():
        if len(paths) < 2 or size < 4096:
            continue
        by_hash = collections.defaultdict(list)
        for p in paths:
            try:
                with open(p, "rb") as fh:
                    h = hashlib.sha256(fh.read()).hexdigest()
            except OSError:
                continue
            by_hash[h].append(p)
        for h, ps in by_hash.items():
            if len(ps) < 2:
                continue
            keep = ps[0]
            for dup in ps[1:]:
                if not dry:
                    # 先建硬链接再原子替换：原先「unlink 后 link」在 link 失败时（跨挂载点、
                    # 权限、配额）会直接丢文件且无回滚。
                    tmp = f"{dup}.dedupe-{os.getpid()}"
                    try:
                        if os.path.lexists(tmp):
                            os.unlink(tmp)
                        os.link(keep, tmp)
                        os.replace(tmp, dup)
                    except OSError:
                        try:
                            if os.path.lexists(tmp):
                                os.unlink(tmp)
                        except OSError:
                            pass
                        continue
                links += 1
                files += 1
                saved += size
    print(f"dedupe: groups={sum(1 for v in groups.values() if len(v)>1)} files_linked={files} saved_MB={saved/1048576:.1f} dry={dry}")
    return 0

if __name__ == "__main__":
    sys.exit(main())
