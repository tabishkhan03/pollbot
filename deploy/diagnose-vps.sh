#!/usr/bin/env bash
#
# Read-only diagnostics for a stuck pollbot. Changes nothing, prints no secrets.
#
#   bash deploy/diagnose-vps.sh
#
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
hr() { printf '\n\033[1;34m== %s\033[0m\n' "$1"; }

hr "Memory (the usual culprit)"
free -m
echo "--- swap in use ---"
swapon --show 2>/dev/null || echo "NO SWAP CONFIGURED"

hr "Chromium processes"
COUNT=$(pgrep -c -f "chrome|chromium" 2>/dev/null || echo 0)
echo "chromium-family processes: $COUNT"
echo "(a single healthy browser is roughly 5-12; far more means leaked trees)"
ps -eo pid,ppid,rss,etimes,comm --sort=-rss 2>/dev/null \
  | awk 'NR==1 || /chrome|chromium/' | head -15
echo "--- total RSS held by chromium (MB) ---"
ps -eo rss,comm 2>/dev/null | awk '/chrome|chromium/ {s+=$1} END {printf "%.0f\n", s/1024}'

hr "Node processes for this app"
ps -eo pid,ppid,rss,etimes,args 2>/dev/null | grep -E "node .*index\.js" | grep -v grep || echo "none"

hr "Disk and inodes"
df -h "$APP_DIR" /tmp /dev/shm 2>/dev/null
echo "--- inodes ---"
df -i "$APP_DIR" /tmp 2>/dev/null

hr "Session scratch size (RemoteAuth unpacks here)"
du -sh "$APP_DIR/sessions" 2>/dev/null || echo "no sessions dir"
ls -la "$APP_DIR/sessions" 2>/dev/null | head -10
echo "--- leftover temp session dirs / archives ---"
find "$APP_DIR/sessions" -maxdepth 1 \( -name 'wwebjs_temp_session*' -o -name '*.zip' \) -exec du -sh {} \; 2>/dev/null || true

hr "Versions"
node -v
/usr/bin/google-chrome --version 2>/dev/null || /usr/bin/chromium --version 2>/dev/null || echo "no browser at /usr/bin/google-chrome or /usr/bin/chromium"
node -e "console.log('whatsapp-web.js', require('$APP_DIR/node_modules/whatsapp-web.js/package.json').version)" 2>/dev/null
node -e "console.log('puppeteer-core ', require('$APP_DIR/node_modules/puppeteer-core/package.json').version)" 2>/dev/null
echo "latest published whatsapp-web.js: $(npm view whatsapp-web.js version 2>/dev/null || echo '?')"

hr "Is Chromium responsive right now?"
if command -v curl >/dev/null && pgrep -f "remote-debugging-port" >/dev/null 2>&1; then
  PORT=$(pgrep -af "remote-debugging-port" | grep -o "remote-debugging-port=[0-9]*" | head -1 | cut -d= -f2)
  [ -n "$PORT" ] && timeout 5 curl -s "http://127.0.0.1:$PORT/json/version" || echo "no answer on debug port $PORT (renderer likely wedged)"
else
  echo "no remote-debugging-port process found"
fi

hr "Service state"
systemctl is-active pollbot 2>/dev/null
systemctl show pollbot -p MemoryCurrent,MemoryMax,TasksCurrent,Restart,NRestarts 2>/dev/null

hr "Recent errors (last 200 lines, secrets not printed)"
journalctl -u pollbot -n 200 --no-pager 2>/dev/null \
  | grep -Ei "ProtocolError|Runtime\.evaluate|auth timeout|ENOSPC|READY|AUTHENTICATED|never became ready|Killed|out of memory|oom" \
  | tail -30

hr "Kernel OOM kills"
dmesg 2>/dev/null | grep -i -E "killed process|out of memory" | tail -10 || \
  journalctl -k --no-pager 2>/dev/null | grep -i -E "killed process|out of memory" | tail -10 || \
  echo "(need sudo to read the kernel log)"
