import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, read, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { NavAction } from "../shared/ipc";

// Linux input-event-codes.h constants
export const EV_SYN = 0x00;
export const EV_KEY = 0x01;
export const EV_ABS = 0x03;

export const ABS_X = 0x00;
export const ABS_Y = 0x01;
export const ABS_HAT0X = 0x10; // 16
export const ABS_HAT0Y = 0x11; // 17

export const BTN_SOUTH = 0x130; // 304 (A)
export const BTN_EAST = 0x131; // 305 (B)
export const BTN_WEST = 0x133; // 307 (X)
export const BTN_NORTH = 0x134; // 308 (Y)
export const BTN_TL = 0x136; // 310 (LB)
export const BTN_TR = 0x137; // 311 (RB)
export const BTN_SELECT = 0x13a; // 314 (Select / Back)
export const BTN_START = 0x13b; // 315 (Start)
export const BTN_MODE = 0x13c; // 316 (Guide / 西瓜键)

export const BTN_DPAD_UP = 0x220; // 544
export const BTN_DPAD_DOWN = 0x221; // 545
export const BTN_DPAD_LEFT = 0x222; // 546
export const BTN_DPAD_RIGHT = 0x223; // 547

export type GamepadSignal =
  | { kind: "wake"; reason: "hotplug" | "activity" }
  | { kind: "toggle-quick-menu" }
  | { kind: "sleep-and-pause"; reason: "chord" | "dock" }
  | { kind: "nav"; action: NavAction };

export interface EvdevMachineCallbacks {
  onSignal: (sig: GamepadSignal) => void;
  isUiActive: () => boolean;
}

export class EvdevStateMachine {
  private readonly longPressMs = 850;
  private readonly idleWakeGapMs = 15_000;
  private readonly stickDeadzone = 14_000;
  private readonly wakeDeadzone = 10_000;

  private sleepCooldownUntilMs = 0;
  private lastActivityMs = 0;

  private modeDownAt: number | null = null;
  private modeLongFired = false;
  private modeTimer: ReturnType<typeof setTimeout> | null = null;

  private selectDown = false;
  private startDown = false;
  private chordActive = false;
  private chordLongFired = false;
  private chordTimer: ReturnType<typeof setTimeout> | null = null;

  private heldDir: "up" | "down" | "left" | "right" | null = null;
  private repeatTimer: ReturnType<typeof setTimeout> | null = null;
  private hatX = 0;
  private hatY = 0;
  private stickDirX: -1 | 0 | 1 = 0;
  private stickDirY: -1 | 0 | 1 = 0;

  constructor(private readonly cb: EvdevMachineCallbacks) {}

  markJustSlept(nowMs = Date.now(), cooldownMs = 2500): void {
    this.sleepCooldownUntilMs = nowMs + cooldownMs;
  }

  /** Physical controller pickup / USB hotplug ALWAYS wakes immediately (never suppressed by button-release cooldown). */
  notifyHotplugAdd(nowMs = Date.now()): void {
    this.lastActivityMs = nowMs;
    this.cb.onSignal({ kind: "wake", reason: "hotplug" });
  }

  /** Controller placed back onto charging dock (e.g. 8BitDo 2dc8:3106 -> 2dc8:3109 IDLE). */
  notifyDocked(nowMs = Date.now()): void {
    this.markJustSlept(nowMs, 2500);
    this.cb.onSignal({ kind: "sleep-and-pause", reason: "dock" });
  }

  dispose(): void {
    if (this.modeTimer) clearTimeout(this.modeTimer);
    if (this.chordTimer) clearTimeout(this.chordTimer);
    if (this.repeatTimer) clearTimeout(this.repeatTimer);
    this.modeTimer = null;
    this.chordTimer = null;
    this.repeatTimer = null;
  }

  /** Parse one 24-byte Linux `struct input_event` (64-bit little-endian). */
  feedBuffer(buf: Buffer, bytesRead: number, nowMs = Date.now()): void {
    for (let off = 0; off + 24 <= bytesRead; off += 24) {
      const type = buf.readUInt16LE(off + 16);
      const code = buf.readUInt16LE(off + 18);
      const value = buf.readInt32LE(off + 20);
      if (type !== EV_SYN) {
        this.processEvent(type, code, value, nowMs);
      }
    }
  }

