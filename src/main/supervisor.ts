import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  ActiveSession,
  ConsolePhase,
  ConsoleStateSnapshot,
  CustomGameSpec,
  GameItem,
  GamescopeProfile,
  NavAction
} from "../shared/ipc";
import { AudioBusCtl, HTPC_VIRTUAL_SINK } from "./audio";
import { GamepadEngine, resolveDefaultRumbleBinary, type GamepadSignal } from "./gamepad";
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
  launchSteamGameViaCef,
  scanInstalledSteamGames
} from "./steam";
import { ConfigStore } from "./store";
import { SwayClient, type SwayWindowNode } from "./sway";
import { TvPowerCtl } from "./tv-power";

const execFileAsync = promisify(execFile);

export class ConsoleSupervisor {
  private readonly store: ConfigStore;
  private readonly sway: SwayClient;
  private readonly audio: AudioBusCtl;
  private readonly tv: TvPowerCtl;
  private readonly gamepad: GamepadEngine;

  private phase: ConsolePhase = "home";
  private activeSession: ActiveSession | null = null;
  private latestCaptureBuffer: Buffer | null = null;
  private notice: string | undefined;
  private launchWatchTimer: ReturnType<typeof setTimeout> | null = null;
  private stateListeners = new Set<(state: ConsoleStateSnapshot) => void>();
  private navListeners = new Set<(nav: NavAction) => void>();

