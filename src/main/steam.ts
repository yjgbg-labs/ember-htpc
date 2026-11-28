import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { GamescopeProfile, SteamDownloadInfo } from "../shared/ipc";

export type VdfValue = string | VdfObject;
export interface VdfObject {
  [key: string]: VdfValue;
}

/** Parse Valve's KeyValues (VDF/ACF) text format into a nested object. */
export function parseVdf(text: string): VdfObject {
  const tokens: string[] = [];
  let i = 0;
  const n = text.length;

  while (i < n) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "{" || ch === "}") {
      tokens.push(ch);
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      let s = "";
      while (i < n && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < n) {
          const next = text[i + 1]!;
          if (next === '"' || next === "\\") s += next;
          else if (next === "n") s += "\n";
          else if (next === "t") s += "\t";
          else s += next;
          i += 2;
        } else {
          s += text[i]!;
          i++;
        }
      }
      i++;
      tokens.push(s);
      continue;
    }
    let bare = "";
    while (i < n && !/[\s"{}]/.test(text[i]!)) {
      bare += text[i]!;
      i++;
    }
    if (bare) tokens.push(bare);
  }

  let pos = 0;
  function parseBlock(): VdfObject {
    const obj: VdfObject = {};
    while (pos < tokens.length) {
      const key = tokens[pos]!;
      if (key === "}") {
        pos++;
        break;
      }
      pos++;
      if (pos >= tokens.length) break;
      const valTok = tokens[pos]!;
      if (valTok === "{") {
        pos++;
        const child = parseBlock();
        const existing = obj[key];
        if (existing && typeof existing === "object") {
          Object.assign(existing, child);
        } else {
          obj[key] = child;
        }
      } else if (valTok !== "}") {
        obj[key] = valTok;
        pos++;
      }
    }
    return obj;
  }

  return parseBlock();
}

const NON_GAME_PATTERNS = [
  /^Proton\b/i,
  /^Steam Linux Runtime\b/i,
  /^Steamworks Common Redistributables$/i,
  /^SteamVR$/i,
  /\bSoundtrack\b/i,
  /\bDedicated Server\b/i
];

const NON_GAME_APPIDS = new Set(["228980", "1070560", "1391110", "1628350", "4183110"]);

export function isSteamRuntimeTool(appId: string, name: string): boolean {
  if (NON_GAME_APPIDS.has(appId)) return true;
  return NON_GAME_PATTERNS.some((re) => re.test(name.trim()));
}

export interface DiscoveredSteamGame {
  appId: string;
  title: string;
  installDir?: string;
  installed: boolean;
  lastPlayedAt: number;
  sizeBytes?: number;
  coverUrl: string;
  heroUrl: string;
  download?: SteamDownloadInfo;
}

export function resolveSteamRoot(customRoot?: string): string | null {
  const candidates = [
    customRoot,
    join(homedir(), ".steam", "debian-installation"),
    join(homedir(), ".steam", "steam"),
    join(homedir(), ".local", "share", "Steam")
  ].filter((x): x is string => Boolean(x));

  for (const dir of candidates) {
    if (existsSync(join(dir, "steamapps"))) return dir;
  }
  return null;
}

