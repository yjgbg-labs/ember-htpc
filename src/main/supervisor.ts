import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_GAMESCOPE_PROFILE,
  type ActiveSession,
  type ConsolePhase,
  type ConsoleStateSnapshot,
  type CustomGameSpec,
  type GameItem,
  type GamescopeProfile,
  type NavAction
} from "../shared/ipc";
import { AudioBusCtl, HTPC_VIRTUAL_SINK } from "./audio";
import { CastReceiver } from "./cast-receiver";
import { GamepadEngine, resolveDefaultRumbleBinary, type GamepadSignal } from "./gamepad";
import { MediaHub } from "./media-hub";
import {
  collectProcessTreePids,
  findPidsByGameEnv,
  isAnyPidAlive,
  signalProcessSet,
  waitUntilExited
} from "./process-tree";
import {
  buildGamescopeArgs,
  composeSteamLaunchOptions,
  controlSteamDownloadViaCef,
  isSteamRuntimeTool,
  launchSteamGameViaCef,
  querySteamOwnedLibraryViaCef,
  resolveSteamArtwork,
  resolveSteamRoot,
  scanInstalledSteamGames,
  startSteamGameDownloadViaCef,
  type CefOwnedAppEntry
} from "./steam";
import { ConfigStore } from "./store";
import { SwayClient, type SwayWindowNode } from "./sway";
import { TvPowerCtl } from "./tv-power";

const execFileAsync = promisify(execFile);

export class ConsoleSupervisor {
  readonly media: MediaHub;
  readonly cast: CastReceiver;
  private readonly store: ConfigStore;
  private readonly sway: SwayClient;
  private readonly audio: AudioBusCtl;
  private readonly tv: TvPowerCtl;
  private readonly gamepad: GamepadEngine;

  private phase: ConsolePhase = "home";
  private activeSession: ActiveSession | null = null;
  private castInForeground = false;
  private lastCastEmitAt = 0;
  private lastCastPhase = "";
  private latestCaptureBuffer: Buffer | null = null;
  private notice: string | undefined;
  private cefOwnedCache: CefOwnedAppEntry[] = [];
  private steamSyncTimer: ReturnType<typeof setInterval> | null = null;
  private launchWatchTimer: ReturnType<typeof setTimeout> | null = null;
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private reconciling = false;
  private reconcilePending = false;
  private lastWokeFromSleepAt = 0;
  private stateListeners = new Set<(state: ConsoleStateSnapshot) => void>();
  private navListeners = new Set<(nav: NavAction) => void>();

  constructor(private readonly appRoot: string) {
    this.store = new ConfigStore(undefined, appRoot);
    this.media = new MediaHub();
    this.sway = new SwayClient(() => process.env.SWAYSOCK || "/run/user/1000/ember-sway.sock");
    this.audio = new AudioBusCtl();
    this.tv = new TvPowerCtl();

    this.cast = new CastReceiver({
      onCastStart: async () => {
        await this.onIncomingCastStarted();
      },
      onCastStateChange: (castState) => {
        const now = Date.now();
        const phaseChanged = `${castState.active}:${castState.phase}:${castState.title}` !== this.lastCastPhase;
        if (phaseChanged || now - this.lastCastEmitAt >= 950) {
          this.lastCastPhase = `${castState.active}:${castState.phase}:${castState.title}`;
          this.lastCastEmitAt = now;
          this.emitState();
        }
      },
      onCastStop: async () => {
        this.castInForeground = false;
        if (this.phase !== "sleeping") {
          this.phase = "home";
          await this.sway.activateWorkspace("home");
        }
        this.emitState();
      }
    });

    this.gamepad = new GamepadEngine(
      {
        // Emit nav signals on home, quick-menu, Tencent web player, AND active DLNA/Tencent Cast player!
        isUiActive: () =>
          this.phase === "home" ||
          this.phase === "quick-menu" ||
          (this.phase === "in-game" && (this.activeSession?.gameId === "media:tencent" || this.castInForeground)),
        onSignal: (sig) => {
          void this.handleGamepadSignal(sig);
        }
      },
      () => this.emitState(),
      resolveDefaultRumbleBinary(appRoot)
    );
  }

  get latestScreenshotBuffer(): Buffer | null {
    return this.latestCaptureBuffer;
  }

  async start(): Promise<void> {
    this.gamepad.start();
    this.sway.subscribeEvents((eventCode, payload) => {
      // Sway window event code is 3. Ignore pure title updates (e.g. Cemu FPS counter) once launched
      // so we don't poll GET_TREE continuously every frame/second.
      if (eventCode === 3 && payload?.change === "title" && this.activeSession?.status !== "launching") {
        return;
      }
      this.scheduleReconcile(120);
    });
    await Promise.allSettled([
      this.audio.refresh(),
      this.tv.queryStatus(),
      this.syncSteamOwnedLibrary(),
      this.cast.start()
    ]);

    // Adopt any game already running on Sway `workspace game` (zero-interruption hot upgrades!)
    await this.adoptExistingGameWindowIfPresent();

    // Poll Steam CEF every 2.5s when downloads are active, or every 15s when idle
    this.steamSyncTimer = setInterval(() => {
      void this.syncSteamOwnedLibrary();
    }, 3000);

    this.emitState();
  }

