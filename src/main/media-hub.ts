import type { BrowserWindow as ElectronBrowserWindow } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  LyricLine,
  MediaAudioStream,
  MediaAuthState,
  MediaCardItem,
  MediaDetailResult,
  MediaQrChallenge,
  MediaQrPollResult,
  NavAction
} from "../shared/ipc";

export function parseLrcLyrics(raw: string): LyricLine[] {
  if (!raw || typeof raw !== "string") return [];
  const lines: LyricLine[] = [];
  const timeRe = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;

  for (const row of raw.split(/\r?\n/)) {
    const timestamps: number[] = [];
    let match: RegExpExecArray | null;
    timeRe.lastIndex = 0;
    while ((match = timeRe.exec(row)) !== null) {
      const mins = Number.parseInt(match[1]!, 10);
      const secs = Number.parseInt(match[2]!, 10);
      const fracRaw = match[3] ?? "0";
      const frac = Number.parseInt(fracRaw.padEnd(3, "0").slice(0, 3), 10) / 1000;
      timestamps.push(mins * 60 + secs + frac);
    }
    const text = row.replace(timeRe, "").trim();
    if (!text) continue;
    for (const t of timestamps) {
      lines.push({ timeSec: t, text });
    }
  }
  return lines.sort((a, b) => a.timeSec - b.timeSec);
}

export class MediaHub {
  private adapterProc: ChildProcess | null = null;
  private adapterPort: number | null = null;
  private startingPromise: Promise<string> | null = null;
  private tencentWin: ElectronBrowserWindow | null = null;
  private stopped = false;

  private readonly bunBin = join(homedir(), ".bun", "bin", "bun");
  private readonly adapterScript = join(homedir(), ".local", "share", "hearth-next", "current", "adapter.js");
  private readonly dataDir = join(homedir(), ".local", "share", "hearth", "data");
  private readonly qishuiNativeDir = join(homedir(), ".local", "share", "hearth", "qishui-native");
  private readonly readyFile = `/tmp/ember-media-adapter-${process.pid}.port`;

  stop(): void {
    this.stopped = true;
    this.closeTencentWindow();
    if (this.adapterProc && this.adapterProc.exitCode === null) {
      this.adapterProc.kill("SIGTERM");
    }
    this.adapterProc = null;
    this.adapterPort = null;
    try {
      rmSync(this.readyFile, { force: true });
    } catch {}
  }

  get hasTencentWindow(): boolean {
    return Boolean(this.tencentWin && !this.tencentWin.isDestroyed());
  }

  closeTencentWindow(): void {
    if (this.tencentWin && !this.tencentWin.isDestroyed()) {
      this.tencentWin.close();
    }
    this.tencentWin = null;
  }

  async setTencentPaused(paused: boolean): Promise<void> {
    if (!this.tencentWin || this.tencentWin.isDestroyed()) return;
    try {
      await this.tencentWin.webContents.executeJavaScript(
        `(() => {
          const v = document.querySelector("video");
          if (v) { ${paused ? "v.pause();" : "v.play().catch(()=>{});"} }
        })()`
      );
    } catch {}
  }

  async sendTencentNav(nav: NavAction): Promise<void> {
    if (!this.tencentWin || this.tencentWin.isDestroyed()) return;
    try {
      if (nav === "confirm") {
        await this.tencentWin.webContents.executeJavaScript(
          `(() => { const v = document.querySelector("video"); if (v) { v.paused ? v.play() : v.pause(); } })()`
        );
      } else if (nav === "left" || nav === "right") {
        const delta = nav === "left" ? -10 : 10;
        await this.tencentWin.webContents.executeJavaScript(
          `(() => { const v = document.querySelector("video"); if (v) { v.currentTime = Math.max(0, v.currentTime + (${delta})); } })()`
        );
      } else if (nav === "options") {
        // Toggle theater overlay vs native webpage header so user can scan VIP login QR if desired
        await this.tencentWin.webContents.executeJavaScript(
          `(() => {
            document.documentElement.classList.toggle("ember-tx-cinema");
            const loginBtn = document.querySelector(".mod_quick_user, [data-role='login'], .quick_user_avatar");
            if (!document.documentElement.classList.contains("ember-tx-cinema") && loginBtn) loginBtn.click();
          })()`
        );
      }
    } catch {}
  }

