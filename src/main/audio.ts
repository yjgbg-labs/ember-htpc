import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import type { AudioState } from "../shared/ipc";
import { collectProcessTreePids } from "./process-tree";

const execFileAsync = promisify(execFile);

export const HTPC_VIRTUAL_SINK = "qijian.audio";

export class AudioBusCtl {
  private cachedState: AudioState = {
    sinkName: "栖间 HTPC",
    volumePercent: 65,
    muted: false
  };
  private mutedStreamNodeIds = new Set<number>();
  private loopbackProc: ChildProcess | null = null;
  private virtualNodeId: number | null = null;
  private stopped = false;

  /** Ensure dedicated virtual sink `qijian.audio` ("栖间 HTPC") exists so Cemu/Ocarina/Steam audio works without touching host default volume. */
  async ensureVirtualBus(): Promise<void> {
    if (this.stopped) return;
    const existing = await this.findSinkNodeId(HTPC_VIRTUAL_SINK);
    if (existing !== null) {
      this.virtualNodeId = existing;
      return;
    }
    if (this.loopbackProc && this.loopbackProc.exitCode === null) return;

    try {
      const child = spawn(
        "/usr/bin/pw-loopback",
        [
          "--name=ember-htpc-audio",
          "--channels=2",
          "--channel-map=[ FL, FR ]",
          "--latency=20",
          `--capture-props=${JSON.stringify({
            "media.class": "Audio/Sink",
            "node.name": HTPC_VIRTUAL_SINK,
            "node.description": "栖间 HTPC",
            "node.virtual": true,
            "priority.session": -1000,
            "audio.position": ["FL", "FR"]
          })}`,
          `--playback-props=${JSON.stringify({
            "node.name": "qijian.audio.output",
            "node.description": "Ember HTPC → 扬声器",
            "node.passive": true,
            "audio.position": ["FL", "FR"]
          })}`
        ],
        { stdio: "ignore" }
      );
      this.loopbackProc = child;
      child.on("exit", () => {
        if (this.loopbackProc === child) {
          this.loopbackProc = null;
          this.virtualNodeId = null;
        }
        if (!this.stopped) {
          setTimeout(() => void this.ensureVirtualBus(), 2000);
        }
      });

      for (let i = 0; i < 25; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const id = await this.findSinkNodeId(HTPC_VIRTUAL_SINK);
        if (id !== null) {
          this.virtualNodeId = id;
          await execFileAsync("wpctl", ["set-volume", String(id), `${(this.cachedState.volumePercent / 100).toFixed(2)}`], {
            timeout: 1500
          }).catch(() => {});
          break;
        }
      }
    } catch {
      // fall back to @DEFAULT_AUDIO_SINK@ if pw-loopback unavailable
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.loopbackProc && this.loopbackProc.exitCode === null) {
      this.loopbackProc.kill("SIGTERM");
    }
    this.loopbackProc = null;
  }

  private async findSinkNodeId(nodeName: string): Promise<number | null> {
    try {
      const { stdout } = await execFileAsync("pw-dump", [], { timeout: 2000, maxBuffer: 8 * 1024 * 1024 });
      const items = JSON.parse(stdout) as any[];
      const found = items.find(
        (o) => o?.type === "PipeWire:Interface:Node" && o?.info?.props?.["node.name"] === nodeName
      );
      return typeof found?.id === "number" ? found.id : null;
    } catch {
      return null;
    }
  }

  private async resolveTargetSinkArg(): Promise<string> {
    if (this.virtualNodeId !== null) {
      return String(this.virtualNodeId);
    }
    const id = await this.findSinkNodeId(HTPC_VIRTUAL_SINK);
    if (id !== null) {
      this.virtualNodeId = id;
      return String(id);
    }
    return "@DEFAULT_AUDIO_SINK@";
  }

  async refresh(): Promise<AudioState> {
    await this.ensureVirtualBus();
    try {
      const target = await this.resolveTargetSinkArg();
      const { stdout } = await execFileAsync("wpctl", ["get-volume", target], { timeout: 2000 });
      const match = stdout.match(/Volume:\s*([0-9.]+)/i);
      const vol = match ? Math.round(Number.parseFloat(match[1]!) * 100) : this.cachedState.volumePercent;
      const muted = stdout.includes("[MUTED]");
      this.cachedState = {
        sinkName: target === "@DEFAULT_AUDIO_SINK@" ? "主音频输出" : "栖间 HTPC",
        volumePercent: Math.max(0, Math.min(100, vol)),
        muted
      };
    } catch {
      // keep cached
    }
    return this.cachedState;
  }

  get current(): AudioState {
    return this.cachedState;
  }

  async adjustVolume(deltaPercent: number): Promise<AudioState> {
    const cur = await this.refresh();
    const next = Math.max(0, Math.min(100, cur.volumePercent + deltaPercent));
    try {
      const target = await this.resolveTargetSinkArg();
      if (next > 0 && cur.muted) {
        await execFileAsync("wpctl", ["set-mute", target, "0"], { timeout: 2000 });
      }
      await execFileAsync("wpctl", ["set-volume", target, `${(next / 100).toFixed(2)}`], {
        timeout: 2000
      });
    } catch {
      // ignore
    }
    return this.refresh();
  }

  async toggleMute(): Promise<AudioState> {
    try {
      const target = await this.resolveTargetSinkArg();
      await execFileAsync("wpctl", ["set-mute", target, "toggle"], { timeout: 2000 });
    } catch {
      // ignore
    }
    return this.refresh();
  }

  /** Mute only PipeWire stream nodes belonging to the frozen game's process tree (preserves Windows USB audio). */
  async setGameTreeMuted(rootPid: number | undefined, muted: boolean): Promise<void> {
    if (!muted) {
      const ids = [...this.mutedStreamNodeIds];
      this.mutedStreamNodeIds.clear();
      await Promise.allSettled(
        ids.map((id) => execFileAsync("wpctl", ["set-mute", String(id), "0"], { timeout: 1500 }))
      );
      return;
    }

    if (!rootPid) return;
    const pids = new Set(collectProcessTreePids(rootPid));
    if (pids.size === 0) return;

    try {
      const { stdout } = await execFileAsync("pw-dump", [], { timeout: 2500, maxBuffer: 8 * 1024 * 1024 });
      const items = JSON.parse(stdout) as any[];
      const targetIds: number[] = [];
      for (const obj of items) {
        if (obj?.type !== "PipeWire:Interface:Node") continue;
        const props = obj?.info?.props;
        if (!props) continue;
        const mediaClass = String(props["media.class"] ?? "");
        const appPid = Number.parseInt(String(props["application.process.id"] ?? "0"), 10);
        if (mediaClass.startsWith("Stream/Output/Audio") && pids.has(appPid) && typeof obj.id === "number") {
          targetIds.push(obj.id);
        }
      }
      for (const id of targetIds) {
        this.mutedStreamNodeIds.add(id);
        await execFileAsync("wpctl", ["set-mute", String(id), "1"], { timeout: 1500 }).catch(() => {});
      }
    } catch {
      // ignore pw-dump failures
    }
  }
}
