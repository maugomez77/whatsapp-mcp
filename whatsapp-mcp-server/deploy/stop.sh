#!/bin/bash
# Stop and unload the WhatsApp connector agents. The tunnel is left in place.
set -euo pipefail
cd "$(dirname "$0")"

LABELS=(com.maugomez.whatsapp-connector-http com.maugomez.whatsapp-connector-proxy com.maugomez.whatsapp-connector-tunnel)
for label in "${LABELS[@]}"; do
  if launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then
    launchctl bootout "gui/$(id -u)/$label" || true
    echo "stopped $label"
  else
    echo "$label was not running"
  fi
done
