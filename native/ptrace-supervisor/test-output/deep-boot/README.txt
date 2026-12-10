# deep-boot 证据复现

来源：/tmp/ptrace-boot/boot.sh（临时 harness，不进仓库）。手工复现：

  DSH_ROOT=<repo> DSH_HOME=/tmp/x/home DSH_STATE=/tmp/x/state \
  DSHAGO_PROFILE_FILE=/tmp/x/profiles/deep.json MEMBRANE_LOG=/tmp/x/audit.jsonl \
  DSH_UPDATE_CHECK=off \
  <可选: DSHAGO_PTRACE=off | DSHAGO_PTRACE_FASTPATH=0 | DSHAGO_PTRACE_CONNECT_MODE=enforce> \
  /opt/node26/bin/node server/start.js --port 7095 --proxy-port 3095

profiles/deep.json = {"schema":1,"tier":"deep-research","recommendedEffort":"max","updatedAt":"…"}
计时：curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3095/ 直到 200。
stops/seccomp_events 来自 supervisor 的“[ptrace] done … stops=… seccomp_events=…”行
（向 supervisor 直接发 SIGTERM 让它优雅退出并落这一行）。
