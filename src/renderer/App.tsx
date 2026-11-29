import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Cast,
  Download,
  Flame,
  Gamepad2,
  Loader2,
  Moon,
  Music2,
  Pause,
  PauseCircle,
  Play,
  Plus,
  Power,
  Settings2,
  Sliders,
  Sparkles,
  Tv,
  Tv2,
  Volume2,
  VolumeX,
  XCircle
} from "lucide-react";
import {
  DEFAULT_GAMESCOPE_PROFILE,
  type ConsoleStateSnapshot,
  type CustomGameSpec,
  type GameItem,
  type GamescopeProfile,
  type LyricLine,
  type MediaCardItem,
  type NavAction
} from "../shared/ipc";
import { CastView } from "./CastView";
import { QishuiView } from "./QishuiView";
import { TencentView } from "./TencentView";

type CategoryTab = "all" | "media" | "custom" | "steam";

const TABS: { key: CategoryTab; label: string }[] = [
  { key: "all", label: "全部内容" },
  { key: "media", label: "影音与音乐" },
  { key: "custom", label: "主机与模拟器" },
  { key: "steam", label: "Steam 游戏库" }
];

function formatDuration(startedAtMs: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(0)} MB`;
}

function formatSpeed(bps?: number): string {
  if (!bps || bps <= 0) return "";
  const mbps = bps / (1024 * 1024);
  if (mbps >= 1) return `${mbps.toFixed(1)} MB/s`;
  return `${Math.round(bps / 1024)} KB/s`;
}

export function App() {
  const [snap, setSnap] = useState<ConsoleStateSnapshot>({
    phase: "home",
    tvScreen: "UNKNOWN",
    gamepadConnected: false,
    games: [],
    activeSession: null,
    cast: {
      online: false,
      deviceName: "Ember投屏",
      ip: "127.0.0.1",
      port: 9960,
      active: false,
      phase: "idle",
      title: "等待手机投屏",
      position: 0,
      duration: 0,
      volume: 85,
      muted: false
    },
    audio: { sinkName: "栖间 HTPC", volumePercent: 65, muted: false }
  });

  const [tab, setTab] = useState<CategoryTab>("all");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [subView, setSubView] = useState<"none" | "qishui" | "tencent" | "cast">("none");
  const [drawerOpenLocal, setDrawerOpenLocal] = useState(false);
  const [drawerIndex, setDrawerIndex] = useState(0);
  const [profileModalGame, setProfileModalGame] = useState<GameItem | null>(null);
  const [draftProfile, setDraftProfile] = useState<GamescopeProfile>(DEFAULT_GAMESCOPE_PROFILE);
  const [profileRow, setProfileRow] = useState(0);
  const [customModalOpen, setCustomModalOpen] = useState(false);
  const [clock, setClock] = useState("");
  const [, setTick] = useState(0);

  // Persistent Qishui Music Audio Player (continues playing seamlessly across views!)
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const playlistRef = useRef<MediaCardItem[]>([]);
  const [musicState, setMusicState] = useState<{
    song: MediaCardItem | null;
    playing: boolean;
    currentTime: number;
    duration: number;
    qualityLabel: string;
    lyrics: LyricLine[];
  }>({
    song: null,
    playing: false,
    currentTime: 0,
    duration: 0,
    qualityLabel: "",
    lyrics: []
  });

  // Custom game form state
  const [formId, setFormId] = useState("");
  const [formTitle, setFormTitle] = useState("");
  const [formSubtitle, setFormSubtitle] = useState("");
  const [formCommand, setFormCommand] = useState("");
  const [formArgs, setFormArgs] = useState("");
  const [formCwd, setFormCwd] = useState("");

  useEffect(() => {
    const updateTime = () => {
      const d = new Date();
      setClock(`${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`);
      setTick((t) => t + 1);
    };
    updateTime();
    const id = setInterval(updateTime, 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!window.ember) return;
    window.ember.getState().then(setSnap).catch(() => {});
    const offState = window.ember.onStateChange((next) => {
      setSnap(next);
      if (next.phase === "quick-menu") {
        setDrawerOpenLocal(true);
        setDrawerIndex(0);
      } else if (next.phase === "in-game") {
        setDrawerOpenLocal(false);
        // Pause background music automatically when entering a fullscreen game/video
        if (audioRef.current && !audioRef.current.paused) {
          audioRef.current.pause();
        }
      } else if (next.phase === "sleeping") {
        if (audioRef.current && !audioRef.current.paused) {
          audioRef.current.pause();
        }
      }
    });
    return () => offState();
  }, []);

  const handlePlaySong = useCallback(async (song: MediaCardItem, list: MediaCardItem[]) => {
    playlistRef.current = list;
    const stream = await window.ember.mediaPlaySong(song.id);
    const el = audioRef.current;
    if (!el) return;
    el.src = stream.streamUrl;
    setMusicState({
      song,
      playing: true,
      currentTime: 0,
      duration: stream.duration,
      qualityLabel: stream.qualityLabel,
      lyrics: stream.lyrics
    });
    await el.play().catch(() => {});
  }, []);

  const handleToggleMusic = useCallback(() => {
    const el = audioRef.current;
    if (!el || !musicState.song) return;
    if (el.paused) {
      void el.play().catch(() => {});
    } else {
      el.pause();
    }
  }, [musicState.song]);

  const isDrawerOpen = snap.phase === "quick-menu" || drawerOpenLocal;
  const isLaunching = snap.activeSession?.status === "launching";

  const filteredGames = useMemo(() => {
    if (tab === "media") return snap.games.filter((g) => g.category === "media");
    if (tab === "custom") return snap.games.filter((g) => g.source === "custom" && g.category === "game");
    if (tab === "steam") return snap.games.filter((g) => g.source === "steam");
    return snap.games;
  }, [snap.games, tab]);

  useEffect(() => {
    if (selectedIndex >= filteredGames.length && filteredGames.length > 0) {
      setSelectedIndex(filteredGames.length - 1);
    }
  }, [filteredGames.length, selectedIndex]);

  const focusedGame = filteredGames[selectedIndex] ?? snap.games[0] ?? null;

  const cardRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  useEffect(() => {
    cardRefs.current.get(selectedIndex)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selectedIndex, tab]);

  const openProfileEditor = useCallback((game: GameItem) => {
    if (game.source === "media") return;
    setProfileModalGame(game);
    setDraftProfile({ ...game.profile });
    setProfileRow(0);
  }, []);

  const activateItem = useCallback((game: GameItem) => {
    if (game.id === "media:cast") {
      setSubView("cast");
      return;
    }
    if (game.id === "media:qishui") {
      setSubView("qishui");
      return;
    }
    if (game.id === "media:tencent") {
      setSubView("tencent");
      return;
    }
    if (game.source === "steam" && !game.installed && game.steamAppId) {
      if (game.download?.state === "downloading") {
        void window.ember.pauseSteamDownload(game.steamAppId);
      } else if (game.download?.state === "paused") {
        void window.ember.resumeSteamDownload(game.steamAppId);
      } else {
        void window.ember.downloadSteamGame(game.steamAppId);
      }
      return;
    }
    void window.ember.launchGame(game.id);
  }, []);

  const closeDrawer = useCallback(async () => {
    setDrawerOpenLocal(false);
    if (snap.phase === "quick-menu") {
      if (snap.cast.active) {
        await window.ember.castControl("focus");
      } else if (snap.activeSession) {
        await window.ember.resumeGame();
      } else {
        await window.ember.returnHomeKeepSuspended();
      }
    }
  }, [snap.phase, snap.cast.active, snap.activeSession]);

  const drawerActions = useMemo(() => {
    const hasCast = Boolean(snap.cast.active);
    const hasGame = Boolean(snap.activeSession);
    const isQuitting = snap.activeSession?.status === "quitting";
    const items: {
      id: string;
      label: string;
      sub?: string;
      danger?: boolean;
      onConfirm?: () => void;
      onLeftRight?: (dir: -1 | 1) => void;
    }[] = [];

    if (hasCast) {
      items.push({
        id: "cast-resume",
        label: "返回投屏画面",
        sub: `正在投屏：《${snap.cast.title}》`,
        onConfirm: () => {
          setDrawerOpenLocal(false);
          void window.ember.castControl("focus");
        }
      });
      items.push({
        id: "cast-stop",
        label: "结束手机投屏",
        sub: "关闭当前投屏画面并返回主机桌面",
        danger: true,
        onConfirm: () => {
          setDrawerOpenLocal(false);
          void window.ember.castControl("stop");
        }
      });
    }

    if (hasGame) {
      items.push({
        id: "resume",
        label: snap.activeSession?.category === "media" ? "继续播放" : "继续游戏",
        sub: `立即切回《${snap.activeSession!.title}》`,
        onConfirm: () => void window.ember.resumeGame()
      });
    }
    items.push({
      id: "sleep",
      label: hasGame ? "关屏并冻结挂起" : "关闭电视屏幕待机",
      sub: hasGame ? "进程零功耗定格，拿起手柄秒恢复" : "小米电视进入低功耗息屏，拿起手柄自动点亮",
      onConfirm: () => {
        setDrawerOpenLocal(false);
        void window.ember.sleepAndPause();
      }
    });
    items.push({
      id: "htpc-vol",
      label: `主机音量 · ${snap.audio.muted ? "已静音" : `${snap.audio.volumePercent}%`}`,
      sub: "左右键增减音量，按 A 切换静音（独立虚拟总线）",
      onConfirm: () => void window.ember.toggleMute(),
      onLeftRight: (dir) => void window.ember.adjustVolume("htpc", dir * 5)
    });
    items.push({
      id: "tv-vol",
      label: "小米电视硬件音量",
      sub: "左右键通过原生 ADB 直接调节电视扬声器",
      onLeftRight: (dir) => void window.ember.adjustVolume("tv", dir)
    });
    if (hasGame) {
      items.push({
        id: "home-suspend",
        label: "暂离回主机桌面",
        sub: "保持当前任务在后台挂起，浏览桌面其他内容",
        onConfirm: () => {
          setDrawerOpenLocal(false);
          void window.ember.returnHomeKeepSuspended();
        }
      });
      items.push({
        id: "quit",
        label: isQuitting ? "立即强制结束进程 (SIGKILL)" : snap.activeSession?.category === "media" ? "关闭当前应用" : "退出游戏",
        sub: isQuitting ? "立即强制清理整棵进程树" : "安全存档关闭，超时 3 秒自动强退兜底",
        danger: true,
        onConfirm: () => void window.ember.quitGame(Boolean(isQuitting))
      });
    } else {
      items.push({
        id: "steam-ui",
        label: "打开 Steam 大屏幕客户端",
        sub: "进入原生 Steam 商店、好友或下载队列详情",
        onConfirm: () => {
          setDrawerOpenLocal(false);
          void window.ember.openSteamClient();
        }
      });
      items.push({
        id: "close-drawer",
        label: "收起侧边栏",
        onConfirm: () => void closeDrawer()
      });
    }
    return items;
  }, [snap.cast.active, snap.cast.title, snap.activeSession, snap.audio, closeDrawer]);

  const handleNavRef = useRef<(nav: NavAction) => void>(() => {});
  handleNavRef.current = (nav: NavAction) => {
    // Launching splash stage: allow B to cancel launch cleanly
    if (isLaunching && !isDrawerOpen) {
      if (nav === "cancel") {
        void window.ember.quitGame(true);
      } else if (nav === "quick-menu") {
        setDrawerOpenLocal(true);
        setDrawerIndex(0);
      }
      return;
    }

    // QuickMenu ALWAYS has highest priority, even on top of Qishui / Tencent subviews!
    if (isDrawerOpen) {
      const count = drawerActions.length;
      if (nav === "cancel" || nav === "quick-menu") {
        void closeDrawer();
        return;
      }
      if (nav === "up") setDrawerIndex((i) => (i - 1 + count) % count);
      else if (nav === "down") setDrawerIndex((i) => (i + 1) % count);
      else if (nav === "left") drawerActions[drawerIndex]?.onLeftRight?.(-1);
      else if (nav === "right") drawerActions[drawerIndex]?.onLeftRight?.(1);
      else if (nav === "confirm") drawerActions[drawerIndex]?.onConfirm?.();
      return;
    }

    // Delegate navigation to Qishui / Tencent subviews when active
    if (subView !== "none") {
      if (nav === "quick-menu") {
        setDrawerOpenLocal(true);
        setDrawerIndex(0);
      }
      return;
    }

    if (customModalOpen) {
      if (nav === "cancel") setCustomModalOpen(false);
      return;
    }

    if (profileModalGame) {
      const rowCount = 7;
      if (nav === "cancel") {
        setProfileModalGame(null);
        return;
      }
      if (nav === "up") setProfileRow((r) => (r - 1 + rowCount) % rowCount);
      else if (nav === "down") setProfileRow((r) => (r + 1) % rowCount);
      else if (nav === "left" || nav === "right" || nav === "confirm") {
        const dir = nav === "left" ? -1 : 1;
        if (profileRow === 6 && nav === "confirm") {
          void window.ember.saveDisplayProfile(profileModalGame.id, draftProfile).then(() => {
            setProfileModalGame(null);
          });
          return;
        }
        setDraftProfile((prev) => {
          const next = { ...prev };
          if (profileRow === 0) next.enabled = !prev.enabled;
          else if (profileRow === 1) {
            const opts: GamescopeProfile["renderResolution"][] = ["720p", "900p", "1080p", "native"];
            next.renderResolution = opts[(opts.indexOf(prev.renderResolution) + dir + opts.length) % opts.length]!;
          } else if (profileRow === 2) {
            const opts: GamescopeProfile["upscaler"][] = ["fsr", "integer", "linear"];
            next.upscaler = opts[(opts.indexOf(prev.upscaler) + dir + opts.length) % opts.length]!;
          } else if (profileRow === 3) {
            next.fsrSharpness = Math.max(0, Math.min(20, prev.fsrSharpness + dir * 2));
          } else if (profileRow === 4) {
            const opts: GamescopeProfile["fpsLimit"][] = [30, 45, 60, 0];
            next.fpsLimit = opts[(opts.indexOf(prev.fpsLimit) + dir + opts.length) % opts.length]!;
          } else if (profileRow === 5) {
            next.mangoHud = !prev.mangoHud;
          }
          return next;
        });
      }
      return;
    }

    // Main Home Grid Navigation (3 large columns!)
    if (nav === "quick-menu") {
      setDrawerOpenLocal(true);
      setDrawerIndex(0);
      return;
    }
    if (nav === "bumper-l" || nav === "bumper-r") {
      const dir = nav === "bumper-l" ? -1 : 1;
      const idx = TABS.findIndex((t) => t.key === tab);
      setTab(TABS[(idx + dir + TABS.length) % TABS.length]!.key);
      setSelectedIndex(0);
      return;
    }
    if (nav === "options" && focusedGame && focusedGame.source !== "media") {
      openProfileEditor(focusedGame);
      return;
    }
    if (nav === "confirm") {
      if (focusedGame) activateItem(focusedGame);
      return;
    }
    if (nav === "cancel" && snap.activeSession) {
      void window.ember.resumeGame();
      return;
    }

    const cols = 3;
    const total = filteredGames.length;
    if (total === 0) return;
    if (nav === "left") setSelectedIndex((i) => Math.max(0, i - 1));
    else if (nav === "right") setSelectedIndex((i) => Math.min(total - 1, i + 1));
    else if (nav === "up") setSelectedIndex((i) => Math.max(0, i - cols));
    else if (nav === "down") setSelectedIndex((i) => Math.min(total - 1, i + cols));
  };

  useEffect(() => {
    if (!window.ember) return;
    const offNav = window.ember.onNavInput((nav) => handleNavRef.current(nav));
    const onKeyDown = (e: KeyboardEvent) => {
      if (customModalOpen && e.key !== "Escape") return;
      const map: Record<string, NavAction> = {
        ArrowUp: "up",
        ArrowDown: "down",
        ArrowLeft: "left",
        ArrowRight: "right",
        Enter: "confirm",
        Escape: "cancel",
        Backspace: "cancel",
        Tab: "quick-menu",
        y: "options",
        Y: "options",
        "[": "bumper-l",
        "]": "bumper-r"
      };
      const mapped = map[e.key];
      if (mapped) {
        e.preventDefault();
        handleNavRef.current(mapped);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      offNav();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [customModalOpen]);

  const handleSaveCustomGame = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formId.trim() || !formTitle.trim() || !formCommand.trim()) return;
    const spec: CustomGameSpec = {
      id: formId.trim(),
      title: formTitle.trim(),
      subtitle: formSubtitle.trim() || "本地自定义程序",
      category: "game",
      command: formCommand.trim(),
      args: formArgs.trim() ? formArgs.trim().split(/\s+/) : [],
      cwd: formCwd.trim() || "/home/yjgbg",
      env: {}
    };
    await window.ember.saveCustomGame(spec);
    setCustomModalOpen(false);
    setFormId("");
    setFormTitle("");
    setFormSubtitle("");
    setFormCommand("");
    setFormArgs("");
    setFormCwd("");
  };

  const renderPrimaryCtaLabel = (game: GameItem): { icon: React.ReactNode; text: string; style: string } => {
    if (snap.activeSession?.gameId === game.id) {
      return {
        icon: <Play className="w-6 h-6 fill-zinc-950" />,
        text: "继续运行中 (A)",
        style: "bg-amber-400 hover:bg-amber-300 text-zinc-950 shadow-amber-400/30"
      };
    }
    if (game.id === "media:qishui" || game.id === "media:tencent" || game.category === "media") {
      return {
        icon: <Play className="w-6 h-6 fill-zinc-950" />,
        text: "打开应用 (A)",
        style: "bg-teal-400 hover:bg-teal-300 text-zinc-950 shadow-teal-400/30"
      };
    }
    if (game.source === "steam" && !game.installed) {
      if (game.download?.state === "downloading") {
        return {
          icon: <Pause className="w-6 h-6 fill-zinc-950" />,
          text: `正在下载 ${game.download.percent.toFixed(0)}% · 按 A 暂停`,
          style: "bg-sky-400 hover:bg-sky-300 text-zinc-950 shadow-sky-400/30"
        };
      }
      if (game.download?.state === "paused") {
        return {
          icon: <Download className="w-6 h-6" />,
          text: `继续下载 ${game.download.percent.toFixed(0)}% (A)`,
          style: "bg-sky-400 hover:bg-sky-300 text-zinc-950 shadow-sky-400/30"
        };
      }
      return {
        icon: <Download className="w-6 h-6" />,
        text: "一键下载安装 (A)",
        style: "bg-sky-400 hover:bg-sky-300 text-zinc-950 shadow-sky-400/30"
      };
    }
    return {
      icon: <Play className="w-6 h-6 fill-zinc-950" />,
      text: "启动游戏 (A)",
      style: "bg-amber-400 hover:bg-amber-300 text-zinc-950 shadow-amber-400/30"
    };
  };

  return (
    <div className="relative w-screen h-screen bg-[#090b10] text-zinc-100 flex flex-col justify-between overflow-hidden">
      {/* Hidden Persistent Audio Element for Qishui Music */}
      <audio
        ref={audioRef}
        onTimeUpdate={(e) => {
          const el = e.currentTarget;
          setMusicState((prev) => ({
            ...prev,
            currentTime: el.currentTime,
            duration: Number.isFinite(el.duration) && el.duration > 0 ? el.duration : prev.duration
          }));
        }}
        onPlay={() => setMusicState((prev) => ({ ...prev, playing: true }))}
        onPause={() => setMusicState((prev) => ({ ...prev, playing: false }))}
        onEnded={() => {
          const list = playlistRef.current;
          const curIdx = list.findIndex((s) => s.id === musicState.song?.id);
          if (curIdx >= 0 && curIdx + 1 < list.length) {
            void handlePlaySong(list[curIdx + 1]!, list);
          } else {
            setMusicState((prev) => ({ ...prev, playing: false }));
          }
        }}
      />

      {/* Ambient Animated Hero Background */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        {focusedGame?.heroUrl && (
          <img
            key={focusedGame.id}
            src={focusedGame.heroUrl}
            alt=""
            className="w-full h-full object-cover opacity-30 scale-105 blur-2xl ember-hero-enter"
          />
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-[#090b10] via-[#090b10]/80 to-[#090b10]/50" />
        <div className="absolute -top-44 -right-44 w-[760px] h-[760px] rounded-full bg-amber-500/10 blur-3xl" />
      </div>

      {/* Top Navigation & System Bar (Scaled Up for 10-Foot TV Viewing) */}
      <header className="relative z-10 flex items-center justify-between px-14 pt-9 pb-4">
        <div className="flex items-center gap-9">
          <div className="flex items-center gap-3.5">
            <div className="w-13 h-13 rounded-2xl bg-gradient-to-br from-amber-400 to-orange-600 flex items-center justify-center shadow-lg shadow-amber-500/30">
              <Flame className="w-8 h-8 text-zinc-950 fill-zinc-950" />
            </div>
            <div>
              <div className="text-2xl font-black tracking-wider text-white leading-none">EMBER</div>
              <div className="text-xs tracking-widest text-amber-400/90 uppercase mt-1 font-semibold">
                Living Room OS
              </div>
            </div>
          </div>

          <nav className="flex items-center gap-2.5 bg-zinc-900/80 border border-white/10 rounded-2xl p-2 backdrop-blur-md">
            <span className="px-3.5 py-1.5 text-sm font-bold text-zinc-300 bg-zinc-800 rounded-xl">LB</span>
            {TABS.map((t) => (
              <button
                key={t.key}
                onClick={() => {
                  setTab(t.key);
                  setSelectedIndex(0);
                }}
                className={`px-6 py-2.5 rounded-xl text-lg font-bold transition-all duration-200 ${
                  tab === t.key
                    ? "bg-amber-400 text-zinc-950 shadow-lg shadow-amber-400/25 scale-[1.02]"
                    : "text-zinc-300 hover:text-white"
                }`}
              >
                {t.label}
              </button>
            ))}
            <span className="px-3.5 py-1.5 text-sm font-bold text-zinc-300 bg-zinc-800 rounded-xl">RB</span>
          </nav>
        </div>

        <div className="flex items-center gap-4">
          {/* Live DLNA / Tencent Cast Status Pill */}
          {snap.cast.active ? (
            <button
              onClick={() => void window.ember.castControl("focus")}
              className="flex items-center gap-2.5 px-4 py-2.5 rounded-2xl bg-sky-500/25 border border-sky-400/50 text-sky-100 text-base font-bold animate-pulse hover:bg-sky-500/35 transition"
            >
              <Cast className="w-5 h-5 text-sky-300" />
              <span className="max-w-[210px] truncate">正在投屏：《{snap.cast.title}》</span>
            </button>
          ) : snap.cast.online ? (
            <button
              onClick={() => setSubView("cast")}
              className="flex items-center gap-2 px-4 py-2.5 rounded-2xl bg-zinc-900/80 border border-white/10 text-sm font-semibold text-sky-200 hover:border-sky-400/45 transition"
              title={`同一 Wi-Fi 下打开腾讯视频点击 TV 投屏，选择「${snap.cast.deviceName}」`}
            >
              <Cast className="w-4 h-4 text-sky-400" />
              <span>{snap.cast.deviceName}</span>
            </button>
          ) : null}

          {/* Background Qishui Music Mini-Pill */}
          {musicState.song && (
            <button
              onClick={() => setSubView("qishui")}
              className="flex items-center gap-3 px-4 py-2.5 rounded-2xl bg-teal-500/20 border border-teal-400/40 text-teal-200 text-base font-bold hover:bg-teal-500/30 transition"
            >
              <Music2 className={`w-5 h-5 text-teal-300 ${musicState.playing ? "animate-bounce" : ""}`} />
              <span className="max-w-[180px] truncate">{musicState.song.title}</span>
            </button>
          )}

          {snap.activeSession && snap.activeSession.status !== "launching" && (
            <button
              onClick={() => void window.ember.resumeGame()}
              className="flex items-center gap-2.5 px-5 py-2.5 rounded-2xl bg-amber-500/20 border border-amber-400/50 text-amber-200 text-base font-bold animate-pulse hover:bg-amber-500/30 transition"
            >
              <PauseCircle className="w-5 h-5" />
              <span>挂起中：《{snap.activeSession.title}》· 按 B 恢复</span>
            </button>
          )}

          <button
            onClick={() => setCustomModalOpen(true)}
            className="flex items-center gap-2 px-4 py-2.5 rounded-2xl bg-zinc-900/80 border border-white/10 text-sm font-semibold text-zinc-200 hover:border-amber-400/50 transition"
          >
            <Plus className="w-4 h-4 text-amber-400" />
            添加程序
          </button>

          <div className="flex items-center gap-5 px-5 py-2.5 rounded-2xl bg-zinc-900/85 border border-white/10 backdrop-blur-md text-base text-zinc-200 font-medium">
            <span className="flex items-center gap-2" title={snap.gamepadName || "未连接手柄"}>
              <Gamepad2 className={`w-5 h-5 ${snap.gamepadConnected ? "text-emerald-400" : "text-zinc-500"}`} />
              {snap.gamepadConnected ? "手柄在线" : "待连接"}
            </span>
            <span className="flex items-center gap-2">
              {snap.audio.muted ? (
                <VolumeX className="w-5 h-5 text-rose-400" />
              ) : (
                <Volume2 className="w-5 h-5 text-amber-400" />
              )}
              {snap.audio.muted ? "静音" : `${snap.audio.volumePercent}%`}
            </span>
            <span className="text-xl font-extrabold text-white tabular-nums">{clock}</span>
          </div>
        </div>
      </header>

      {/* Main Content: Large Hero Spotlight + 3-Column Shelf */}
      <main key={tab} className="relative z-10 flex-1 flex flex-col justify-between px-14 py-3 overflow-hidden ember-view-enter">
        {snap.notice && (
          <div className="mb-3 px-6 py-3 rounded-2xl bg-amber-500/20 border border-amber-400/40 text-amber-100 text-lg font-medium ember-backdrop-in">
            {snap.notice}
          </div>
        )}

        {/* Large 10-Foot Spotlight Banner */}
        {focusedGame ? (
          <section className="relative rounded-3xl overflow-hidden border border-white/15 bg-zinc-900/70 backdrop-blur-md h-[325px] flex items-end p-10 shadow-2xl">
            {focusedGame.heroUrl && (
              <img
                key={focusedGame.id}
                src={focusedGame.heroUrl}
                alt={focusedGame.title}
                className="absolute inset-0 w-full h-full object-cover opacity-55 ember-hero-enter"
              />
            )}
            <div className="absolute inset-0 bg-gradient-to-r from-zinc-950 via-zinc-950/80 to-transparent" />

            <div className="relative z-10 max-w-3xl space-y-4">
              <div className="flex flex-wrap items-center gap-3">
                <span
                  className={`px-4 py-1.5 rounded-full text-sm font-bold tracking-wide ${
                    focusedGame.category === "media"
                      ? "bg-teal-500/25 text-teal-200 border border-teal-400/40"
                      : focusedGame.source === "steam"
                      ? focusedGame.installed
                        ? "bg-emerald-500/25 text-emerald-200 border border-emerald-400/40"
                        : "bg-sky-500/25 text-sky-200 border border-sky-400/40"
                      : "bg-amber-500/25 text-amber-200 border border-amber-400/40"
                  }`}
                >
                  {focusedGame.subtitle}
                </span>

                {focusedGame.sizeBytes ? (
                  <span className="px-3.5 py-1.5 rounded-full text-sm font-semibold bg-white/10 text-zinc-200">
                    {formatBytes(focusedGame.sizeBytes)}
                  </span>
                ) : null}

                {focusedGame.profile.enabled && focusedGame.category === "game" && (
                  <span className="px-3.5 py-1.5 rounded-full text-sm font-semibold bg-white/10 text-zinc-200 border border-white/10">
                    Gamescope · {focusedGame.profile.renderResolution.toUpperCase()} ·{" "}
                    {focusedGame.profile.upscaler.toUpperCase()}
                  </span>
                )}
              </div>

              <h1 className="text-5xl font-black tracking-tight text-white drop-shadow-md leading-tight">
                {focusedGame.title}
              </h1>

              {/* Live Steam Download Progress Bar */}
              {focusedGame.download && (
                <div className="max-w-xl space-y-2 pt-1">
                  <div className="h-3 rounded-full bg-white/15 overflow-hidden">
                    <div
                      className="h-full bg-gradient-to-r from-sky-400 to-emerald-400 transition-all duration-500"
                      style={{ width: `${Math.max(3, focusedGame.download.percent)}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between text-sm text-sky-200 font-semibold">
                    <span>
                      {formatBytes(focusedGame.download.bytesDone)} / {formatBytes(focusedGame.download.bytesTotal)} (
                      {focusedGame.download.percent.toFixed(1)}%)
                    </span>
                    <span>{formatSpeed(focusedGame.download.speedBps)}</span>
                  </div>
                </div>
              )}

              <div className="flex items-center gap-4 pt-2">
                {(() => {
                  const cta = renderPrimaryCtaLabel(focusedGame);
                  return (
                    <button
                      onClick={() => activateItem(focusedGame)}
                      className={`flex items-center gap-3 px-9 py-4 rounded-2xl font-extrabold text-xl shadow-xl transition-all duration-200 active:scale-95 ${cta.style}`}
                    >
                      {cta.icon}
                      <span>{cta.text}</span>
                    </button>
                  );
                })()}

                {focusedGame.source !== "media" && (
                  <button
                    onClick={() => openProfileEditor(focusedGame)}
                    className="flex items-center gap-2.5 px-6 py-4 rounded-2xl bg-white/10 hover:bg-white/15 border border-white/15 text-white font-bold text-lg backdrop-blur transition"
                  >
                    <Sliders className="w-5 h-5 text-amber-400" />
                    <span>画面与性能设置 (Y)</span>
                  </button>
                )}
              </div>
            </div>
          </section>
        ) : (
          <section className="rounded-3xl border border-white/10 bg-zinc-900/50 h-[300px] flex flex-col items-center justify-center text-zinc-400">
            <Gamepad2 className="w-16 h-16 mb-3 text-zinc-500" />
            <p className="text-2xl font-bold text-zinc-200">当前分类暂无条目</p>
          </section>
        )}

        {/* 3-Column Large TV Cards Shelf */}
        <section className="mt-6 flex-1 flex flex-col min-h-0">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-base font-extrabold uppercase tracking-widest text-zinc-300">
              内容库 ({filteredGames.length})
            </h2>
            <span className="text-sm text-zinc-400 font-medium">
              短按「西瓜键」呼出高优先级控制侧边栏 · 放回充电底座自动冻结暂停并关屏
            </span>
          </div>

          <div className="grid grid-cols-3 gap-7 overflow-y-auto py-3 px-1 ember-no-scrollbar">
            {filteredGames.map((game, idx) => {
              const isSelected = idx === selectedIndex;
              const isRunning = snap.activeSession?.gameId === game.id;
              const isUninstalledSteam = game.source === "steam" && !game.installed;
              return (
                <button
                  key={game.id}
                  ref={(el) => {
                    if (el) cardRefs.current.set(idx, el);
                    else cardRefs.current.delete(idx);
                  }}
                  onClick={() => {
                    setSelectedIndex(idx);
                    activateItem(game);
                  }}
                  onFocus={() => setSelectedIndex(idx)}
                  className={`group relative aspect-[16/9] rounded-3xl overflow-hidden text-left transition-all duration-250 ease-out ${
                    isSelected
                      ? "ring-4 ring-amber-400 scale-[1.035] shadow-2xl shadow-amber-500/25 z-10"
                      : "ring-1 ring-white/12 opacity-80 hover:opacity-100"
                  }`}
                >
                  {game.coverUrl ? (
                    <img
                      src={game.coverUrl}
                      alt={game.title}
                      className={`absolute inset-0 w-full h-full object-cover bg-zinc-900 transition-transform duration-500 ${
                        isSelected ? "scale-105" : ""
                      } ${isUninstalledSteam && !game.download ? " saturate-75 brightness-90" : ""}`}
                    />
                  ) : (
                    <div className="absolute inset-0 bg-gradient-to-br from-zinc-800 to-zinc-950 flex items-center justify-center">
                      {game.category === "media" ? (
                        <Tv2 className="w-16 h-16 text-teal-400/60" />
                      ) : (
                        <Gamepad2 className="w-16 h-16 text-amber-400/50" />
                      )}
                    </div>
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/95 via-black/40 to-transparent" />

                  {/* Top-right status pill */}
                  {isRunning ? (
                    <div className="absolute top-4 right-4 px-3.5 py-1.5 rounded-full bg-amber-400 text-zinc-950 text-sm font-extrabold shadow-lg">
                      {snap.activeSession?.status === "suspended" ? "已冻结挂起" : "正在运行"}
                    </div>
                  ) : game.download ? (
                    <div className="absolute top-4 right-4 px-3.5 py-1.5 rounded-full bg-sky-400 text-zinc-950 text-sm font-extrabold flex items-center gap-1.5 shadow-lg">
                      <Download className="w-4 h-4" />
                      <span>{game.download.percent.toFixed(0)}%</span>
                    </div>
                  ) : isUninstalledSteam ? (
                    <div className="absolute top-4 right-4 px-3.5 py-1.5 rounded-full bg-black/70 border border-white/20 text-zinc-200 text-xs font-bold flex items-center gap-1.5 backdrop-blur-md">
                      <Download className="w-3.5 h-3.5 text-sky-400" />
                      <span>未安装 · 可下载</span>
                    </div>
                  ) : game.category === "media" ? (
                    <div className="absolute top-4 right-4 px-3.5 py-1.5 rounded-full bg-teal-400/90 text-zinc-950 text-xs font-extrabold">
                      大屏影音
                    </div>
                  ) : null}

                  <div className="absolute bottom-0 inset-x-0 p-6">
                    <div className="text-sm text-amber-300/95 font-semibold truncate">{game.subtitle}</div>
                    <div className="text-2xl font-extrabold text-white truncate mt-1 drop-shadow">{game.title}</div>

                    {game.download && (
                      <div className="mt-2.5 h-2 rounded-full bg-white/20 overflow-hidden">
                        <div
                          className="h-full bg-sky-400 transition-all duration-300"
                          style={{ width: `${Math.max(4, game.download.percent)}%` }}
                        />
                      </div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      </main>

      {/* Large Readable Bottom Controller Legend Footer */}
      <footer className="relative z-10 px-14 py-5 border-t border-white/10 bg-zinc-950/75 backdrop-blur-md flex items-center justify-between text-base text-zinc-300 font-medium">
        <div className="flex items-center gap-8">
          <span className="flex items-center gap-2.5">
            <kbd className="px-3 py-1 rounded-lg bg-amber-400 text-zinc-950 font-extrabold">A</kbd> 启动 / 下载
          </span>
          <span className="flex items-center gap-2.5">
            <kbd className="px-3 py-1 rounded-lg bg-zinc-800 text-zinc-100 font-bold">Y</kbd> 画质与超分设置
          </span>
          <span className="flex items-center gap-2.5">
            <kbd className="px-3 py-1 rounded-lg bg-zinc-800 text-zinc-100 font-bold">西瓜键</kbd> 快捷侧边栏
          </span>
          <span className="flex items-center gap-2.5">
            <kbd className="px-3 py-1 rounded-lg bg-zinc-800 text-zinc-100 font-bold">长按西瓜键</kbd> 冻结并关屏待机
          </span>
        </div>
        <div className="text-zinc-400">拿起手柄自动亮屏切入 HDMI 1 · 放回充电底座自动冻结休眠</div>
      </footer>

      {/* BUILT-IN CONSOLE MEDIA VIEWS */}
      {subView === "qishui" && (
        <QishuiView
          isActive={subView === "qishui" && !isDrawerOpen && !isLaunching}
          onBack={() => setSubView("none")}
          audioRef={audioRef}
          nowPlaying={musicState}
          onPlaySong={handlePlaySong}
          onTogglePlay={handleToggleMusic}
        />
      )}

      {subView === "tencent" && (
        <TencentView
          isActive={subView === "tencent" && !isDrawerOpen && !isLaunching}
          onBack={() => setSubView("none")}
        />
      )}

      {subView === "cast" && (
        <CastView
          isActive={subView === "cast" && !isDrawerOpen && !isLaunching}
          cast={snap.cast}
          onBack={() => setSubView("none")}
        />
      )}

      {/* FULLSCREEN CINEMATIC "正在打开游戏..." LAUNCHING STAGE OVERLAY */}
      {isLaunching && snap.activeSession && (
        <div className="fixed inset-0 z-40 bg-[#07090e] flex flex-col items-center justify-center p-14 overflow-hidden ember-backdrop-in">
          {snap.activeSession.backdropUrl && (
            <img
              src={snap.activeSession.backdropUrl}
              alt=""
              className="absolute inset-0 w-full h-full object-cover opacity-30 blur-2xl scale-110"
            />
          )}
          <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/70 to-black/80" />

          <div className="relative z-10 max-w-2xl w-full flex flex-col items-center text-center space-y-8 ember-view-enter">
            <div className="relative">
              <div className="w-64 aspect-[16/10] rounded-3xl overflow-hidden ring-4 ring-amber-400/70 shadow-2xl shadow-amber-500/30 bg-zinc-900">
                {snap.activeSession.coverUrl ? (
                  <img src={snap.activeSession.coverUrl} alt="" className="w-full h-full object-cover" />
                ) : (
                  <div className="w-full h-full flex items-center justify-center">
                    <Gamepad2 className="w-16 h-16 text-amber-400" />
                  </div>
                )}
              </div>
              <div className="absolute -bottom-4 -right-4 w-14 h-14 rounded-2xl bg-amber-400 text-zinc-950 flex items-center justify-center shadow-xl">
                <Loader2 className="w-8 h-8 animate-spin" />
              </div>
            </div>

            <div className="space-y-3">
              <div className="text-base font-bold uppercase tracking-widest text-amber-400">
                {snap.activeSession.category === "media" ? "正在启动大屏影音应用" : "正在打开游戏"}
              </div>
              <h2 className="text-5xl font-black text-white tracking-tight">
                《{snap.activeSession.title}》
              </h2>
              <p className="text-xl text-zinc-300 pt-1">
                {snap.activeSession.statusDetail || "正在准备运行环境与手柄映射，画面就绪后将自动切入全屏…"}
              </p>
            </div>

            <div className="w-96 h-2.5 rounded-full bg-white/15 overflow-hidden relative">
              <div className="w-2/5 h-full rounded-full bg-gradient-to-r from-amber-300 to-orange-500 ember-indeterminate-bar" />
            </div>

            <button
              onClick={() => void window.ember.quitGame(true)}
              className="px-7 py-3 rounded-2xl bg-white/10 hover:bg-rose-500/30 border border-white/15 text-base font-bold text-zinc-200 transition"
            >
              按 B 取消启动并返回桌面
            </button>
          </div>
        </div>
      )}

      {/* HIGH-PRIORITY STEAMOS-STYLE QUICK MENU OVERLAY */}
      {isDrawerOpen && (
        <div className="fixed inset-0 z-50 flex ember-backdrop-in">
          {/* Left Frosted Paused Game Stage */}
          <div
            onClick={() => void closeDrawer()}
            className="relative flex-1 overflow-hidden bg-black/80 backdrop-blur-xl flex flex-col justify-end p-14"
          >
            {snap.activeSession?.backdropUrl && (
              <img
                src={snap.activeSession.backdropUrl}
                alt=""
                className="absolute inset-0 w-full h-full object-cover opacity-40 blur-md scale-105"
              />
            )}
            <div className="absolute inset-0 bg-gradient-to-r from-black/75 via-black/50 to-zinc-950/95" />

            <div className="relative z-10 space-y-4">
              {snap.activeSession ? (
                <>
                  <div className="inline-flex items-center gap-2.5 px-4 py-2 rounded-full bg-amber-400/20 border border-amber-400/40 text-amber-300 text-base font-bold">
                    <PauseCircle className="w-5 h-5" />
                    <span>
                      {snap.activeSession.status === "quitting"
                        ? "正在安全关闭进程…"
                        : "已高优先级定格暂停"}
                    </span>
                  </div>
                  <h2 className="text-5xl font-black text-white">{snap.activeSession.title}</h2>
                  <p className="text-lg text-zinc-300">
                    本次运行时间：{formatDuration(snap.activeSession.startedAt)} · 按 B 或西瓜键立即无缝恢复
                  </p>
                </>
              ) : (
                <>
                  <div className="inline-flex items-center gap-2.5 px-4 py-2 rounded-full bg-white/10 text-zinc-200 text-base font-bold">
                    <Settings2 className="w-5 h-5 text-amber-400" />
                    <span>系统快捷控制中心</span>
                  </div>
                  <h2 className="text-4xl font-black text-white">客厅电源与音频快捷控制</h2>
                  <p className="text-lg text-zinc-300">随时调节主机/电视音量、待机息屏或唤起 Steam 大屏幕</p>
                </>
              )}
            </div>
          </div>

          {/* Right Quick Access Drawer (Scaled Up) */}
          <aside className="w-[560px] bg-zinc-950/95 border-l border-white/15 p-10 flex flex-col justify-between shadow-2xl ember-drawer-in">
            <div>
              <div className="flex items-center justify-between pb-6 border-b border-white/10">
                <div className="flex items-center gap-3">
                  <Flame className="w-7 h-7 text-amber-400" />
                  <span className="font-black tracking-wide text-2xl">快捷控制面板</span>
                </div>
                <span className="text-lg font-bold text-zinc-300 tabular-nums">{clock}</span>
              </div>

              <div className="mt-7 space-y-4">
                {drawerActions.map((item, idx) => {
                  const active = idx === drawerIndex;
                  return (
                    <button
                      key={item.id}
                      onClick={() => {
                        setDrawerIndex(idx);
                        item.onConfirm?.();
                      }}
                      className={`w-full text-left p-5 rounded-2xl border transition-all duration-200 ${
                        active
                          ? item.danger
                            ? "bg-rose-500 text-white border-rose-300 shadow-xl shadow-rose-500/30 scale-[1.02]"
                            : "bg-amber-400 text-zinc-950 border-amber-200 shadow-xl shadow-amber-400/25 scale-[1.02]"
                          : item.danger
                          ? "bg-rose-950/40 text-rose-300 border-rose-500/30 hover:bg-rose-900/40"
                          : "bg-zinc-900/85 text-zinc-100 border-white/10 hover:bg-zinc-800"
                      }`}
                    >
                      <div className="font-extrabold text-xl flex items-center justify-between">
                        <span>{item.label}</span>
                        {item.id === "sleep" && <Moon className="w-5 h-5 opacity-85" />}
                        {item.id === "quit" && <Power className="w-5 h-5 opacity-90" />}
                        {item.id === "steam-ui" && <Sparkles className="w-5 h-5 opacity-85" />}
                        {item.id === "tv-vol" && <Tv className="w-5 h-5 opacity-85" />}
                      </div>
                      {item.sub && (
                        <div
                          className={`text-sm mt-1.5 font-medium ${
                            active ? (item.danger ? "text-rose-100" : "text-zinc-800") : "text-zinc-400"
                          }`}
                        >
                          {item.sub}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="pt-5 border-t border-white/10 flex items-center justify-between text-base text-zinc-400 font-medium">
              <span>↑↓ 选择 · ←→ 调节音量</span>
              <span>A 确认 · B 收起</span>
            </div>
          </aside>
        </div>
      )}

      {/* PER-GAME GAMESCOPE PROFILE MODAL */}
      {profileModalGame && (
        <div className="fixed inset-0 z-40 bg-black/80 backdrop-blur-lg flex items-center justify-center p-10 ember-backdrop-in">
          <div className="w-full max-w-2xl rounded-3xl bg-zinc-900 border border-white/15 p-10 shadow-2xl space-y-6 ember-view-enter">
            <div className="flex items-center justify-between border-b border-white/10 pb-5">
              <div>
                <div className="text-sm text-amber-400 font-bold uppercase tracking-wider">Gamescope 画面与性能</div>
                <h3 className="text-3xl font-black text-white mt-1">{profileModalGame.title}</h3>
              </div>
              <button onClick={() => setProfileModalGame(null)} className="text-zinc-400 hover:text-white">
                <XCircle className="w-8 h-8" />
              </button>
            </div>

            <div className="space-y-3">
              {[
                { label: "启用 Gamescope 嵌套沙盒", val: draftProfile.enabled ? "开启" : "关闭 (原生 Wayland)" },
                { label: "内部渲染分辨率", val: draftProfile.renderResolution.toUpperCase() },
                {
                  label: "超分缩放算法",
                  val:
                    draftProfile.upscaler === "fsr"
                      ? "AMD FSR 1.0"
                      : draftProfile.upscaler === "integer"
                      ? "整数缩放"
                      : "双线性"
                },
                { label: "FSR 锐度 (0最锐 - 20最柔)", val: String(draftProfile.fsrSharpness) },
                { label: "帧率上限", val: draftProfile.fpsLimit === 0 ? "无限制" : `${draftProfile.fpsLimit} FPS` },
                { label: "MangoApp 实时帧率 HUD", val: draftProfile.mangoHud ? "开启" : "关闭" }
              ].map((row, idx) => (
                <div
                  key={row.label}
                  onClick={() => setProfileRow(idx)}
                  className={`flex items-center justify-between px-5 py-4 rounded-2xl border text-lg cursor-pointer transition ${
                    profileRow === idx
                      ? "bg-amber-400 text-zinc-950 font-extrabold border-amber-300"
                      : "bg-zinc-950/70 text-zinc-200 border-white/10"
                  }`}
                >
                  <span>{row.label}</span>
                  <span>◀ {row.val} ▶</span>
                </div>
              ))}

              <button
                onClick={() =>
                  void window.ember.saveDisplayProfile(profileModalGame.id, draftProfile).then(() => {
                    setProfileModalGame(null);
                  })
                }
                className={`w-full py-4 rounded-2xl font-extrabold text-xl text-center transition mt-3 ${
                  profileRow === 6
                    ? "bg-amber-400 text-zinc-950 ring-4 ring-amber-300/40"
                    : "bg-zinc-800 text-white hover:bg-zinc-700"
                }`}
              >
                保存配置 (下次启动生效)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ADD CUSTOM BINARY GAME MODAL */}
      {customModalOpen && (
        <div className="fixed inset-0 z-40 bg-black/80 backdrop-blur-lg flex items-center justify-center p-10 ember-backdrop-in">
          <form
            onSubmit={handleSaveCustomGame}
            className="w-full max-w-xl rounded-3xl bg-zinc-900 border border-white/15 p-10 shadow-2xl space-y-5 ember-view-enter"
          >
            <div className="flex items-center justify-between border-b border-white/10 pb-4">
              <h3 className="text-2xl font-black text-white">添加自定义二进制程序 / 游戏</h3>
              <button
                type="button"
                onClick={() => setCustomModalOpen(false)}
                className="text-zinc-400 hover:text-white"
              >
                <XCircle className="w-7 h-7" />
              </button>
            </div>

            <div className="space-y-4 text-base">
              <div>
                <label className="block text-zinc-400 mb-1.5">唯一标识 ID (英文/数字)</label>
                <input
                  value={formId}
                  onChange={(e) => setFormId(e.target.value)}
                  placeholder="如 hollow-knight"
                  className="w-full px-4 py-3 rounded-xl bg-zinc-950 border border-white/15 text-white focus:border-amber-400 outline-none"
                  required
                />
              </div>
              <div>
                <label className="block text-zinc-400 mb-1.5">显示名称</label>
                <input
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  placeholder="如 空洞骑士"
                  className="w-full px-4 py-3 rounded-xl bg-zinc-950 border border-white/15 text-white focus:border-amber-400 outline-none"
                  required
                />
              </div>
              <div>
                <label className="block text-zinc-400 mb-1.5">副标题描述 (可选)</label>
                <input
                  value={formSubtitle}
                  onChange={(e) => setFormSubtitle(e.target.value)}
                  placeholder="如 Linux 原生版"
                  className="w-full px-4 py-3 rounded-xl bg-zinc-950 border border-white/15 text-white focus:border-amber-400 outline-none"
                />
              </div>
              <div>
                <label className="block text-zinc-400 mb-1.5">可执行文件绝对路径</label>
                <input
                  value={formCommand}
                  onChange={(e) => setFormCommand(e.target.value)}
                  placeholder="/home/yjgbg/Games/game.x86_64"
                  className="w-full px-4 py-3 rounded-xl bg-zinc-950 border border-white/15 text-white font-mono text-sm focus:border-amber-400 outline-none"
                  required
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-zinc-400 mb-1.5">启动参数 (空格分隔)</label>
                  <input
                    value={formArgs}
                    onChange={(e) => setFormArgs(e.target.value)}
                    placeholder="--fullscreen"
                    className="w-full px-4 py-3 rounded-xl bg-zinc-950 border border-white/15 text-white font-mono text-sm focus:border-amber-400 outline-none"
                  />
                </div>
                <div>
                  <label className="block text-zinc-400 mb-1.5">工作目录</label>
                  <input
                    value={formCwd}
                    onChange={(e) => setFormCwd(e.target.value)}
                    placeholder="/home/yjgbg"
                    className="w-full px-4 py-3 rounded-xl bg-zinc-950 border border-white/15 text-white font-mono text-sm focus:border-amber-400 outline-none"
                  />
                </div>
              </div>
            </div>

            <div className="flex justify-end gap-3 pt-3">
              <button
                type="button"
                onClick={() => setCustomModalOpen(false)}
                className="px-6 py-3 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-base text-zinc-200 font-bold"
              >
                取消 (Esc)
              </button>
              <button
                type="submit"
                className="px-7 py-3 rounded-xl bg-amber-400 hover:bg-amber-300 text-base font-extrabold text-zinc-950"
              >
                添加到主机库
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
