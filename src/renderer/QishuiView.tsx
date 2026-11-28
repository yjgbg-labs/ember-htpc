import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Disc3, ListMusic, Music2, Pause, Play, QrCode, Sparkles, UserCheck } from "lucide-react";
import type { LyricLine, MediaAuthState, MediaCardItem, NavAction } from "../shared/ipc";

interface QishuiViewProps {
  isActive: boolean;
  onBack: () => void;
  audioRef: React.RefObject<HTMLAudioElement | null>;
  nowPlaying: {
    song: MediaCardItem | null;
    playing: boolean;
    currentTime: number;
    duration: number;
    qualityLabel: string;
    lyrics: LyricLine[];
  };
  onPlaySong: (song: MediaCardItem, playlist: MediaCardItem[]) => Promise<void>;
  onTogglePlay: () => void;
}

type QishuiSection = "recommend" | "folders";

function fmtSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "00:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function QishuiView({
  isActive,
  onBack,
  nowPlaying,
  onPlaySong,
  onTogglePlay
}: QishuiViewProps) {
  const [section, setSection] = useState<QishuiSection>("recommend");
  const [auth, setAuth] = useState<MediaAuthState>({ loggedIn: false });
  const [songs, setSongs] = useState<MediaCardItem[]>([]);
  const [folders, setFolders] = useState<MediaCardItem[]>([]);
  const [activeFolder, setActiveFolder] = useState<MediaCardItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedIdx, setSelectedIdx] = useState(0);

  // QR Login Modal
  const [qrModal, setQrModal] = useState<{ token: string; image: string; statusText: string } | null>(null);

  const loadRecommend = useCallback(async () => {
    setLoading(true);
    setError(null);
    setActiveFolder(null);
    try {
      const [authRes, browseRes] = await Promise.all([
        window.ember.mediaGetAuth("qishui"),
        window.ember.mediaBrowse("qishui")
      ]);
      setAuth(authRes);
      setSongs(browseRes.items);
      setSelectedIdx(0);
    } catch (e: any) {
      setError(String(e?.message || "加载汽水音乐推荐失败"));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadFolders = useCallback(async () => {
    setLoading(true);
    setError(null);
    setActiveFolder(null);
    try {
      const res = await window.ember.mediaFolders("qishui");
      setFolders(res.items);
      setSelectedIdx(0);
    } catch (e: any) {
      setError(String(e?.message || "请先扫码登录汽水音乐同步歌单"));
    } finally {
      setLoading(false);
    }
  }, []);

  const openFolder = useCallback(async (folder: MediaCardItem) => {
    setLoading(true);
    setError(null);
    try {
      const res = await window.ember.mediaFolderDetail("qishui", folder.id);
      setActiveFolder(folder);
      setSongs(res.items);
      setSelectedIdx(0);
    } catch (e: any) {
      setError(String(e?.message || "加载歌单歌曲失败"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRecommend();
  }, [loadRecommend]);

  const startLogin = useCallback(async () => {
    try {
      const qr = await window.ember.mediaStartQrLogin("qishui");
      setQrModal({
        token: qr.token,
        image: qr.image,
        statusText: qr.hint || "请打开手机「汽水音乐 → 搜索 → 扫一扫」确认登录"
      });
    } catch (e: any) {
      setError(String(e?.message || "获取登录二维码失败"));
    }
  }, []);

  useEffect(() => {
    if (!qrModal) return;
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const res = await window.ember.mediaPollQrLogin("qishui", qrModal.token);
        if (cancelled) return;
        if (res.status === "confirmed") {
          setQrModal(null);
          const nextAuth = await window.ember.mediaGetAuth("qishui", true);
          setAuth(nextAuth);
          void loadRecommend();
        } else if (res.status === "scanned") {
          setQrModal((prev) => (prev ? { ...prev, statusText: "已扫码，请在手机上点击确认登录" } : null));
        } else if (res.status === "expired") {
          setQrModal((prev) => (prev ? { ...prev, statusText: "二维码已过期，按 B 关闭后重试" } : null));
        }
      } catch {}
    }, 2200);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [qrModal, loadRecommend]);

  const displayList = section === "folders" && !activeFolder ? folders : songs;

  const activeLyricIndex = useMemo(() => {
    const lyrics = nowPlaying.lyrics;
    if (!lyrics.length) return -1;
    let idx = 0;
    for (let i = 0; i < lyrics.length; i++) {
      if (nowPlaying.currentTime + 0.25 >= lyrics[i]!.timeSec) idx = i;
      else break;
    }
    return idx;
  }, [nowPlaying.lyrics, nowPlaying.currentTime]);

  const navHandlerRef = useRef<(nav: NavAction) => void>(() => {});
  navHandlerRef.current = (nav: NavAction) => {
    if (!isActive) return;
    if (qrModal) {
      if (nav === "cancel") setQrModal(null);
      return;
    }
    if (nav === "cancel") {
      if (activeFolder) {
        void loadFolders();
      } else {
        onBack();
      }
      return;
    }
    if (nav === "options") {
      void startLogin();
      return;
    }
    if (nav === "bumper-l" || nav === "bumper-r") {
      const nextSec: QishuiSection = section === "recommend" ? "folders" : "recommend";
      setSection(nextSec);
      if (nextSec === "recommend") void loadRecommend();
      else void loadFolders();
      return;
    }
    const count = displayList.length;
    if (count === 0) return;

    if (nav === "up") setSelectedIdx((i) => Math.max(0, i - 1));
    else if (nav === "down") setSelectedIdx((i) => Math.min(count - 1, i + 1));
    else if (nav === "left" || nav === "right") {
      onTogglePlay();
    } else if (nav === "confirm") {
      const item = displayList[selectedIdx];
      if (!item) return;
      if (section === "folders" && !activeFolder) {
        void openFolder(item);
      } else if (nowPlaying.song?.id === item.id) {
        onTogglePlay();
      } else {
        void onPlaySong(item, songs);
      }
    }
  };

  useEffect(() => {
    if (!isActive) return;
    const off = window.ember.onNavInput((nav) => navHandlerRef.current(nav));
    return () => off();
  }, [isActive]);

  const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  useEffect(() => {
    itemRefs.current.get(selectedIdx)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selectedIdx]);

  return (
    <div className="fixed inset-0 z-30 bg-[#061517] text-zinc-100 flex flex-col justify-between overflow-hidden ember-view-enter">
      {/* Ambient Album Backdrop */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        {nowPlaying.song?.cover && (
          <img
            src={nowPlaying.song.cover}
            alt=""
            className="w-full h-full object-cover opacity-30 blur-3xl scale-110 transition-all duration-700"
          />
        )}
        <div className="absolute inset-0 bg-gradient-to-br from-[#041214]/90 via-[#071c1f]/85 to-[#062825]/90" />
      </div>

      {/* Header */}
      <header className="relative z-10 px-14 pt-9 pb-5 flex items-center justify-between">
        <div className="flex items-center gap-8">
          <button
            onClick={onBack}
            className="flex items-center gap-2.5 px-5 py-3 rounded-2xl bg-white/10 hover:bg-white/15 text-lg font-semibold transition"
          >
            <ArrowLeft className="w-6 h-6 text-teal-300" />
            <span>返回桌面 (B)</span>
          </button>

          <div className="flex items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-teal-300 to-emerald-500 flex items-center justify-center shadow-lg shadow-teal-500/30">
              <Music2 className="w-7 h-7 text-zinc-950" />
            </div>
            <div>
              <div className="text-2xl font-black tracking-wide text-white">汽水音乐</div>
              <div className="text-sm text-teal-300/85">发现好歌 · 留住心动</div>
            </div>
          </div>

          <nav className="flex items-center gap-2.5 bg-black/35 border border-white/10 rounded-2xl p-2">
            <span className="px-3 py-1.5 text-sm font-bold text-zinc-300 bg-white/10 rounded-xl">LB</span>
            <button
              onClick={() => {
                setSection("recommend");
                void loadRecommend();
              }}
              className={`px-6 py-2.5 rounded-xl text-lg font-bold transition-all ${
                section === "recommend" ? "bg-teal-400 text-zinc-950 shadow-lg" : "text-zinc-300 hover:text-white"
              }`}
            >
              个性推荐
            </button>
            <button
              onClick={() => {
                setSection("folders");
                void loadFolders();
              }}
              className={`px-6 py-2.5 rounded-xl text-lg font-bold transition-all ${
                section === "folders" ? "bg-teal-400 text-zinc-950 shadow-lg" : "text-zinc-300 hover:text-white"
              }`}
            >
              我的歌单
            </button>
            <span className="px-3 py-1.5 text-sm font-bold text-zinc-300 bg-white/10 rounded-xl">RB</span>
          </nav>
        </div>

        <button
          onClick={() => void startLogin()}
          className="flex items-center gap-3 px-6 py-3 rounded-2xl bg-white/10 hover:bg-teal-400 hover:text-zinc-950 border border-white/15 text-base font-bold transition"
        >
          {auth.loggedIn ? <UserCheck className="w-5 h-5 text-teal-300" /> : <QrCode className="w-5 h-5 text-teal-300" />}
          <span>{auth.loggedIn ? `已登录：${auth.nickname || "汽水账号"} (按 Y 切换)` : "扫码登录账号 (Y)"}</span>
        </button>
      </header>

      {/* Main Split View: Left Song List + Right Vinyl & Live Lyrics */}
      <main className="relative z-10 flex-1 px-14 py-4 grid grid-cols-12 gap-10 min-h-0">
        {/* Left List */}
        <div className="col-span-6 flex flex-col min-h-0 bg-black/30 border border-white/10 rounded-3xl p-6 backdrop-blur-xl">
          <div className="flex items-center justify-between pb-4 border-b border-white/10">
            <div className="flex items-center gap-2.5 text-xl font-bold text-white">
              {section === "folders" && !activeFolder ? (
                <>
                  <ListMusic className="w-6 h-6 text-teal-300" />
                  <span>收藏与喜欢歌单</span>
                </>
              ) : (
                <>
                  <Sparkles className="w-6 h-6 text-teal-300" />
                  <span>{activeFolder ? activeFolder.title : "今日心动推荐"}</span>
                </>
              )}
            </div>
            <span className="text-sm text-zinc-400">共 {displayList.length} 项</span>
          </div>

          {error && (
            <div className="mt-4 p-4 rounded-2xl bg-rose-500/20 border border-rose-400/35 text-rose-200 text-base">
              {error}
            </div>
          )}

          {loading ? (
            <div className="flex-1 flex items-center justify-center text-xl text-teal-200/80 animate-pulse">
              正在载入音乐列表…
            </div>
          ) : (
            <div className="mt-4 flex-1 overflow-y-auto space-y-3 pr-2 ember-no-scrollbar">
              {displayList.map((item, idx) => {
                const focused = idx === selectedIdx;
                const activeSong = nowPlaying.song?.id === item.id;
                return (
                  <button
                    key={item.id}
                    ref={(el) => {
                      if (el) itemRefs.current.set(idx, el);
                      else itemRefs.current.delete(idx);
                    }}
                    onClick={() => {
                      setSelectedIdx(idx);
                      if (section === "folders" && !activeFolder) void openFolder(item);
                      else void onPlaySong(item, songs);
                    }}
                    className={`w-full flex items-center gap-5 p-4 rounded-2xl text-left transition-all duration-200 ${
                      focused
                        ? "bg-teal-400 text-zinc-950 scale-[1.015] shadow-xl shadow-teal-400/25"
                        : activeSong
                        ? "bg-teal-500/20 border border-teal-400/40 text-white"
                        : "bg-white/5 hover:bg-white/10 text-zinc-100 border border-transparent"
                    }`}
                  >
                    {item.cover ? (
                      <img src={item.cover} alt="" className="w-16 h-16 rounded-xl object-cover shrink-0 bg-zinc-900" />
                    ) : (
                      <div className="w-16 h-16 rounded-xl bg-zinc-800 flex items-center justify-center shrink-0">
                        <Music2 className="w-7 h-7 text-teal-300" />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="text-xl font-bold truncate">{item.title}</div>
                      <div className={`text-base truncate mt-0.5 ${focused ? "text-zinc-800" : "text-zinc-400"}`}>
                        {item.subtitle || "精选推荐"}
                      </div>
                    </div>
                    {activeSong && (
                      <span
                        className={`px-3.5 py-1.5 rounded-full text-sm font-bold ${
                          focused ? "bg-zinc-950 text-teal-300" : "bg-teal-400 text-zinc-950"
                        }`}
                      >
                        {nowPlaying.playing ? "播放中" : "已暂停"}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Right Vinyl Player + Live Synchronized Lyrics */}
        <div className="col-span-6 flex flex-col justify-between bg-black/30 border border-white/10 rounded-3xl p-8 backdrop-blur-xl min-h-0">
          {nowPlaying.song ? (
            <>
              <div className="flex items-center gap-7">
                <div className="relative w-36 h-36 shrink-0">
                  <div
                    className={`w-full h-full rounded-full border-4 border-teal-300/40 shadow-2xl overflow-hidden ${
                      nowPlaying.playing ? "ember-spin-slow" : ""
                    }`}
                  >
                    {nowPlaying.song.cover ? (
                      <img src={nowPlaying.song.cover} alt="" className="w-full h-full object-cover" />
                    ) : (
                      <div className="w-full h-full bg-zinc-900 flex items-center justify-center">
                        <Disc3 className="w-14 h-14 text-teal-300" />
                      </div>
                    )}
                  </div>
                </div>

                <div className="min-w-0 flex-1 space-y-2">
                  <span className="inline-block px-3.5 py-1 rounded-full text-xs font-bold bg-teal-400/20 text-teal-200 border border-teal-400/30">
                    {nowPlaying.qualityLabel}
                  </span>
                  <h2 className="text-3xl font-black text-white truncate">{nowPlaying.song.title}</h2>
                  <p className="text-lg text-zinc-300 truncate">{nowPlaying.song.subtitle}</p>
                </div>

                <button
                  onClick={onTogglePlay}
                  className="w-16 h-16 rounded-full bg-teal-400 hover:bg-teal-300 text-zinc-950 flex items-center justify-center shadow-xl shadow-teal-400/30 shrink-0"
                >
                  {nowPlaying.playing ? (
                    <Pause className="w-8 h-8 fill-zinc-950" />
                  ) : (
                    <Play className="w-8 h-8 fill-zinc-950 ml-0.5" />
                  )}
                </button>
              </div>

              {/* Synchronized Scrolling Lyrics */}
              <div className="my-6 flex-1 overflow-hidden flex flex-col justify-center items-center text-center px-4 space-y-4">
                {nowPlaying.lyrics.length > 0 ? (
                  nowPlaying.lyrics
                    .slice(Math.max(0, activeLyricIndex - 2), Math.max(5, activeLyricIndex + 4))
                    .map((line, idx) => {
                      const realIdx = Math.max(0, activeLyricIndex - 2) + idx;
                      const isCurrent = realIdx === activeLyricIndex;
                      return (
                        <div
                          key={`${line.timeSec}-${realIdx}`}
                          className={`transition-all duration-300 ${
                            isCurrent
                              ? "text-3xl font-extrabold text-teal-300 scale-105 drop-shadow"
                              : "text-xl text-zinc-400/75"
                          }`}
                        >
                          {line.text}
                        </div>
                      );
                    })
                ) : (
                  <div className="text-xl text-zinc-400">纯音乐或暂无滚动歌词，尽享此刻旋律</div>
                )}
              </div>

              {/* Progress Bar */}
              <div className="space-y-2">
                <div className="h-2.5 rounded-full bg-white/10 overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-r from-teal-300 to-emerald-400 transition-all duration-300"
                    style={{
                      width: `${
                        nowPlaying.duration > 0
                          ? Math.min(100, (nowPlaying.currentTime / nowPlaying.duration) * 100)
                          : 0
                      }%`
                    }}
                  />
                </div>
                <div className="flex justify-between text-sm text-zinc-400 tabular-nums font-medium">
                  <span>{fmtSec(nowPlaying.currentTime)}</span>
                  <span>{fmtSec(nowPlaying.duration)}</span>
                </div>
              </div>
            </>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-center space-y-4 text-zinc-400">
              <Disc3 className="w-20 h-20 text-teal-400/40" />
              <div className="text-2xl font-bold text-zinc-200">选择左侧任意歌曲按 A 立即播放</div>
              <div className="text-base text-zinc-400">支持后台持续播放 · 返回主机桌面选游戏时音乐也不会中断</div>
            </div>
          )}
        </div>
      </main>

      {/* Footer */}
      <footer className="relative z-10 px-14 py-5 border-t border-white/10 bg-black/40 flex items-center justify-between text-base text-zinc-300">
        <div className="flex items-center gap-8">
          <span>
            <kbd className="px-3 py-1 rounded-lg bg-teal-400 text-zinc-950 font-bold mr-2">A</kbd>播放 / 确认
          </span>
          <span>
            <kbd className="px-3 py-1 rounded-lg bg-white/15 text-white font-bold mr-2">← →</kbd>暂停 / 继续
          </span>
          <span>
            <kbd className="px-3 py-1 rounded-lg bg-white/15 text-white font-bold mr-2">Y</kbd>扫码登录账号
          </span>
          <span>
            <kbd className="px-3 py-1 rounded-lg bg-white/15 text-white font-bold mr-2">B</kbd>返回主机桌面
          </span>
        </div>
        <div className="text-teal-300/90 font-medium">专用音频总线 · 栖间 HTPC</div>
      </footer>

      {qrModal && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-xl flex items-center justify-center p-8 ember-backdrop-in">
          <div className="bg-zinc-900 border border-white/15 rounded-3xl p-10 max-w-md w-full text-center space-y-6 shadow-2xl">
            <h3 className="text-2xl font-black text-white">扫码登录汽水音乐</h3>
            {qrModal.image && (
              <img src={qrModal.image} alt="QR" className="w-64 h-64 mx-auto rounded-2xl bg-white p-3" />
            )}
            <p className="text-base text-teal-200">{qrModal.statusText}</p>
            <button
              onClick={() => setQrModal(null)}
              className="w-full py-3.5 rounded-2xl bg-white/10 hover:bg-white/20 text-lg font-bold text-white"
            >
              关闭 (B)
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
