#!/bin/sh
# Chromium in the remote WebPilot container.
#
# The plugin passes the complete Chromium command line (starting with
# /usr/bin/chromium); anything after the image is executed as-is after the
# stale tab-session snapshots are cleared. With no arguments the script keeps
# its standalone defaults (CDP_PORT / CHROME_PROXY) for manual experiments.
set -eu

# Killed-mid-run Chrome restores every old tab on the next launch; WebPilot
# opens its own tabs and never wants those back.
rm -rf /profile/Default/Sessions /profile/Default/Sessions_Encrypted 2>/dev/null || true

if [ "$#" -gt 0 ]; then
  exec "$@"
fi

CDP_PORT="${CDP_PORT:-9222}"
PROXY="${CHROME_PROXY:-http://127.0.0.1:7891}"
CHROME_VERSION="$(/usr/bin/chromium --version 2>/dev/null | awk '{print $2}')"
MAJOR="${CHROME_VERSION%%.*}"
MAJOR="${MAJOR:-156}"

set -- /usr/bin/chromium \
  --headless=new \
  --no-sandbox \
  --disable-dev-shm-usage \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port="$CDP_PORT" \
  --remote-allow-origins='*' \
  --user-data-dir=/profile \
  --no-first-run \
  --no-default-browser-check \
  --disable-features=Translate,OptimizationHints,MediaRouter \
  --password-store=basic \
  --use-mock-keychain \
  --hide-crash-restore-bubble \
  --window-size=1440,900 \
  --window-position=0,0 \
  --user-agent="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${MAJOR}.0.0.0 Safari/537.36" \
  --lang=zh-CN \
  --accept-lang=zh-CN,zh,en \
  --disable-blink-features=AutomationControlled \
  --renderer-process-limit=8 \
  --js-flags=--max-old-space-size=1024 \
  --disk-cache-size=268435456 \
  --enable-unsafe-swiftshader

if [ -n "$PROXY" ]; then
  set -- "$@" "--proxy-server=$PROXY"
fi

exec "$@" about:blank