export function resolveSteamArtwork(steamRoot: string | null, appId: string): { coverUrl: string; heroUrl: string } {
  let cover: string | undefined;
  let hero: string | undefined;

  if (steamRoot) {
    const cacheDir = join(steamRoot, "appcache", "librarycache", appId);
    if (existsSync(cacheDir)) {
      const toAssetUrl = (absPath: string) => `ember-asset://local?path=${encodeURIComponent(absPath)}`;

      // Prefer 16:9 widescreen header/capsule first for 16:10 TV cards, then 600x900 fallback
      for (const candidate of ["library_header.jpg", "header.jpg", "library_600x900.jpg"]) {
        const p = join(cacheDir, candidate);
        if (existsSync(p)) {
          cover = toAssetUrl(p);
          break;
        }
      }
      for (const candidate of ["library_hero.jpg", "library_header.jpg", "header.jpg"]) {
        const p = join(cacheDir, candidate);
        if (existsSync(p)) {
          hero = toAssetUrl(p);
          break;
        }
      }

      if (!cover || !hero) {
        try {
          for (const entry of readdirSync(cacheDir)) {
            const sub = join(cacheDir, entry);
            if (!statSync(sub).isDirectory()) continue;
            if (!cover) {
              for (const c of ["library_header.jpg", "header.jpg", "library_capsule.jpg", "library_600x900.jpg"]) {
                if (existsSync(join(sub, c))) {
                  cover = toAssetUrl(join(sub, c));
                  break;
                }
              }
            }
            if (!hero) {
              for (const h of ["library_hero.jpg", "library_header.jpg", "header.jpg"]) {
                if (existsSync(join(sub, h))) {
                  hero = toAssetUrl(join(sub, h));
                  break;
                }
              }
            }
          }
        } catch {
          // ignore unreadable cache subdir
        }
      }
    }
  }

  return {
    coverUrl:
      cover ??
      `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`,
    heroUrl:
      hero ??
      `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/library_hero.jpg`
  };
}

export function scanInstalledSteamGames(customRoot?: string): DiscoveredSteamGame[] {
  const steamRoot = resolveSteamRoot(customRoot);
  if (!steamRoot) return [];

  const libraryPaths = new Set<string>([steamRoot]);
  const libVdfPath = join(steamRoot, "steamapps", "libraryfolders.vdf");
  if (existsSync(libVdfPath)) {
    try {
      const parsed = parseVdf(readFileSync(libVdfPath, "utf8"));
      const rootObj = (parsed.libraryfolders ?? parsed.LibraryFolders) as VdfObject | undefined;
      if (rootObj && typeof rootObj === "object") {
        for (const val of Object.values(rootObj)) {
          if (val && typeof val === "object" && typeof val.path === "string") {
            libraryPaths.add(val.path);
          } else if (typeof val === "string" && val.startsWith("/")) {
            libraryPaths.add(val);
          }
        }
      }
    } catch {
      // fallback to default steamRoot
    }
  }

  const seen = new Map<string, DiscoveredSteamGame>();

  for (const libPath of libraryPaths) {
    const appsDir = join(libPath, "steamapps");
    if (!existsSync(appsDir)) continue;
    let files: string[] = [];
    try {
      files = readdirSync(appsDir).filter((f) => f.startsWith("appmanifest_") && f.endsWith(".acf"));
    } catch {
      continue;
    }

    for (const file of files) {
      try {
        const parsed = parseVdf(readFileSync(join(appsDir, file), "utf8"));
        const state = (parsed.AppState ?? parsed.appstate) as VdfObject | undefined;
        if (!state || typeof state !== "object") continue;
        const appId = String(state.appid ?? "").trim();
        const name = String(state.name ?? "").trim();
        if (!appId || !name || isSteamRuntimeTool(appId, name)) continue;

        const stateFlags = Number.parseInt(String(state.StateFlags ?? "4"), 10) || 4;
        const isFullyInstalled = (stateFlags & 4) !== 0;
        const lastPlayedAt = Number.parseInt(String(state.LastPlayed ?? "0"), 10) || 0;
        const sizeBytes = Number.parseInt(String(state.SizeOnDisk ?? "0"), 10) || 0;
        const installDir = String(state.installdir ?? name);
        const art = resolveSteamArtwork(steamRoot, appId);

        seen.set(appId, {
          appId,
          title: name,
          installDir,
          installed: isFullyInstalled,
          lastPlayedAt,
          sizeBytes,
          coverUrl: art.coverUrl,
          heroUrl: art.heroUrl
        });
      } catch {
        // ignore malformed manifest
      }
    }
  }

  return [...seen.values()].sort((a, b) => b.lastPlayedAt - a.lastPlayedAt || a.title.localeCompare(b.title));
}