  processEvent(type: number, code: number, value: number, nowMs = Date.now()): void {
    // 1. Wake-on-activity detection (ignoring tiny hall-effect stick noise)
    const isMeaningfulKey = type === EV_KEY && value === 1;
    const isMeaningfulAxis =
      type === EV_ABS &&
      (((code === ABS_X || code === ABS_Y) && Math.abs(value) > this.wakeDeadzone) ||
        ((code === ABS_HAT0X || code === ABS_HAT0Y) && value !== 0));

    if ((isMeaningfulKey || isMeaningfulAxis) && nowMs >= this.sleepCooldownUntilMs) {
      if (this.lastActivityMs === 0 || nowMs - this.lastActivityMs >= this.idleWakeGapMs) {
        this.cb.onSignal({ kind: "wake", reason: "activity" });
      }
      this.lastActivityMs = nowMs;
    }

    // 2. Global Guide button (BTN_MODE) short press vs long hold (850ms)
    if (type === EV_KEY && code === BTN_MODE) {
      if (value === 1 && this.modeDownAt === null) {
        this.modeDownAt = nowMs;
        this.modeLongFired = false;
        if (this.modeTimer) clearTimeout(this.modeTimer);
        this.modeTimer = setTimeout(() => {
          if (this.modeDownAt !== null && !this.modeLongFired) {
            this.modeLongFired = true;
            this.cb.onSignal({ kind: "sleep-and-pause", reason: "chord" });
          }
        }, this.longPressMs);
      } else if (value === 0 && this.modeDownAt !== null) {
        const elapsed = nowMs - this.modeDownAt;
        const alreadyLong = this.modeLongFired;
        this.modeDownAt = null;
        this.modeLongFired = false;
        if (this.modeTimer) {
          clearTimeout(this.modeTimer);
          this.modeTimer = null;
        }
        if (!alreadyLong) {
          if (elapsed >= this.longPressMs) {
            this.cb.onSignal({ kind: "sleep-and-pause", reason: "chord" });
          } else {
            this.cb.onSignal({ kind: "toggle-quick-menu" });
          }
        }
      }
      return;
    }

    // 3. Universal fallback chord: Select + Start (short = Quick Menu, hold 850ms = Sleep & Pause)
    if (type === EV_KEY && (code === BTN_SELECT || code === BTN_START)) {
      if (code === BTN_SELECT) this.selectDown = value !== 0;
      if (code === BTN_START) this.startDown = value !== 0;

      if (this.selectDown && this.startDown && !this.chordActive) {
        this.chordActive = true;
        this.chordLongFired = false;
        if (this.chordTimer) clearTimeout(this.chordTimer);
        this.chordTimer = setTimeout(() => {
          if (this.chordActive && !this.chordLongFired) {
            this.chordLongFired = true;
            this.cb.onSignal({ kind: "sleep-and-pause", reason: "chord" });
          }
        }, this.longPressMs);
        return;
      }

      if (this.chordActive && (!this.selectDown || !this.startDown)) {
        const wasLong = this.chordLongFired;
        this.chordActive = false;
        this.chordLongFired = false;
        if (this.chordTimer) {
          clearTimeout(this.chordTimer);
          this.chordTimer = null;
        }
        if (!wasLong) {
          this.cb.onSignal({ kind: "toggle-quick-menu" });
        }
        return;
      }
    }

    // 4. UI Navigation (only emitted when Ember UI / QuickMenu is active in workspace home)
    if (!this.cb.isUiActive()) {
      this.setHeldDir(null);
      return;
    }

    if (type === EV_KEY && value === 1 && !this.chordActive) {
      switch (code) {
        case BTN_SOUTH:
          this.cb.onSignal({ kind: "nav", action: "confirm" });
          break;
        case BTN_EAST:
          this.cb.onSignal({ kind: "nav", action: "cancel" });
          break;
        case BTN_NORTH:
        case BTN_WEST:
          this.cb.onSignal({ kind: "nav", action: "options" });
          break;
        case BTN_TL:
          this.cb.onSignal({ kind: "nav", action: "bumper-l" });
          break;
        case BTN_TR:
          this.cb.onSignal({ kind: "nav", action: "bumper-r" });
          break;
        case BTN_DPAD_UP:
          this.setHeldDir("up");
          break;
        case BTN_DPAD_DOWN:
          this.setHeldDir("down");
          break;
        case BTN_DPAD_LEFT:
          this.setHeldDir("left");
          break;
        case BTN_DPAD_RIGHT:
          this.setHeldDir("right");
          break;
      }
    } else if (type === EV_KEY && value === 0) {
      if (
        (code === BTN_DPAD_UP && this.heldDir === "up") ||
        (code === BTN_DPAD_DOWN && this.heldDir === "down") ||
        (code === BTN_DPAD_LEFT && this.heldDir === "left") ||
        (code === BTN_DPAD_RIGHT && this.heldDir === "right")
      ) {
        this.setHeldDir(null);
      }
    } else if (type === EV_ABS) {
      if (code === ABS_HAT0X) {
        this.hatX = value;
        this.recomputeAxisDir();
      } else if (code === ABS_HAT0Y) {
        this.hatY = value;
        this.recomputeAxisDir();
      } else if (code === ABS_X) {
        this.stickDirX = value < -this.stickDeadzone ? -1 : value > this.stickDeadzone ? 1 : 0;
        this.recomputeAxisDir();
      } else if (code === ABS_Y) {
        this.stickDirY = value < -this.stickDeadzone ? -1 : value > this.stickDeadzone ? 1 : 0;
        this.recomputeAxisDir();
      }
    }
  }

