#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
: "${STORYPILOT_BACKUP_DIR:?set absolute backup directory outside production volumes}"
case "$STORYPILOT_BACKUP_DIR" in /*) ;; *) exit 2 ;; esac
mkdir -p "$STORYPILOT_BACKUP_DIR"
state="$STORYPILOT_BACKUP_DIR/.operations"
mkdir -p "$state"
exec 9>"$state/lock"
if [[ ${1:-monitor} == backup ]]; then flock -w 120 9 || exit 1; else flock -n 9 || exit 0; fi
dc=(docker compose)
if [[ -n "${STORYPILOT_COMPOSE_FILES:-}" ]]; then
  IFS=: read -ra configs <<< "$STORYPILOT_COMPOSE_FILES"
  for cfg in "${configs[@]}"; do dc+=(-f "$cfg"); done
fi
notify() {
  local message=$1
  logger -t storypilot -- "$message" || true
  printf '%s\n' "$message" >> "$state/alerts"
}
deliver() {
  [[ -s "$state/alerts" && -n "${STORYPILOT_OPS_WEBHOOK:-}" ]] || return 0
  python3 - "$state/alerts" <<'PY'
import json, os, sys, urllib.request
from urllib.parse import urlsplit
url=os.environ["STORYPILOT_OPS_WEBHOOK"]
if urlsplit(url).scheme!="https": raise SystemExit("webhook requires HTTPS")
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args): return None
opener=urllib.request.build_opener(NoRedirect())
with open(sys.argv[1]) as f: payload=f.read(20000)
request=urllib.request.Request(url,data=json.dumps({"text":payload}).encode(),headers={"Content-Type":"application/json"})
with opener.open(request,timeout=10) as response:
    if not 200 <= response.status < 300: raise SystemExit(1)
PY
  local result=$?
  if [[ $result == 0 ]]; then
    python3 - "$state/alerts" <<'PY'
from pathlib import Path
import sys
p=Path(sys.argv[1]); tmp=p.with_suffix(".next");tmp.write_text(p.read_text()[20000:]);tmp.replace(p)
PY
  fi
  return "$result"
}
resume() {
  [[ -s "$state/resume" ]] || return 0
  mapfile -t services < "$state/resume"
  "${dc[@]}" start "${services[@]}" || return 1
  rm "$state/resume"
}
finish() {
  local status=$?
  trap - EXIT INT TERM
  if ! resume; then notify "StoryPilot 恢复运行失败，请检查 Compose 服务";status=1; fi
  if ((status)); then notify "StoryPilot ${1} 失败，详见 systemd journal"; fi
  deliver || { logger -t storypilot '告警发送失败，下一轮重试';status=1; }
  exit "$status"
}
mode=${1:-monitor}
trap 'finish "$mode"' EXIT
trap 'exit 1' INT TERM
resume
if [[ "$mode" == backup ]]; then
  running=$("${dc[@]}" ps --services --status running)
  for service in app timeline postgres; do
    grep -Fxq "$service" <<< "$running" || { echo "$service 未运行"; exit 1; }
  done
  app=$("${dc[@]}" ps -q app); pg=$("${dc[@]}" ps -q postgres)
  app_image=$(docker inspect -f '{{.Image}}' "$app")
  pg_path=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$pg" | sed -n 's/^PGDATA=//p')
  [[ "$pg_path" == /* ]] || exit 1
  printf '%s\n' "$running" > "$state/resume.tmp"
  mv "$state/resume.tmp" "$state/resume"
  mapfile -t services <<< "$running"
  "${dc[@]}" stop "${services[@]}"
  snapshot="snapshot-$(date -u +%Y%m%dT%H%M%SZ)"
  docker run --rm --network none --user 0:0 --volumes-from "$app:ro" --volumes-from "$pg:ro" \
    -v "$STORYPILOT_BACKUP_DIR:/backup" "$app_image" node scripts/backup.mjs backup \
    /var/lib/storypilot "/backup/$snapshot" "$pg_path"
  resume
  date +%s > "$state/last-backup"
elif [[ "$mode" == monitor ]]; then
  app=$("${dc[@]}" ps -q app)
  [[ -n "$app" && "$(docker inspect -f '{{.State.Health.Status}}' "$app")" == healthy ]] || { echo '工作台未就绪'; exit 1; }
  "${dc[@]}" exec -T app node scripts/task-monitor.mjs
  last=0; if [[ -s "$state/last-backup" ]]; then read -r last < "$state/last-backup"; fi
  (( $(date +%s) - last < ${STORYPILOT_BACKUP_MAX_AGE_SEC:-108000} )) || { echo '完整备份已过期';exit 1; }
else
  echo '用法：storypilot-ops.sh backup|monitor';exit 2
fi