async function evalSteamCef<T>(expression: string, timeoutMs = 4500, cefBaseUrl = "http://127.0.0.1:8080"): Promise<T | null> {
  try {
    const res = await fetch(`${cefBaseUrl}/json`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const targets = (await res.json()) as Array<{ title?: string; webSocketDebuggerUrl?: string }>;
    const shared = targets.find((t) => t.title === "SharedJSContext" && t.webSocketDebuggerUrl) ?? targets[0];
    if (!shared?.webSocketDebuggerUrl) return null;

    return await new Promise<T | null>((resolve) => {
      const ws = new WebSocket(shared.webSocketDebuggerUrl!);
      let settled = false;
      const finish = (val: T | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.close();
        } catch {}
        resolve(val);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);

      ws.addEventListener("open", () => {
        ws.send(
          JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: { expression, awaitPromise: true, returnByValue: true }
          })
        );
      });
      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id === 1) {
            if (msg.result?.exceptionDetails) {
              finish(null);
            } else {
              finish((msg.result?.result?.value as T) ?? null);
            }
          }
        } catch {
          finish(null);
        }
      });
      ws.addEventListener("error", () => finish(null));
    });
  } catch {
    return null;
  }
}

export interface CefOwnedAppEntry {
  appId: string;
  title: string;
  installed: boolean;
  lastPlayedAt: number;
  sizeBytes?: number;
  download?: SteamDownloadInfo;
}

/** Query the live background Steam client for ALL owned games (installed & uninstalled) + active download progress. */
export async function querySteamOwnedLibraryViaCef(): Promise<CefOwnedAppEntry[] | null> {
  const expr = `(() => {
    const loggedIn = !!window.App?.BHasCurrentUser?.();
    if (!loggedIn) return null;
    const rawApps =
      window.collectionStore?.allGamesCollection?.allApps ||
      window.collectionStore?.userCollections?.flatMap(c => c.allApps || []) ||
      [];
    const overview = window.downloadsStore?.LocalDownloadOverview || {};
    const out = [];
    const seen = new Set();
    for (const a of rawApps) {
      if (!a || a.app_type !== 1) continue;
      const id = Number(a.appid);
      if (!id || seen.has(id)) continue;
      seen.add(id);

      const local = a.local_per_client_data || {};
      const item = window.downloadsStore?.GetDownloadItemForOverview?.({ appid: id, selected_clientid: local.clientid }) || {};
      const active = overview.update_appid === id;
      const parts = (item.update_type_info || []).map(t => t.progress?.[2]).filter(Boolean);
      const progress = active ? overview.progress?.[2] : undefined;
      const sumTotal = parts.reduce((s, p) => s + Number(p.bytes_total || 0), 0);
      const done = Number(
        progress?.bytes_in_progress ??
        (active ? overview.update_bytes_downloaded : undefined) ??
        item.downloaded_bytes ??
        (sumTotal ? parts.reduce((s, p) => s + Number(p.bytes_in_progress || 0), 0) : 0) ??
        0
      );
      const total = Number(
        progress?.bytes_total ??
        (active ? overview.update_bytes_to_download : undefined) ??
        item.total_bytes ??
        sumTotal ??
        0
      );
      const isDownloading = !!item.active || (active && !overview.paused);
      const isPaused = !item.completed && (!!item.paused || (!!overview.paused && item.appid === id));
      const isQueued = !item.completed && Number(item.queue_index) >= 0;
      const pct = Number(
        item.completed
          ? 100
          : (active ? overview.overall_percent_complete : undefined) ??
            item.overall_percent_complete ??
            (total > 0 ? (100 * done) / total : 0)
      );

      let download = undefined;
      if (!local.installed && (isDownloading || isPaused || isQueued)) {
        download = {
          state: isDownloading ? "downloading" : isPaused ? "paused" : "queued",
          percent: Math.max(0, Math.min(100, Math.round(pct * 10) / 10)),
          bytesDone: done,
          bytesTotal: total,
          speedBps: Number(active ? overview.update_network_bytes_per_second || 0 : 0),
          error: item.update_error ? String(item.update_error) : undefined
        };
      }

      out.push({
        appId: String(id),
        title: String(a.display_name || id),
        installed: !!local.installed && !isDownloading && !isQueued,
        lastPlayedAt: Number(a.rt_last_time_played || 0),
        sizeBytes: Number(a.size_on_disk || total || 0) || undefined,
        download
      });
    }
    return out;
  })()`;

  return evalSteamCef<CefOwnedAppEntry[]>(expr, 3500);
}

