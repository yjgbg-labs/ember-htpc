import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Film, Play, QrCode, Tv2, UserCheck } from "lucide-react";
import type { MediaAuthState, MediaCardItem, MediaDetailResult, NavAction } from "../shared/ipc";

interface TencentViewProps {
  isActive: boolean;
  onBack: () => void;
}

const CATEGORIES: { id: string; label: string }[] = [
  { id: "100113", label: "电视剧" },
  { id: "100173", label: "电影" },
  { id: "100109", label: "综艺" },
  { id: "100119", label: "动漫" },
  { id: "100105", label: "纪录片" }
];

export function TencentView({ isActive, onBack }: TencentViewProps) {
  const [catIdx, setCatIdx] = useState(0);
  const [auth, setAuth] = useState<MediaAuthState>({ loggedIn: false });
  const [items, setItems] = useState<MediaCardItem[]>([]);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Episode Detail Modal
  const [detail, setDetail] = useState<MediaDetailResult | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [partIdx, setPartIdx] = useState(0);

  // QR Login Modal
  const [qrModal, setQrModal] = useState<{ token: string; image: string; statusText: string } | null>(null);

  const loadCategory = useCallback(async (index: number) => {
    const cat = CATEGORIES[index]!;
    setLoading(true);
    setError(null);
    try {
      const [authRes, browseRes] = await Promise.all([
        window.ember.mediaGetAuth("tencent"),
        window.ember.mediaBrowse("tencent", "", 1, cat.id)
      ]);
      setAuth(authRes);
      setItems(browseRes.items);
      setSelectedIdx(0);
    } catch (e: any) {
      setError(String(e?.message || "加载腾讯视频片库失败"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCategory(catIdx);
  }, [catIdx, loadCategory]);

  const openDetail = useCallback(async (card: MediaCardItem) => {
    setDetailLoading(true);
    setError(null);
    try {
      const res = await window.ember.mediaDetail("tencent", card.id);
      setDetail(res);
      setPartIdx(0);
    } catch (e: any) {
      setError(String(e?.message || "读取剧集选集失败"));
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const launchPart = useCallback(async (d: MediaDetailResult, pIdx: number) => {
    const part = d.parts?.[pIdx];
    await window.ember.mediaLaunchTencentVideo(
      d.id,
      part?.id,
      part ? `${d.title} · ${part.title}` : d.title
    );
  }, []);

  const startLogin = useCallback(async () => {
    try {
      const qr = await window.ember.mediaStartQrLogin("tencent");
      setQrModal({
        token: qr.token,
        image: qr.image,
        statusText: qr.hint || "请使用手机「腾讯视频 App」扫码登录"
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
        const res = await window.ember.mediaPollQrLogin("tencent", qrModal.token);
        if (cancelled) return;
        if (res.status === "confirmed") {
          setQrModal(null);
          const nextAuth = await window.ember.mediaGetAuth("tencent", true);
          setAuth(nextAuth);
        } else if (res.status === "scanned") {
          setQrModal((prev) => (prev ? { ...prev, statusText: "已扫码，请在手机端确认登录" } : null));
        }
      } catch {}
    }, 2200);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [qrModal]);

  const navHandlerRef = useRef<(nav: NavAction) => void>(() => {});
  navHandlerRef.current = (nav: NavAction) => {
    if (!isActive) return;
    if (qrModal) {
      if (nav === "cancel") setQrModal(null);
      return;
    }

    if (detail) {
      const partsCount = detail.parts?.length || 1;
      const cols = 4;
      if (nav === "cancel") {
        setDetail(null);
        return;
      }
      if (nav === "left") setPartIdx((i) => Math.max(0, i - 1));
      else if (nav === "right") setPartIdx((i) => Math.min(partsCount - 1, i + 1));
      else if (nav === "up") setPartIdx((i) => Math.max(0, i - cols));
      else if (nav === "down") setPartIdx((i) => Math.min(partsCount - 1, i + cols));
      else if (nav === "confirm") {
        void launchPart(detail, partIdx);
      }
      return;
    }

    if (nav === "cancel") {
      onBack();
      return;
    }
    if (nav === "options") {
      void startLogin();
      return;
    }
    if (nav === "bumper-l" || nav === "bumper-r") {
      const dir = nav === "bumper-l" ? -1 : 1;
      setCatIdx((i) => (i + dir + CATEGORIES.length) % CATEGORIES.length);
      return;
    }

    const total = items.length;
    if (total === 0) return;
    const cols = 4;
    if (nav === "left") setSelectedIdx((i) => Math.max(0, i - 1));
    else if (nav === "right") setSelectedIdx((i) => Math.min(total - 1, i + 1));
    else if (nav === "up") setSelectedIdx((i) => Math.max(0, i - cols));
    else if (nav === "down") setSelectedIdx((i) => Math.min(total - 1, i + cols));
    else if (nav === "confirm") {
      const card = items[selectedIdx];
      if (card) void openDetail(card);
    }
  };

  useEffect(() => {
    if (!isActive) return;
    const off = window.ember.onNavInput((nav) => navHandlerRef.current(nav));
    return () => off();
  }, [isActive]);

  const cardRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  useEffect(() => {
    cardRefs.current.get(selectedIdx)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selectedIdx]);

  return (
    <div className="fixed inset-0 z-30 bg-[#080d18] text-zinc-100 flex flex-col justify-between overflow-hidden ember-view-enter">
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-br from-[#0b162c] via-[#090d16] to-[#1a100c]" />

      {/* Header */}
      <header className="relative z-10 px-14 pt-9 pb-5 flex items-center justify-between">
        <div className="flex items-center gap-8">
          <button
            onClick={onBack}
            className="flex items-center gap-2.5 px-5 py-3 rounded-2xl bg-white/10 hover:bg-white/15 text-lg font-semibold transition"
          >
            <ArrowLeft className="w-6 h-6 text-sky-400" />
            <span>返回桌面 (B)</span>
          </button>

          <div className="flex items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-sky-400 via-emerald-400 to-orange-500 flex items-center justify-center shadow-lg">
              <Tv2 className="w-7 h-7 text-zinc-950" />
            </div>
            <div>
              <div className="text-2xl font-black tracking-wide text-white">腾讯视频</div>
              <div className="text-sm text-sky-300/85">好时光 · 大屏影院选集</div>
            </div>
          </div>

          <nav className="flex items-center gap-2 bg-black/35 border border-white/10 rounded-2xl p-2">
            <span className="px-3 py-1.5 text-sm font-bold text-zinc-300 bg-white/10 rounded-xl">LB</span>
            {CATEGORIES.map((c, idx) => (
              <button
                key={c.id}
                onClick={() => setCatIdx(idx)}
                className={`px-5 py-2.5 rounded-xl text-lg font-bold transition-all ${
                  idx === catIdx ? "bg-sky-400 text-zinc-950 shadow-lg" : "text-zinc-300 hover:text-white"
                }`}
              >
                {c.label}
              </button>
            ))}
            <span className="px-3 py-1.5 text-sm font-bold text-zinc-300 bg-white/10 rounded-xl">RB</span>
          </nav>
        </div>

        <button
          onClick={() => void startLogin()}
          className="flex items-center gap-3 px-6 py-3 rounded-2xl bg-white/10 hover:bg-sky-400 hover:text-zinc-950 border border-white/15 text-base font-bold transition"
        >
          {auth.loggedIn ? <UserCheck className="w-5 h-5 text-sky-300" /> : <QrCode className="w-5 h-5 text-sky-300" />}
          <span>
            {auth.loggedIn
              ? `${auth.nickname || "已登录"}${auth.membershipLabel ? ` · ${auth.membershipLabel}` : ""}`
              : "扫码登录账号 (Y)"}
          </span>
        </button>
      </header>

      {/* Poster Grid */}
      <main className="relative z-10 flex-1 px-14 py-4 overflow-y-auto ember-no-scrollbar">
        {error && (
          <div className="mb-4 p-4 rounded-2xl bg-rose-500/20 border border-rose-400/35 text-rose-200 text-lg">
            {error}
          </div>
        )}
        {detailLoading && (
          <div className="mb-4 p-4 rounded-2xl bg-sky-500/20 border border-sky-400/35 text-sky-200 text-lg animate-pulse">
            正在读取全集列表…
          </div>
        )}

        {loading ? (
          <div className="h-full flex items-center justify-center text-2xl text-sky-200/80 animate-pulse">
            正在加载热播片单…
          </div>
        ) : (
          <div className="grid grid-cols-4 gap-7 py-2">
            {items.map((item, idx) => {
              const focused = idx === selectedIdx;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    if (el) cardRefs.current.set(idx, el);
                    else cardRefs.current.delete(idx);
                  }}
                  onClick={() => {
                    setSelectedIdx(idx);
                    void openDetail(item);
                  }}
                  className={`group relative aspect-[16/10] rounded-3xl overflow-hidden text-left transition-all duration-200 ${
                    focused
                      ? "ring-4 ring-sky-400 scale-[1.04] shadow-2xl shadow-sky-500/30 z-10"
                      : "ring-1 ring-white/10 opacity-85 hover:opacity-100"
                  }`}
                >
                  {item.cover ? (
                    <img src={item.cover} alt={item.title} className="absolute inset-0 w-full h-full object-cover bg-zinc-900" />
                  ) : (
                    <div className="absolute inset-0 bg-zinc-900 flex items-center justify-center">
                      <Film className="w-14 h-14 text-sky-400/40" />
                    </div>
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/95 via-black/35 to-transparent" />
                  {item.badge && (
                    <div className="absolute top-3.5 right-3.5 px-3 py-1 rounded-full bg-amber-400 text-zinc-950 text-xs font-extrabold">
                      {item.badge}
                    </div>
                  )}
                  <div className="absolute bottom-0 inset-x-0 p-5">
                    <div className="text-xl font-extrabold text-white truncate">{item.title}</div>
                    {item.subtitle && <div className="text-sm text-zinc-300 truncate mt-1">{item.subtitle}</div>}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </main>

      {/* Footer */}
      <footer className="relative z-10 px-14 py-5 border-t border-white/10 bg-black/40 flex items-center justify-between text-base text-zinc-300">
        <div className="flex items-center gap-8">
          <span>
            <kbd className="px-3 py-1 rounded-lg bg-sky-400 text-zinc-950 font-bold mr-2">A</kbd>打开剧集选集
          </span>
          <span>
            <kbd className="px-3 py-1 rounded-lg bg-white/15 text-white font-bold mr-2">LB / RB</kbd>切换频道分类
          </span>
          <span>
            <kbd className="px-3 py-1 rounded-lg bg-white/15 text-white font-bold mr-2">Y</kbd>扫码登录账号
          </span>
          <span>
            <kbd className="px-3 py-1 rounded-lg bg-white/15 text-white font-bold mr-2">B</kbd>返回桌面
          </span>
        </div>
        <div className="text-sky-300/90 font-medium">播放中支持手柄 A 暂停 · 左右快进退 · 西瓜键呼出侧边栏退出</div>
      </footer>

      {/* Episode Picker Modal */}
      {detail && (
        <div className="fixed inset-0 z-40 bg-black/85 backdrop-blur-xl flex items-center justify-center p-12 ember-backdrop-in">
          <div className="w-full max-w-5xl max-h-[82vh] bg-zinc-900/95 border border-white/15 rounded-3xl p-10 flex flex-col justify-between shadow-2xl">
            <div className="flex items-start justify-between gap-8 pb-6 border-b border-white/10">
              <div className="space-y-2">
                <span className="inline-block px-3.5 py-1 rounded-full text-xs font-bold bg-sky-400/20 text-sky-300">
                  选集全屏播放 · 共 {detail.parts?.length || 1} 集
                </span>
                <h2 className="text-4xl font-black text-white">{detail.title}</h2>
                {detail.description && <p className="text-base text-zinc-400 line-clamp-2">{detail.description}</p>}
              </div>
              <button
                onClick={() => setDetail(null)}
                className="px-5 py-2.5 rounded-2xl bg-white/10 hover:bg-white/20 text-base font-bold shrink-0"
              >
                返回片库 (B)
              </button>
            </div>

            <div className="my-6 flex-1 overflow-y-auto grid grid-cols-4 gap-4 pr-2 ember-no-scrollbar">
              {(detail.parts && detail.parts.length > 0
                ? detail.parts
                : [{ id: "", title: "立即全屏正片播放" }]
              ).map((p, idx) => {
                const active = idx === partIdx;
                return (
                  <button
                    key={p.id || idx}
                    onClick={() => {
                      setPartIdx(idx);
                      void launchPart(detail, idx);
                    }}
                    className={`p-5 rounded-2xl text-left font-bold transition-all flex items-center justify-between gap-3 ${
                      active
                        ? "bg-sky-400 text-zinc-950 scale-[1.03] shadow-lg shadow-sky-400/25"
                        : "bg-white/5 hover:bg-white/10 text-zinc-100 border border-white/10"
                    }`}
                  >
                    <span className="text-lg truncate">{p.title}</span>
                    <Play className={`w-5 h-5 shrink-0 ${active ? "fill-zinc-950" : "text-sky-400"}`} />
                  </button>
                );
              })}
            </div>

            <div className="pt-4 border-t border-white/10 flex justify-between text-base text-zinc-400">
              <span>方向键选择剧集 · 按 A 立即进入全屏影院</span>
              <span>播放中按手柄 Y 可调出页面扫码 VIP 登录</span>
            </div>
          </div>
        </div>
      )}

      {qrModal && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-xl flex items-center justify-center p-8 ember-backdrop-in">
          <div className="bg-zinc-900 border border-white/15 rounded-3xl p-10 max-w-md w-full text-center space-y-6 shadow-2xl">
            <h3 className="text-2xl font-black text-white">扫码登录腾讯视频</h3>
            {qrModal.image && (
              <img src={qrModal.image} alt="QR" className="w-64 h-64 mx-auto rounded-2xl bg-white p-3" />
            )}
            <p className="text-base text-sky-200">{qrModal.statusText}</p>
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
