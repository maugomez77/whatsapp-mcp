#!/bin/bash
# Print the state of the WhatsApp connector and of the DeepSeek connector.
set -euo pipefail
cd "$(dirname "$0")"

[[ -f .tunnel.env ]] && { set -a; source .tunnel.env; set +a; }
PROXY_PORT=${TUNNEL_PROXY_PORT:-8777}
DOMAIN=${TUNNEL_DOMAIN:-unknown}

echo "== whatsapp connector agents =="
for label in com.maugomez.whatsapp-connector-http com.maugomez.whatsapp-connector-proxy com.maugomez.whatsapp-connector-tunnel; do
  printf '%-45s ' "$label"
  launchctl print "gui/$(id -u)/$label" 2>/dev/null | awk '/state =/{print $3; exit}' || echo "not loaded"
done

echo "== listeners =="
lsof -nP -iTCP:8776 -iTCP:"$PROXY_PORT" -sTCP:LISTEN 2>/dev/null | tail -n +2 || true

echo "== local proxy =="
curl -s -o /dev/null -w "127.0.0.1:${PROXY_PORT}/mcp -> %{http_code} (401 expected)\n" "http://127.0.0.1:${PROXY_PORT}/mcp" || true

echo "== public endpoint =="
if [[ -n "${TUNNEL_BEARER_TOKEN:-}" ]]; then
  curl -s -o /dev/null -w "https://${DOMAIN}/mcp -> %{http_code} (200 with token expected)\n" \
    "https://${DOMAIN}/mcp" -H "Authorization: Bearer ${TUNNEL_BEARER_TOKEN}" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}' || true
fi

echo "== send gate =="
[[ -f "$HOME/.whatsapp-mcp/send-enabled" ]] && echo "sending ENABLED" || echo "sending disabled (no ~/.whatsapp-mcp/send-enabled)"
if [[ -f "$HOME/.whatsapp-mcp/send-allowlist.txt" ]]; then
  printf 'allowlist: %s entries\n' "$(grep -cv '^#\|^$' "$HOME/.whatsapp-mcp/send-allowlist.txt" || true)"
else
  echo "allowlist: missing (all sends denied)"
fi

echo "== deepseek connector (must be untouched) =="
for label in com.maugomez.deepseek-mcp com.maugomez.deepseek-mcp-proxy com.maugomez.deepseek-mcp-tunnel; do
  printf '%-45s ' "$label"
  launchctl print "gui/$(id -u)/$label" 2>/dev/null | awk '/state =/{print $3; exit}' || echo "not loaded"
done
curl -s -o /dev/null -w "https://deepseek.maugomez77.com/mcp -> %{http_code} (401 expected)\n" https://deepseek.maugomez77.com/mcp || true