/** One-click background Steam install via CEF (auto-selects primary mounted Steam library folder & accepts EULAs). */
export async function startSteamGameDownloadViaCef(appId: string): Promise<{ ok: boolean; message?: string }> {
  const numId = Number.parseInt(appId, 10);
  if (!Number.isInteger(numId) || numId <= 0) {
    return { ok: false, message: "无效的 Steam AppID" };
  }

  const expr = `(async () => {
    try {
      if (!window.App?.BHasCurrentUser?.()) {
        return { ok: false, message: "请先在 Steam 客户端登录账号" };
      }
      const id = ${numId};
      const cur = await SteamClient.Installs.GetInstallManagerInfo();
      if (cur && cur.eInstallState > 0 && cur.eInstallState < 14) {
        const curIds = (cur.rgApps || cur.rgAppIDs || []).map(x => x.nAppID);
        if (!curIds.includes(id)) {
          try { await SteamClient.Installs.CancelInstall(); } catch {}
          await new Promise(r => setTimeout(r, 250));
        }
      }

      SteamClient.Installs.OpenInstallWizard([id]);

      const deadline = Date.now() + 7000;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 180));
        const info = await SteamClient.Installs.GetInstallManagerInfo();
        if (!info) continue;
        const st = Number(info.eInstallState);

        if (st === 7) {
          const folders = await SteamClient.InstallFolder.GetInstallFolders();
          const mounted = folders.find(f => f.bIsMounted) || folders[0];
          if (mounted) {
            await SteamClient.Installs.SetInstallFolder(mounted.nFolderIndex);
          }
          await SteamClient.Installs.SetCreateShortcuts(false, false);
          const check = await SteamClient.Installs.GetInstallManagerInfo();
          if (check.nDiskSpaceRequired > 0 && check.nDiskSpaceAvailable < check.nDiskSpaceRequired) {
            try { await SteamClient.Installs.CancelInstall(); } catch {}
            return { ok: false, message: "磁盘剩余空间不足，无法安装该游戏" };
          }
          await SteamClient.Installs.ContinueInstall();
          continue;
        }

        if (st === 8) {
          const agreements = await SteamClient.Apps.LoadEula(id);
          for (const e of agreements || []) {
            await SteamClient.Apps.MarkEulaAccepted(id, e.id, e.version);
          }
          await SteamClient.Installs.ContinueInstall();
          continue;
        }

        // States 9..16 or back to 0 while queued in downloadsStore = install started!
        if (st >= 9 || st === 0) {
          const app = window.appStore?.GetAppOverviewByAppID?.(id);
          const item = window.downloadsStore?.GetDownloadItemForOverview?.({
            appid: id,
            selected_clientid: app?.local_per_client_data?.clientid
          });
          if (st >= 9 || item?.active || Number(item?.queue_index) >= 0 || app?.local_per_client_data?.installed) {
            return { ok: true, message: "已加入 Steam 后台高速下载队列" };
          }
        }
      }
      return { ok: true, message: "已提交 Steam 下载请求" };
    } catch (e) {
      return { ok: false, message: String(e?.message || e || "启动下载失败") };
    }
  })()`;

  const res = await evalSteamCef<{ ok: boolean; message?: string }>(expr, 9000);
  return res ?? { ok: false, message: "无法连接本机 Steam 客户端，请确认 Steam 正在后台运行" };
}

