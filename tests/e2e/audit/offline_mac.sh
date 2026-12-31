#!/bin/bash
# The real macOS app on a build machine: does WKWebView open the page from the app's own server,
# and does the app open the server directly when its port is taken? No sign-in.
#   bash offline_mac.sh <dmg> <folder for screenshots> [previous dmg to compare]
set -u
DMG=$1 OUT=$2 ID=org.hanaktech.musicseeker.offline PORT=17640 FAIL=0
mkdir -p "$OUT"
D="$HOME/Library/Application Support/$ID/offline"
say() { echo "$1 $2"; [ "$1" = PASS ] || FAIL=1; }
page() { lsof -nP -iTCP:$PORT -sTCP:ESTABLISHED 2>/dev/null | grep -ci webkit; }
MNT=$(mktemp -d); hdiutil attach -quiet -nobrowse -readonly -mountpoint "$MNT" "$DMG"
APP=$(mktemp -d)/app.app; cp -R "$MNT"/*.app "$APP"; hdiutil detach -quiet "$MNT"
BIN=$(ls "$APP"/Contents/MacOS/* | head -1)
plutil -p "$APP/Contents/Info.plist" | grep -iE "transport|local|microphone"
mkdir -p "$D"; printf 'https://musicseeker.hanaktech.org' > "$D/server"

"$BIN" > "$OUT/1.log" 2>&1 & P=$!
N=0; for _ in $(seq 25); do sleep 1; N=$(page); [ "$N" -gt 0 ] && break; done
sleep 8; screencapture -x "$OUT/1-local.png"
[ "$N" -gt 0 ] && say PASS "WKWebView talks to the app's own server" || say FAIL "WKWebView never reached 127.0.0.1:$PORT"
C=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/)
[ "$C" = 403 ] && say PASS "the local server refuses others" || say FAIL "local server answered $C"
kill $P; wait $P 2>/dev/null; sleep 2

nc -lk 127.0.0.1 $PORT >/dev/null & N=$!; sleep 1
"$BIN" > "$OUT/2.log" 2>&1 & P=$!
sleep 18; screencapture -x "$OUT/2-port-taken.png"
grep -q "no offline mode" "$OUT/2.log" && kill -0 $P && say PASS "port taken: the app runs without offline mode" || say FAIL "port taken"
kill $P $N; cat "$OUT"/*.log
exit $FAIL
