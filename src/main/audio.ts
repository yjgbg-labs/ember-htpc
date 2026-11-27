import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AudioState } from "../shared/ipc";
import { collectProcessTreePids } from "./process-tree";

const execFileAsync = promisify(execFile);

export class AudioBusCtl {
  private cachedState: AudioState = {
    sinkName: "HTPC Audio",
    volumePercent: 65,
    muted: false
  };
  private mutedStreamNodeIds = new Set<number>();

  async refresh(): Promise<AudioState> {
    try {
      const { stdout } = await execFileAsync("wpctl", ["get-volume", "@DEFAULT_AUDIO_SINK@"], { timeout: 2000 });
      // Example output: "Volume: 0.80" or "Volume: 0.80 [MUTED]"
      const match = stdout.match(/Volume:\s*([0-9.]+)/i);
      const vol = match ? Math.round(Number.parseFloat(match[1]!) * 100) : this.cachedState.volumePercent;
      const muted = stdout.includes("[MUTED]");
      this.cachedState = {
        sinkName: "主音频输出",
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
      if (next > 0 && cur.muted) {
        await execFileAsync("wpctl", ["set-mute", "@DEFAULT_AUDIO_SINK@", "0"], { timeout: 2000 });
      }
      await execFileAsync("wpctl", ["set-volume", "@DEFAULT_AUDIO_SINK@", `${(next / 100).toFixed(2)}`], {
        timeout: 2000
      });
    } catch {
      // ignore
    }
    return this.refresh();
  }

  async toggleMute(): Promise<AudioState> {
    try {
      await execFileAsync("wpctl", ["set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"], { timeout: 2000 });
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
