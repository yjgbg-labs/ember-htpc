import { createConnection, type Socket } from "node:net";
import { existsSync, readFileSync } from "node:fs";

const MAGIC = Buffer.from("i3-ipc", "utf8");

export const SWAY_RUN_COMMAND = 0;
export const SWAY_GET_WORKSPACES = 1;
export const SWAY_SUBSCRIBE = 2;
export const SWAY_GET_TREE = 4;

export interface SwayWindowNode {
  conId: number;
  name: string;
  appId?: string;
  windowClass?: string;
  workspace: string;
  focused: boolean;
  fullscreen: boolean;
  pid?: number;
  emberGameId?: string;
  steamAppId?: string;
}

export function encodeIpcPacket(type: number, payload = ""): Buffer {
  const body = Buffer.from(payload, "utf8");
  const header = Buffer.alloc(14);
  MAGIC.copy(header, 0);
  header.writeUInt32LE(body.length, 6);
  header.writeUInt32LE(type, 10);
  return Buffer.concat([header, body]);
}

export class IpcFrameDecoder {
  private buf: Buffer = Buffer.alloc(0);

  feed(chunk: Buffer, onPacket: (type: number, json: any) => void): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 14) {
      if (this.buf.subarray(0, 6).toString("utf8") !== "i3-ipc") {
        // Reset on corrupted stream
        this.buf = Buffer.alloc(0);
        return;
      }
      const len = this.buf.readUInt32LE(6);
      const type = this.buf.readUInt32LE(10);
      if (this.buf.length < 14 + len) return;
      const raw = this.buf.subarray(14, 14 + len).toString("utf8");
      this.buf = this.buf.subarray(14 + len);
      try {
        onPacket(type, JSON.parse(raw));
      } catch {
        // ignore malformed json packet
      }
    }
  }
}

export function readProcGameEnv(pid: number): { emberGameId?: string; steamAppId?: string } {
  try {
    const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
    let emberGameId: string | undefined;
    let steamAppId: string | undefined;
    for (const entry of raw.split("\0")) {
      if (entry.startsWith("EMBER_GAME_ID=")) {
        emberGameId = entry.slice("EMBER_GAME_ID=".length).trim() || undefined;
      } else if (entry.startsWith("SteamAppId=")) {
        steamAppId = entry.slice("SteamAppId=".length).trim() || undefined;
      }
    }
    return { emberGameId, steamAppId };
  } catch {
    return {};
  }
}

export function extractWindowsFromTree(tree: any): SwayWindowNode[] {
  const out: SwayWindowNode[] = [];
  const walk = (node: any, currentWorkspace: string) => {
    if (!node || typeof node !== "object") return;
    const ws = node.type === "workspace" && typeof node.name === "string" ? node.name : currentWorkspace;
    const appId = typeof node.app_id === "string" ? node.app_id : undefined;
    const winClass = typeof node.window_properties?.class === "string" ? node.window_properties.class : undefined;
    const hasNoChildNodes = !Array.isArray(node.nodes) || node.nodes.length === 0;
    const isLeafWindow = Boolean(
      appId ||
      node.window != null ||
      node.shell === "xdg_shell" ||
      (typeof node.pid === "number" && node.pid > 0 && hasNoChildNodes)
    );

    if (isLeafWindow && typeof node.id === "number") {
      const pid = typeof node.pid === "number" && node.pid > 0 ? node.pid : undefined;
      const envMeta = pid ? readProcGameEnv(pid) : {};
      const classAppMatch = winClass?.match(/^steam_app_(\d+)$/);
      const appIdMatch = appId?.match(/^steam_app_(\d+)$/);
      out.push({
        conId: node.id,
        name: typeof node.name === "string" ? node.name : "",
        appId,
        windowClass: winClass,
        workspace: ws,
        focused: Boolean(node.focused),
        fullscreen: Number(node.fullscreen_mode ?? 0) !== 0,
        pid,
        emberGameId: envMeta.emberGameId,
        steamAppId: envMeta.steamAppId ?? classAppMatch?.[1] ?? appIdMatch?.[1]
      });
    }

    const children = [...(Array.isArray(node.nodes) ? node.nodes : []), ...(Array.isArray(node.floating_nodes) ? node.floating_nodes : [])];
    for (const child of children) walk(child, ws);
  };
  walk(tree, "");
  return out;
}

