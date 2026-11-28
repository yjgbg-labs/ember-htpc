import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_GAMESCOPE_PROFILE,
  type CustomGameSpec,
  type GamescopeProfile
} from "../shared/ipc";

export interface PersistedState {
  customGames: CustomGameSpec[];
  profiles: Record<string, GamescopeProfile>;
  lastPlayed: Record<string, number>;
}

function defaultSeedGames(appRoot?: string): CustomGameSpec[] {
  const seeds: CustomGameSpec[] = [];
  const home = homedir();
  const assetsDir = appRoot ? join(appRoot, "assets") : join(home, ".local", "share", "ember", "current", "assets");

  const botwLaunch = join(home, ".local", "share", "cemu-botw", "bin", "launch");
  const botwIcon = join(assetsDir, "botw.svg");
  if (existsSync(botwLaunch)) {
    const assetUrl = existsSync(botwIcon)
      ? `ember-asset://local?path=${encodeURIComponent(botwIcon)}`
      : undefined;
    seeds.push({
      id: "botw",
      title: "塞尔达传说：旷野之息",
      subtitle: "Cemu · Wii U 增强版",
      category: "game",
      command: botwLaunch,
      args: [],
      cwd: join(home, ".local", "share", "cemu-botw", "data"),
      env: {
        CEMU_HOME: join(home, ".local", "share", "cemu-botw"),
        CEMU_GDK_BACKEND: "wayland"
      },
      coverUrl: assetUrl,
      heroUrl: assetUrl,
      windowMatch: ["cemu", "info.cemu.cemu"]
    });
  }

  const ocarinaLaunch = join(home, ".local", "share", "nx2navi", "bin", "launch");
  const ocarinaIcon = join(assetsDir, "ocarina.svg");
  if (existsSync(ocarinaLaunch)) {
    const assetUrl = existsSync(ocarinaIcon)
      ? `ember-asset://local?path=${encodeURIComponent(ocarinaIcon)}`
      : undefined;
    seeds.push({
      id: "ocarina",
      title: "塞尔达传说：时之笛",
      subtitle: "Ship of Harkinian · 原生重制",
      category: "game",
      command: ocarinaLaunch,
      args: [],
      cwd: join(home, ".local", "share", "nx2navi", "game"),
      env: {
        NX2NAVI_HOME: join(home, ".local", "share", "nx2navi")
      },
      coverUrl: assetUrl,
      heroUrl: assetUrl,
      windowMatch: ["nx2navi"]
    });
  }

  const wiliLaunch = join(home, ".local", "share", "wiliwili", "bin", "launch");
  const wiliIcon = join(assetsDir, "wiliwili.svg");
  if (existsSync(wiliLaunch)) {
    const assetUrl = existsSync(wiliIcon)
      ? `ember-asset://local?path=${encodeURIComponent(wiliIcon)}`
      : undefined;
    seeds.push({
      id: "wiliwili",
      title: "哔哩哔哩 · wiliwili",
      subtitle: "原生手柄大屏客户端 · 4K 弹幕",
      category: "media",
      command: wiliLaunch,
      args: [],
      cwd: join(home, ".local", "share", "wiliwili"),
      env: {
        WILIWILI_HOME: join(home, ".local", "share", "wiliwili")
      },
      coverUrl: assetUrl,
      heroUrl: assetUrl,
      windowMatch: ["wiliwili", "cn.xfangfang.wiliwili"]
    });
  }

  return seeds;
}

function defaultProfilesForSeeds(): Record<string, GamescopeProfile> {
  return {
    "custom:botw": { ...DEFAULT_GAMESCOPE_PROFILE, enabled: false },
    "custom:ocarina": { ...DEFAULT_GAMESCOPE_PROFILE, enabled: false },
    "custom:wiliwili": { ...DEFAULT_GAMESCOPE_PROFILE, enabled: false }
  };
}

export class ConfigStore {
  private readonly filePath: string;
  private data: PersistedState;

