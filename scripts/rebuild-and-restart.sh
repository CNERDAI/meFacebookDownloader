#!/usr/bin/env bash
# Build the app (tsc + Vite + build-version.json), then restart the Facebook proxy / server.
#
# Usage:
#   ./scripts/rebuild-and-restart.sh          # build + restart LaunchAgent, or start:prod if no agent
#   ./scripts/rebuild-and-restart.sh dev      # build + restart agent, or dev:full (Vite + proxy) if no agent
#
# npm: npm run rebuild:restart
#       npm run rebuild:restart:dev
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

MODE="${1:-prod}"
LABEL="com.mefacebookdownloader.dev"
UID_NUM="$(id -u)"
PLIST="${HOME}/Library/LaunchAgents/${LABEL}.plist"

if [[ "${MODE}" != "prod" && "${MODE}" != "dev" ]]; then
  echo "Usage: $0 [prod|dev]" >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "Error: npm not found. Add Node to PATH." >&2
  exit 1
fi

echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  meFacebookDownloader — build"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
npm run build

echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  meFacebookDownloader — restart"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

if [[ -f "${PLIST}" ]] && launchctl print "gui/${UID_NUM}/${LABEL}" &>/dev/null; then
  echo "Restarting LaunchAgent ${LABEL}…"
  launchctl kickstart -k "gui/${UID_NUM}/${LABEL}"
  sleep 3
  bash "${ROOT}/scripts/dev-status.sh"
  exit 0
fi

if [[ -f "${PLIST}" ]]; then
  echo "LaunchAgent plist exists but is not loaded. Load with: npm run install:service (or bootstrap)" >&2
fi

echo "Stopping listeners on ports 3010 and 3011…"
for port in 3010 3011; do
  while read -r pid; do
    [[ -z "${pid}" ]] && continue
    echo "  Killing PID ${pid} on :${port}"
    kill -9 "${pid}" 2>/dev/null || true
  done < <(lsof -ti "tcp:${port}" -sTCP:LISTEN 2>/dev/null || true)
done
sleep 1

if [[ "${MODE}" == "dev" ]]; then
  echo ""
  echo "Starting dev stack (Vite :3010 + proxy :3011). Ctrl+C to stop."
  echo ""
  exec npm run dev:full
else
  echo ""
  echo "Starting production server on http://127.0.0.1:3010 (Ctrl+C to stop)."
  echo ""
  exec npm run start:prod
fi
