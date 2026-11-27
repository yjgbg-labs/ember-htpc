#!/bin/sh
set -eu
mkdir -p "$HOME/.config/ember"
tmp="$HOME/.config/ember/.desktop.env.$$"
cat > "$tmp" <<EOF
DISPLAY=${DISPLAY:-:0}
WAYLAND_DISPLAY=${WAYLAND_DISPLAY:-wayland-1}
SWAYSOCK=${SWAYSOCK:-}
XDG_CURRENT_DESKTOP=sway
XDG_SESSION_TYPE=wayland
EOF
mv -f "$tmp" "$HOME/.config/ember/desktop.env"
systemctl --user import-environment DISPLAY WAYLAND_DISPLAY SWAYSOCK XDG_CURRENT_DESKTOP XDG_SESSION_TYPE || true
