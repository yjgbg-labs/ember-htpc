export class TvPowerCtl {
  private lastKnownState: "ON" | "OFF" | "UNKNOWN" = "UNKNOWN";
  private inFlight: Promise<"ON" | "OFF" | "UNKNOWN"> | null = null;

  constructor(
    private readonly baseUrl = process.env.GROOT_BASE_URL || "http://127.0.0.1:18080",
    private readonly target = process.env.EMBER_TV_TARGET || "xiaomitv"
  ) {}

  get state(): "ON" | "OFF" | "UNKNOWN" {
    return this.lastKnownState;
  }

  async queryStatus(): Promise<"ON" | "OFF" | "UNKNOWN"> {
    try {
      const url = `${this.baseUrl}/adb/screen?target=${encodeURIComponent(this.target)}&mode=status`;
      const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return this.lastKnownState;
      const body = (await res.json()) as { currentState?: string };
      if (body.currentState === "ON" || body.currentState === "OFF") {
        this.lastKnownState = body.currentState;
      }
    } catch {
      // keep last known
    }
    return this.lastKnownState;
  }

  async setScreen(mode: "on" | "off", ensureHdmiForeground = false): Promise<"ON" | "OFF" | "UNKNOWN"> {
    if (this.inFlight) {
      await this.inFlight.catch(() => {});
    }
    const task = (async () => {
      try {
        const url = `${this.baseUrl}/adb/screen?target=${encodeURIComponent(this.target)}&mode=${mode}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
        if (res.ok) {
          const body = (await res.json()) as { previousState?: string; currentState?: string; changed?: boolean };
          if (body.currentState === "ON" || body.currentState === "OFF") {
            this.lastKnownState = body.currentState;
          } else {
            this.lastKnownState = mode === "on" ? "ON" : "OFF";
          }

          // If TV was ALREADY ON (e.g. sitting on Xiaomi PatchWall launcher instead of HDMI 1),
          // ensure ExternalSourceActivity (HDMI 1, port 23) is foreground without causing any flash if already active!
          if (mode === "on" && ensureHdmiForeground && body.previousState === "ON") {
            await fetch(`${this.baseUrl}/adb/exec`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                target: this.target,
                command:
                  "dumpsys activity activities | grep -q 'com.xiaomi.mitv.tvplayer.ExternalSourceActivity' || am start -a com.xiaomi.mitv.tvplayer.EXTSRC_PLAY -n com.xiaomi.mitv.tvplayer/com.xiaomi.mitv.tvplayer.ExternalSourceActivity --ei input 23",
                timeout: "4s"
              }),
              signal: AbortSignal.timeout(5000)
            }).catch(() => {});
          }
        }
      } catch (err) {
        console.error(`[ember] TvPowerCtl.setScreen(${mode}) error:`, err);
      }
      return this.lastKnownState;
    })();
    this.inFlight = task;
    try {
      return await task;
    } finally {
      if (this.inFlight === task) this.inFlight = null;
    }
  }

  async adjustTvVolume(steps: number): Promise<void> {
    if (steps === 0) return;
    const key = steps > 0 ? "VOLUME_UP" : "VOLUME_DOWN";
    const count = Math.min(8, Math.abs(Math.round(steps)));
    const keys = Array.from({ length: count }, () => key);
    try {
      await fetch(`${this.baseUrl}/adb/keyevent`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target: this.target, keys }),
        signal: AbortSignal.timeout(5000)
      });
    } catch {
      // ignore
    }
  }
}