  private recomputeAxisDir(): void {
    const dx = this.hatX !== 0 ? this.hatX : this.stickDirX;
    const dy = this.hatY !== 0 ? this.hatY : this.stickDirY;
    if (dy < 0) this.setHeldDir("up");
    else if (dy > 0) this.setHeldDir("down");
    else if (dx < 0) this.setHeldDir("left");
    else if (dx > 0) this.setHeldDir("right");
    else this.setHeldDir(null);
  }

  private setHeldDir(dir: "up" | "down" | "left" | "right" | null): void {
    if (this.heldDir === dir) return;
    this.heldDir = dir;
    if (this.repeatTimer) {
      clearTimeout(this.repeatTimer);
      this.repeatTimer = null;
    }
    if (!dir) return;

    this.cb.onSignal({ kind: "nav", action: dir });
    const scheduleRepeat = (delayMs: number) => {
      this.repeatTimer = setTimeout(() => {
        if (this.heldDir === dir && this.cb.isUiActive()) {
          this.cb.onSignal({ kind: "nav", action: dir });
          scheduleRepeat(115);
        }
      }, delayMs);
    };
    scheduleRepeat(360);
  }
}

interface OpenGamepadDevice {
  eventName: string;
  devPath: string;
  name: string;
  fd: number;
  closed: boolean;
}

function inspectJoystickEventNode(eventName: string): { devPath: string; name: string } | null {
  if (!/^event\d+$/.test(eventName)) return null;
  const sysBase = `/sys/class/input/${eventName}/device`;
  const devPath = `/dev/input/${eventName}`;
  if (!existsSync(devPath) || !existsSync(sysBase)) return null;

  try {
    // Check uevent or capabilities/key + abs to confirm it is a gamepad/joystick (exclude keyboards/audio jacks)
    const name = existsSync(`${sysBase}/name`) ? readFileSync(`${sysBase}/name`, "utf8").trim() : eventName;
    const lower = name.toLowerCase();
    if (
      lower.includes("idle") ||
      lower.includes("hd-audio") ||
      lower.includes("power button") ||
      lower.includes("video bus") ||
      lower.includes("keyboard")
    ) {
      return null;
    }
    // Check if an associated js* node exists under /sys/class/input/<event>/device/
    const siblings = readdirSync(sysBase);
    const hasJs = siblings.some((s) => /^js\d+$/.test(s));
    const isKnownPad =
      hasJs ||
      lower.includes("8bitdo") ||
      lower.includes("controller") ||
      lower.includes("gamepad") ||
      lower.includes("xbox") ||
      lower.includes("wireless");
    if (!isKnownPad) return null;
    return { devPath, name };
  } catch {
    return null;
  }
}

/**
 * Detect whether an 8BitDo wireless charging dock receiver has transitioned to its docked IDLE state
 * (`idVendor=2dc8`, `idProduct=3109` or `product="IDLE"` under `/sys/bus/usb/devices`).
 */
