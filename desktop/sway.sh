#!/bin/sh
set -eu
unset DISPLAY WAYLAND_DISPLAY
export WLR_BACKENDS=drm,libinput LIBSEAT_BACKEND=seatd
export WLR_DRM_DEVICES="$(readlink -f "$EMBER_DRM_DEVICE")"
exec /usr/bin/sway --config "$EMBER_DESKTOP_DIR/sway.conf"
