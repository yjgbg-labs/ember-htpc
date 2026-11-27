# Ember Console OS Shell

Clean-slate living-room HTPC console shell built with **Electron + TypeScript + React 19 + Tailwind CSS v4 + Sway + Gamescope + native Linux `evdev`**.

## Core Capabilities

- **Instant TV Wake on Controller Pickup**: Monitors `/dev/input` via `inotify` + raw `evdev` packets (e.g. 8BitDo Ultimate Wireless `2dc8:3106` lifted from dock), wakes Xiaomi TV via Groot ADB (`mode=on`, zero CEC race), and fires an `FF_RUMBLE` tactile pulse (`ember-rumble`).
- **One-Chord Sleep & Freeze**: Holding **Guide (`BTN_MODE`)** or **`Select + Start`** for `>= 850ms` fires a double rumble pulse, mutes only the game's PipeWire stream nodes, freezes the game process tree (`SIGSTOP`), switches Sway to `workspace home`, and turns off the Xiaomi TV panel (`mode=off`) while keeping HDMI active for instant wake.
- **High-Priority QuickMenu Overlay**: Short-pressing **Guide** or **`Select + Start`** during gameplay freezes the game (`SIGSTOP`), captures an optional preview frame, switches Sway to `workspace home` (`< 16ms`), and opens the frosted-glass right-hand QuickMenu (`继续游戏`, `关屏并冻结挂起`, `主机音量 / 电视音量`, `暂离回主机桌面`, and 3-stage guaranteed `退出游戏`: `SIGCONT -> Sway kill -> SIGTERM -> SIGKILL`).
- **Unified Steam + Custom Binary Games via `ember-gamescope`**:
  - Auto-discovers installed Steam games from `libraryfolders.vdf` / `appmanifest_*.acf`, resolves local cached artwork via `ember-asset://local`, and injects per-game `ember-gamescope` launch options over Steam CEF `:8080` (`SetAppLaunchOptions` + `RunGame`, with `-applaunch` fallback).
  - Supports custom binaries / emulators in `~/.config/ember/state.json` (with per-game internal resolution, FSR / integer / linear scaling, sharpness, FPS cap, and MangoApp HUD).

## Tasks (`mise`)

```bash
~/.local/bin/mise run test    # TypeScript + Bun unit tests
~/.local/bin/mise run build   # Compile ember-rumble (C), bundle Electron main/preload + React renderer
~/.local/bin/mise run deploy  # Install binaries & ember-shell.service and activate on Sway workspace home
```

## Rollback to Legacy Kiosk

```bash
systemctl --user disable --now ember-shell.service
systemctl --user enable --now groot-htpc-kiosk.service
```
