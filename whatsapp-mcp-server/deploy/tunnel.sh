#!/bin/bash
# Cloudflare Tunnel for the WhatsApp connector. Managed by launchd.
# Uses its own config file so the DeepSeek tunnel is never touched.
set -euo pipefail
cd "$(dirname "$0")"

[[ -f .tunnel.env ]] || { echo "missing .tunnel.env (copy .tunnel.env.example)" >&2; exit 1; }

set -a
# shellcheck disable=SC1091
source .tunnel.env
set +a

: "${TUNNEL_NAME:?TUNNEL_NAME is required}"
: "${TUNNEL_DOMAIN:?TUNNEL_DOMAIN is required}"
PORT=${TUNNEL_PROXY_PORT:-8777}

# Don't leak secrets into cloudflared's env log.
unset TUNNEL_BEARER_TOKEN OAUTH_CLIENT_SECRET OAUTH_SIGNING_SECRET OAUTH_CONSENT_PASSWORD

command -v cloudflared >/dev/null 2>&1 || { echo "cloudflared not installed (brew install cloudflared)" >&2; exit 1; }
[[ -f "$HOME/.cloudflared/cert.pem" ]] || { echo "cloudflared not logged in" >&2; exit 1; }

TUNNEL_ID=$(cloudflared tunnel list --output json 2>/dev/null \
  | jq -r --arg name "$TUNNEL_NAME" '(. // [])[] | select(.name == $name) | .id' | head -1)
if [[ -z "$TUNNEL_ID" ]]; then
  echo "tunnel '$TUNNEL_NAME' not found: run ./start.sh to create it" >&2
  exit 1
fi

umask 077
mkdir -p cloudflared
CONFIG=cloudflared/config.yml
cat > "$CONFIG" <<EOF
tunnel: ${TUNNEL_ID}
credentials-file: ${HOME}/.cloudflared/${TUNNEL_ID}.json
ingress:
  - hostname: ${TUNNEL_DOMAIN}
    service: http://127.0.0.1:${PORT}
  - service: http_status:404
EOF

exec cloudflared --no-autoupdate --loglevel "${TUNNEL_LOGLEVEL:-info}" --config "$CONFIG" tunnel run
