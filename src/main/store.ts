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
  lastPlayed: Record<string, number>; // gameId -> epoch seconds
}

function defaultSeedGames(appRoot?: string): CustomGameSpec[] {
  const seeds: CustomGameSpec[] = [];
  const home = homedir();
  const assetsDir = appRoot ? join(appRoot, "assets") : join(home, ".local", "share", "ember", "current", "assets");

  const botwRunner = join(home, ".local", "share", "cemu-botw", "bin", "cemu-run");
  const botwRpx = join(
    home,
    ".local",
    "share",
    "cemu-botw",
    "data",
    "Games",
    "Base Games",
    "The Legend of Zelda Breath of the Wild [ALZJ01]",
    "code",
    "U-King.rpx"
  );
  const botwIcon = join(assetsDir, "botw.svg");
  if (existsSync(botwRunner) && existsSync(botwRpx)) {
    const assetUrl = existsSync(botwIcon)
      ? `ember-asset://local?path=${encodeURIComponent(botwIcon)}`
      : undefined;
    seeds.push({
      id: "botw",
      title: "塞尔达传说：旷野之息",
      subtitle: "Cemu · Wii U 增强版",
      command: botwRunner,
      args: [
        "--mlc",
        join(home, ".local", "share", "cemu-botw", "data", "mlc01"),
        "--game",
        botwRpx,
        "--fullscreen"
      ],
      cwd: join(home, ".local", "share", "cemu-botw", "data"),
      env: {
        CEMU_HOME: join(home, ".local", "share", "cemu-botw"),
        CEMU_GDK_BACKEND: "x11"
      },
      coverUrl: assetUrl,
      heroUrl: assetUrl,
      windowMatch: ["cemu", "info.cemu.cemu"]
    });
  }

  const ocarinaBin = join(home, ".local", "share", "nx2navi", "game", "ocarina");
  const ocarinaIcon = join(assetsDir, "ocarina.svg");
  if (existsSync(ocarinaBin)) {
    const assetUrl = existsSync(ocarinaIcon)
      ? `ember-asset://local?path=${encodeURIComponent(ocarinaIcon)}`
      : undefined;
    seeds.push({
      id: "ocarina",
      title: "塞尔达传说：时之笛",
      subtitle: "Ship of Harkinian · 原生重制",
      command: ocarinaBin,
      args: [],
      cwd: join(home, ".local", "share", "nx2navi", "game"),
      env: {
        NX2NAVI_HOME: join(home, ".local", "share", "nx2navi"),
        LD_LIBRARY_PATH: join(home, ".local", "share", "nx2navi", "toolchain", "sysroot", "usr", "lib", "x86_64-linux-gnu"),
        SDL_VIDEO_DRIVER: "x11"
      },
      coverUrl: assetUrl,
      heroUrl: assetUrl,
      windowMatch: ["nx2navi"]
    });
  }

  return seeds;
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
    if (existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PersistedState>;
        return {
          customGames: Array.isArray(parsed.customGames) ? parsed.customGames : defaultSeedGames(this.appRoot),
          profiles: parsed.profiles && typeof parsed.profiles === "object" ? parsed.profiles : {},
          lastPlayed: parsed.lastPlayed && typeof parsed.lastPlayed === "object" ? parsed.lastPlayed : {}
        };
      } catch {
        // fallback to defaults
      }
    }
    const seeded: PersistedState = {
      customGames: defaultSeedGames(this.appRoot),
      profiles: {},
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
      throw new Error("游戏 ID 仅允许字母、数字、点、下划线和连字符");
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
