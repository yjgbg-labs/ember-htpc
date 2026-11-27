#!/bin/sh
set -eu
if [ -f "$HOME/.config/ember/desktop.env" ]; then
  set -a
  . "$HOME/.config/ember/desktop.env"
  set +a
elif [ -f "$HOME/.config/htpc-next/desktop.env" ]; then
  set -a
  . "$HOME/.config/htpc-next/desktop.env"
  set +a
fi

export ELECTRON_OZONE_PLATFORM_HINT=wayland
exec "$EMBER_APP_ROOT/node_modules/electron/dist/electron" \
  --no-sandbox \
  --ozone-platform=wayland \
  --class=ember-shell \
  --enable-features=UseOzonePlatform,WaylandWindowDecorations \
  --autoplay-policy=no-user-gesture-required \
  --disable-background-timer-throttling \
  --disable-renderer-backgrounding \
  "$EMBER_APP_ROOT"
