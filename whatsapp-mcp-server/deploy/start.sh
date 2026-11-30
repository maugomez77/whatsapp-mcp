#!/bin/bash
# Install and start the three WhatsApp connector agents, then verify.
set -euo pipefail
cd "$(dirname "$0")"

[[ -f .tunnel.env ]] || { echo "missing .tunnel.env (copy .tunnel.env.example)" >&2; exit 1; }

set -a
# shellcheck disable=SC1091
source .tunnel.env
set +a

: "${TUNNEL_NAME:?TUNNEL_NAME is required}"
: "${TUNNEL_DOMAIN:?TUNNEL_DOMAIN is required}"
: "${TUNNEL_BEARER_TOKEN:?TUNNEL_BEARER_TOKEN is required}"
PROXY_PORT=${TUNNEL_PROXY_PORT:-8777}

command -v cloudflared >/dev/null 2>&1 || { echo "cloudflared not installed" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "node not installed" >&2; exit 1; }
[[ -f "$HOME/.cloudflared/cert.pem" ]] || { echo "cloudflared not logged in" >&2; exit 1; }

# 1. Tunnel (never touches the DeepSeek tunnel or ~/.cloudflared/config.yml).
if ! cloudflared tunnel list --output json 2>/dev/null | jq -e --arg n "$TUNNEL_NAME" '.[] | select(.name == $n)' >/dev/null; then
  echo "creating tunnel $TUNNEL_NAME"
  cloudflared tunnel create "$TUNNEL_NAME"
fi
TUNNEL_ID=$(cloudflared tunnel list --output json 2>/dev/null | jq -r --arg n "$TUNNEL_NAME" '.[] | select(.name == $n) | .id' | head -1)

# DNS route is idempotent enough: an existing record prints an error we ignore.
cloudflared tunnel route dns "$TUNNEL_NAME" "$TUNNEL_DOMAIN" 2>&1 \
  | grep -v -e "already exists" -e "Record already exists" || true

# 2. launchd agents.
LABELS=(com.maugomez.whatsapp-connector-http com.maugomez.whatsapp-connector-proxy com.maugomez.whatsapp-connector-tunnel)
mkdir -p "$HOME/Library/LaunchAgents"
for label in "${LABELS[@]}"; do
  src="$(pwd)/launchd/$label.plist"
  dst="$HOME/Library/LaunchAgents/$label.plist"
  install -m 644 "$src" "$dst"
  if launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then
    launchctl bootout "gui/$(id -u)/$label" || true
    for _ in {1..20}; do
      launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1 || break
      sleep 0.25
    done
  fi
  for attempt in 1 2 3; do
    launchctl bootstrap "gui/$(id -u)" "$dst" && break
    [[ "$attempt" == 3 ]] && { echo "failed to bootstrap $label" >&2; exit 1; }
    sleep 1
  done
  echo "started $label"
done

# 3. Verify locally and publicly.
printf 'waiting for local proxy on 127.0.0.1:%s' "$PROXY_PORT"
for _ in {1..30}; do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PROXY_PORT/mcp" || true)
  [[ "$code" == "401" ]] && break
  printf '.'
  sleep 1
done
[[ "$code" == "401" ]] || { printf '\nlocal proxy did not return 401 (got %s)\n' "$code" >&2; exit 1; }

printf '\nwaiting for https://%s/mcp' "$TUNNEL_DOMAIN"
for _ in {1..40}; do
  code=$(curl -s -o /dev/null -w '%{http_code}' "https://$TUNNEL_DOMAIN/mcp" -H "Authorization: Bearer ${TUNNEL_BEARER_TOKEN}" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}' 2>/dev/null || true)
  if [[ "$code" == "200" ]]; then
    printf '\nconnector URL: https://%s/mcp\n' "$TUNNEL_DOMAIN"
    exit 0
  fi
  printf '.'
  sleep 1
done
printf '\npublic endpoint did not answer 200 (last %s); check ~/Library/Logs/whatsapp-connector-*.log\n' "$code" >&2
exit 1
