#!/usr/bin/env python3
"""流式上传 GitHub Release 资产（先删同名，再 http.client 文件体上传，回读校验 size）。
用法: gh-upload-asset.py <release_id> <file> [<file>...]  需要 GH_TOKEN。
"""
import http.client, json, os, sys, time, urllib.request

TOK = os.environ.get("GH_TOKEN")
REPO = "jiurongzhao/dsh-ago"


def api_get(path):
    req = urllib.request.Request(f"https://api.github.com/repos/{REPO}{path}",
                                 headers={"Authorization": "Bearer " + TOK})
    return json.loads(urllib.request.urlopen(req, timeout=60).read())


def api_delete_asset(asset_id):
    req = urllib.request.Request(f"https://api.github.com/repos/{REPO}/releases/assets/{asset_id}",
                                 headers={"Authorization": "Bearer " + TOK}, method="DELETE")
    try:
        urllib.request.urlopen(req, timeout=60)
    except Exception:
        pass


def upload(rid, path):
    name = os.path.basename(path)
    size = os.path.getsize(path)
    rel = api_get(f"/releases/{rid}")
    for a in rel["assets"]:
        if a["name"] == name:
            print(f"  delete existing {name} ({a['size']}B)")
            api_delete_asset(a["id"])
    for attempt in range(1, 4):
        conn = http.client.HTTPSConnection("uploads.github.com", timeout=1800)
        try:
            headers = {
                "Authorization": "Bearer " + TOK,
                "Content-Type": "application/octet-stream",
                "Content-Length": str(size),
                "User-Agent": "dsh-ago-upload",
            }
            # 读入内存后发送：Python 3.14 的 http.client 对 file 对象 + 显式 Content-Length
            # 会只发出首个块（实测截断成 5.79MB），改 bytes 更稳（222MB 内存可接受）。
            with open(path, "rb") as fh:
                data = fh.read()
            conn.request("POST", f"/repos/{REPO}/releases/{rid}/assets?name={name}", body=data, headers=headers)
            resp = conn.getresponse()
            body = resp.read()
            if resp.status in (200, 201):
                # 不信响应里的 size：回读资产列表校验真实存储大小（本机网络曾出现截断但返回 200）。
                time.sleep(2)
                actual = None
                for a in api_get(f"/releases/{rid}")["assets"]:
                    if a["name"] == name:
                        actual = a
                        break
                if actual and actual.get("size") == size:
                    print(f"  uploaded {name} {size}B（回读校验通过）")
                    return True
                print(f"  uploaded size mismatch actual={None if not actual else actual.get('size')} != {size}")
                if actual:
                    api_delete_asset(actual["id"])
            else:
                print(f"  attempt {attempt} status={resp.status} {body[:160]}")
        except Exception as e:
            print(f"  attempt {attempt} error {type(e).__name__}: {e}")
        finally:
            conn.close()
        time.sleep(2 * attempt)
    return False


def main():
    if not TOK:
        sys.exit("需要 GH_TOKEN")
    rid, files = sys.argv[1], sys.argv[2:]
    ok = True
    for f in files:
        if not upload(rid, f):
            ok = False
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
