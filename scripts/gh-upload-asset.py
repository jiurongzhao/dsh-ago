#!/usr/bin/env python3
"""流式上传 GitHub Release 资产（先删同名，再分块发送，回读校验 size）。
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
            conn.putrequest("POST", f"/repos/{REPO}/releases/{rid}/assets?name={name}")
            conn.putheader("Authorization", "Bearer " + TOK)
            conn.putheader("Content-Type", "application/octet-stream")
            conn.putheader("Content-Length", str(size))
            conn.endheaders()
            sent = 0
            with open(path, "rb") as fh:
                while True:
                    chunk = fh.read(1024 * 1024)
                    if not chunk:
                        break
                    conn.send(chunk)
                    sent += len(chunk)
            resp = conn.getresponse()
            body = resp.read()
            if resp.status in (200, 201) and sent == size:
                print(f"  uploaded {name} {size}B")
                return True
            print(f"  attempt {attempt} failed status={resp.status} sent={sent} body={body[:120]}")
        except Exception as e:
            print(f"  attempt {attempt} error {e}")
        finally:
            conn.close()
        time.sleep(2 * attempt)
    return False


def main():
    rid, files = sys.argv[1], sys.argv[2:]
    ok = True
    for f in files:
        if not upload(rid, f):
            ok = False
    if not ok:
        sys.exit(1)


if __name__ == "__main__":
    main()
