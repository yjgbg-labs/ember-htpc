export type RenderResolution = "native" | "720p" | "900p" | "1080p";
export type UpscalerMode = "fsr" | "linear" | "integer";
export type SuspendPolicy = "freeze" | "mute-only";

export interface GamescopeProfile {
  enabled: boolean;
  renderResolution: RenderResolution;
  upscaler: UpscalerMode;
  fsrSharpness: number; // 0 (sharpest) .. 20 (softest)
  fpsLimit: 0 | 30 | 45 | 60;
  mangoHud: boolean;
  suspendPolicy: SuspendPolicy;
}

export const DEFAULT_GAMESCOPE_PROFILE: GamescopeProfile = {
  enabled: true,
  renderResolution: "1080p",
  upscaler: "fsr",
  fsrSharpness: 5,
  fpsLimit: 60,
  mangoHud: false,
  suspendPolicy: "freeze"
};

export interface CustomGameSpec {
  id: string;
  title: string;
  subtitle?: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  coverUrl?: string;
  heroUrl?: string;
  windowMatch?: string[];
}

export interface GameItem {
  id: string; // "steam:<appid>" | "custom:<id>"
  source: "steam" | "custom";
  steamAppId?: string;
  title: string;
  subtitle: string;
  coverUrl?: string;
  heroUrl?: string;
  lastPlayedAt: number; // epoch seconds
  sizeBytes?: number;
  profile: GamescopeProfile;
  customSpec?: CustomGameSpec;
}

export interface ActiveSession {
  gameId: string;
  title: string;
  subtitle: string;
  coverUrl?: string;
  heroUrl?: string;
  startedAt: number; // epoch ms
  rootPid?: number;
  windowConId?: number;
  status: "launching" | "running" | "suspended" | "quitting";
  backdropUrl?: string;
}

export interface AudioState {
  sinkName: string;
  volumePercent: number;
  muted: boolean;
}

export type ConsolePhase = "home" | "in-game" | "quick-menu" | "sleeping";

export interface ConsoleStateSnapshot {
  phase: ConsolePhase;
  tvScreen: "ON" | "OFF" | "UNKNOWN";
  gamepadConnected: boolean;
  gamepadName?: string;
  games: GameItem[];
  activeSession: ActiveSession | null;
  audio: AudioState;
  notice?: string;
}

export type NavAction =
  | "up"
  | "down"
  | "left"
  | "right"
  | "confirm"
  | "cancel"
  | "quick-menu"
  | "options"
  | "bumper-l"
  | "bumper-r";

export interface EmberApi {
  getState(): Promise<ConsoleStateSnapshot>;
  listGames(): Promise<GameItem[]>;
  saveCustomGame(spec: CustomGameSpec): Promise<GameItem>;
  removeCustomGame(gameId: string): Promise<void>;
  saveDisplayProfile(gameId: string, profile: GamescopeProfile): Promise<void>;
  launchGame(gameId: string): Promise<void>;
  resumeGame(): Promise<void>;
  returnHomeKeepSuspended(): Promise<void>;
  quitGame(force?: boolean): Promise<void>;
  sleepAndPause(): Promise<void>;
  wakeTv(): Promise<void>;
  adjustVolume(target: "htpc" | "tv", deltaPercent: number): Promise<AudioState>;
  toggleMute(): Promise<AudioState>;
  openSteamClient(): Promise<void>;
  onStateChange(cb: (state: ConsoleStateSnapshot) => void): () => void;
  onNavInput(cb: (nav: NavAction) => void): () => void;
}