export function isDockedChargerIdlePresent(sysUsbBase = "/sys/bus/usb/devices"): boolean {
  if (!existsSync(sysUsbBase)) return false;
  try {
    for (const entry of readdirSync(sysUsbBase)) {
      const dir = join(sysUsbBase, entry);
      const vendorPath = join(dir, "idVendor");
      const productPath = join(dir, "idProduct");
      if (!existsSync(vendorPath) || !existsSync(productPath)) continue;
      const vendor = readFileSync(vendorPath, "utf8").trim().toLowerCase();
      const product = readFileSync(productPath, "utf8").trim().toLowerCase();
      if (vendor === "2dc8" && product === "3109") {
        return true;
      }
      if (vendor === "2dc8") {
        const prodNamePath = join(dir, "product");
        if (existsSync(prodNamePath)) {
          const prodName = readFileSync(prodNamePath, "utf8").trim().toUpperCase();
          if (prodName === "IDLE") return true;
        }
      }
    }
  } catch {
    // ignore transient sysfs removal races
  }
  return false;
}

export class GamepadEngine {
  readonly machine: EvdevStateMachine;
  private readonly openDevices = new Map<string, OpenGamepadDevice>();
  private watcher: FSWatcher | null = null;
  private scanTimers = new Set<ReturnType<typeof setTimeout>>();
  private dockTimers = new Set<ReturnType<typeof setTimeout>>();
  private started = false;
  private initialScanComplete = false;
  private dockFiredForCurrentDisconnect = false;

  constructor(
    callbacks: EvdevMachineCallbacks,
    private readonly onDevicesChanged: (connected: boolean, primaryName?: string) => void,
    private readonly rumbleBinaryPath: string
  ) {
    this.machine = new EvdevStateMachine(callbacks);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.scanDevices();
    this.initialScanComplete = true;

    if (existsSync("/dev/input")) {
      try {
        this.watcher = watch("/dev/input", (_eventType, filename) => {
          if (!filename || (!filename.startsWith("event") && !filename.startsWith("js"))) return;
          this.scheduleHotplugRescans();
        });
      } catch {
        // ignore if /dev/input not watchable in test environment
      }
    }
  }

  stop(): void {
    this.started = false;
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    this.clearTimers(this.scanTimers);
    this.clearTimers(this.dockTimers);
    for (const dev of this.openDevices.values()) {
      dev.closed = true;
      try {
        closeSync(dev.fd);
      } catch {
        // ignore
      }
    }
    this.openDevices.clear();
    this.machine.dispose();
  }

  private clearTimers(set: Set<ReturnType<typeof setTimeout>>): void {
    for (const t of set) clearTimeout(t);
    set.clear();
  }

  /**
   * Schedule staggered rescans across 120ms..1400ms so udev permission settling (`0660 root:plugdev`)
   * and xpad RF initialization (`magic message: -32`) never drop a hotplug wake signal!
   */
  private scheduleHotplugRescans(): void {
    this.clearTimers(this.scanTimers);
    for (const delayMs of [120, 350, 700, 1200]) {
      const timer = setTimeout(() => {
        this.scanTimers.delete(timer);
        this.scanDevices();
      }, delayMs);
      this.scanTimers.add(timer);
    }
  }

  /**
   * When all active gamepads disconnect, probe sysfs USB devices over the next ~1.5s to see if the
   * controller was placed onto its charging dock (`2dc8:3109 Product: IDLE`).
   */
  private scheduleDockIdleProbes(): void {
    this.clearTimers(this.dockTimers);
    this.dockFiredForCurrentDisconnect = false;
    for (const delayMs of [450, 850, 1400]) {
      const timer = setTimeout(() => {
        this.dockTimers.delete(timer);
        if (!this.started || this.dockFiredForCurrentDisconnect || this.openDevices.size > 0) return;
        if (isDockedChargerIdlePresent()) {
          this.dockFiredForCurrentDisconnect = true;
          this.clearTimers(this.dockTimers);
          console.log("[ember] controller placed on charging dock (2dc8:3109 IDLE) -> sleep-and-pause");
          this.machine.notifyDocked();
        }
      }, delayMs);
      this.dockTimers.add(timer);
    }
  }

  get status(): { connected: boolean; name?: string } {
    const first = this.openDevices.values().next().value as OpenGamepadDevice | undefined;
    return first ? { connected: true, name: first.name } : { connected: false };
  }

