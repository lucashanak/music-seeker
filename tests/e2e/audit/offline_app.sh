#!/bin/bash
# The real Linux app (Tauri + WebKitGTK) under Xvfb: signs in on the server's page, moves to the
# local server by itself, starts again without the server. Runs inside the ms-tauri container:
#   docker run --rm --network host -v "$PWD:/w" -v <shots>:/shots ms-tauri bash /w/tests/e2e/audit/offline_app.sh <server url>
set -u
UP=$1 SERVER=http://127.0.0.1:18299 APP=/w/desktop/local-server/target/tauri/debug/music-seeker
export HOME=/tmp/home DISPLAY=:77 XDG_RUNTIME_DIR=/tmp/run LIBGL_ALWAYS_SOFTWARE=1 WEBKIT_DISABLE_COMPOSITING_MODE=1
mkdir -p "$HOME/.config/org.hanaktech.musicseeker" "$XDG_RUNTIME_DIR"
echo "$SERVER" > "$HOME/.config/org.hanaktech.musicseeker/server_url"
node -e 'const n=require("net"),u=new URL(process.argv[1]);n.createServer(c=>{const s=n.connect(u.port,u.hostname);c.pipe(s);s.pipe(c);for(const x of[c,s])x.on("error",()=>{c.destroy();s.destroy()})}).listen(18299,"127.0.0.1")' "$UP" & RELAY=$!
Xvfb :77 -screen 0 1200x800x24 >/dev/null 2>&1 & sleep 2
D="$HOME/.local/share/org.hanaktech.musicseeker/offline"
shot() { import -window root "/shots/app-$1.png"; }
run() { dbus-run-session -- "$APP" >> /shots/app.log 2>&1 & sleep "$1"; }
run 14; shot 1-direct
W=$(xdotool search --name MusicSeeker | tail -1)
xdotool windowfocus "$W"; sleep 1
xdotool type --delay 40 'claude_test'; xdotool key Tab; xdotool type --delay 40 'TestPass2026!'; xdotool key Return
sleep 16; shot 2-local
echo "handed over: $(cat "$D/server" 2>/dev/null)"; ls "$D"
echo "ports: $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:17620/)"   # 403: there, and only for the app
pkill music-seeker; sleep 2
kill $RELAY; echo "server gone: $(curl -s -m 3 -o /dev/null -w '%{http_code}' "$SERVER/api/version")"
run 16; shot 3-restart
pkill music-seeker; exit 0