  async launchTencentPlayer(
    cid: string,
    vid: string | undefined,
    title: string,
    onClosed: () => void
  ): Promise<void> {
    this.closeTencentWindow();
    const safeCid = cid.replace(/[^A-Za-z0-9_-]/g, "");
    const safeVid = vid ? vid.replace(/[^A-Za-z0-9_-]/g, "") : "";
    const targetUrl = safeVid
      ? `https://v.qq.com/x/cover/${safeCid}/${safeVid}.html`
      : `https://v.qq.com/x/cover/${safeCid}.html`;

    const { BrowserWindow } = require("electron") as typeof import("electron");
    const win = new BrowserWindow({
      title: `EmberPlayer: ${title}`,
      width: 1920,
      height: 1080,
      fullscreen: true,
      frame: false,
      autoHideMenuBar: true,
      backgroundColor: "#000000",
      webPreferences: {
        partition: "persist:ember-tencent",
        contextIsolation: true,
        nodeIntegration: false
      }
    });
    this.tencentWin = win;

    win.on("closed", () => {
      if (this.tencentWin === win) {
        this.tencentWin = null;
        onClosed();
      }
    });

    win.webContents.setUserAgent(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
    );

    win.webContents.on("page-title-updated", (event) => {
      event.preventDefault();
    });

    win.webContents.on("did-finish-load", () => {
      if (win.isDestroyed()) return;
      void win.webContents
        .insertCSS(`
          html.ember-tx-cinema, html.ember-tx-cinema body {
            overflow: hidden !important;
            background: #000 !important;
          }
          html.ember-tx-cinema #mod_player,
          html.ember-tx-cinema .container-player,
          html.ember-tx-cinema #player-container,
          html.ember-tx-cinema txpdiv.txp_player {
            position: fixed !important;
            inset: 0 !important;
            width: 100vw !important;
            height: 100vh !important;
            z-index: 2147483640 !important;
            background: #000 !important;
          }
          html.ember-tx-cinema .site_head,
          html.ember-tx-cinema .player_header,
          html.ember-tx-cinema .playlist-side,
          html.ember-tx-cinema .txp_ad {
            display: none !important;
          }
        `)
        .catch(() => {});

      void win.webContents
        .executeJavaScript(`
          document.documentElement.classList.add("ember-tx-cinema");
          setTimeout(() => {
            const v = document.querySelector("video");
            if (v) { v.muted = false; v.play().catch(() => {}); }
          }, 800);
        `)
        .catch(() => {});
    });

    await win.loadURL(targetUrl);
  }

  private async ensureAdapterBaseUrl(): Promise<string> {
    if (this.adapterPort !== null && this.adapterProc && this.adapterProc.exitCode === null) {
      return `http://127.0.0.1:${this.adapterPort}`;
    }
    if (this.startingPromise) return this.startingPromise;

    this.startingPromise = (async () => {
      if (!existsSync(this.adapterScript)) {
        throw new Error("未找到本地媒体适配器 (adapter.js)");
      }
      try {
        rmSync(this.readyFile, { force: true });
      } catch {}

      const child = spawn(this.bunBin, [this.adapterScript], {
        env: {
          ...process.env,
          HEARTH_DATA_DIR: this.dataDir,
          HEARTH_QISHUI_NATIVE_DIR: this.qishuiNativeDir,
          HEARTH_ADAPTER_READY: this.readyFile,
          HEARTH_CAST_ENABLED: "0"
        },
        stdio: "ignore"
      });
      this.adapterProc = child;
      child.on("exit", () => {
        if (this.adapterProc === child) {
          this.adapterProc = null;
          this.adapterPort = null;
        }
      });

      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (existsSync(this.readyFile)) {
          const raw = readFileSync(this.readyFile, "utf8").trim();
          const port = Number.parseInt(raw, 10);
          if (Number.isInteger(port) && port > 0) {
            this.adapterPort = port;
            return `http://127.0.0.1:${port}`;
          }
        }
      }
      throw new Error("启动本地影音服务超时");
    })();

