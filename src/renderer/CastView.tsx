import React, { useEffect, useState } from "react";
import { ArrowLeft, Cast, CheckCircle2, Pause, Play, Radio, Smartphone, Square, Tv2, Wifi } from "lucide-react";
import type { CastReceiverState, NavAction } from "../shared/ipc";

function formatClockTime(sec: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

interface CastViewProps {
  isActive: boolean;
  cast: CastReceiverState;
  onBack: () => void;
}

export function CastView({ isActive, cast, onBack }: CastViewProps) {
  const [btnIdx, setBtnIdx] = useState(0);
  const buttonCount = cast.active ? 3 : 1;

  useEffect(() => {
    if (btnIdx >= buttonCount) setBtnIdx(0);
  }, [buttonCount, btnIdx]);

  useEffect(() => {
    if (!window.ember || !isActive) return;
    const off = window.ember.onNavInput((nav: NavAction) => {
      if (nav === "cancel") {
        onBack();
        return;
      }
      if (!cast.active) {
        if (nav === "confirm") onBack();
        return;
      }
      if (nav === "left") setBtnIdx((i) => (i - 1 + buttonCount) % buttonCount);
      else if (nav === "right") setBtnIdx((i) => (i + 1) % buttonCount);
      else if (nav === "confirm") {
        if (btnIdx === 0) void window.ember.castControl("focus");
        else if (btnIdx === 1) void window.ember.castControl("toggle");
        else if (btnIdx === 2) void window.ember.castControl("stop");
      }
    });
    return () => off();
  }, [isActive, cast.active, btnIdx, buttonCount, onBack]);

  const progressPct =
    cast.duration > 0 ? Math.min(100, Math.max(0, (cast.position / cast.duration) * 100)) : 0;

  return (
    <div className="fixed inset-0 z-30 bg-[#070b12] text-zinc-100 flex flex-col justify-between p-14 overflow-hidden ember-view-enter">
      {/* Ambient Background Glow */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        <div className="absolute -top-40 -right-32 w-[680px] h-[680px] rounded-full bg-sky-500/15 blur-3xl" />
        <div className="absolute -bottom-48 -left-32 w-[620px] h-[620px] rounded-full bg-amber-500/10 blur-3xl" />
      </div>

      {/* Header */}
      <header className="relative z-10 flex items-center justify-between">
        <div className="flex items-center gap-5">
          <button
            onClick={onBack}
            className="flex items-center gap-2.5 px-5 py-3 rounded-2xl bg-white/10 hover:bg-white/15 border border-white/15 text-lg font-bold transition"
          >
            <ArrowLeft className="w-5 h-5" />
            <span>返回桌面 (B)</span>
          </button>
          <div className="flex items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-sky-500/20 border border-sky-400/40 flex items-center justify-center">
              <Cast className="w-6 h-6 text-sky-300" />
            </div>
            <div>
              <h1 className="text-3xl font-black text-white tracking-tight">无线投屏中心</h1>
              <p className="text-sm text-zinc-400 font-medium">
                DLNA DMR-1.50 · 腾讯视频 / 哔哩哔哩 / 爱奇艺 / 优酷 原生 4K HDR 硬解直通
              </p>
            </div>
          </div>
        </div>

        <div
          className={`flex items-center gap-3 px-5 py-3 rounded-2xl border text-base font-bold ${
            cast.online
              ? "bg-emerald-500/15 border-emerald-400/40 text-emerald-200"
              : "bg-rose-500/15 border-rose-400/40 text-rose-200"
          }`}
        >
          <Radio className={`w-5 h-5 ${cast.online ? "text-emerald-400 animate-pulse" : "text-rose-400"}`} />
          <span>{cast.online ? `投屏接收器在线 · ${cast.ip}:${cast.port}` : "投屏接收服务启动中…"}</span>
        </div>
      </header>

      {/* Main Grid */}
      <div className="relative z-10 grid grid-cols-12 gap-8 my-auto py-6">
        {/* Left: Receiver Card & Now Casting Status */}
        <div className="col-span-7 rounded-3xl bg-zinc-900/80 border border-white/15 p-10 backdrop-blur-xl flex flex-col justify-between shadow-2xl space-y-8">
          <div className="space-y-4">
            <div className="inline-flex items-center gap-2.5 px-4 py-1.5 rounded-full bg-sky-500/20 border border-sky-400/35 text-sky-200 text-sm font-bold">
              <Wifi className="w-4 h-4 text-sky-300" />
              <span>局域网广播名称</span>
            </div>
            <div className="text-6xl font-black text-white tracking-tight flex items-center gap-4">
              <span>{cast.deviceName}</span>
              {cast.online && <CheckCircle2 className="w-10 h-10 text-emerald-400 shrink-0" />}
            </div>
            <p className="text-lg text-zinc-300 leading-relaxed">
              常驻后台随时待命：即使电视处于息屏待机或正在运行游戏，手机端发起投屏也会<strong>自动唤醒亮屏、无损冻结后台游戏</strong>并全屏播放。
            </p>
          </div>

          {cast.active ? (
            <div className="rounded-2xl bg-sky-500/10 border border-sky-400/35 p-6 space-y-5">
              <div className="flex items-center justify-between">
                <span className="px-3.5 py-1 rounded-full bg-sky-400 text-zinc-950 text-xs font-extrabold">
                  {cast.sourceApp || "正在投屏"} · {cast.phase === "paused" ? "已暂停" : "播放中"}
                </span>
                <span className="text-sm text-sky-200 font-bold tabular-nums">
                  {formatClockTime(cast.position)} / {formatClockTime(cast.duration)}
                </span>
              </div>
              <div className="text-2xl font-extrabold text-white truncate">{cast.title}</div>
              <div className="h-2.5 rounded-full bg-white/15 overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-sky-400 to-teal-300 transition-all duration-300"
                  style={{ width: `${Math.max(2, progressPct)}%` }}
                />
              </div>
              <div className="flex items-center gap-4 pt-1">
                <button
                  onClick={() => void window.ember.castControl("focus")}
                  className={`flex items-center gap-2.5 px-7 py-3.5 rounded-2xl font-extrabold text-lg transition ${
                    btnIdx === 0
                      ? "bg-amber-400 text-zinc-950 ring-4 ring-amber-300/50 shadow-lg"
                      : "bg-white/10 text-white hover:bg-white/15"
                  }`}
                >
                  <Tv2 className="w-5 h-5" />
                  <span>切回全屏画面</span>
                </button>
                <button
                  onClick={() => void window.ember.castControl("toggle")}
                  className={`flex items-center gap-2.5 px-6 py-3.5 rounded-2xl font-bold text-lg transition ${
                    btnIdx === 1
                      ? "bg-amber-400 text-zinc-950 ring-4 ring-amber-300/50 shadow-lg"
                      : "bg-white/10 text-white hover:bg-white/15"
                  }`}
                >
                  {cast.phase === "paused" ? <Play className="w-5 h-5" /> : <Pause className="w-5 h-5" />}
                  <span>{cast.phase === "paused" ? "继续播放" : "暂停"}</span>
                </button>
                <button
                  onClick={() => void window.ember.castControl("stop")}
                  className={`flex items-center gap-2.5 px-6 py-3.5 rounded-2xl font-bold text-lg transition ${
                    btnIdx === 2
                      ? "bg-rose-500 text-white ring-4 ring-rose-300/50 shadow-lg"
                      : "bg-rose-500/20 border border-rose-400/40 text-rose-200 hover:bg-rose-500/30"
                  }`}
                >
                  <Square className="w-5 h-5" />
                  <span>结束投屏</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="rounded-2xl bg-white/5 border border-white/10 p-6 flex items-center justify-between">
              <div className="space-y-1">
                <div className="text-xl font-bold text-white">当前空闲 · 等待手机连接</div>
                <div className="text-sm text-zinc-400">
                  支持手机端拖动进度条、切换 1080P / 4K 清晰度、自动连播下一集，也可用手柄直接快进暂停
                </div>
              </div>
              <Smartphone className="w-11 h-11 text-sky-400/80 shrink-0 ml-4" />
            </div>
          )}
        </div>

        {/* Right: 3-Step Tencent Video & Mobile App Guide */}
        <div className="col-span-5 rounded-3xl bg-zinc-900/75 border border-white/12 p-9 backdrop-blur-xl flex flex-col justify-between space-y-6">
          <h2 className="text-2xl font-black text-white">腾讯视频 / 手机 App 投屏步骤</h2>

          <div className="space-y-5">
            <div className="flex items-start gap-4">
              <div className="w-10 h-10 rounded-xl bg-sky-400 text-zinc-950 font-black text-xl flex items-center justify-center shrink-0">
                1
              </div>
              <div>
                <div className="text-lg font-extrabold text-white">连接同一局域网 Wi-Fi</div>
                <div className="text-sm text-zinc-400 mt-1">
                  确保手机与客厅主机处于同一家庭网络（主机当前地址 <code className="text-sky-300">{cast.ip}</code>）。
                </div>
              </div>
            </div>

            <div className="flex items-start gap-4">
              <div className="w-10 h-10 rounded-xl bg-sky-400 text-zinc-950 font-black text-xl flex items-center justify-center shrink-0">
                2
              </div>
              <div>
                <div className="text-lg font-extrabold text-white">点击视频播放页右上角「TV 投屏」</div>
                <div className="text-sm text-zinc-400 mt-1">
                  打开手机端<strong>腾讯视频</strong>（或哔哩哔哩、爱奇艺、优酷、夸克网盘），进入任意剧集播放页点击右上角 TV 图标。
                </div>
              </div>
            </div>

            <div className="flex items-start gap-4">
              <div className="w-10 h-10 rounded-xl bg-amber-400 text-zinc-950 font-black text-xl flex items-center justify-center shrink-0">
                3
              </div>
              <div>
                <div className="text-lg font-extrabold text-white">选择「{cast.deviceName}」即可全屏秒播</div>
                <div className="text-sm text-zinc-400 mt-1">
                  无需停留在当前页面——在桌面、游戏中或电视待机黑屏时均可直接投屏。
                </div>
              </div>
            </div>
          </div>

          <div className="rounded-2xl bg-black/40 border border-white/10 p-4 text-sm text-zinc-300 space-y-1.5">
            <div className="font-bold text-amber-300">🎮 投屏播放中手柄快捷键</div>
            <div>• <strong>A 键</strong>：暂停 / 继续播放（同步回传手机端状态）</div>
            <div>• <strong>方向键 左 / 右</strong>：快退 10 秒 / 快进 10 秒</div>
            <div>• <strong>方向键 上 / 下</strong>：增减投屏音量 · <strong>西瓜键 / B</strong>：呼出快捷菜单</div>
          </div>
        </div>
      </div>

      <footer className="relative z-10 flex items-center justify-between text-sm text-zinc-400 border-t border-white/10 pt-4">
        <span>支持协议：DLNA DMR-1.50 · UPnP AVTransport / ConnectionManager / GENA · Bilibili NVA/1.0</span>
        <span>音频输出：独立虚拟总线（栖间 HTPC）· 解码器：mpv Wayland GPU 硬解</span>
      </footer>
    </div>
  );
}
