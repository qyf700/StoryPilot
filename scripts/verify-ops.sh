#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
pg_bin=${PG_BINDIR:-$(pg_config --bindir)}
tmp=$(mktemp -d)
trap 'if [[ -s "$tmp/restored/postgresql/postmaster.pid" ]]; then "$pg_bin/pg_ctl" -D "$tmp/restored/postgresql" -m fast -w stop; fi; rm -rf -- "$tmp"' EXIT
export OPS_TMP=$tmp STORYPILOT_BACKUP_DIR="$tmp/destination" PATH="$tmp/bin:$PATH"
mkdir -p "$tmp/bin" "$tmp/workspace/production-media"
cat > "$tmp/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -eu
case "$1 $2" in
'compose ps') case "$3" in --services) printf 'postgres\napp\ntimeline\nproxy\n';; -q) echo "$4";; esac;;
'compose stop') touch "$OPS_TMP/stopped";;
'compose start') test -f "$OPS_TMP/stopped"; rm "$OPS_TMP/stopped";;
'compose exec') STORYPILOT_DATA_DIR="$OPS_TMP/workspace" node scripts/task-monitor.mjs;;
'inspect -f') case "$3" in *Config.Env*) echo "PGDATA=$OPS_TMP/pg";; *Health*) echo healthy;; *) echo image;; esac;;
'run --rm') test -f "$OPS_TMP/stopped"; test ! -e "$OPS_TMP/fail"
  args=("$@"); i=$(($#-2)); out=${args[$i]#/backup/}
  node scripts/backup.mjs backup "$OPS_TMP/workspace" "$STORYPILOT_BACKUP_DIR/$out" "$OPS_TMP/pg";;
*) exit 3;;
esac
MOCK
chmod +x "$tmp/bin/docker"
"$pg_bin/initdb" -D "$tmp/pg" -U postgres -A trust --no-locale > /dev/null
node --input-type=module - "$tmp/workspace/storypilot.sqlite" <<'JS'
import {openDatabase} from './src/db.mjs';
const db=openDatabase(process.argv[2]);db.exec('CREATE TABLE production_tasks(id TEXT,state TEXT,doc TEXT)');db.close();
JS
echo 'fixture audio' > "$tmp/workspace/production-media/fixture"
bash ops/storypilot-ops.sh backup
backup=$(find "$STORYPILOT_BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name 'snapshot-*' | head -1)
node scripts/backup.mjs restore "$backup" "$tmp/restored"
cmp "$tmp/workspace/production-media/fixture" "$tmp/restored/production-media/fixture"
cmp "$tmp/pg/PG_VERSION" "$tmp/restored/postgresql/PG_VERSION"
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
"$pg_bin/pg_ctl" -D "$tmp/restored/postgresql" -l "$tmp/restored.log" -o "-h 127.0.0.1 -p $port -c unix_socket_directories=" -w start || { cat "$tmp/restored.log"; exit 1; }
"$pg_bin/pg_ctl" -D "$tmp/restored/postgresql" -m fast -w stop
bash ops/storypilot-ops.sh monitor
touch "$tmp/fail"
if bash ops/storypilot-ops.sh backup; then exit 1; fi
test ! -e "$tmp/stopped" && test -s "$STORYPILOT_BACKUP_DIR/.operations/alerts"
node --input-type=module - "$tmp/workspace/storypilot.sqlite" <<'JS'
import {DatabaseSync} from 'node:sqlite';
const db=new DatabaseSync(process.argv[2]);db.prepare('INSERT INTO production_tasks VALUES(?,?,?)').run('sample','providerRunning',JSON.stringify({createdAt:'2000-01-01T00:00:00Z'}));db.close();
JS
if bash ops/storypilot-ops.sh monitor; then exit 1; fi
# Drain queued alerts into a private HTTPS receiver and inspect its payload.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext 'subjectAltName=DNS:localhost' \
  -keyout "$tmp/tls.key" -out "$tmp/tls.crt" 2>/dev/null
python3 - "$tmp" <<'PYWEB' &
import http.server, json, ssl, sys
from pathlib import Path
p=Path(sys.argv[1])
class Receiver(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        data=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        (p/"received").write_text(data["text"])
        self.send_response(204);self.end_headers()
    def log_message(self,*args): pass
server=http.server.HTTPServer(("127.0.0.1",0),Receiver)
ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER);ctx.load_cert_chain(p/"tls.crt",p/"tls.key")
server.socket=ctx.wrap_socket(server.socket,server_side=True)
(p/"port").write_text(str(server.server_port));server.timeout=15;server.handle_request()
PYWEB
receiver=$!
for i in $(seq 1 50); do [[ -s "$tmp/port" ]] && break; sleep .1; done
export SSL_CERT_FILE="$tmp/tls.crt" STORYPILOT_OPS_WEBHOOK="https://localhost:$(cat "$tmp/port")/alerts"
export no_proxy=localhost,127.0.0.1 NO_PROXY=localhost,127.0.0.1
if bash ops/storypilot-ops.sh monitor; then exit 1; fi
wait "$receiver"
test -s "$tmp/received"
test ! -s "$STORYPILOT_BACKUP_DIR/.operations/alerts"
echo 'Verified backup recovery, service restart after failure, task monitoring and HTTPS alert delivery.' 
