#!/usr/bin/env bash
# GitHub 发布（#99/#100：原子化 + 残片守卫）。**需要 GH_TOKEN 环境变量**（不入库）。
# 用法：GH_TOKEN=... bash scripts/publish-github.sh <version> <apk> [runtime.tar.zst] [INSTALL.txt] [SHA256SUMS.txt]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="jiurongzhao/dsh-ago"
VER="${1:?version 例 v0.3.31}"
APK="${2:?apk 路径}"
shift 2
EXTRA=("$@")
DRY_RUN="${DRY_RUN:-0}"
PRERELEASE="${PRERELEASE:-0}"
if [ "$DRY_RUN" = "1" ]; then
  echo "[dry-run] 校验：APK=$(stat -c%s "$APK")B version=$VER prerelease=$PRERELEASE"
  echo "[dry-run] 未上传任何内容"
  exit 0
fi
: "${GH_TOKEN:?需要 GH_TOKEN（GitHub PAT，勿提交）}"
command -v python3 >/dev/null || { echo "需要 python3"; exit 1; }
[ -f "$APK" ] || { echo "APK 不存在：$APK"; exit 1; }
APK_SIZE=$(stat -c%s "$APK")
MIN=50000000
[ "$APK_SIZE" -ge "$MIN" ] || { echo "APK 太小（$APK_SIZE B），疑似残片，拒绝发布"; exit 1; }
SHA=$(sha256sum "$APK" | awk '{print $1}')

api() { python3 - "$@" <<'PY'
import json,os,sys,urllib.request
tok=os.environ["GH_TOKEN"]; repo="jiurongzhao/dsh-ago"; base=f"https://api.github.com/repos/{repo}"
def req(path, method="GET", data=None):
    r=urllib.request.Request(base+path, method=method,
        headers={"Authorization":"Bearer "+tok,"Accept":"application/vnd.github+json"})
    if data is not None:
        r.data=json.dumps(data).encode(); r.add_header("Content-Type","application/json")
    return urllib.request.urlopen(r)
cmd=sys.argv[1]
if cmd=="ensure-release":
    tag=sys.argv[2]
    try:
        rel=json.loads(req(f"/releases/tags/{tag}").read())
    except Exception:
        rel=json.loads(req("/releases","POST",{"tag_name":tag,"name":"DSH AGO "+tag,"draft":False,"prerelease":os.environ.get("PRERELEASE","0")=="1"}).read())
    print(rel["id"])
elif cmd=="assets":
    rel=json.loads(req(f"/releases/{sys.argv[2]}").read())
    print(json.dumps([{"name":a["name"],"size":a["size"],"id":a["id"]} for a in rel["assets"]]))
elif cmd=="delete-asset":
    req(f"/releases/assets/{sys.argv[2]}","DELETE"); print("deleted")
elif cmd=="delete-other-releases":
    keep=sys.argv[2]
    for r in json.loads(req("/releases?per_page=100").read()):
        if r["tag_name"]!=keep:
            try: req(f"/releases/{r['id']}","DELETE")
            except Exception: pass
    print("old releases cleaned")
PY
}

RID=$(python3 - "$VER" <<'PY'
import json,os,urllib.request
tok=os.environ["GH_TOKEN"]; base="https://api.github.com/repos/jiurongzhao/dsh-ago"
def rq(path,method="GET",data=None):
    r=urllib.request.Request(base+path,method=method,headers={"Authorization":"Bearer "+tok,"Accept":"application/vnd.github+json"})
    if data is not None: r.data=json.dumps(data).encode(); r.add_header("Content-Type","application/json")
    return urllib.request.urlopen(r)
tag=os.sys.argv[1]
try: rel=json.loads(rq(f"/releases/tags/{tag}").read())
except Exception: rel=json.loads(rq("/releases","POST",{"tag_name":tag,"name":"DSH AGO "+tag,"draft":False,"prerelease":os.environ.get("PRERELEASE","0")=="1"}).read())
print(rel["id"])
PY
)
echo "release id=$RID"

# 清旧 Release（只保留当前）
api delete-other-releases "$VER"

# 同名资产由 gh-upload-asset.py 在每次上传前删除（含残片）
: <<'SKIP'
import json,os,sys,urllib.request
tok=os.environ["GH_TOKEN"]; base=f"https://api.github.com/repos/jiurongzhao/dsh-ago"
rid=sys.argv[1]; want=int(sys.argv[2])
rel=json.loads(urllib.request.urlopen(urllib.request.Request(f"{base}/releases/{rid}",headers={"Authorization":"Bearer "+tok})).read())
for a in rel["assets"]:
    if a["name"]=="com.dshago.apk" and a["size"]!=want:
        urllib.request.urlopen(urllib.request.Request(f"{base}/releases/assets/{a['id']}",method="DELETE",headers={"Authorization":"Bearer "+tok}))
        print("deleted stale apk", a["size"])
SKIP

# 上传（流式，先删同名，回读校验）
python3 "$ROOT/scripts/gh-upload-asset.py" "$RID" "$APK" || exit 1
for f in "${EXTRA[@]:-}"; do
  [ -z "${f:-}" ] || python3 "$ROOT/scripts/gh-upload-asset.py" "$RID" "$f" || exit 1
done

# 校验资产大小
echo "== 校验 =="
python3 - "$RID" "$APK_SIZE" <<'PY'
import json,os,sys,urllib.request
tok=os.environ["GH_TOKEN"]; base="https://api.github.com/repos/jiurongzhao/dsh-ago"
rid=sys.argv[1]; want=int(sys.argv[2])
rel=json.loads(urllib.request.urlopen(urllib.request.Request(f"{base}/releases/{rid}",headers={"Authorization":"Bearer "+tok})).read())
apk=[a for a in rel["assets"] if a["name"]=="com.dshago.apk"]
assert apk, "APK 未上传"
assert apk[0]["size"]==want, f"大小不符 {apk[0]['size']} != {want}"
print("OK apk size", apk[0]["size"], "sha256", sys.argv[3] if len(sys.argv)>3 else "")
PY
echo "发布完成"