export class SwayClient {
  private eventSocket: Socket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(private readonly getSocketPath: () => string | undefined) {}

  get available(): boolean {
    const p = this.getSocketPath();
    return Boolean(p && existsSync(p));
  }

  async request<T = any>(type: number, payload = ""): Promise<T> {
    const sockPath = this.getSocketPath();
    if (!sockPath || !existsSync(sockPath)) {
      throw new Error("SWAYSOCK is not available");
    }

    return new Promise<T>((resolve, reject) => {
      const decoder = new IpcFrameDecoder();
      let settled = false;

      const sock = createConnection(sockPath, () => {
        sock.write(encodeIpcPacket(type, payload));
      });

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          sock.destroy();
          reject(new Error("Sway IPC request timed out"));
        }
      }, 4000);

      sock.on("data", (chunk: Buffer) => {
        decoder.feed(chunk, (_respType, json) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            sock.destroy();
            resolve(json as T);
          }
        });
      });
      sock.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          sock.destroy();
          reject(err);
        }
      });
    });
  }

  async command(cmd: string): Promise<void> {
    if (!this.available) return;
    await this.request(SWAY_RUN_COMMAND, cmd);
  }

  async activateWorkspace(workspace: "home" | "game" | "cast" | "__background"): Promise<void> {
    await this.command(`workspace ${workspace}`);
    if (workspace === "home") {
      await this.command('[app_id="^ember-shell$"] fullscreen enable, focus').catch(() => {});
      await this.command('[class="^ember-shell$"] fullscreen enable, focus').catch(() => {});
    } else if (workspace === "cast") {
      await this.command('[app_id="^ember-cast$"] fullscreen enable, focus').catch(() => {});
    }
  }

  async getActiveWorkspace(): Promise<string> {
    if (!this.available) return "home";
    try {
      const workspaces = await this.request<any[]>(SWAY_GET_WORKSPACES);
      const focused = workspaces.find((w) => w.focused);
      return focused?.name ?? "home";
    } catch {
      return "home";
    }
  }

  async getWindows(): Promise<SwayWindowNode[]> {
    if (!this.available) return [];
    const tree = await this.request<any>(SWAY_GET_TREE);
    return extractWindowsFromTree(tree);
  }

  async closeWindow(conId: number): Promise<void> {
    await this.command(`[con_id=${conId}] kill`);
  }

  async moveWindowToGameFullscreen(conId: number): Promise<void> {
    await this.command(`[con_id=${conId}] move container to workspace game, fullscreen enable, focus`).catch(() => {});
  }

  subscribeEvents(onChange: (eventCode: number, payload: any) => void): void {
    this.stopped = false;
    const connectLoop = () => {
      if (this.stopped) return;
      const sockPath = this.getSocketPath();
      if (!sockPath || !existsSync(sockPath)) {
        this.reconnectTimer = setTimeout(connectLoop, 2000);
        return;
      }

      const decoder = new IpcFrameDecoder();
      const sock = createConnection(sockPath, () => {
        sock.write(encodeIpcPacket(SWAY_SUBSCRIBE, JSON.stringify(["window", "workspace"])));
      });
      this.eventSocket = sock;
      sock.on("data", (chunk: Buffer) => {
        decoder.feed(chunk, (pktType, payload) => {
          // Event notifications have bit 31 set (0x80000000 | event_code)
          if ((pktType & 0x80000000) !== 0) {
            onChange(pktType & 0x7fffffff, payload);
          }
        });
      });
      const scheduleReconnect = () => {
        if (this.stopped) return;
        this.eventSocket = null;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(connectLoop, 1500);
      };
      sock.on("close", scheduleReconnect);
      sock.on("error", () => sock.destroy());
    };

    connectLoop();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.eventSocket) {
      this.eventSocket.destroy();
      this.eventSocket = null;
    }
  }
}