  constructor(
    configDir = process.env.EMBER_CONFIG_DIR || join(homedir(), ".config", "ember"),
    private readonly appRoot?: string
  ) {
    this.filePath = join(configDir, "state.json");
    this.data = this.load();
  }

  private load(): PersistedState {
    const freshSeeds = defaultSeedGames(this.appRoot);
    const seedProfiles = defaultProfilesForSeeds();
    if (existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PersistedState>;
        let customGames = Array.isArray(parsed.customGames) ? parsed.customGames : freshSeeds;
        const profiles: Record<string, GamescopeProfile> = {
          ...seedProfiles,
          ...(parsed.profiles && typeof parsed.profiles === "object" ? parsed.profiles : {})
        };
        let migrated = false;

        customGames = customGames.map((cg) => {
          if (cg.id === "botw" && cg.command.endsWith("/cemu-run")) {
            const replacement = freshSeeds.find((s) => s.id === "botw");
            if (replacement) {
              profiles["custom:botw"] = { ...DEFAULT_GAMESCOPE_PROFILE, enabled: false };
              migrated = true;
              return replacement;
            }
          }
          if (cg.id === "ocarina" && cg.command.endsWith("/game/ocarina")) {
            const replacement = freshSeeds.find((s) => s.id === "ocarina");
            if (replacement) {
              profiles["custom:ocarina"] = { ...DEFAULT_GAMESCOPE_PROFILE, enabled: false };
              migrated = true;
              return replacement;
            }
          }
          return cg;
        });

        // Auto-seed wiliwili if newly installed and not yet in state.json
        const wiliSeed = freshSeeds.find((s) => s.id === "wiliwili");
        if (wiliSeed && !customGames.some((g) => g.id === "wiliwili")) {
          customGames.push(wiliSeed);
          profiles["custom:wiliwili"] = { ...DEFAULT_GAMESCOPE_PROFILE, enabled: false };
          migrated = true;
        }

        const loaded: PersistedState = {
          customGames,
          profiles,
          lastPlayed: parsed.lastPlayed && typeof parsed.lastPlayed === "object" ? parsed.lastPlayed : {}
        };
        if (migrated) this.save(loaded);
        return loaded;
      } catch {
        // fallback to defaults
      }
    }
    const seeded: PersistedState = {
      customGames: freshSeeds,
      profiles: seedProfiles,
      lastPlayed: {}
    };
    this.save(seeded);
    return seeded;
  }

  private save(next: PersistedState = this.data): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  getCustomGames(): CustomGameSpec[] {
    return [...this.data.customGames];
  }

  upsertCustomGame(spec: CustomGameSpec): void {
    const cleanId = spec.id.trim().replace(/^custom:/, "");
    if (!/^[A-Za-z0-9._-]+$/.test(cleanId)) {
      throw new Error("ID 仅允许字母、数字、点、下划线和连字符");
    }
    const normalized: CustomGameSpec = { ...spec, id: cleanId };
    const idx = this.data.customGames.findIndex((g) => g.id === cleanId);
    if (idx >= 0) this.data.customGames[idx] = normalized;
    else this.data.customGames.push(normalized);
    this.save();
  }

  removeCustomGame(gameId: string): void {
    const cleanId = gameId.replace(/^custom:/, "");
    this.data.customGames = this.data.customGames.filter((g) => g.id !== cleanId);
    this.save();
  }

  getProfile(gameId: string): GamescopeProfile {
    return {
      ...DEFAULT_GAMESCOPE_PROFILE,
      ...(this.data.profiles[gameId] ?? {})
    };
  }

  setProfile(gameId: string, profile: GamescopeProfile): void {
    this.data.profiles[gameId] = { ...profile };
    this.save();
  }

  getLastPlayed(gameId: string): number {
    return this.data.lastPlayed[gameId] ?? 0;
  }

  touchLastPlayed(gameId: string, epochSeconds = Math.floor(Date.now() / 1000)): void {
    this.data.lastPlayed[gameId] = epochSeconds;
    this.save();
  }
}