    try {
      return await this.startingPromise;
    } finally {
      this.startingPromise = null;
    }
  }

  private proxyImageUrl(base: string, rawUrl?: string): string | undefined {
    if (!rawUrl) return undefined;
    if (rawUrl.startsWith("http://127.0.0.1:") || rawUrl.startsWith("data:") || rawUrl.startsWith("ember-asset:")) {
      return rawUrl;
    }
    return `${base}/api/image?url=${encodeURIComponent(rawUrl)}`;
  }

  private mapCard(base: string, provider: "qishui" | "tencent", raw: any): MediaCardItem {
    return {
      id: String(raw.id ?? ""),
      provider,
      kind: String(raw.kind ?? "item"),
      title: String(raw.title ?? ""),
      subtitle: raw.subtitle ? String(raw.subtitle) : undefined,
      cover: this.proxyImageUrl(base, raw.cover ? String(raw.cover) : undefined),
      badge: raw.badge ? String(raw.badge) : undefined,
      duration: typeof raw.duration === "number" ? raw.duration : undefined,
      description: raw.description ? String(raw.description) : undefined
    };
  }

  async getAuth(provider: "qishui" | "tencent", refresh = false): Promise<MediaAuthState> {
    const base = await this.ensureAdapterBaseUrl();
    const res = await fetch(`${base}/api/auth/${provider}/state${refresh ? "?refresh=1" : ""}`, {
      signal: AbortSignal.timeout(8000)
    });
    const data = (await res.json()) as any;
    return {
      loggedIn: Boolean(data.loggedIn),
      nickname: data.nickname ? String(data.nickname) : undefined,
      avatar: this.proxyImageUrl(base, data.avatar ? String(data.avatar) : undefined),
      membershipLabel: data.membership?.label ? String(data.membership.label) : undefined
    };
  }

  async startQrLogin(provider: "qishui" | "tencent"): Promise<MediaQrChallenge> {
    const base = await this.ensureAdapterBaseUrl();
    const res = await fetch(`${base}/api/auth/${provider}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(12_000)
    });
    const data = (await res.json()) as any;
    if (!res.ok) throw new Error(String(data.error || "获取登录二维码失败"));
    return {
      token: String(data.token ?? ""),
      image: String(data.image ?? data.qrCode ?? ""),
      hint: data.hint ? String(data.hint) : undefined
    };
  }

  async pollQrLogin(provider: "qishui" | "tencent", token: string): Promise<MediaQrPollResult> {
    const base = await this.ensureAdapterBaseUrl();
    const res = await fetch(`${base}/api/auth/${provider}/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(10_000)
    });
    const data = (await res.json()) as any;
    return {
      status: (data.status as MediaQrPollResult["status"]) ?? "pending",
      message: data.message || data.error ? String(data.message || data.error) : undefined
    };
  }

  async logout(provider: "qishui" | "tencent"): Promise<void> {
    const base = await this.ensureAdapterBaseUrl();
    await fetch(`${base}/api/auth/${provider}/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(6000)
    }).catch(() => {});
  }

  async browse(
    provider: "qishui" | "tencent",
    query = "",
    page = 1,
    category = ""
  ): Promise<{ items: MediaCardItem[]; hasMore?: boolean }> {
    const base = await this.ensureAdapterBaseUrl();
    const params = new URLSearchParams({ page: String(page) });
    if (query.trim()) params.set("q", query.trim());
    if (category.trim()) params.set("category", category.trim());
    const res = await fetch(`${base}/api/content/${provider}/browse?${params.toString()}`, {
      signal: AbortSignal.timeout(12_000)
    });
    const data = (await res.json()) as any;
    if (!res.ok) throw new Error(String(data.error || "加载内容列表失败"));
    return {
      items: Array.isArray(data.items) ? data.items.map((x: any) => this.mapCard(base, provider, x)) : [],
      hasMore: Boolean(data.hasMore)
    };
  }

  async folders(provider: "qishui"): Promise<{ items: MediaCardItem[] }> {
    const base = await this.ensureAdapterBaseUrl();
    const res = await fetch(`${base}/api/content/${provider}/folders`, {
      signal: AbortSignal.timeout(10_000)
    });
    const data = (await res.json()) as any;
    return {
      items: Array.isArray(data.items) ? data.items.map((x: any) => this.mapCard(base, provider, x)) : []
    };
  }

  async folderDetail(provider: "qishui", folderId: string, page = 1): Promise<{ items: MediaCardItem[] }> {
    const base = await this.ensureAdapterBaseUrl();
    const res = await fetch(
      `${base}/api/content/${provider}/folder/${encodeURIComponent(folderId)}?page=${page}`,
      { signal: AbortSignal.timeout(10_000) }
    );
    const data = (await res.json()) as any;
    return {
      items: Array.isArray(data.items) ? data.items.map((x: any) => this.mapCard(base, provider, x)) : []
    };
  }

  async detail(provider: "qishui" | "tencent", id: string): Promise<MediaDetailResult> {
    const base = await this.ensureAdapterBaseUrl();
    const res = await fetch(`${base}/api/content/${provider}/detail/${encodeURIComponent(id)}`, {
      signal: AbortSignal.timeout(12_000)
    });
    const data = (await res.json()) as any;
    if (!res.ok) throw new Error(String(data.error || "加载详情失败"));
    return {
      ...this.mapCard(base, provider, data),
      parts: Array.isArray(data.parts)
        ? data.parts.map((p: any) => ({
            id: String(p.id ?? ""),
            title: String(p.title ?? ""),
            duration: typeof p.duration === "number" ? p.duration : undefined,
            badge: p.badge ? String(p.badge) : undefined
          }))
        : undefined
    };
  }

  async playSong(id: string): Promise<MediaAudioStream> {
    const base = await this.ensureAdapterBaseUrl();
    const [playRes, lyricRes] = await Promise.allSettled([
      fetch(`${base}/api/content/qishui/play`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
        signal: AbortSignal.timeout(14_000)
      }).then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(String((j as any).error || "获取音源失败"));
        return j as any;
      }),
      fetch(`${base}/api/content/qishui/lyrics/${encodeURIComponent(id)}`, {
        signal: AbortSignal.timeout(6000)
      }).then((r) => (r.ok ? r.json() : null))
    ]);

    if (playRes.status === "rejected") {
      throw playRes.reason;
    }

    const p = playRes.value;
    const rawLyric = lyricRes.status === "fulfilled" && lyricRes.value ? String((lyricRes.value as any).lyric ?? "") : "";
    const streamUrl = String(p.url ?? "").startsWith("http")
      ? String(p.url)
      : `${base}${String(p.url ?? "")}`;

    return {
      id,
      streamUrl,
      duration: Number(p.duration || p.fullDuration || 0),
      qualityLabel: String(p.qualityLabel || "高品质 AAC"),
      trial: Boolean(p.trial),
      notice: p.notice ? String(p.notice) : undefined,
      lyrics: parseLrcLyrics(rawLyric)
    };
  }
}
