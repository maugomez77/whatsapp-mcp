#!/bin/bash
# OAuth 2.1 proxy for the WhatsApp connector. Managed by launchd.
set -euo pipefail
cd "$(dirname "$0")"

[[ -f .tunnel.env ]] || { echo "missing .tunnel.env (copy .tunnel.env.example)" >&2; exit 1; }

set -a
# shellcheck disable=SC1091
source .tunnel.env
set +a

: "${TUNNEL_DOMAIN:?TUNNEL_DOMAIN is required}"
: "${TUNNEL_BEARER_TOKEN:?TUNNEL_BEARER_TOKEN is required}"
: "${OAUTH_SIGNING_SECRET:?OAUTH_SIGNING_SECRET is required}"

command -v node >/dev/null 2>&1 || { echo "node not installed" >&2; exit 1; }

exec node oauth-proxy.mjs
