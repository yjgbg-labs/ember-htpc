import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Flame,
  Gamepad2,
  Moon,
  PauseCircle,
  Play,
  Plus,
  Power,
  Settings2,
  Sliders,
  Sparkles,
  Tv,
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
  type NavAction
} from "../shared/ipc";

type CategoryTab = "all" | "custom" | "steam";

const TABS: { key: CategoryTab; label: string }[] = [
  { key: "all", label: "全部游戏" },
  { key: "custom", label: "本地与模拟器" },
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

export function App() {
  const [snap, setSnap] = useState<ConsoleStateSnapshot>({
    phase: "home",
    tvScreen: "UNKNOWN",
    gamepadConnected: false,
    games: [],
    activeSession: null,
    audio: { sinkName: "HTPC", volumePercent: 65, muted: false }
  });

  const [tab, setTab] = useState<CategoryTab>("all");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [drawerOpenLocal, setDrawerOpenLocal] = useState(false);
  const [drawerIndex, setDrawerIndex] = useState(0);
  const [profileModalGame, setProfileModalGame] = useState<GameItem | null>(null);
  const [draftProfile, setDraftProfile] = useState<GamescopeProfile>(DEFAULT_GAMESCOPE_PROFILE);
  const [profileRow, setProfileRow] = useState(0);
  const [customModalOpen, setCustomModalOpen] = useState(false);
  const [clock, setClock] = useState("");
  const [, setTick] = useState(0);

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
      }
    });
    return () => offState();
  }, []);

  const isDrawerOpen = snap.phase === "quick-menu" || drawerOpenLocal;

  const filteredGames = useMemo(() => {
    if (tab === "custom") return snap.games.filter((g) => g.source === "custom");
    if (tab === "steam") return snap.games.filter((g) => g.source === "steam");
    return snap.games;
  }, [snap.games, tab]);

  useEffect(() => {
    if (selectedIndex >= filteredGames.length && filteredGames.length > 0) {
      setSelectedIndex(filteredGames.length - 1);
    }
  }, [filteredGames.length, selectedIndex]);

  const focusedGame = filteredGames[selectedIndex] ?? snap.games[0] ?? null;

  const openProfileEditor = useCallback((game: GameItem) => {
    setProfileModalGame(game);
    setDraftProfile({ ...game.profile });
    setProfileRow(0);
  }, []);

  const closeDrawer = useCallback(async () => {
    setDrawerOpenLocal(false);
    if (snap.phase === "quick-menu") {
      if (snap.activeSession) {
        await window.ember.resumeGame();
      } else {
        await window.ember.returnHomeKeepSuspended();
      }
    }
  }, [snap.phase, snap.activeSession]);

  // QuickMenu Drawer items built dynamically based on whether a game is active
  const drawerActions = useMemo(() => {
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

    if (hasGame) {
      items.push({
        id: "resume",
        label: "继续游戏",
        sub: `立即切回《${snap.activeSession!.title}》`,
        onConfirm: () => void window.ember.resumeGame()
      });
    }
    items.push({
      id: "sleep",
      label: hasGame ? "关屏并冻结挂起" : "关闭电视屏幕待机",
      sub: hasGame ? "游戏进程 SIGSTOP 零功耗定格，拿起手柄秒恢复" : "小米电视进入低功耗息屏，拿起手柄自动点亮",
      onConfirm: () => {
        setDrawerOpenLocal(false);
        void window.ember.sleepAndPause();
      }
    });
    items.push({
      id: "htpc-vol",
      label: `主机音量 · ${snap.audio.muted ? "已静音" : `${snap.audio.volumePercent}%`}`,
      sub: "左右键增减音量，按 A 切换静音",
      onConfirm: () => void window.ember.toggleMute(),
      onLeftRight: (dir) => void window.ember.adjustVolume("htpc", dir * 5)
    });
    items.push({
      id: "tv-vol",
      label: "小米电视硬件音量",
      sub: "左右键直接通过原生 ADB 增减电视物理音量",
      onLeftRight: (dir) => void window.ember.adjustVolume("tv", dir)
    });
    if (hasGame) {
      items.push({
        id: "home-suspend",
        label: "暂离回主机桌面",
        sub: "保持当前游戏在后台挂起，浏览其他游戏",
        onConfirm: () => {
          setDrawerOpenLocal(false);
          void window.ember.returnHomeKeepSuspended();
        }
      });
      items.push({
        id: "quit",
        label: isQuitting ? "立即强制结束进程 (SIGKILL)" : "退出游戏",
        sub: isQuitting ? "跳过等待，立即强制清理整棵游戏进程树" : "自动存档退出，超时 3 秒自动强杀兜底",
        danger: true,
        onConfirm: () => void window.ember.quitGame(Boolean(isQuitting))
      });
    } else {
      items.push({
        id: "steam-ui",
        label: "打开 Steam 客户端下载管理",
        sub: "唤起原生 Steam 大屏幕登录或下载未安装游戏",
        onConfirm: () => {
          setDrawerOpenLocal(false);
          void window.ember.openSteamClient();
        }
      });
      items.push({
        id: "close-drawer",
        label: "返回桌面",
        onConfirm: () => void closeDrawer()
      });
    }
    return items;
  }, [snap.activeSession, snap.audio, closeDrawer]);

  const handleNavRef = useRef<(nav: NavAction) => void>(() => {});
  handleNavRef.current = (nav: NavAction) => {
    if (customModalOpen) {
      if (nav === "cancel") setCustomModalOpen(false);
      return;
    }

    // 1. Profile Editor Modal Navigation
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

    // 2. High-Priority QuickMenu Drawer Navigation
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

    // 3. Main Home Grid Navigation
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
    if (nav === "options" && focusedGame) {
      openProfileEditor(focusedGame);
      return;
    }
    if (nav === "confirm") {
      if (focusedGame) {
        void window.ember.launchGame(focusedGame.id);
      }
      return;
    }
    if (nav === "cancel" && snap.activeSession) {
      void window.ember.resumeGame();
      return;
    }

    const cols = 5;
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
      subtitle: formSubtitle.trim() || "本地自定义二进制",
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

  return (
    <div className="relative w-screen h-screen bg-[#090b10] text-zinc-100 flex flex-col justify-between overflow-hidden">
      {/* Ambient Hero Background */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        {focusedGame?.heroUrl && (
          <img
            src={focusedGame.heroUrl}
            alt=""
            className="w-full h-full object-cover opacity-25 scale-105 blur-xl transition-all duration-500"
          />
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-[#090b10] via-[#090b10]/80 to-[#090b10]/55" />
        <div className="absolute -top-40 -right-40 w-[640px] h-[640px] rounded-full bg-amber-500/10 blur-3xl" />
      </div>

      {/* Top Navigation & System Bar */}
      <header className="relative z-10 flex items-center justify-between px-12 pt-8 pb-4">
        <div className="flex items-center gap-8">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-amber-400 to-orange-600 flex items-center justify-center shadow-lg shadow-amber-500/25">
              <Flame className="w-6 h-6 text-zinc-950 fill-zinc-950" />
            </div>
            <div>
              <div className="text-lg font-bold tracking-wider text-white leading-none">EMBER</div>
              <div className="text-[11px] tracking-widest text-amber-400/80 uppercase mt-0.5">Console OS</div>
            </div>
          </div>

          <nav className="flex items-center gap-2 bg-zinc-900/75 border border-white/10 rounded-2xl p-1.5 backdrop-blur-md">
            <span className="px-2.5 py-1 text-xs font-semibold text-zinc-400 bg-zinc-800/90 rounded-lg">LB</span>
            {TABS.map((t) => (
              <button
                key={t.key}
                onClick={() => {
                  setTab(t.key);
                  setSelectedIndex(0);
                }}
                className={`px-5 py-2 rounded-xl text-sm font-medium transition-all ${
                  tab === t.key
                    ? "bg-amber-400 text-zinc-950 font-semibold shadow-md shadow-amber-400/20"
                    : "text-zinc-300 hover:text-white"
                }`}
              >
                {t.label}
              </button>
            ))}
            <span className="px-2.5 py-1 text-xs font-semibold text-zinc-400 bg-zinc-800/90 rounded-lg">RB</span>
          </nav>
        </div>

        <div className="flex items-center gap-4">
          {snap.activeSession && (
            <button
              onClick={() => void window.ember.resumeGame()}
              className="flex items-center gap-2.5 px-4 py-2 rounded-full bg-amber-500/20 border border-amber-400/50 text-amber-300 text-sm font-medium animate-pulse hover:bg-amber-500/30 transition"
            >
              <PauseCircle className="w-4 h-4" />
              <span>挂起中：《{snap.activeSession.title}》· 点此或按 B 恢复</span>
            </button>
          )}

          <button
            onClick={() => setCustomModalOpen(true)}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900/80 border border-white/10 text-xs text-zinc-300 hover:border-amber-400/50 hover:text-white transition"
          >
            <Plus className="w-4 h-4 text-amber-400" />
            添加本地游戏
          </button>

          <button
            onClick={() => void window.ember.openSteamClient()}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900/80 border border-white/10 text-xs text-zinc-300 hover:border-amber-400/50 hover:text-white transition"
          >
            <Sparkles className="w-4 h-4 text-sky-400" />
            Steam 下载管理
          </button>

          <div className="flex items-center gap-4 px-4 py-2 rounded-2xl bg-zinc-900/80 border border-white/10 backdrop-blur-md text-xs text-zinc-300">
            <span className="flex items-center gap-1.5" title={snap.gamepadName || "未连接手柄"}>
              <Gamepad2 className={`w-4 h-4 ${snap.gamepadConnected ? "text-emerald-400" : "text-zinc-500"}`} />
              {snap.gamepadConnected ? "手柄在线" : "待连接"}
            </span>
            <span className="flex items-center gap-1.5">
              {snap.audio.muted ? (
                <VolumeX className="w-4 h-4 text-rose-400" />
              ) : (
                <Volume2 className="w-4 h-4 text-amber-400" />
              )}
              {snap.audio.muted ? "静音" : `${snap.audio.volumePercent}%`}
            </span>
            <span className="flex items-center gap-1.5">
              <Tv className={`w-4 h-4 ${snap.tvScreen === "ON" ? "text-sky-400" : "text-zinc-500"}`} />
              TV {snap.tvScreen}
            </span>
            <button
              onClick={() => {
                setDrawerOpenLocal(true);
                setDrawerIndex(0);
              }}
              className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-amber-400 hover:text-zinc-950 font-medium transition"
            >
              快捷菜单
            </button>
            <span className="text-sm font-semibold text-white tabular-nums">{clock}</span>
          </div>
        </div>
      </header>

      {/* Main Content: Hero Spotlight + Game Shelf */}
      <main className="relative z-10 flex-1 flex flex-col justify-between px-12 py-4 overflow-hidden">
        {snap.notice && (
          <div className="mb-3 px-5 py-2.5 rounded-xl bg-amber-500/15 border border-amber-400/35 text-amber-200 text-sm">
            {snap.notice}
          </div>
        )}

        {/* Spotlight Banner */}
        {focusedGame ? (
          <section className="relative rounded-3xl overflow-hidden border border-white/10 bg-zinc-900/65 backdrop-blur-md h-[290px] flex items-end p-8 shadow-2xl">
            {focusedGame.heroUrl && (
              <img
                src={focusedGame.heroUrl}
                alt={focusedGame.title}
                className="absolute inset-0 w-full h-full object-cover opacity-45"
              />
            )}
            <div className="absolute inset-0 bg-gradient-to-r from-zinc-950 via-zinc-950/80 to-transparent" />

            <div className="relative z-10 max-w-2xl space-y-3">
              <div className="flex items-center gap-2.5">
                <span
                  className={`px-3 py-1 rounded-full text-xs font-semibold tracking-wide uppercase ${
                    focusedGame.source === "steam"
                      ? "bg-sky-500/25 text-sky-300 border border-sky-400/30"
                      : "bg-amber-500/25 text-amber-300 border border-amber-400/30"
                  }`}
                >
                  {focusedGame.subtitle}
                </span>
                {focusedGame.profile.enabled && (
                  <span className="px-3 py-1 rounded-full text-xs font-medium bg-white/10 text-zinc-200 border border-white/10">
                    Gamescope · {focusedGame.profile.renderResolution.toUpperCase()} ·{" "}
                    {focusedGame.profile.upscaler.toUpperCase()}
                    {focusedGame.profile.fpsLimit > 0 ? ` · ${focusedGame.profile.fpsLimit}FPS` : ""}
                  </span>
                )}
              </div>

              <h1 className="text-4xl font-extrabold tracking-tight text-white drop-shadow">{focusedGame.title}</h1>

              <div className="flex items-center gap-4 pt-2">
                <button
                  onClick={() => void window.ember.launchGame(focusedGame.id)}
                  className="flex items-center gap-2.5 px-7 py-3.5 rounded-2xl bg-amber-400 hover:bg-amber-300 text-zinc-950 font-bold text-base shadow-lg shadow-amber-400/25 transition transform active:scale-95"
                >
                  <Play className="w-5 h-5 fill-zinc-950" />
                  <span>
                    {snap.activeSession?.gameId === focusedGame.id ? "继续运行中的游戏 (A)" : "启动游戏 (A)"}
                  </span>
                </button>

                <button
                  onClick={() => openProfileEditor(focusedGame)}
                  className="flex items-center gap-2 px-5 py-3.5 rounded-2xl bg-white/10 hover:bg-white/15 border border-white/15 text-white font-medium text-sm backdrop-blur transition"
                >
                  <Sliders className="w-4 h-4 text-amber-400" />
                  <span>画面与 Gamescope 设置 (Y)</span>
                </button>
              </div>
            </div>
          </section>
        ) : (
          <section className="rounded-3xl border border-white/10 bg-zinc-900/50 h-[260px] flex flex-col items-center justify-center text-zinc-400">
            <Gamepad2 className="w-12 h-12 mb-3 text-zinc-500" />
            <p className="text-lg font-medium text-zinc-200">当前分类暂无游戏</p>
            <p className="text-sm text-zinc-400 mt-1">可点击右上角「添加本地游戏」或打开 Steam 下载安装</p>
          </section>
        )}

        {/* Game Cards Grid */}
        <section className="mt-6 flex-1 flex flex-col min-h-0">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold uppercase tracking-widest text-zinc-400">
              游戏库 ({filteredGames.length})
            </h2>
            <span className="text-xs text-zinc-500">
              短按「西瓜键」呼出高优先级控制侧边栏 · 长按「西瓜键 0.85s」一键冻结暂停并关电视屏
            </span>
          </div>

          <div className="grid grid-cols-5 gap-5 overflow-y-auto py-2 pr-1">
            {filteredGames.map((game, idx) => {
              const isSelected = idx === selectedIndex;
              const isRunning = snap.activeSession?.gameId === game.id;
              return (
                <button
                  key={game.id}
                  onClick={() => {
                    setSelectedIndex(idx);
                    void window.ember.launchGame(game.id);
                  }}
                  onFocus={() => setSelectedIndex(idx)}
                  className={`group relative aspect-[16/10] rounded-2xl overflow-hidden text-left transition-all duration-200 ${
                    isSelected
                      ? "ring-4 ring-amber-400 scale-[1.03] shadow-2xl shadow-amber-500/20 z-10"
                      : "ring-1 ring-white/10 opacity-80 hover:opacity-100"
                  }`}
                >
                  {game.coverUrl ? (
                    <img
                      src={game.coverUrl}
                      alt={game.title}
                      className="absolute inset-0 w-full h-full object-cover bg-zinc-900"
                    />
                  ) : (
                    <div className="absolute inset-0 bg-gradient-to-br from-zinc-800 to-zinc-950 flex items-center justify-center">
                      <Gamepad2 className="w-12 h-12 text-amber-400/50" />
                    </div>
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/35 to-transparent" />

                  {isRunning && (
                    <div className="absolute top-3 right-3 px-2.5 py-1 rounded-full bg-amber-400 text-zinc-950 text-[11px] font-bold">
                      {snap.activeSession?.status === "suspended" ? "已冻结" : "运行中"}
                    </div>
                  )}

                  <div className="absolute bottom-0 inset-x-0 p-4">
                    <div className="text-[11px] text-amber-300/90 font-medium truncate">{game.subtitle}</div>
                    <div className="text-base font-bold text-white truncate mt-0.5">{game.title}</div>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      </main>

      {/* Bottom Controller Legend Footer */}
      <footer className="relative z-10 px-12 py-4 border-t border-white/5 bg-zinc-950/60 backdrop-blur-md flex items-center justify-between text-xs text-zinc-400">
        <div className="flex items-center gap-6">
          <span className="flex items-center gap-2">
            <kbd className="px-2 py-0.5 rounded bg-amber-400 text-zinc-950 font-bold">A</kbd> 启动 / 确认
          </span>
          <span className="flex items-center gap-2">
            <kbd className="px-2 py-0.5 rounded bg-zinc-800 text-zinc-200 font-semibold">Y</kbd> 画面与超分设置
          </span>
          <span className="flex items-center gap-2">
            <kbd className="px-2 py-0.5 rounded bg-zinc-800 text-zinc-200 font-semibold">西瓜键 / Tab</kbd> 快捷侧边栏
          </span>
          <span className="flex items-center gap-2">
            <kbd className="px-2 py-0.5 rounded bg-zinc-800 text-zinc-200 font-semibold">长按西瓜键</kbd> 冻结并关屏待机
          </span>
        </div>
        <div>拿起手柄自动亮屏切入 HDMI 1 · 放回充电底座自动冻结休眠</div>
      </footer>

      {/* HIGH-PRIORITY STEAMOS-STYLE QUICK MENU OVERLAY */}
      {isDrawerOpen && (
        <div className="fixed inset-0 z-50 flex">
          {/* Left Frosted Paused Game Stage */}
          <div className="relative flex-1 overflow-hidden bg-black/80 backdrop-blur-xl flex flex-col justify-end p-12">
            {snap.activeSession?.backdropUrl && (
              <img
                src={snap.activeSession.backdropUrl}
                alt=""
                className="absolute inset-0 w-full h-full object-cover opacity-40 blur-md scale-105"
              />
            )}
            <div className="absolute inset-0 bg-gradient-to-r from-black/75 via-black/50 to-zinc-950/95" />

            <div className="relative z-10 space-y-3">
              {snap.activeSession ? (
                <>
                  <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-amber-400/20 border border-amber-400/40 text-amber-300 text-xs font-semibold">
                    <PauseCircle className="w-4 h-4" />
                    <span>
                      {snap.activeSession.status === "quitting"
                        ? "正在关闭游戏进程..."
                        : "游戏进程已高优先级定格暂停 (SIGSTOP)"}
                    </span>
                  </div>
                  <h2 className="text-4xl font-extrabold text-white">{snap.activeSession.title}</h2>
                  <p className="text-sm text-zinc-400">
                    本次运行时间：{formatDuration(snap.activeSession.startedAt)} · 按 B 或西瓜键立即无缝恢复
                  </p>
                </>
              ) : (
                <>
                  <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-white/10 text-zinc-300 text-xs font-semibold">
                    <Settings2 className="w-4 h-4 text-amber-400" />
                    <span>系统快捷控制中心</span>
                  </div>
                  <h2 className="text-3xl font-bold text-white">客厅电源与音频快捷控制</h2>
                  <p className="text-sm text-zinc-400">随时管理小米电视待机、主机音量与 Steam 客户端</p>
                </>
              )}
            </div>
          </div>

          {/* Right Quick Access Drawer */}
          <aside className="w-[480px] bg-zinc-950/95 border-l border-white/10 p-8 flex flex-col justify-between shadow-2xl">
            <div>
              <div className="flex items-center justify-between pb-6 border-b border-white/10">
                <div className="flex items-center gap-2.5">
                  <Flame className="w-5 h-5 text-amber-400" />
                  <span className="font-bold tracking-wide text-lg">快捷控制面板</span>
                </div>
                <span className="text-xs text-zinc-400">{clock}</span>
              </div>

              <div className="mt-6 space-y-3">
                {drawerActions.map((item, idx) => {
                  const active = idx === drawerIndex;
                  return (
                    <button
                      key={item.id}
                      onClick={() => {
                        setDrawerIndex(idx);
                        item.onConfirm?.();
                      }}
                      className={`w-full text-left p-4 rounded-2xl border transition-all ${
                        active
                          ? item.danger
                            ? "bg-rose-500 text-white border-rose-300 shadow-lg shadow-rose-500/30 scale-[1.02]"
                            : "bg-amber-400 text-zinc-950 border-amber-200 shadow-lg shadow-amber-400/25 scale-[1.02]"
                          : item.danger
                          ? "bg-rose-950/40 text-rose-300 border-rose-500/30 hover:bg-rose-900/40"
                          : "bg-zinc-900/80 text-zinc-100 border-white/10 hover:bg-zinc-800"
                      }`}
                    >
                      <div className="font-bold text-base flex items-center justify-between">
                        <span>{item.label}</span>
                        {item.id === "sleep" && <Moon className="w-4 h-4 opacity-80" />}
                        {item.id === "quit" && <Power className="w-4 h-4 opacity-90" />}
                      </div>
                      {item.sub && (
                        <div
                          className={`text-xs mt-1 ${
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

            <div className="pt-4 border-t border-white/10 flex items-center justify-between text-xs text-zinc-400">
              <span>↑↓ 选择 · ←→ 调节音量</span>
              <span>A 确认 · B 收起面板</span>
            </div>
          </aside>
        </div>
      )}

      {/* PER-GAME GAMESCOPE PROFILE MODAL */}
      {profileModalGame && (
        <div className="fixed inset-0 z-40 bg-black/80 backdrop-blur-lg flex items-center justify-center p-8">
          <div className="w-full max-w-xl rounded-3xl bg-zinc-900 border border-white/15 p-8 shadow-2xl space-y-5">
            <div className="flex items-center justify-between border-b border-white/10 pb-4">
              <div>
                <div className="text-xs text-amber-400 font-semibold uppercase tracking-wider">Gamescope 画面与性能</div>
                <h3 className="text-2xl font-bold text-white mt-0.5">{profileModalGame.title}</h3>
              </div>
              <button onClick={() => setProfileModalGame(null)} className="text-zinc-400 hover:text-white">
                <XCircle className="w-6 h-6" />
              </button>
            </div>

            <div className="space-y-2.5">
              {[
                { label: "启用 Gamescope 嵌套沙盒", val: draftProfile.enabled ? "开启" : "关闭" },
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
                  className={`flex items-center justify-between px-4 py-3 rounded-xl border cursor-pointer ${
                    profileRow === idx
                      ? "bg-amber-400 text-zinc-950 font-bold border-amber-300"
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
                className={`w-full py-3.5 rounded-xl font-bold text-center transition mt-2 ${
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
        <div className="fixed inset-0 z-40 bg-black/80 backdrop-blur-lg flex items-center justify-center p-8">
          <form
            onSubmit={handleSaveCustomGame}
            className="w-full max-w-lg rounded-3xl bg-zinc-900 border border-white/15 p-8 shadow-2xl space-y-4"
          >
            <div className="flex items-center justify-between border-b border-white/10 pb-3">
              <h3 className="text-xl font-bold text-white">添加自定义二进制游戏</h3>
              <button
                type="button"
                onClick={() => setCustomModalOpen(false)}
                className="text-zinc-400 hover:text-white"
              >
                <XCircle className="w-6 h-6" />
              </button>
            </div>

            <div className="space-y-3 text-sm">
              <input
                placeholder="唯一标识 ID (如 hollow-knight)"
                value={formId}
                onChange={(e) => setFormId(e.target.value)}
                className="w-full px-4 py-2.5 rounded-xl bg-zinc-950 border border-white/15 text-white"
                required
              />
              <input
                placeholder="显示名称 (如 空洞骑士)"
                value={formTitle}
                onChange={(e) => setFormTitle(e.target.value)}
                className="w-full px-4 py-2.5 rounded-xl bg-zinc-950 border border-white/15 text-white"
                required
              />
              <input
                placeholder="副标题 (可选，如 原生 Linux 版)"
                value={formSubtitle}
                onChange={(e) => setFormSubtitle(e.target.value)}
                className="w-full px-4 py-2.5 rounded-xl bg-zinc-950 border border-white/15 text-white"
              />
              <input
                placeholder="可执行文件绝对路径 (如 /home/yjgbg/games/run)"
                value={formCommand}
                onChange={(e) => setFormCommand(e.target.value)}
                className="w-full px-4 py-2.5 rounded-xl bg-zinc-950 border border-white/15 text-white"
                required
              />
              <input
                placeholder="启动参数 (可选，空格分隔)"
                value={formArgs}
                onChange={(e) => setFormArgs(e.target.value)}
                className="w-full px-4 py-2.5 rounded-xl bg-zinc-950 border border-white/15 text-white"
              />
              <input
                placeholder="工作目录 (默认 /home/yjgbg)"
                value={formCwd}
                onChange={(e) => setFormCwd(e.target.value)}
                className="w-full px-4 py-2.5 rounded-xl bg-zinc-950 border border-white/15 text-white"
              />
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setCustomModalOpen(false)}
                className="px-5 py-2.5 rounded-xl bg-zinc-800 text-zinc-300"
              >
                取消
              </button>
              <button type="submit" className="px-6 py-2.5 rounded-xl bg-amber-400 text-zinc-950 font-bold">
                保存游戏
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