  /** Trigger tactile rumble pulse(s) on the active controller if supported. */
  rumble(kind: "wake" | "sleep" | "tap", delayMs = 0): void {
    const invoke = () => {
      const first = this.openDevices.values().next().value as OpenGamepadDevice | undefined;
      if (!first || !existsSync(this.rumbleBinaryPath)) return;

      const params: Record<typeof kind, [number, number, number, number, number]> = {
        wake: [20000, 34000, 75, 1, 0],
        sleep: [28000, 40000, 75, 2, 65],
        tap: [10000, 18000, 35, 1, 0]
      };
      const [strong, weak, dur, pulses, gap] = params[kind];
      try {
        const child = spawn(
          this.rumbleBinaryPath,
          [first.devPath, String(strong), String(weak), String(dur), String(pulses), String(gap)],
          { stdio: "ignore", detached: true }
        );
        child.unref();
      } catch {
        // ignore rumble errors
      }
    };

    if (delayMs > 0) {
      setTimeout(invoke, delayMs);
    } else {
      invoke();
    }
  }

  private handleAllControllersDisconnected(lastName: string): void {
    console.log(`[ember] controller disconnected: ${lastName}`);
    const st = this.status;
    this.onDevicesChanged(st.connected, st.name);
    if (this.initialScanComplete) {
      this.scheduleDockIdleProbes();
    }
  }

  private scanDevices(): void {
    if (!this.started || !existsSync("/dev/input")) return;
    let entries: string[] = [];
    try {
      entries = readdirSync("/dev/input").filter((e) => /^event\d+$/.test(e));
    } catch {
      return;
    }

    const currentSet = new Set(entries);
    let removedLastName: string | null = null;

    for (const [evName, dev] of this.openDevices.entries()) {
      if (!currentSet.has(evName)) {
        dev.closed = true;
        try {
          closeSync(dev.fd);
        } catch {
          // ignore
        }
        this.openDevices.delete(evName);
        removedLastName = dev.name;
      }
    }

    let newlyAdded: OpenGamepadDevice | null = null;
    for (const evName of entries) {
      if (this.openDevices.has(evName)) continue;
      const meta = inspectJoystickEventNode(evName);
      if (!meta) continue;

      try {
        const fd = openSync(meta.devPath, "r");
        const dev: OpenGamepadDevice = {
          eventName: evName,
          devPath: meta.devPath,
          name: meta.name,
          fd,
          closed: false
        };
        this.openDevices.set(evName, dev);
        this.pumpDevice(dev);
        newlyAdded = dev;
      } catch {
        // udev permissions still settling; staggered scanTimers will retry automatically
      }
    }

    if (newlyAdded) {
      this.clearTimers(this.dockTimers);
      this.dockFiredForCurrentDisconnect = false;
      const st = this.status;
      this.onDevicesChanged(st.connected, st.name);
      if (this.initialScanComplete) {
        console.log(`[ember] controller hotplug connected: ${newlyAdded.name} (${newlyAdded.devPath}) -> wake`);
        this.machine.notifyHotplugAdd();
      } else {
        console.log(`[ember] controller attached at startup: ${newlyAdded.name} (${newlyAdded.devPath})`);
      }
    } else if (removedLastName !== null && this.openDevices.size === 0) {
      this.handleAllControllersDisconnected(removedLastName);
    } else if (removedLastName !== null) {
      const st = this.status;
      this.onDevicesChanged(st.connected, st.name);
    }
  }

  private pumpDevice(dev: OpenGamepadDevice): void {
    const buf = Buffer.alloc(24 * 16);
    const readNext = () => {
      if (dev.closed || !this.started) return;
      read(dev.fd, buf, 0, buf.length, null, (err, bytesRead) => {
        if (dev.closed || !this.started) return;
        if (err || bytesRead <= 0) {
          dev.closed = true;
          try {
            closeSync(dev.fd);
          } catch {
            // ignore
          }
          const wasPresent = this.openDevices.delete(dev.eventName);
          if (wasPresent && this.openDevices.size === 0) {
            this.handleAllControllersDisconnected(dev.name);
          } else if (wasPresent) {
            const st = this.status;
            this.onDevicesChanged(st.connected, st.name);
          }
          return;
        }
        this.machine.feedBuffer(buf, bytesRead, Date.now());
        readNext();
      });
    };
    readNext();
  }
}

export function resolveDefaultRumbleBinary(appRoot: string): string {
  const candidates = [
    join(appRoot, "dist", "bin", "ember-rumble"),
    join(process.env.HOME ?? "", ".local", "bin", "ember-rumble")
  ];
  return candidates.find((c) => existsSync(c)) ?? candidates[0]!;
}