  stop(): void {
    if (this.launchWatchTimer) clearTimeout(this.launchWatchTimer);
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    if (this.steamSyncTimer) clearInterval(this.steamSyncTimer);
    this.gamepad.stop();
    this.sway.stop();
    this.audio.stop();
    this.media.stop();
    this.cast.stop();
  }

  private scheduleReconcile(delayMs = 120, checkLaunchTimeout = false): void {
    if (checkLaunchTimeout) {
      void this.runReconcileSerialized(true);
      return;
    }
    if (this.reconcileTimer) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      void this.runReconcileSerialized(false);
    }, delayMs);
  }

  private async runReconcileSerialized(checkLaunchTimeout: boolean): Promise<void> {
    if (this.reconciling) {
      this.reconcilePending = true;
      return;
    }
    this.reconciling = true;
    try {
      await this.reconcileSwayWindows(checkLaunchTimeout);
    } catch {
      // ignore transient Sway socket errors
    } finally {
      this.reconciling = false;
      if (this.reconcilePending) {
        this.reconcilePending = false;
        this.scheduleReconcile(120);
      }
    }
  }

  private async adoptExistingGameWindowIfPresent(): Promise<void> {
    if (this.activeSession) return;
    try {
      const [windows, activeWs] = await Promise.all([
        this.sway.getWindows(),
        this.sway.getActiveWorkspace()
      ]);
      const gameWin = windows.find((w) => w.workspace === "game");
      if (!gameWin) return;

      const allItems = this.listGames();
      const matched = allItems.find((g) => {
        if (gameWin.emberGameId && gameWin.emberGameId === g.id) return true;
        if (g.source === "steam" && g.steamAppId && gameWin.steamAppId === g.steamAppId) return true;
        const matchers = g.customSpec?.windowMatch ?? [];
        const candidates = [
          gameWin.appId?.toLowerCase(),
          gameWin.windowClass?.toLowerCase(),
          gameWin.name.toLowerCase()
        ].filter(Boolean) as string[];
        return matchers.some((m) => candidates.some((c) => c.includes(m.toLowerCase())));
      });

      if (matched) {
        console.log(`[ember] adopted running game window on workspace game: ${matched.title} (pid=${gameWin.pid})`);
        this.activeSession = {
          gameId: matched.id,
          title: matched.title,
          subtitle: matched.subtitle,
          category: matched.category,
          coverUrl: matched.coverUrl,
          heroUrl: matched.heroUrl,
          startedAt: Date.now(),
          rootPid: gameWin.pid,
          windowConId: gameWin.conId,
          status: activeWs === "game" ? "running" : "suspended",
          backdropUrl: matched.heroUrl ?? matched.coverUrl
        };
        this.phase = activeWs === "game" ? "in-game" : "home";
      }
    } catch {
      // ignore adoption check errors
    }
  }

  private async syncSteamOwnedLibrary(): Promise<void> {
    const owned = await querySteamOwnedLibraryViaCef();
    if (!owned) return;
    const filtered = owned.filter((a) => !isSteamRuntimeTool(a.appId, a.title));
    const prevJson = JSON.stringify(this.cefOwnedCache);
    const nextJson = JSON.stringify(filtered);
    if (prevJson !== nextJson) {
      this.cefOwnedCache = filtered;
      this.emitState();
    }
  }

  onStateChange(cb: (state: ConsoleStateSnapshot) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  onNavInput(cb: (nav: NavAction) => void): () => void {
    this.navListeners.add(cb);
    return () => this.navListeners.delete(cb);
  }

  private builtInMediaItems(): GameItem[] {
    const assetsDir = join(this.appRoot, "assets");
    const toAsset = (file: string) => {
      const full = join(assetsDir, file);
      return existsSync(full) ? `ember-asset://local?path=${encodeURIComponent(full)}` : undefined;
    };
    const qishuiArt = toAsset("qishui.svg");
    const tencentArt = toAsset("tencent.svg");
    const castArt = toAsset("cast.svg");

    return [
      {
        id: "media:cast",
        source: "media",
        category: "media",
        mediaKind: "cast",
        title: "无线投屏",
        subtitle: "腾讯视频 · 哔哩哔哩 · 爱奇艺 · 手机一键投屏",
        coverUrl: castArt,
        heroUrl: castArt,
        lastPlayedAt: this.store.getLastPlayed("media:cast"),
        installed: true,
        profile: { ...DEFAULT_GAMESCOPE_PROFILE, enabled: false }
      },
      {
        id: "media:qishui",
        source: "media",
        category: "media",
        mediaKind: "qishui",
        title: "汽水音乐",
        subtitle: "每日推荐 · 动态歌词 · 扫码同步喜欢",
        coverUrl: qishuiArt,
        heroUrl: qishuiArt,
        lastPlayedAt: this.store.getLastPlayed("media:qishui"),
        installed: true,
        profile: { ...DEFAULT_GAMESCOPE_PROFILE, enabled: false }
      },
      {
        id: "media:tencent",
        source: "media",
        category: "media",
        mediaKind: "tencent",
        title: "腾讯视频",
        subtitle: "热播剧集 · 电影综艺 · 大屏选集连播",
        coverUrl: tencentArt,
        heroUrl: tencentArt,
        lastPlayedAt: this.store.getLastPlayed("media:tencent"),
        installed: true,
        profile: { ...DEFAULT_GAMESCOPE_PROFILE, enabled: false }
      }
    ];
  }

  listGames(): GameItem[] {
    const steamRoot = resolveSteamRoot();
    const diskMap = new Map(scanInstalledSteamGames(steamRoot ?? undefined).map((g) => [g.appId, g]));
    const mergedSteam = new Map<string, GameItem>();

    for (const sg of diskMap.values()) {
      const id = `steam:${sg.appId}`;
      const localTouch = this.store.getLastPlayed(id);
      mergedSteam.set(sg.appId, {
        id,
        source: "steam",
        category: "game",
        steamAppId: sg.appId,
        title: sg.title,
        subtitle: sg.installed ? "Steam · 已安装" : "Steam · 待下载",
        coverUrl: sg.coverUrl,
        heroUrl: sg.heroUrl,
        lastPlayedAt: Math.max(sg.lastPlayedAt, localTouch),
        sizeBytes: sg.sizeBytes,
        installed: sg.installed,
        profile: this.store.getProfile(id)
      });
    }

    for (const cef of this.cefOwnedCache) {
      const existing = mergedSteam.get(cef.appId);
      const id = `steam:${cef.appId}`;
      const localTouch = this.store.getLastPlayed(id);
      const art = existing
        ? { coverUrl: existing.coverUrl, heroUrl: existing.heroUrl }
        : resolveSteamArtwork(steamRoot, cef.appId);
      const isInstalled = Boolean(existing?.installed || cef.installed);

      let subtitle = isInstalled ? "Steam · 已安装" : "Steam · 未安装 (可一键下载)";
      if (cef.download) {
        if (cef.download.state === "downloading") {
          subtitle = `正在下载 ${cef.download.percent.toFixed(0)}%`;
        } else if (cef.download.state === "paused") {
          subtitle = `下载已暂停 (${cef.download.percent.toFixed(0)}%)`;
        } else {
          subtitle = "已在下载队列中";
        }
      }

      mergedSteam.set(cef.appId, {
        id,
        source: "steam",
        category: "game",
        steamAppId: cef.appId,
        title: existing?.title || cef.title,
        subtitle,
        coverUrl: art.coverUrl,
        heroUrl: art.heroUrl,
        lastPlayedAt: Math.max(existing?.lastPlayedAt ?? 0, cef.lastPlayedAt, localTouch),
        sizeBytes: existing?.sizeBytes ?? cef.sizeBytes,
        installed: isInstalled,
        download: cef.download,
        profile: this.store.getProfile(id)
      });
    }

    const customGames = this.store.getCustomGames().map<GameItem>((cg) => {
      const id = `custom:${cg.id}`;
      const isWili = cg.id === "wiliwili";
      return {
        id,
        source: "custom",
        category: cg.category ?? (isWili ? "media" : "game"),
        mediaKind: isWili ? "wiliwili" : undefined,
        title: cg.title,
        subtitle: cg.subtitle || "本地独立程序",
        coverUrl: cg.coverUrl,
        heroUrl: cg.heroUrl,
        lastPlayedAt: this.store.getLastPlayed(id),
        installed: true,
        profile: this.store.getProfile(id),
        customSpec: cg
      };
    });

    const all = [...this.builtInMediaItems(), ...customGames, ...mergedSteam.values()];
    return all.sort((a, b) => {
      // Keep actively downloading or installed items surfaced naturally ahead of never-installed items unless recently touched
      const aRank = a.download ? 2 : a.installed ? 1 : 0;
      const bRank = b.download ? 2 : b.installed ? 1 : 0;
      if (aRank !== bRank) return bRank - aRank;
      return b.lastPlayedAt - a.lastPlayedAt || a.title.localeCompare(b.title, "zh-CN");
    });
  }

  getSnapshot(): ConsoleStateSnapshot {
    const pad = this.gamepad.status;
    return {
      phase: this.phase,
      tvScreen: this.tv.state,
      gamepadConnected: pad.connected,
      gamepadName: pad.name,
      games: this.listGames(),
      activeSession: this.activeSession ? { ...this.activeSession } : null,
      cast: this.cast.current,
      audio: { ...this.audio.current },
      notice: this.notice
    };
  }

  private emitState(): void {
    const snap = this.getSnapshot();
    for (const listener of this.stateListeners) {
      listener(snap);
    }
  }

  private resolveGamescopeWrapper(): string {
    const candidates = [
      join(this.appRoot, "dist", "bin", "ember-gamescope"),
      join(homedir(), ".local", "bin", "ember-gamescope"),
      join(homedir(), ".local", "bin", "qijian-gamescope")
    ];
    return candidates.find((c) => existsSync(c)) ?? "gamescope";
  }

  async saveCustomGame(spec: CustomGameSpec): Promise<GameItem> {
    this.store.upsertCustomGame(spec);
    this.emitState();
    const found = this.listGames().find((g) => g.id === `custom:${spec.id.replace(/^custom:/, "")}`);
    if (!found) throw new Error("Failed to save custom game");
    return found;
  }

  async removeCustomGame(gameId: string): Promise<void> {
    this.store.removeCustomGame(gameId);
    this.emitState();
  }

  async saveDisplayProfile(gameId: string, profile: GamescopeProfile): Promise<void> {
    this.store.setProfile(gameId, profile);
    this.emitState();
  }

  async downloadSteamGame(appId: string): Promise<{ ok: boolean; message?: string }> {
    console.log(`[ember] downloadSteamGame requested: appId=${appId}`);
    const res = await startSteamGameDownloadViaCef(appId);
    this.notice = res.message;
    await this.syncSteamOwnedLibrary();
    this.emitState();
    return res;
  }

  async pauseSteamDownload(appId: string): Promise<void> {
    await controlSteamDownloadViaCef(appId, "pause");
    await this.syncSteamOwnedLibrary();
    this.emitState();
  }

  async resumeSteamDownload(appId: string): Promise<void> {
    await controlSteamDownloadViaCef(appId, "resume");
    await this.syncSteamOwnedLibrary();
    this.emitState();
  }

  async launchTencentEpisode(cid: string, vid?: string, title = "腾讯视频"): Promise<void> {
    if (this.activeSession && this.activeSession.gameId !== "media:tencent") {
      throw new Error(`请先退出正在运行的《${this.activeSession.title}》`);
    }
    await this.audio.ensureVirtualBus();
    this.store.touchLastPlayed("media:tencent");
    const tencentItem = this.builtInMediaItems().find((x) => x.id === "media:tencent");
    this.activeSession = {
      gameId: "media:tencent",
      title,
      subtitle: "腾讯视频 · 大屏影院模式",
      category: "media",
      coverUrl: tencentItem?.coverUrl,
      heroUrl: tencentItem?.heroUrl,
      startedAt: Date.now(),
      status: "launching",
      statusDetail: "正在载入高清播放器与选集片源…",
      backdropUrl: tencentItem?.heroUrl
    };
    this.emitState();

    await this.media.launchTencentPlayer(cid, vid, title, () => {
      if (this.activeSession?.gameId === "media:tencent") {
        void this.onGameExitedCleanly();
      }
    });

    this.scheduleReconcile(600);
  }

  private async findAlreadyRunningInstance(
    game: GameItem
  ): Promise<{ rootPid?: number; windowConId?: number } | null> {
    const envPids = findPidsByGameEnv(game.id, game.steamAppId).filter((p) => isAnyPidAlive([p]));
    let windows: SwayWindowNode[] = [];
    try {
      windows = await this.sway.getWindows();
    } catch {
      windows = [];
    }

    const fakeSession: ActiveSession = {
      gameId: game.id,
      title: game.title,
      subtitle: game.subtitle,
      category: game.category,
      startedAt: Date.now(),
      status: "running"
    };
    const pidSet = new Set(envPids);
    const matchedWin = windows.find(
      (w) => w.workspace !== "__background" && this.matchesActiveGameWindow(w, fakeSession, pidSet)
    );

    if (matchedWin || envPids.length > 0) {
      return {
        rootPid: matchedWin?.pid ?? envPids[0],
        windowConId: matchedWin?.conId
      };
    }
    return null;
  }

  async launchGame(gameId: string): Promise<void> {
    if (this.activeSession && this.activeSession.gameId === gameId) {
      await this.resumeGame();
      return;
    }
    if (this.activeSession && this.activeSession.status !== "quitting") {
      throw new Error(`请先退出正在运行的《${this.activeSession.title}》`);
    }

    const game = this.listGames().find((g) => g.id === gameId);
    if (!game) throw new Error(`未找到条目: ${gameId}`);

    if (game.source === "steam" && !game.installed && game.steamAppId) {
      await this.downloadSteamGame(game.steamAppId);
      return;
    }

    // Prevent duplicate game instances if an untracked process/window for this game already exists!
    const existing = await this.findAlreadyRunningInstance(game);
    if (existing) {
      console.log(`[ember] adopting already-running instance for ${game.id} (pid=${existing.rootPid}) instead of spawning duplicate`);
      this.store.touchLastPlayed(game.id);
      this.activeSession = {
        gameId: game.id,
        title: game.title,
        subtitle: game.subtitle,
        category: game.category,
        coverUrl: game.coverUrl,
        heroUrl: game.heroUrl,
        startedAt: Date.now(),
        rootPid: existing.rootPid,
        windowConId: existing.windowConId,
        status: "suspended",
        backdropUrl: game.heroUrl ?? game.coverUrl
      };
      await this.resumeGame();
      return;
    }

    this.notice = undefined;
    this.store.touchLastPlayed(game.id);
    this.activeSession = {
      gameId: game.id,
      title: game.title,
      subtitle: game.subtitle,
      category: game.category,
      coverUrl: game.coverUrl,
      heroUrl: game.heroUrl,
      startedAt: Date.now(),
      status: "launching",
      statusDetail:
        game.category === "media"
          ? "正在启动大屏客户端并连接专用音频总线…"
          : "正在初始化图形渲染管线与无线手柄映射，窗口就绪后将自动全屏切入…",
      backdropUrl: game.heroUrl ?? game.coverUrl
    };
    this.emitState();

    const wrapper = this.resolveGamescopeWrapper();
    const gsArgs = buildGamescopeArgs(game.id, game.profile);

    if (game.source === "custom" && game.customSpec) {
      await this.audio.ensureVirtualBus();
      const spec = game.customSpec;
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PULSE_SINK: HTPC_VIRTUAL_SINK,
        ...spec.env,
        EMBER_GAME_ID: game.id
      };

      const cmd = game.profile.enabled ? wrapper : spec.command;
      const args = game.profile.enabled ? [...gsArgs, "--", spec.command, ...spec.args] : spec.args;

      const child = spawn(cmd, args, {
        cwd: existsSync(spec.cwd) ? spec.cwd : homedir(),
        env,
        detached: true,
        stdio: "ignore"
      });
      child.unref();
      if (child.pid) {
        this.activeSession.rootPid = child.pid;
      }
      child.on("exit", () => {
        if (this.activeSession?.gameId === game.id) {
          void this.onGameExitedCleanly();
        }
      });
    } else if (game.source === "steam" && game.steamAppId) {
      await this.audio.ensureVirtualBus();
      const launchOpts = composeSteamLaunchOptions(wrapper, gsArgs, game.profile.enabled);
      const viaCef = await launchSteamGameViaCef(game.steamAppId, launchOpts);
      if (!viaCef) {
        const child = spawn("/usr/games/steam", ["-applaunch", game.steamAppId], {
          env: {
            ...process.env,
            PULSE_SINK: HTPC_VIRTUAL_SINK,
            EMBER_GAME_ID: game.id
          },
          detached: true,
          stdio: "ignore"
        });
        child.unref();
      }
    }

    if (this.launchWatchTimer) clearTimeout(this.launchWatchTimer);
    this.launchWatchTimer = setTimeout(() => {
      this.scheduleReconcile(0, true);
    }, 45_000);

    this.scheduleReconcile(800);
  }

  private matchesActiveGameWindow(win: SwayWindowNode, session: ActiveSession, descendantPids: Set<number>): boolean {
    if (win.name === "Ember Console") return false;
    if (session.gameId === "media:tencent") {
      return win.name.startsWith("EmberPlayer:");
    }
    if (win.emberGameId && win.emberGameId === session.gameId) return true;
    if (win.pid && descendantPids.has(win.pid) && win.workspace !== "__background") return true;

    if (session.gameId.startsWith("steam:")) {
      const appId = session.gameId.slice("steam:".length);
      if (win.steamAppId === appId) return true;
      if (
        win.workspace === "game" &&
        (win.windowClass?.toLowerCase() === "gamescope" || win.appId?.toLowerCase() === "gamescope")
      ) {
        return true;
      }
    }
    if (session.gameId.startsWith("custom:")) {
      if (
        win.workspace === "game" &&
        (win.windowClass?.toLowerCase() === "gamescope" || win.appId?.toLowerCase() === "gamescope")
      ) {
        return true;
      }
      const game = this.listGames().find((g) => g.id === session.gameId);
      const matchers = game?.customSpec?.windowMatch ?? [];
      const candidates = [win.appId?.toLowerCase(), win.windowClass?.toLowerCase(), win.name.toLowerCase()].filter(
        Boolean
      ) as string[];
      if (matchers.some((m) => candidates.some((c) => c.includes(m.toLowerCase())))) return true;
    }
    return false;
  }

  private async reconcileSwayWindows(checkLaunchTimeout = false): Promise<void> {
    if (!this.activeSession) return;
    let windows: SwayWindowNode[];
    try {
      windows = await this.sway.getWindows();
    } catch {
      return;
    }
    const session = this.activeSession;
    if (!session) return;

    const descendantPids = new Set(this.collectActiveGamePids());
    const gameWin = windows.find((w) => this.matchesActiveGameWindow(w, session, descendantPids));

    if (gameWin) {
      if (this.launchWatchTimer) {
        clearTimeout(this.launchWatchTimer);
        this.launchWatchTimer = null;
      }
      session.windowConId = gameWin.conId;
      if (gameWin.pid && !session.rootPid && session.gameId !== "media:tencent") {
        session.rootPid = gameWin.pid;
      }
      // Only move to workspace game if mapped onto another workspace (e.g. home).
      // Do NOT re-force fullscreen on every event (avoids fighting Cemu fullscreen.ts or multi-window ping-pong).
      if (gameWin.workspace !== "game") {
        await this.sway.moveWindowToGameFullscreen(gameWin.conId);
      }
      if (session.status === "launching") {
        session.status = "running";
        session.statusDetail = undefined;
        this.phase = "in-game";
        await this.sway.activateWorkspace("game");
        this.emitState();
      }
      return;
    }

    if (session.status === "running" || session.status === "quitting") {
      if (session.gameId !== "media:tencent" && isAnyPidAlive(descendantPids)) {
        // Transient Sway output HPD transition (e.g. TV waking HDMI-A-1) while game process is still alive:
        // keep session tracked and re-verify shortly instead of orphaning the live game!
        this.scheduleReconcile(1500);
        return;
      }
      await this.onGameExitedCleanly();
    } else if (checkLaunchTimeout && session.status === "launching") {
      if (session.gameId === "media:tencent" && !this.media.hasTencentWindow) {
        await this.onGameExitedCleanly();
        return;
      }
      const pids = this.collectActiveGamePids();
      if (!isAnyPidAlive(pids)) {
        this.notice = `《${session.title}》未检测到窗口，已返回主机桌面`;
        await this.onGameExitedCleanly();
      }
    }
  }

  private collectActiveGamePids(): number[] {
    if (!this.activeSession || this.activeSession.gameId === "media:tencent") return [];
    const set = new Set<number>();
    if (this.activeSession.rootPid) {
      for (const p of collectProcessTreePids(this.activeSession.rootPid)) set.add(p);
    }
    const steamAppId = this.activeSession.gameId.startsWith("steam:")
      ? this.activeSession.gameId.slice("steam:".length)
      : undefined;
    for (const p of findPidsByGameEnv(this.activeSession.gameId, steamAppId)) {
      set.add(p);
    }
    return [...set];
  }

  private async captureBackdropIfPossible(): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync("grim", ["-t", "jpeg", "-q", "75", "-"], {
        encoding: "buffer",
        timeout: 1200,
        maxBuffer: 8 * 1024 * 1024
      });
      if (stdout && stdout.length > 256) {
        this.latestCaptureBuffer = stdout;
        return `ember-asset://capture/latest?ts=${Date.now()}`;
      }
    } catch {
      // fall back to artwork
    }
    return this.activeSession?.heroUrl ?? this.activeSession?.coverUrl;
  }

  private async onIncomingCastStarted(): Promise<void> {
    await this.audio.ensureVirtualBus();
    this.store.touchLastPlayed("media:cast");

    // Auto-wake Xiaomi TV if sleeping when user casts from phone!
    if (this.phase === "sleeping") {
      await this.wakeTv("manual");
    }

    // Safely suspend any running game on workspace game so progress is preserved without quitting!
    if (this.activeSession && this.activeSession.status === "running") {
      if (this.activeSession.gameId === "media:tencent") {
        await this.media.setTencentPaused(true);
        this.activeSession.status = "suspended";
      } else {
        await this.audio.setGameTreeMuted(this.activeSession.rootPid, true);
        signalProcessSet(this.collectActiveGamePids(), "SIGSTOP");
        this.activeSession.status = "suspended";
      }
    }

    this.castInForeground = true;
    this.phase = "in-game";
    await this.sway.activateWorkspace("cast");
    setTimeout(() => {
      if (this.castInForeground && this.phase === "in-game") {
        void this.sway.activateWorkspace("cast");
      }
    }, 450);
    this.emitState();
  }

  async controlCast(action: "toggle" | "pause" | "resume" | "stop" | "focus", _value?: number): Promise<void> {
    switch (action) {
      case "focus":
        if (!this.cast.current.active) return;
        this.castInForeground = true;
        this.cast.resume();
        this.phase = "in-game";
        await this.sway.activateWorkspace("cast");
        this.emitState();
        break;
      case "toggle":
        this.cast.togglePause();
        break;
      case "pause":
        this.cast.pause();
        break;
      case "resume":
        this.cast.resume();
        break;
      case "stop":
        await this.cast.stopCasting();
        break;
    }
  }

  async openQuickMenu(): Promise<void> {
    console.log(
      `[ember] openQuickMenu (phase=${this.phase}, active=${this.activeSession?.gameId ?? "none"}, cast=${this.cast.current.active})`
    );
    if (this.phase === "in-game" && this.castInForeground && this.cast.current.active) {
      this.cast.pause();
      this.phase = "quick-menu";
      this.gamepad.rumble("tap");
      await this.sway.activateWorkspace("home");
      this.emitState();
      return;
    }

    if (!this.activeSession && !this.cast.current.active) {
      this.phase = this.phase === "quick-menu" ? "home" : "quick-menu";
      this.gamepad.rumble("tap");
      await this.sway.activateWorkspace("home");
      this.emitState();
      return;
    }

    if (this.phase === "in-game" && this.activeSession) {
      const backdrop = await this.captureBackdropIfPossible();
      if (this.activeSession.gameId === "media:tencent") {
        await this.media.setTencentPaused(true);
        this.activeSession.status = "suspended";
      } else {
        const game = this.listGames().find((g) => g.id === this.activeSession!.gameId);
        const shouldFreeze = (game?.profile.suspendPolicy ?? "freeze") === "freeze";
        await this.audio.setGameTreeMuted(this.activeSession.rootPid, true);
        if (shouldFreeze) {
          signalProcessSet(this.collectActiveGamePids(), "SIGSTOP");
          this.activeSession.status = "suspended";
        }
      }
      if (backdrop) this.activeSession.backdropUrl = backdrop;
      this.phase = "quick-menu";
      this.gamepad.rumble("tap");
      await this.sway.activateWorkspace("home");
      this.emitState();
    } else if (this.phase === "quick-menu") {
      // If the user just woke the console from sleep via a Guide button press, ignore the trailing
      // keyup toggle-quick-menu so the Quick Menu stays open instead of auto-resuming onto a dark TV.
      if (Date.now() - this.lastWokeFromSleepAt < 1200) {
        return;
      }
      if (this.castInForeground && this.cast.current.active) {
        await this.controlCast("focus");
      } else if (this.activeSession) {
        await this.resumeGame();
      } else {
        await this.returnHomeKeepSuspended();
      }
    } else if (this.phase === "home") {
      this.phase = "quick-menu";
      this.gamepad.rumble("tap");
      this.emitState();
    }
  }

  async returnHomeKeepSuspended(): Promise<void> {
    this.phase = "home";
    await this.sway.activateWorkspace("home");
    this.emitState();
  }

  async resumeGame(): Promise<void> {
    if (!this.activeSession) {
      this.phase = "home";
      this.emitState();
      return;
    }
    if (this.cast.current.active) {
      this.cast.pause();
    }
    this.castInForeground = false;

    if (this.activeSession.gameId === "media:tencent") {
      await this.media.setTencentPaused(false);
    } else {
      const pids = this.collectActiveGamePids();
      signalProcessSet(pids, "SIGCONT");
      await this.audio.setGameTreeMuted(this.activeSession.rootPid, false);
    }
    this.activeSession.status = "running";
    this.phase = "in-game";
    await this.sway.activateWorkspace("game");
    this.emitState();
  }

  async quitGame(force = false): Promise<void> {
    if (!this.activeSession) return;
    const session = this.activeSession;
    session.status = "quitting";
    this.emitState();

    if (session.gameId === "media:tencent") {
      this.media.closeTencentWindow();
      await this.onGameExitedCleanly();
      return;
    }

    const initialPids = this.collectActiveGamePids();
    signalProcessSet(initialPids, "SIGCONT");
    await this.audio.setGameTreeMuted(session.rootPid, false);

    if (!force && session.windowConId) {
      await this.sway.closeWindow(session.windowConId).catch(() => {});
      const exitedGracefully = await waitUntilExited(() => this.collectActiveGamePids(), 2800);
      if (exitedGracefully) {
        await this.onGameExitedCleanly();
        return;
      }
    }

    signalProcessSet(this.collectActiveGamePids(), "SIGTERM");
    if (!force) {
      const exitedAfterTerm = await waitUntilExited(() => this.collectActiveGamePids(), 1500);
      if (exitedAfterTerm) {
        await this.onGameExitedCleanly();
        return;
      }
    }

    signalProcessSet(this.collectActiveGamePids(), "SIGKILL");
    await new Promise((r) => setTimeout(r, 200));
    await this.onGameExitedCleanly();
  }

  private async onGameExitedCleanly(): Promise<void> {
    if (this.launchWatchTimer) {
      clearTimeout(this.launchWatchTimer);
      this.launchWatchTimer = null;
    }
    await this.audio.setGameTreeMuted(undefined, false);
    this.activeSession = null;
    this.latestCaptureBuffer = null;
    if (this.phase !== "sleeping") {
      this.phase = "home";
      await this.sway.activateWorkspace("home");
    }
    this.emitState();
  }

  async sleepAndPause(reason: "chord" | "dock" | "manual" = "manual"): Promise<void> {
    console.log(`[ember] sleepAndPause triggered (reason=${reason}, phase=${this.phase})`);
    if (reason !== "dock") {
      this.gamepad.rumble("sleep");
    }
    this.gamepad.machine.markJustSlept(Date.now(), 2500);

    if (this.cast.current.active) {
      this.cast.pause();
      await this.sway.activateWorkspace("home");
    }

    if (this.activeSession && this.activeSession.status === "running") {
      const backdrop = await this.captureBackdropIfPossible();
      if (this.activeSession.gameId === "media:tencent") {
        await this.media.setTencentPaused(true);
        this.activeSession.status = "suspended";
      } else {
        const game = this.listGames().find((g) => g.id === this.activeSession!.gameId);
        const shouldFreeze = (game?.profile.suspendPolicy ?? "freeze") === "freeze";
        await this.audio.setGameTreeMuted(this.activeSession.rootPid, true);
        if (shouldFreeze) {
          signalProcessSet(this.collectActiveGamePids(), "SIGSTOP");
          this.activeSession.status = "suspended";
        }
      }
      if (backdrop) this.activeSession.backdropUrl = backdrop;
      await this.sway.activateWorkspace("home");
    }

    this.phase = "sleeping";
    this.emitState();
    const tvNext = await this.tv.setScreen("off");
    console.log(`[ember] TV screen -> ${tvNext} (sleep complete)`);
    this.emitState();
  }

  async wakeTv(reason: "hotplug" | "activity" | "manual" = "manual"): Promise<void> {
    console.log(`[ember] wakeTv triggered (reason=${reason}, phase=${this.phase})`);
    const wasSleeping = this.phase === "sleeping";
    if (wasSleeping) {
      this.lastWokeFromSleepAt = Date.now();
      this.phase = this.activeSession ? "quick-menu" : "home";
      this.emitState();
      void this.sway.activateWorkspace("home");
    }

    if (reason === "hotplug" || reason === "manual") {
      this.gamepad.rumble("wake", reason === "hotplug" ? 450 : 0);
      const tvNext = await this.tv.setScreen("on", true);
      console.log(`[ember] TV screen -> ${tvNext} (wake reason=${reason})`);
    } else {
      const liveTv = wasSleeping ? "OFF" : await this.tv.queryStatus();
      if (wasSleeping || liveTv !== "ON") {
        this.gamepad.rumble("wake");
        const tvNext = await this.tv.setScreen("on", true);
        console.log(`[ember] TV screen -> ${tvNext} (wake reason=activity)`);
      }
    }
    this.emitState();
  }

  async adjustVolume(target: "htpc" | "tv", deltaPercent: number) {
    if (target === "tv") {
      const steps = deltaPercent > 0 ? 1 : -1;
      await this.tv.adjustTvVolume(steps);
      return this.audio.current;
    }
    const next = await this.audio.adjustVolume(deltaPercent);
    this.emitState();
    return next;
  }

  async toggleMute() {
    const next = await this.audio.toggleMute();
    this.emitState();
    return next;
  }

  async openSteamClient(): Promise<void> {
    const child = spawn("/usr/games/steam", ["steam://open/bigpicture"], {
      detached: true,
      stdio: "ignore"
    });
    child.unref();
    this.notice = "正在唤起 Steam 大屏幕界面（随时按手柄西瓜键可切回 Ember 主机桌面）";
    this.emitState();
  }

  private async handleGamepadSignal(sig: GamepadSignal): Promise<void> {
    switch (sig.kind) {
      case "wake":
        await this.wakeTv(sig.reason);
        break;
      case "toggle-quick-menu":
        if (this.phase === "sleeping") {
          await this.wakeTv("manual");
        } else {
          await this.openQuickMenu();
        }
        break;
      case "sleep-and-pause":
        await this.sleepAndPause(sig.reason);
        break;
      case "nav":
        if (this.phase === "in-game" && this.castInForeground && this.cast.current.active) {
          if (sig.action === "cancel") {
            await this.openQuickMenu();
          } else {
            this.cast.handleGamepadNav(sig.action);
          }
          return;
        }
        if (this.phase === "in-game" && this.activeSession?.gameId === "media:tencent") {
          if (sig.action === "cancel") {
            await this.openQuickMenu();
          } else {
            await this.media.sendTencentNav(sig.action);
          }
          return;
        }
        for (const listener of this.navListeners) {
          listener(sig.action);
        }
        break;
    }
  }
}
