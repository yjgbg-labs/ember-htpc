import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { GamescopeProfile } from "../shared/ipc";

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
      i++; // closing quote
      tokens.push(s);
      continue;
    }
    // Unquoted bareword token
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
  /^SteamVR$/i
];

const NON_GAME_APPIDS = new Set(["228980", "1070560", "1391110", "1628350", "4183110"]);

export function isSteamRuntimeTool(appId: string, name: string): boolean {
  if (NON_GAME_APPIDS.has(appId)) return true;
  return NON_GAME_PATTERNS.some((re) => re.test(name.trim()));
}

export interface DiscoveredSteamGame {
  appId: string;
  title: string;
  installDir: string;
  lastPlayedAt: number;
  sizeBytes: number;
  coverUrl: string;
  heroUrl: string;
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

function findCachedArtwork(steamRoot: string, appId: string): { cover?: string; hero?: string } {
  const cacheDir = join(steamRoot, "appcache", "librarycache", appId);
  if (!existsSync(cacheDir)) return {};

  let cover: string | undefined;
  let hero: string | undefined;

  const toAssetUrl = (absPath: string) => `ember-asset://local?path=${encodeURIComponent(absPath)}`;

  const directCover = join(cacheDir, "library_600x900.jpg");
  const directHero = join(cacheDir, "library_hero.jpg");
  const directHeader = join(cacheDir, "header.jpg");

  if (existsSync(directCover)) cover = toAssetUrl(directCover);
  if (existsSync(directHero)) hero = toAssetUrl(directHero);
  else if (existsSync(directHeader)) hero = toAssetUrl(directHeader);

  if (!cover || !hero) {
    try {
      for (const entry of readdirSync(cacheDir)) {
        const sub = join(cacheDir, entry);
        if (!statSync(sub).isDirectory()) continue;
        if (!cover && existsSync(join(sub, "library_capsule.jpg"))) {
          cover = toAssetUrl(join(sub, "library_capsule.jpg"));
        } else if (!cover && existsSync(join(sub, "library_600x900.jpg"))) {
          cover = toAssetUrl(join(sub, "library_600x900.jpg"));
        }
        if (!hero && existsSync(join(sub, "library_hero.jpg"))) {
          hero = toAssetUrl(join(sub, "library_hero.jpg"));
        } else if (!hero && existsSync(join(sub, "library_header.jpg"))) {
          hero = toAssetUrl(join(sub, "library_header.jpg"));
        } else if (!hero && existsSync(join(sub, "header.jpg"))) {
          hero = toAssetUrl(join(sub, "header.jpg"));
        }
      }
    } catch {
      // ignore unreadable cache subdir
    }
  }

  return { cover, hero };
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

        const lastPlayedAt = Number.parseInt(String(state.LastPlayed ?? "0"), 10) || 0;
        const sizeBytes = Number.parseInt(String(state.SizeOnDisk ?? "0"), 10) || 0;
        const installDir = String(state.installdir ?? name);
        const cached = findCachedArtwork(steamRoot, appId);

        seen.set(appId, {
          appId,
          title: name,
          installDir,
          lastPlayedAt,
          sizeBytes,
          coverUrl:
            cached.cover ??
            `https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${appId}/library_600x900_2x.jpg`,
          heroUrl:
            cached.hero ??
            `https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${appId}/library_hero.jpg`
        });
      } catch {
        // ignore malformed manifest
      }
    }
  }

  return [...seen.values()].sort((a, b) => b.lastPlayedAt - a.lastPlayedAt || a.title.localeCompare(b.title));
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

/**
 * Configure per-app Gamescope LaunchOptions in the running local Steam client (CEF port 8080)
 * and trigger `SteamClient.Apps.RunGame`, returning true if handled via CEF or false to fall back to CLI.
 */
export async function launchSteamGameViaCef(
  appId: string,
  launchOptions: string,
  cefBaseUrl = "http://127.0.0.1:8080"
): Promise<boolean> {
  try {
    const res = await fetch(`${cefBaseUrl}/json`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return false;
    const targets = (await res.json()) as Array<{ title?: string; webSocketDebuggerUrl?: string }>;
    const shared = targets.find((t) => t.title === "SharedJSContext" && t.webSocketDebuggerUrl);
    if (!shared?.webSocketDebuggerUrl) return false;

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

    return await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(shared.webSocketDebuggerUrl!);
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.close();
        } catch {}
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 4000);

      ws.addEventListener("open", () => {
        ws.send(
          JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: { expression: expr, awaitPromise: true, returnByValue: true }
          })
        );
      });
      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id === 1) {
            finish(Boolean(msg.result?.result?.value));
          }
        } catch {
          finish(false);
        }
      });
      ws.addEventListener("error", () => finish(false));
    });
  } catch {
    return false;
  }
}

