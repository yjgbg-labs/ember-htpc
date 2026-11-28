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
  category?: "game" | "media";
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  coverUrl?: string;
  heroUrl?: string;
  windowMatch?: string[];
}

export interface SteamDownloadInfo {
  state: "downloading" | "paused" | "queued" | "installing";
  percent: number;
  bytesDone: number;
  bytesTotal: number;
  speedBps: number;
  error?: string;
}

export interface GameItem {
  id: string; // "steam:<appid>" | "custom:<id>" | "media:<id>"
  source: "steam" | "custom" | "media";
  category: "game" | "media";
  mediaKind?: "qishui" | "tencent" | "wiliwili" | "cast";
  steamAppId?: string;
  title: string;
  subtitle: string;
  coverUrl?: string;
  heroUrl?: string;
  lastPlayedAt: number; // epoch seconds
  sizeBytes?: number;
  installed: boolean;
  download?: SteamDownloadInfo;
  profile: GamescopeProfile;
  customSpec?: CustomGameSpec;
}

export interface ActiveSession {
  gameId: string;
  title: string;
  subtitle: string;
  category?: "game" | "media";
  coverUrl?: string;
  heroUrl?: string;
  startedAt: number; // epoch ms
  rootPid?: number;
  windowConId?: number;
  status: "launching" | "running" | "suspended" | "quitting";
  statusDetail?: string;
  backdropUrl?: string;
}

export interface AudioState {
  sinkName: string;
  volumePercent: number;
  muted: boolean;
}

export type ConsolePhase = "home" | "in-game" | "quick-menu" | "sleeping";

export interface CastReceiverState {
  online: boolean;
  deviceName: string;
  ip: string;
  port: number;
  active: boolean;
  phase: "idle" | "loading" | "playing" | "paused" | "error";
  title: string;
  sourceApp?: string;
  url?: string;
  position: number;
  duration: number;
  volume: number;
  muted: boolean;
  error?: string;
}

export interface ConsoleStateSnapshot {
  phase: ConsolePhase;
  tvScreen: "ON" | "OFF" | "UNKNOWN";
  gamepadConnected: boolean;
  gamepadName?: string;
  games: GameItem[];
  activeSession: ActiveSession | null;
  cast: CastReceiverState;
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

export interface MediaAuthState {
  loggedIn: boolean;
  nickname?: string;
  avatar?: string;
  membershipLabel?: string;
}

export interface MediaQrChallenge {
  token: string;
  image: string; // data URL
  hint?: string;
}

export interface MediaQrPollResult {
  status: "pending" | "scanned" | "confirmed" | "expired" | "verify" | "error";
  message?: string;
}

export interface MediaCardItem {
  id: string;
  provider: "qishui" | "tencent";
  kind: string;
  title: string;
  subtitle?: string;
  cover?: string;
  badge?: string;
  duration?: number;
  description?: string;
}

export interface MediaEpisodePart {
  id: string;
  title: string;
  duration?: number;
  badge?: string;
}

export interface MediaDetailResult extends MediaCardItem {
  parts?: MediaEpisodePart[];
}

export interface LyricLine {
  timeSec: number;
  text: string;
}

export interface MediaAudioStream {
  id: string;
  streamUrl: string;
  duration: number;
  qualityLabel: string;
  trial: boolean;
  notice?: string;
  lyrics: LyricLine[];
}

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
  downloadSteamGame(appId: string): Promise<{ ok: boolean; message?: string }>;
  pauseSteamDownload(appId: string): Promise<void>;
  resumeSteamDownload(appId: string): Promise<void>;
  mediaGetAuth(provider: "qishui" | "tencent", refresh?: boolean): Promise<MediaAuthState>;
  mediaStartQrLogin(provider: "qishui" | "tencent"): Promise<MediaQrChallenge>;
  mediaPollQrLogin(provider: "qishui" | "tencent", token: string): Promise<MediaQrPollResult>;
  mediaLogout(provider: "qishui" | "tencent"): Promise<void>;
  mediaBrowse(
    provider: "qishui" | "tencent",
    query?: string,
    page?: number,
    category?: string
  ): Promise<{ items: MediaCardItem[]; hasMore?: boolean }>;
  mediaFolders(provider: "qishui"): Promise<{ items: MediaCardItem[] }>;
  mediaFolderDetail(provider: "qishui", folderId: string, page?: number): Promise<{ items: MediaCardItem[] }>;
  mediaDetail(provider: "qishui" | "tencent", id: string): Promise<MediaDetailResult>;
  mediaPlaySong(id: string): Promise<MediaAudioStream>;
  mediaLaunchTencentVideo(cid: string, vid?: string, title?: string): Promise<void>;
  castControl(action: "toggle" | "pause" | "resume" | "stop" | "focus", value?: number): Promise<void>;
  onStateChange(cb: (state: ConsoleStateSnapshot) => void): () => void;
  onNavInput(cb: (nav: NavAction) => void): () => void;
}