export async function controlSteamDownloadViaCef(appId: string, action: "pause" | "resume"): Promise<boolean> {
  const numId = Number.parseInt(appId, 10);
  if (!Number.isInteger(numId) || numId <= 0) return false;
  const expr = `(() => {
    if (!window.SteamClient?.Downloads) return false;
    if (${JSON.stringify(action)} === "pause") {
      SteamClient.Downloads.PauseAppUpdate(${numId}, "0");
    } else {
      SteamClient.Downloads.ResumeAppUpdate(${numId}, "0");
    }
    return true;
  })()`;
  return Boolean(await evalSteamCef<boolean>(expr, 2500));
}

export function buildGamescopeArgs(
  gameId: string,
  profile: GamescopeProfile,
  outputWidth = 1920,
  outputHeight = 1080,
  refreshHz = 60
): string[] {
  const resMap: Record<GamescopeProfile["renderResolution"], [number, number]> = {
    "720p": [1280, 720],
    "900p": [1600, 900],
    "1080p": [1920, 1080],
    native: [outputWidth, outputHeight]
  };
  const [rw, rh] = resMap[profile.renderResolution] ?? [outputWidth, outputHeight];
  const args: string[] = [
    gameId,
    "--backend",
    "sdl",
    "-f",
    "-w",
    String(rw),
    "-h",
    String(rh),
    "-W",
    String(outputWidth),
    "-H",
    String(outputHeight),
    "-r",
    String(refreshHz)
  ];
  if (profile.fpsLimit > 0) {
    args.push("--framerate-limit", String(profile.fpsLimit));
  }
  if (profile.upscaler === "fsr") {
    args.push("-F", "fsr", "--fsr-sharpness", String(Math.max(0, Math.min(20, Math.round(profile.fsrSharpness)))));
  } else if (profile.upscaler === "integer") {
    args.push("-S", "integer");
  }
  if (profile.mangoHud) {
    args.push("--mangoapp");
  }
  return args;
}

function shellQuoteArg(arg: string): string {
  return `'${arg.replace(/'/g, "'\"'\"'")}'`;
}

export function composeSteamLaunchOptions(wrapperPath: string, gsArgs: string[], enabled: boolean): string {
  if (!enabled) return "";
  const prefix = [wrapperPath, ...gsArgs].map(shellQuoteArg).join(" ");
  return `${prefix} -- %command%`;
}

export async function launchSteamGameViaCef(
  appId: string,
  launchOptions: string,
  cefBaseUrl = "http://127.0.0.1:8080"
): Promise<boolean> {
  const numId = Number.parseInt(appId, 10);
  const expr = `(async () => {
    if (!window.SteamClient?.Apps) return false;
    const id = ${numId};
    const desired = ${JSON.stringify(launchOptions)};
    const cur = await new Promise((resolve) => {
      let done = false;
      const t = setTimeout(() => { if (!done) { done = true; resolve(""); } }, 2000);
      const sub = SteamClient.Apps.RegisterForAppDetails(id, d => {
        if (!done && d?.unAppID === id) {
          done = true;
          clearTimeout(t);
          try { sub?.unregister(); } catch {}
          resolve(String(d.strLaunchOptions || ""));
        }
      });
    });
    const managedByEmber = cur.includes("ember-gamescope") || cur.includes("qijian-gamescope") || cur === "";
    if (managedByEmber && cur !== desired) {
      await SteamClient.Apps.SetAppLaunchOptions(id, desired);
    }
    const app = window.appStore?.GetAppOverviewByAppID(id);
    const gameId = app?.GetGameID ? app.GetGameID() : String(id);
    SteamClient.Apps.RunGame(gameId, "", -1, 100);
    return true;
  })()`;

  return Boolean(await evalSteamCef<boolean>(expr, 4500, cefBaseUrl));
}