  constructor(private readonly appRoot: string) {
    this.store = new ConfigStore(undefined, appRoot);
    this.sway = new SwayClient(() => process.env.SWAYSOCK || "/run/user/1000/htpc-sway.sock");
    this.audio = new AudioBusCtl();
    this.tv = new TvPowerCtl();

    this.gamepad = new GamepadEngine(
      {
        isUiActive: () => this.phase === "home" || this.phase === "quick-menu",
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
    this.sway.subscribeEvents(() => {
      void this.reconcileSwayWindows();
    });
    await Promise.allSettled([this.audio.refresh(), this.tv.queryStatus()]);
    this.emitState();
  }

  stop(): void {
    if (this.launchWatchTimer) clearTimeout(this.launchWatchTimer);
    this.gamepad.stop();
    this.sway.stop();
    this.audio.stop();
  }

  onStateChange(cb: (state: ConsoleStateSnapshot) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  onNavInput(cb: (nav: NavAction) => void): () => void {
    this.navListeners.add(cb);
    return () => this.navListeners.delete(cb);
  }

  listGames(): GameItem[] {
    const steamGames = scanInstalledSteamGames().map<GameItem>((sg) => {
      const id = `steam:${sg.appId}`;
      const localTouch = this.store.getLastPlayed(id);
      return {
        id,
        source: "steam",
        steamAppId: sg.appId,
        title: sg.title,
        subtitle: "Steam 游戏",
        coverUrl: sg.coverUrl,
        heroUrl: sg.heroUrl,
        lastPlayedAt: Math.max(sg.lastPlayedAt, localTouch),
        sizeBytes: sg.sizeBytes,
        profile: this.store.getProfile(id)
      };
    });

    const customGames = this.store.getCustomGames().map<GameItem>((cg) => {
      const id = `custom:${cg.id}`;
      return {
        id,
        source: "custom",
        title: cg.title,
        subtitle: cg.subtitle || "本地独立程序",
        coverUrl: cg.coverUrl,
        heroUrl: cg.heroUrl,
        lastPlayedAt: this.store.getLastPlayed(id),
        profile: this.store.getProfile(id),
        customSpec: cg
      };
    });

    return [...customGames, ...steamGames].sort(
      (a, b) => b.lastPlayedAt - a.lastPlayedAt || a.title.localeCompare(b.title, "zh-CN")
    );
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

  async launchGame(gameId: string): Promise<void> {
    if (this.activeSession && this.activeSession.gameId === gameId) {
      await this.resumeGame();
      return;
    }
    if (this.activeSession && this.activeSession.status !== "quitting") {
      throw new Error(`请先退出正在运行的《${this.activeSession.title}》`);
    }

    const game = this.listGames().find((g) => g.id === gameId);
    if (!game) throw new Error(`未找到游戏: ${gameId}`);

    this.notice = undefined;
    this.store.touchLastPlayed(game.id);
    this.activeSession = {
      gameId: game.id,
      title: game.title,
      subtitle: game.subtitle,
      coverUrl: game.coverUrl,
      heroUrl: game.heroUrl,
      startedAt: Date.now(),
      status: "launching",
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
      const launchOpts = composeSteamLaunchOptions(wrapper, gsArgs, game.profile.enabled);
      const viaCef = await launchSteamGameViaCef(game.steamAppId, launchOpts);
      if (!viaCef) {
        const child = spawn("/usr/games/steam", ["-applaunch", game.steamAppId], {
          env: {
            ...process.env,
            EMBER_GAME_ID: game.id
          },
          detached: true,
          stdio: "ignore"
        });
        child.unref();
      }
    }

    // Timeout guard if window never maps within 45s
    if (this.launchWatchTimer) clearTimeout(this.launchWatchTimer);
    this.launchWatchTimer = setTimeout(() => {
      void this.reconcileSwayWindows(true);
    }, 45_000);

    setTimeout(() => {
      void this.reconcileSwayWindows();
    }, 800);
  }

  private matchesActiveGameWindow(win: SwayWindowNode, session: ActiveSession): boolean {
    if (win.workspace !== "game") return false;
    if (win.emberGameId && win.emberGameId === session.gameId) return true;
    if (session.gameId.startsWith("steam:")) {
      const appId = session.gameId.slice("steam:".length);
      if (win.steamAppId === appId) return true;
      if (win.windowClass?.toLowerCase() === "gamescope" || win.appId?.toLowerCase() === "gamescope") return true;
    }
    if (session.gameId.startsWith("custom:")) {
      if (win.windowClass?.toLowerCase() === "gamescope" || win.appId?.toLowerCase() === "gamescope") return true;
      const game = this.listGames().find((g) => g.id === session.gameId);
      const matchers = game?.customSpec?.windowMatch ?? [];
      const candidates = [win.appId?.toLowerCase(), win.windowClass?.toLowerCase()].filter(Boolean) as string[];
      if (matchers.some((m) => candidates.includes(m.toLowerCase()))) return true;
    }
    return false;
  }

  private async reconcileSwayWindows(checkLaunchTimeout = false): Promise<void> {
    if (!this.activeSession) return;
    const windows = await this.sway.getWindows();
    const session = this.activeSession;
    if (!session) return;

    const gameWin = windows.find((w) => this.matchesActiveGameWindow(w, session));

    if (gameWin) {
      if (this.launchWatchTimer) {
        clearTimeout(this.launchWatchTimer);
        this.launchWatchTimer = null;
      }
      session.windowConId = gameWin.conId;
      if (gameWin.pid && !session.rootPid) {
        session.rootPid = gameWin.pid;
      }
      if (session.status === "launching") {
        session.status = "running";
        this.phase = "in-game";
        await this.sway.activateWorkspace("game");
        this.emitState();
      }
      return;
    }

    // Window disappeared after running -> game exited!
    if (session.status === "running" || session.status === "quitting") {
      await this.onGameExitedCleanly();
    } else if (checkLaunchTimeout && session.status === "launching") {
      const pids = this.collectActiveGamePids();
      if (!isAnyPidAlive(pids)) {
        this.notice = `《${session.title}》未检测到游戏窗口，已返回桌面`;
        await this.onGameExitedCleanly();
      }
    }
  }

  private collectActiveGamePids(): number[] {
    if (!this.activeSession) return [];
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
      // grim is optional; fall back to game hero/cover artwork seamlessly
    }
    return this.activeSession?.heroUrl ?? this.activeSession?.coverUrl;
  }

  async openQuickMenu(): Promise<void> {
    console.log(`[ember] openQuickMenu (phase=${this.phase}, active=${this.activeSession?.gameId ?? "none"})`);
    if (!this.activeSession) {
      // Even without a game running, pressing Guide opens the system quick drawer!
      this.phase = this.phase === "quick-menu" ? "home" : "quick-menu";
      this.gamepad.rumble("tap");
      await this.sway.activateWorkspace("home");
      this.emitState();
      return;
    }

    if (this.phase === "in-game") {
      const backdrop = await this.captureBackdropIfPossible();
      const game = this.listGames().find((g) => g.id === this.activeSession!.gameId);
      const shouldFreeze = (game?.profile.suspendPolicy ?? "freeze") === "freeze";

      await this.audio.setGameTreeMuted(this.activeSession.rootPid, true);
      if (shouldFreeze) {
        const pids = this.collectActiveGamePids();
        signalProcessSet(pids, "SIGSTOP");
        this.activeSession.status = "suspended";
      }
      if (backdrop) this.activeSession.backdropUrl = backdrop;
      this.phase = "quick-menu";
      this.gamepad.rumble("tap");
      await this.sway.activateWorkspace("home");
      this.emitState();
    } else if (this.phase === "quick-menu") {
      await this.resumeGame();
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

    const pids = this.collectActiveGamePids();
    signalProcessSet(pids, "SIGCONT");
    await this.audio.setGameTreeMuted(this.activeSession.rootPid, false);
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

    // Always SIGCONT first so a frozen process can flush saves on WM_DELETE_WINDOW / SIGTERM!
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

    // Stage 2: SIGTERM across the entire descendant tree
    signalProcessSet(this.collectActiveGamePids(), "SIGTERM");
    if (!force) {
      const exitedAfterTerm = await waitUntilExited(() => this.collectActiveGamePids(), 1500);
      if (exitedAfterTerm) {
        await this.onGameExitedCleanly();
        return;
      }
    }

    // Stage 3: Guaranteed SIGKILL cleanup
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
    // 1. Tactile confirmation when controller is still in hand (chord/manual)
    if (reason !== "dock") {
      this.gamepad.rumble("sleep");
    }
    this.gamepad.machine.markJustSlept(Date.now(), 2500);

    // 2. If currently in-game, freeze the game and switch to home (so waking up lands safely on the paused drawer!)
    if (this.activeSession && this.activeSession.status === "running") {
      const backdrop = await this.captureBackdropIfPossible();
      const game = this.listGames().find((g) => g.id === this.activeSession!.gameId);
      const shouldFreeze = (game?.profile.suspendPolicy ?? "freeze") === "freeze";
      await this.audio.setGameTreeMuted(this.activeSession.rootPid, true);
      if (shouldFreeze) {
        signalProcessSet(this.collectActiveGamePids(), "SIGSTOP");
        this.activeSession.status = "suspended";
      }
      if (backdrop) this.activeSession.backdropUrl = backdrop;
      await this.sway.activateWorkspace("home");
    }

    // 3. Turn off Xiaomi TV backlight via Groot ADB (keep Sway HDMI signal alive for 0s wake!)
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
      // Immediately unlock UI navigation before awaiting network/ADB round-trip
      this.phase = this.activeSession ? "quick-menu" : "home";
      this.emitState();
      void this.sway.activateWorkspace("home");
    }

    if (reason === "hotplug" || reason === "manual") {
      // Delay rumble 450ms on hotplug so 8BitDo 2.4GHz RF handshake finishes before FF_RUMBLE packet is sent
      this.gamepad.rumble("wake", reason === "hotplug" ? 450 : 0);
      const tvNext = await this.tv.setScreen("on", true);
      console.log(`[ember] TV screen -> ${tvNext} (wake reason=${reason})`);
    } else {
      // Activity wake (button/stick after idle): check live TV state if not already marked sleeping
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
    // Temporarily bring Steam window to workspace game / foreground so user can download/manage games, or launch Big Picture
    const child = spawn("/usr/games/steam", ["steam://open/bigpicture"], {
      detached: true,
      stdio: "ignore"
    });
    child.unref();
    this.notice = "正在唤起 Steam 客户端界面（随时按手柄西瓜键可切回 Ember 主机桌面）";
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
        for (const listener of this.navListeners) {
          listener(sig.action);
        }
        break;
    }
  }
}
