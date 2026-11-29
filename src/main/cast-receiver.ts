import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server as NetServer, type Socket as NetSocket } from "node:net";
import { networkInterfaces } from "node:os";
import type { CastReceiverState, NavAction } from "../shared/ipc";
import { HTPC_VIRTUAL_SINK } from "./audio";

const SSDP_MULTICAST_ADDR = "239.255.255.250";
const SSDP_PORT = 1900;

const SINK_PROTOCOLS = [
  "http-get:*:video/mp4:*",
  "http-get:*:application/vnd.apple.mpegurl:*",
  "http-get:*:application/x-mpegURL:*",
  "http-get:*:audio/mpegurl:*",
  "http-get:*:video/mp2t:*",
  "http-get:*:video/vnd.dlna.mpeg-tts:*",
  "http-get:*:video/mpeg:*",
  "http-get:*:video/x-matroska:*",
  "http-get:*:video/x-msvideo:*",
  "http-get:*:video/x-flv:*",
  "http-get:*:video/webm:*",
  "http-get:*:video/quicktime:*",
  "http-get:*:video/3gpp:*",
  "http-get:*:audio/mpeg:*",
  "http-get:*:audio/mp4:*",
  "http-get:*:audio/x-m4a:*",
  "http-get:*:audio/aac:*",
  "http-get:*:audio/flac:*",
  "http-get:*:audio/wav:*",
  "http-get:*:audio/ogg:*"
].join(",");

export function xmlEscape(raw: string): string {
  return String(raw).replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&apos;";
    }
  });
}

export function decodeXmlEntities(raw: string): string {
  if (!raw) return "";
  const unwrapped = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return unwrapped.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/gi, (full, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "quot") return '"';
    if (lower === "apos") return "'";
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    return full;
  });
}

export function parseHmsToSeconds(raw: string): number | undefined {
  const text = String(raw ?? "").trim();
  if (!text) return undefined;
  const hms = text.match(/^(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/);
  if (hms) {
    const h = Number.parseInt(hms[1]!, 10);
    const m = Number.parseInt(hms[2]!, 10);
    const s = Number.parseInt(hms[3]!, 10);
    const frac = hms[4] ? Number.parseFloat(`0.${hms[4]}`) : 0;
    const total = h * 3600 + m * 60 + s + frac;
    return Number.isFinite(total) ? total : undefined;
  }
  const ms = text.match(/^(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/);
  if (ms) {
    const m = Number.parseInt(ms[1]!, 10);
    const s = Number.parseInt(ms[2]!, 10);
    const frac = ms[3] ? Number.parseFloat(`0.${ms[3]}`) : 0;
    const total = m * 60 + s + frac;
    return Number.isFinite(total) ? total : undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const n = Number.parseFloat(text);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export function formatSecondsToHms(sec: number): string {
  const clamped = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export interface ParsedSoapRequest {
  action: string;
  args: Record<string, string>;
}

/**
 * Lightweight, zero-dependency SOAP 1.1 parser tailored for UPnP/DLNA AVTransport,
 * RenderingControl, and ConnectionManager requests (including Tencent Video / Cling / iOS quirks).
 */
export function parseSoapRequest(xmlBody: string, soapActionHeader?: string): ParsedSoapRequest | null {
  if (!xmlBody || xmlBody.length > 1024 * 1024 || /<!DOCTYPE|<!ENTITY/i.test(xmlBody)) {
    return null;
  }
  const bodyMatch = xmlBody.match(/<(?:[A-Za-z0-9_-]+:)?Body\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?Body>/i);
  const innerBody = bodyMatch ? bodyMatch[1]!.trim() : xmlBody.trim();

  const actionOpen = innerBody.match(/^<(?:[A-Za-z0-9_-]+:)?([A-Za-z0-9_]+)\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?\1\s*>/);
  const selfClosing = !actionOpen
    ? innerBody.match(/^<(?:[A-Za-z0-9_-]+:)?([A-Za-z0-9_]+)\b[^>]*\/>/)
    : null;

  let action = actionOpen?.[1] ?? selfClosing?.[1] ?? "";
  if (!action && soapActionHeader) {
    const hdrMatch = soapActionHeader.replace(/"/g, "").match(/#([A-Za-z0-9_]+)$/);
    if (hdrMatch) action = hdrMatch[1]!;
  }
  if (!action || action === "Fault") return null;

  const argsXml = actionOpen?.[2] ?? "";
  const args: Record<string, string> = {};
  const tagRe = /<(?:[A-Za-z0-9_-]+:)?([A-Za-z0-9_]+)\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?\1\s*>|<(?:[A-Za-z0-9_-]+:)?([A-Za-z0-9_]+)\b[^>]*\/>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(argsXml)) !== null) {
    if (m[1]) {
      args[m[1]] = decodeXmlEntities(m[2] ?? "").trim();
    } else if (m[3]) {
      args[m[3]] = "";
    }
  }

  return { action, args };
}

export function parseDidlMetadata(rawMeta: string): { title?: string; duration?: number; sourceApp?: string } {
  if (!rawMeta || /<!DOCTYPE|<!ENTITY/i.test(rawMeta)) return {};
  // DIDL-Lite may arrive already decoded once by parseSoapRequest, or occasionally double-encoded
  const didl = rawMeta.includes("<DIDL-Lite") || rawMeta.includes("<item") ? rawMeta : decodeXmlEntities(rawMeta);
  const titleMatch = didl.match(/<(?:[A-Za-z0-9_-]+:)?title\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?title>/i);
  const durMatch = didl.match(/\bduration\s*=\s*["']([^"']+)["']/i);
  const rawTitle = titleMatch ? decodeXmlEntities(titleMatch[1]!).trim() : undefined;
  const cleanTitle =
    rawTitle && !/^https?:\/\//i.test(rawTitle) && rawTitle.toLowerCase() !== "null" && rawTitle !== "unknown"
      ? rawTitle.slice(0, 180)
      : undefined;

  let sourceApp: string | undefined;
  if (/qq\.com|myqcloud\.com|gtimg\.com|QQLive|TxDlna/i.test(didl)) sourceApp = "腾讯视频";
  else if (/bilibili|bilivideo|hdslb/i.test(didl)) sourceApp = "哔哩哔哩";
  else if (/iqiyi|qiyi/i.test(didl)) sourceApp = "爱奇艺";
  else if (/youku|alicdn/i.test(didl)) sourceApp = "优酷视频";

  return {
    title: cleanTitle,
    duration: durMatch ? parseHmsToSeconds(durMatch[1]!) : undefined,
    sourceApp
  };
}

export function inferSourceAppFromUrl(url: string, fallback?: string): string {
  if (fallback) return fallback;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (
      host.endsWith("qq.com") ||
      host.endsWith("gtimg.com") ||
      host.endsWith("myqcloud.com") ||
      host.endsWith("smtcdns.net")
    ) {
      return "腾讯视频";
    }
    if (host.endsWith("bilivideo.com") || host.endsWith("bilibili.com") || host.endsWith("hdslb.com") || host.includes("bili")) {
      return "哔哩哔哩";
    }
    if (host.endsWith("iqiyi.com") || host.endsWith("inter.iqiyi.com") || host.includes("qiyi")) {
      return "爱奇艺";
    }
    if (host.endsWith("youku.com") || host.endsWith("ykimg.com")) {
      return "优酷视频";
    }
  } catch {}
  return "DLNA 投屏";
}

export function resolveHttpHeadersForCastUrl(url: string): { userAgent: string; headers: string[] } {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (
      host.endsWith("bilivideo.com") ||
      host.endsWith("bilibili.com") ||
      host.endsWith("hdslb.com") ||
      host.endsWith("akamaized.net")
    ) {
      return {
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36",
        headers: ["Referer: https://www.bilibili.com/"]
      };
    }
    // Tencent Video CDN (`*.tc.qq.com`, `*.vod2.myqcloud.com`, `*.smtcdns.net`, etc.) MUST NOT receive a foreign Referer!
    return {
      userAgent:
        "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
      headers: []
    };
  } catch {
    return {
      userAgent: "Mozilla/5.0",
      headers: []
    };
  }
}

export function buildSoapEnvelope(service: string, action: string, outArgs: Record<string, string> = {}): string {
  const urn = `urn:schemas-upnp-org:service:${service}:1`;
  const inner = Object.entries(outArgs)
    .map(([k, v]) => `<${k}>${xmlEscape(v)}</${k}>`)
    .join("");
  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
    `<s:Body><u:${action}Response xmlns:u="${urn}">${inner}</u:${action}Response></s:Body>` +
    `</s:Envelope>`
  );
}

export function buildSoapFault(code: number, description: string): string {
  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
    `<s:Body><s:Fault><faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring>` +
    `<detail><UPnPError xmlns="urn:schemas-upnp-org:control-1-0"><errorCode>${code}</errorCode><errorDescription>${xmlEscape(
      description
    )}</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>`
  );
}

interface CastConfig {
  ip: string;
  port: number;
  uuid: string;
  name: string;
}

const UPNP_SERVICES = ["AVTransport", "RenderingControl", "ConnectionManager", "NirvanaControl"] as const;

function serviceTypeUrn(name: string): string {
  return name === "NirvanaControl"
    ? "urn:app-bilibili-com:service:NirvanaControl:3"
    : `urn:schemas-upnp-org:service:${name}:1`;
}

export function buildDeviceDescriptionXml(cfg: CastConfig): string {
  const servicesXml = UPNP_SERVICES.map((name) => {
    const domain = name === "NirvanaControl" ? "app-bilibili-com" : "upnp-org";
    return (
      `<service>` +
      `<serviceType>${serviceTypeUrn(name)}</serviceType>` +
      `<serviceId>urn:${domain}:serviceId:${name}</serviceId>` +
      `<controlURL>/${name}/action</controlURL>` +
      `<eventSubURL>/${name}/event</eventSubURL>` +
      `<SCPDURL>/dlna/${name}.xml</SCPDURL>` +
      `</service>`
    );
  }).join("");

  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<root xmlns="urn:schemas-upnp-org:device-1-0" xmlns:dlna="urn:schemas-dlna-org:device-1-0">` +
    `<specVersion><major>1</major><minor>0</minor></specVersion>` +
    `<URLBase>http://${xmlEscape(cfg.ip)}:${cfg.port}/</URLBase>` +
    `<device>` +
    `<deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>` +
    `<UDN>uuid:${xmlEscape(cfg.uuid)}</UDN>` +
    `<friendlyName>${xmlEscape(cfg.name)}</friendlyName>` +
    `<manufacturer>Ember HTPC</manufacturer>` +
    `<manufacturerURL>https://bilibili.com/</manufacturerURL>` +
    `<modelDescription>Ember 4K Living-Room MediaRenderer</modelDescription>` +
    `<modelName>BRAVIA 4K</modelName>` +
    `<modelNumber>2026</modelNumber>` +
    `<serialNumber>2026</serialNumber>` +
    `<X_brandName>ATV</X_brandName>` +
    `<hostVersion>25</hostVersion>` +
    `<ottVersion>105500</ottVersion>` +
    `<channelName>master</channelName>` +
    `<capability>255</capability>` +
    `<dlna:X_DLNADOC>DMR-1.50</dlna:X_DLNADOC>` +
    `<dlna:X_DLNACAP>playcontainer-1-0</dlna:X_DLNACAP>` +
    `<serviceList>${servicesXml}</serviceList>` +
    `</device>` +
    `</root>`
  );
}

export function buildScpdXml(path: string): string {
  const isRendering = path.includes("Rendering");
  const isConn = path.includes("ConnectionManager");
  const isNva = path.includes("Nirvana");

  type ArgDef = [name: string, dir: "in" | "out", related: string];
  const inst: ArgDef = ["InstanceID", "in", "A_ARG_TYPE_InstanceID"];
  const chan: ArgDef = ["Channel", "in", "A_ARG_TYPE_Channel"];

  let actions: Record<string, ArgDef[]> = {};
  if (isNva) {
    actions = {};
  } else if (isRendering) {
    actions = {
      GetVolume: [inst, chan, ["CurrentVolume", "out", "Volume"]],
      SetVolume: [inst, chan, ["DesiredVolume", "in", "Volume"]],
      GetMute: [inst, chan, ["CurrentMute", "out", "Mute"]],
      SetMute: [inst, chan, ["DesiredMute", "in", "Mute"]]
    };
  } else if (isConn) {
    actions = {
      GetProtocolInfo: [
        ["Source", "out", "SourceProtocolInfo"],
        ["Sink", "out", "SinkProtocolInfo"]
      ],
      GetCurrentConnectionIDs: [["ConnectionIDs", "out", "CurrentConnectionIDs"]],
      GetCurrentConnectionInfo: [
        ["ConnectionID", "in", "A_ARG_TYPE_ConnectionID"],
        ["RcsID", "out", "A_ARG_TYPE_RcsID"],
        ["AVTransportID", "out", "A_ARG_TYPE_AVTransportID"],
        ["ProtocolInfo", "out", "A_ARG_TYPE_ProtocolInfo"],
        ["PeerConnectionManager", "out", "A_ARG_TYPE_ConnectionManager"],
        ["PeerConnectionID", "out", "A_ARG_TYPE_ConnectionID"],
        ["Direction", "out", "A_ARG_TYPE_Direction"],
        ["Status", "out", "A_ARG_TYPE_ConnectionStatus"]
      ]
    };
  } else {
    actions = {
      SetAVTransportURI: [
        inst,
        ["CurrentURI", "in", "AVTransportURI"],
        ["CurrentURIMetaData", "in", "AVTransportURIMetaData"]
      ],
      SetNextAVTransportURI: [
        inst,
        ["NextURI", "in", "NextAVTransportURI"],
        ["NextURIMetaData", "in", "NextAVTransportURIMetaData"]
      ],
      Play: [inst, ["Speed", "in", "TransportPlaySpeed"]],
      Pause: [inst],
      Stop: [inst],
      Next: [inst],
      Previous: [inst],
      Seek: [
        inst,
        ["Unit", "in", "A_ARG_TYPE_SeekMode"],
        ["Target", "in", "A_ARG_TYPE_SeekTarget"]
      ],
      GetTransportInfo: [
        inst,
        ["CurrentTransportState", "out", "TransportState"],
        ["CurrentTransportStatus", "out", "TransportStatus"],
        ["CurrentSpeed", "out", "TransportPlaySpeed"]
      ],
      GetPositionInfo: [
        inst,
        ["Track", "out", "CurrentTrack"],
        ["TrackDuration", "out", "CurrentTrackDuration"],
        ["TrackMetaData", "out", "CurrentTrackMetaData"],
        ["TrackURI", "out", "CurrentTrackURI"],
        ["RelTime", "out", "RelativeTimePosition"],
        ["AbsTime", "out", "AbsoluteTimePosition"],
        ["RelCount", "out", "RelativeCounterPosition"],
        ["AbsCount", "out", "AbsoluteCounterPosition"]
      ],
      GetMediaInfo: [
        inst,
        ["NrTracks", "out", "NumberOfTracks"],
        ["MediaDuration", "out", "CurrentMediaDuration"],
        ["CurrentURI", "out", "AVTransportURI"],
        ["CurrentURIMetaData", "out", "AVTransportURIMetaData"],
        ["NextURI", "out", "NextAVTransportURI"],
        ["NextURIMetaData", "out", "NextAVTransportURIMetaData"],
        ["PlayMedium", "out", "PlaybackStorageMedium"],
        ["RecordMedium", "out", "RecordStorageMedium"],
        ["WriteStatus", "out", "RecordMediumWriteStatus"]
      ],
      GetDeviceCapabilities: [
        inst,
        ["PlayMedia", "out", "PossiblePlaybackStorageMedia"],
        ["RecMedia", "out", "PossibleRecordStorageMedia"],
        ["RecQualityModes", "out", "PossibleRecordQualityModes"]
      ],
      GetTransportSettings: [
        inst,
        ["PlayMode", "out", "CurrentPlayMode"],
        ["RecQualityMode", "out", "CurrentRecordQualityMode"]
      ],
      GetCurrentTransportActions: [inst, ["Actions", "out", "CurrentTransportActions"]]
    };
  }

  const vars = new Set<string>(Object.values(actions).flat().map((a) => a[2]));
  if (!isNva) vars.add("LastChange");

  const actionsXml = Object.entries(actions)
    .map(
      ([name, argList]) =>
        `<action><name>${name}</name><argumentList>` +
        argList
          .map(
            ([argName, dir, rel]) =>
              `<argument><name>${argName}</name><direction>${dir}</direction><relatedStateVariable>${rel}</relatedStateVariable></argument>`
          )
          .join("") +
        `</argumentList></action>`
    )
    .join("");

  const stateVarsXml = [...vars]
    .map((v) => {
      const sendEvents = v === "LastChange" || v === "SinkProtocolInfo" || v === "SourceProtocolInfo" ? "yes" : "no";
      const dataType =
        v === "Volume"
          ? "ui2"
          : v === "Mute"
            ? "boolean"
            : /InstanceID|NumberOfTracks|CurrentTrack$/.test(v)
              ? "ui4"
              : /CounterPosition|ConnectionID|RcsID|AVTransportID$/.test(v)
                ? "i4"
                : "string";
      const extra =
        v === "A_ARG_TYPE_Channel"
          ? "<allowedValueList><allowedValue>Master</allowedValue></allowedValueList>"
          : v === "Volume"
            ? "<allowedValueRange><minimum>0</minimum><maximum>100</maximum><step>1</step></allowedValueRange>"
            : "";
      return `<stateVariable sendEvents="${sendEvents}"><name>${v}</name><dataType>${dataType}</dataType>${extra}</stateVariable>`;
    })
    .join("");

  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<scpd xmlns="urn:schemas-upnp-org:service-1-0">` +
    `<specVersion><major>1</major><minor>0</minor></specVersion>` +
    `<actionList>${actionsXml}</actionList>` +
    `<serviceStateTable>${stateVarsXml}</serviceStateTable>` +
    `</scpd>`
  );
}

export function ssdpTargetsForDevice(uuid: string): string[] {
  return [
    "upnp:rootdevice",
    `uuid:${uuid}`,
    "urn:schemas-upnp-org:device:MediaRenderer:1",
    ...UPNP_SERVICES.map(serviceTypeUrn)
  ];
}

export function matchSsdpSearchTargets(rawPacket: string, uuid: string): string[] {
  if (!/^M-SEARCH\s+\*\s+HTTP\/1\.1\r?$/im.test(rawPacket)) return [];
  if (!/^MAN:\s*"?ssdp:discover"?\s*\r?$/im.test(rawPacket)) return [];
  const stMatch = /^ST:\s*(.*?)\s*\r?$/im.exec(rawPacket);
  if (!stMatch) return [];
  const st = stMatch[1]!.trim();
  const all = ssdpTargetsForDevice(uuid);
  if (st.toLowerCase() === "ssdp:all") return all;
  return all.filter((t) => t.toLowerCase() === st.toLowerCase());
}

function detectPrimaryLanIpv4(): string {
  if (process.env.EMBER_CAST_IP) return process.env.EMBER_CAST_IP;
  const ifaces = networkInterfaces();
  const entries = Object.entries(ifaces).filter(
    ([name]) => !/^(lo|docker|veth|br-|cni|flannel|cali|tun|tap|tailscale|wg)/i.test(name)
  );
  for (const [, addrs] of entries) {
    for (const addr of addrs ?? []) {
      if (addr.family === "IPv4" && !addr.internal) {
        return addr.address;
      }
    }
  }
  return "127.0.0.1";
}

function isSafeLanCallbackUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:") return false;
    const h = u.hostname;
    return (
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(h) ||
      /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(h) ||
      h === "127.0.0.1"
    );
  } catch {
    return false;
  }
}

interface GenaSubscription {
  sid: string;
  service: "AVTransport" | "RenderingControl" | "ConnectionManager";
  callbackUrl: string;
  seq: number;
  expiresAt: number;
}

export interface CastLifecycleHooks {
  onCastStart: (state: CastReceiverState) => Promise<void> | void;
  onCastStateChange: (state: CastReceiverState) => void;
  onCastStop: () => Promise<void> | void;
}

export class CastReceiver {
  private httpServer: NetServer | null = null;
  private ssdpSocket: UdpSocket | null = null;
  private ssdpTimer: ReturnType<typeof setInterval> | null = null;
  private mpvProc: ChildProcess | null = null;
  private mpvSock: NetSocket | null = null;
  private mpvSockBuf = "";
  private readonly mpvIpcPath = `/tmp/ember-cast-mpv-${process.pid}.sock`;

  private currentUri = "";
  private currentMetadata = "";
  private nextUri = "";
  private nextMetadata = "";
  private loadingStartedAt = 0;
  private eofGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  private subscriptions = new Map<string, GenaSubscription>();
  private protocolListeners = new Set<(ev: { action: string; content: any }) => void>();

  private readonly bootId = Math.floor(Date.now() / 1000);
  private state: CastReceiverState = {
    online: false,
    deviceName: process.env.EMBER_CAST_NAME || "Ember投屏",
    ip: "127.0.0.1",
    port: 9960,
    active: false,
    phase: "idle",
    title: "等待手机投屏",
    position: 0,
    duration: 0,
    volume: 85,
    muted: false
  };

  private cfg: CastConfig = {
    ip: "127.0.0.1",
    port: Number(process.env.EMBER_CAST_PORT || 9960),
    uuid: "",
    name: process.env.EMBER_CAST_NAME || "Ember投屏"
  };

  constructor(private readonly hooks: CastLifecycleHooks) {
    let machineId = "ember-htpc";
    try {
      if (existsSync("/etc/machine-id")) {
        machineId = readFileSync("/etc/machine-id", "utf8").trim();
      }
    } catch {}
    this.cfg.uuid =
      process.env.EMBER_CAST_UUID ||
      `${createHash("md5").update(`ember-cast:${this.cfg.name}:${machineId}`).digest("hex").toUpperCase()}ATV`;
  }

  get current(): CastReceiverState {
    return { ...this.state };
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.cfg.ip = detectPrimaryLanIpv4();

    // Try port 9960 first (matches LAN/router cache), then fallback to 9958 or OS-assigned port
    const candidatePorts = [this.cfg.port, 9958, 0];
    let boundPort = 0;
    for (const p of candidatePorts) {
      try {
        boundPort = await this.listenHttp(p);
        break;
      } catch {
        continue;
      }
    }
    this.cfg.port = boundPort;
    this.state.ip = this.cfg.ip;
    this.state.port = this.cfg.port;
    this.state.deviceName = this.cfg.name;

    await this.startSsdp().catch((err) => {
      console.warn("[ember-cast] SSDP bind warning:", err?.message || err);
    });

    this.state.online = boundPort > 0;
    console.log(`[ember-cast] DLNA/Tencent receiver online: "${this.cfg.name}" at http://${this.cfg.ip}:${this.cfg.port}/description.xml`);
    this.hooks.onCastStateChange(this.current);
  }

  stop(): void {
    this.stopped = true;
    if (this.eofGraceTimer) clearTimeout(this.eofGraceTimer);
    if (this.ssdpTimer) clearInterval(this.ssdpTimer);
    if (this.ssdpSocket) {
      this.sendSsdpNotify("byebye");
      try {
        this.ssdpSocket.close();
      } catch {}
      this.ssdpSocket = null;
    }
    if (this.httpServer) {
      try {
        this.httpServer.close();
      } catch {}
      this.httpServer = null;
    }
    this.killMpv();
    this.subscriptions.clear();
    this.state.online = false;
    this.state.active = false;
    this.state.phase = "idle";
  }

  private emitChange(): void {
    this.hooks.onCastStateChange(this.current);
  }

  private emitNvaEvent(action: string, content: any): void {
    for (const fn of this.protocolListeners) {
      try {
        fn({ action, content });
      } catch {}
    }
  }

  private transportStateString(): "PLAYING" | "PAUSED_PLAYBACK" | "TRANSITIONING" | "STOPPED" {
    if (!this.state.active) return "STOPPED";
    if (this.state.phase === "paused") return "PAUSED_PLAYBACK";
    // Report TRANSITIONING briefly (<1.5s) while initial buffer opens, then PLAYING so phone seekbar unlocks promptly
    if (this.state.phase === "loading" && Date.now() - this.loadingStartedAt < 1500) {
      return "TRANSITIONING";
    }
    if (this.state.phase === "loading" || this.state.phase === "playing") {
      return "PLAYING";
    }
    return "STOPPED";
  }

  private buildAvTransportLastChangeXml(): string {
    const tState = this.transportStateString();
    const dur = formatSecondsToHms(this.state.duration);
    const inner =
      `<Event xmlns="urn:schemas-upnp-org:metadata-1-0/AVT/">` +
      `<InstanceID val="0">` +
      `<TransportState val="${tState}"/>` +
      `<TransportStatus val="OK"/>` +
      `<CurrentTransportActions val="Play,Pause,Stop,Seek,Next,Previous"/>` +
      `<CurrentTrackDuration val="${dur}"/>` +
      `<CurrentMediaDuration val="${dur}"/>` +
      `<AVTransportURI val="${xmlEscape(this.currentUri)}"/>` +
      `</InstanceID>` +
      `</Event>`;
    return (
      `<?xml version="1.0" encoding="utf-8"?>` +
      `<e:propertyset xmlns:e="urn:schemas-upnp-org:event-1-0">` +
      `<e:property><LastChange>${xmlEscape(inner)}</LastChange></e:property>` +
      `</e:propertyset>`
    );
  }

  private buildRenderingLastChangeXml(): string {
    const inner =
      `<Event xmlns="urn:schemas-upnp-org:metadata-1-0/RCS/">` +
      `<InstanceID val="0">` +
      `<Volume channel="Master" val="${this.state.volume}"/>` +
      `<Mute channel="Master" val="${this.state.muted ? 1 : 0}"/>` +
      `</InstanceID>` +
      `</Event>`;
    return (
      `<?xml version="1.0" encoding="utf-8"?>` +
      `<e:propertyset xmlns:e="urn:schemas-upnp-org:event-1-0">` +
      `<e:property><LastChange>${xmlEscape(inner)}</LastChange></e:property>` +
      `</e:propertyset>`
    );
  }

  private notifyGenaSubscribers(service: "AVTransport" | "RenderingControl"): void {
    const now = Date.now();
    const body =
      service === "AVTransport" ? this.buildAvTransportLastChangeXml() : this.buildRenderingLastChangeXml();
    for (const [sid, sub] of this.subscriptions) {
      if (sub.expiresAt < now) {
        this.subscriptions.delete(sid);
        continue;
      }
      if (sub.service !== service) continue;
      const seq = sub.seq;
      sub.seq = (sub.seq + 1) >>> 0;
      void fetch(sub.callbackUrl, {
        method: "NOTIFY",
        headers: {
          "Content-Type": 'text/xml; charset="utf-8"',
          NT: "upnp:event",
          NTS: "upnp:propchange",
          SID: sub.sid,
          SEQ: String(seq),
          Connection: "close"
        },
        body,
        signal: AbortSignal.timeout(2500)
      }).catch(() => {});
    }
  }

  // ==================== Native Wayland mpv Engine ====================

  private async ensureMpvRunning(): Promise<void> {
    if (this.mpvProc && this.mpvProc.exitCode === null && this.mpvSock && !this.mpvSock.destroyed) {
      return;
    }
    this.killMpv();
    try {
      rmSync(this.mpvIpcPath, { force: true });
    } catch {}

    const args = [
      "--no-config",
      "--no-ytdl",
      "--wayland-app-id=ember-cast",
      "--title=EmberCast",
      "--fullscreen",
      "--force-window=immediate",
      "--idle=yes",
      "--keep-open=no",
      "--hwdec=auto-safe",
      "--vo=gpu",
      "--ao=pulse",
      "--osc=yes",
      "--osd-bar=yes",
      "--osd-font-size=38",
      "--osd-duration=2400",
      "--network-timeout=20",
      "--cache=yes",
      "--demuxer-max-bytes=128MiB",
      `--volume=${this.state.volume}`,
      `--input-ipc-server=${this.mpvIpcPath}`
    ];

    const child = spawn("/usr/bin/mpv", args, {
      env: {
        ...process.env,
        PULSE_SINK: HTPC_VIRTUAL_SINK
      },
      stdio: "ignore"
    });
    this.mpvProc = child;

    child.on("exit", () => {
      if (this.mpvProc === child) {
        this.mpvProc = null;
        this.mpvSock = null;
        if (this.state.active) {
          void this.stopCasting();
        }
      }
    });

    // Wait up to 3.5s for mpv JSON IPC socket to appear
    for (let i = 0; i < 35; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (existsSync(this.mpvIpcPath)) {
        await this.connectMpvIpc();
        return;
      }
    }
    throw new Error("mpv IPC socket timed out");
  }

  private async connectMpvIpc(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const sock = createConnection(this.mpvIpcPath, () => {
        this.mpvSock = sock;
        this.mpvSockBuf = "";
        this.sendMpvCommand(["observe_property", 1, "time-pos"]);
        this.sendMpvCommand(["observe_property", 2, "duration"]);
        this.sendMpvCommand(["observe_property", 3, "pause"]);
        this.sendMpvCommand(["observe_property", 4, "core-idle"]);
        this.sendMpvCommand(["observe_property", 5, "volume"]);
        this.sendMpvCommand(["observe_property", 6, "mute"]);
        resolve();
      });
      sock.once("error", (err) => {
        sock.destroy();
        reject(err);
      });
      sock.on("data", (chunk) => {
        this.mpvSockBuf += chunk.toString("utf8");
        let nl: number;
        while ((nl = this.mpvSockBuf.indexOf("\n")) >= 0) {
          const line = this.mpvSockBuf.slice(0, nl).trim();
          this.mpvSockBuf = this.mpvSockBuf.slice(nl + 1);
          if (!line) continue;
          try {
            this.handleMpvEvent(JSON.parse(line));
          } catch {}
        }
      });
    });
  }

  private sendMpvCommand(command: unknown[]): void {
    if (this.mpvSock && !this.mpvSock.destroyed) {
      try {
        this.mpvSock.write(`${JSON.stringify({ command })}\n`);
      } catch {}
    }
  }

  private handleMpvEvent(msg: any): void {
    if (!msg || typeof msg !== "object") return;
    if (msg.event === "property-change") {
      if (msg.name === "time-pos" && typeof msg.data === "number" && Number.isFinite(msg.data)) {
        this.state.position = Math.max(0, msg.data);
        if (this.state.phase === "loading" && msg.data > 0) {
          this.state.phase = "playing";
          this.notifyGenaSubscribers("AVTransport");
          this.emitNvaEvent("OnPlayState", { playState: 4 });
          this.emitChange();
        }
        this.emitNvaEvent("OnProgress", { position: this.state.position, duration: this.state.duration });
      } else if (msg.name === "duration" && typeof msg.data === "number" && Number.isFinite(msg.data) && msg.data > 0) {
        this.state.duration = msg.data;
        this.emitChange();
      } else if (msg.name === "pause" && typeof msg.data === "boolean" && this.state.active) {
        const nextPhase = msg.data ? "paused" : "playing";
        if (this.state.phase !== "loading" && this.state.phase !== nextPhase) {
          this.state.phase = nextPhase;
          this.notifyGenaSubscribers("AVTransport");
          this.emitNvaEvent("OnPlayState", { playState: msg.data ? 5 : 4 });
          this.emitChange();
        }
      } else if (msg.name === "volume" && typeof msg.data === "number" && Number.isFinite(msg.data)) {
        this.state.volume = Math.max(0, Math.min(100, Math.round(msg.data)));
      } else if (msg.name === "mute" && typeof msg.data === "boolean") {
        this.state.muted = msg.data;
      }
      return;
    }

    if (msg.event === "file-loaded" && this.state.active) {
      this.state.phase = "playing";
      this.sendMpvCommand(["set_property", "pause", false]);
      this.notifyGenaSubscribers("AVTransport");
      this.emitNvaEvent("OnPlayState", { playState: 4 });
      this.emitChange();
      return;
    }

    if (msg.event === "end-file" && this.state.active) {
      if (msg.reason === "eof") {
        if (this.nextUri) {
          const nextU = this.nextUri;
          const nextM = this.nextMetadata;
          this.nextUri = "";
          this.nextMetadata = "";
          void this.playUri(nextU, nextM);
          return;
        }
        // Mark STOPPED so Tencent Video phone app triggers auto-next-episode; close mpv after 5s if idle
        this.state.active = false;
        this.state.phase = "idle";
        this.notifyGenaSubscribers("AVTransport");
        this.emitNvaEvent("OnPlayState", { playState: 6 });
        this.emitChange();
        if (this.eofGraceTimer) clearTimeout(this.eofGraceTimer);
        this.eofGraceTimer = setTimeout(() => {
          if (!this.state.active) {
            this.killMpv();
            void this.hooks.onCastStop();
          }
        }, 5000);
      } else if (msg.reason === "error") {
        this.state.phase = "error";
        this.state.error = "投屏视频流无法打开，请在手机端切换清晰度或重试";
        this.notifyGenaSubscribers("AVTransport");
        this.emitNvaEvent("OnPlayState", { playState: 6 });
        this.emitChange();
      }
    }
  }

  private killMpv(): void {
    if (this.mpvSock) {
      this.mpvSock.destroy();
      this.mpvSock = null;
    }
    if (this.mpvProc && this.mpvProc.exitCode === null) {
      try {
        this.mpvProc.kill("SIGTERM");
      } catch {}
    }
    this.mpvProc = null;
    try {
      rmSync(this.mpvIpcPath, { force: true });
    } catch {}
  }

  // ==================== High-Level Playback Actions ====================

  async playUri(rawUri: string, metadata = "", startSec = 0): Promise<void> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUri.trim());
    } catch {
      throw new Error("Invalid cast URI");
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error("Unsupported cast URI protocol");
    }

    if (this.eofGraceTimer) {
      clearTimeout(this.eofGraceTimer);
      this.eofGraceTimer = null;
    }

    const meta = parseDidlMetadata(metadata);
    const sourceApp = inferSourceAppFromUrl(parsedUrl.href, meta.sourceApp);
    const title = meta.title || `${sourceApp} · 投屏播放`;

    this.currentUri = parsedUrl.href;
    this.currentMetadata = metadata;
    this.loadingStartedAt = Date.now();
    this.state.active = true;
    this.state.phase = "loading";
    this.state.title = title;
    this.state.sourceApp = sourceApp;
    this.state.url = parsedUrl.href;
    this.state.position = startSec > 0 ? startSec : 0;
    this.state.duration = meta.duration ?? 0;
    this.state.error = undefined;

    console.log(`[ember-cast] starting playback: [${sourceApp}] "${title}" (${parsedUrl.hostname})`);
    this.notifyGenaSubscribers("AVTransport");
    this.emitNvaEvent("OnPlayState", { playState: 3 });
    this.emitChange();

    await this.hooks.onCastStart(this.current);
    await this.ensureMpvRunning();

    const netProfile = resolveHttpHeadersForCastUrl(parsedUrl.href);
    this.sendMpvCommand(["set_property", "user-agent", netProfile.userAgent]);
    this.sendMpvCommand(["set_property", "http-header-fields", netProfile.headers]);
    this.sendMpvCommand(["set_property", "force-media-title", title]);
    this.sendMpvCommand(["set_property", "pause", false]);
    this.sendMpvCommand(["loadfile", parsedUrl.href, "replace"]);
    if (startSec > 0) {
      setTimeout(() => {
        this.seekToSeconds(startSec);
      }, 600);
    }
    this.sendMpvCommand(["show-text", `${sourceApp} · ${title}`, 3500]);
  }

  pause(): void {
    if (!this.state.active) return;
    this.state.phase = "paused";
    this.sendMpvCommand(["set_property", "pause", true]);
    this.sendMpvCommand(["show-text", "⏸ 已暂停", 2000]);
    this.notifyGenaSubscribers("AVTransport");
    this.emitNvaEvent("OnPlayState", { playState: 5 });
    this.emitChange();
  }

  resume(): void {
    if (!this.state.active) {
      if (this.currentUri) {
        void this.playUri(this.currentUri, this.currentMetadata);
      }
      return;
    }
    this.state.phase = "playing";
    this.sendMpvCommand(["set_property", "pause", false]);
    this.sendMpvCommand(["show-text", "▶ 继续播放", 1800]);
    this.notifyGenaSubscribers("AVTransport");
    this.emitNvaEvent("OnPlayState", { playState: 4 });
    this.emitChange();
  }

  togglePause(): void {
    if (!this.state.active) return;
    if (this.state.phase === "paused") this.resume();
    else this.pause();
  }

  seekToSeconds(targetSec: number): void {
    if (!this.state.active || !Number.isFinite(targetSec)) return;
    const clamped = Math.max(0, this.state.duration > 0 ? Math.min(targetSec, this.state.duration - 0.5) : targetSec);
    this.state.position = clamped;
    this.sendMpvCommand(["seek", clamped, "absolute", "keyframes"]);
    this.sendMpvCommand(["show-progress"]);
    this.emitChange();
  }

  seekRelative(deltaSec: number): void {
    if (!this.state.active) return;
    this.seekToSeconds(this.state.position + deltaSec);
  }

  setVolume(vol: number): void {
    if (!Number.isFinite(vol)) return;
    const clamped = Math.max(0, Math.min(100, Math.round(vol)));
    this.state.volume = clamped;
    this.sendMpvCommand(["set_property", "volume", clamped]);
    this.sendMpvCommand(["show-text", `🔊 投屏音量 ${clamped}%`, 1800]);
    this.notifyGenaSubscribers("RenderingControl");
    this.emitChange();
  }

  setMute(muted: boolean): void {
    this.state.muted = muted;
    this.sendMpvCommand(["set_property", "mute", muted]);
    this.notifyGenaSubscribers("RenderingControl");
    this.emitChange();
  }

  setSpeed(speed: number): void {
    if (!Number.isFinite(speed) || speed < 0.25 || speed > 4) return;
    this.sendMpvCommand(["set_property", "speed", speed]);
    this.sendMpvCommand(["show-text", `⏩ 倍速 ${speed}x`, 1800]);
    this.emitNvaEvent("SpeedChanged", { currSpeed: speed, supportSpeedList: [0.5, 0.75, 1, 1.25, 1.5, 2] });
  }

  async stopCasting(): Promise<void> {
    if (this.eofGraceTimer) {
      clearTimeout(this.eofGraceTimer);
      this.eofGraceTimer = null;
    }
    const wasActive = this.state.active || this.mpvProc !== null;
    this.state.active = false;
    this.state.phase = "idle";
    this.state.position = 0;
    this.state.duration = 0;
    this.nextUri = "";
    this.nextMetadata = "";
    this.killMpv();
    this.notifyGenaSubscribers("AVTransport");
    this.emitNvaEvent("OnPlayState", { playState: 7 });
    this.emitChange();
    if (wasActive) {
      await this.hooks.onCastStop();
    }
  }

  handleGamepadNav(nav: NavAction): void {
    if (!this.state.active) return;
    switch (nav) {
      case "confirm":
        this.togglePause();
        break;
      case "left":
        this.seekRelative(-10);
        break;
      case "right":
        this.seekRelative(10);
        break;
      case "up":
        this.setVolume(this.state.volume + 5);
        break;
      case "down":
        this.setVolume(this.state.volume - 5);
        break;
      case "options":
        this.sendMpvCommand(["show-progress"]);
        break;
    }
  }

  // ==================== UPnP SOAP & GENA HTTP Server ====================

  private handleSoapCall(
    service: "AVTransport" | "RenderingControl" | "ConnectionManager",
    xmlBody: string,
    soapActionHeader?: string
  ): { ok: boolean; xml: string } {
    const req = parseSoapRequest(xmlBody, soapActionHeader);
    if (!req) {
      return { ok: false, xml: buildSoapFault(401, "Invalid Action") };
    }
    const { action, args } = req;

    if (service === "ConnectionManager") {
      if (action === "GetProtocolInfo") {
        return { ok: true, xml: buildSoapEnvelope(service, action, { Source: "", Sink: SINK_PROTOCOLS }) };
      }
      if (action === "GetCurrentConnectionIDs") {
        return { ok: true, xml: buildSoapEnvelope(service, action, { ConnectionIDs: "0" }) };
      }
      if (action === "GetCurrentConnectionInfo") {
        return {
          ok: true,
          xml: buildSoapEnvelope(service, action, {
            RcsID: "0",
            AVTransportID: "0",
            ProtocolInfo: "",
            PeerConnectionManager: "",
            PeerConnectionID: "-1",
            Direction: "Input",
            Status: "OK"
          })
        };
      }
      return { ok: false, xml: buildSoapFault(401, "Invalid Action") };
    }

    if (service === "RenderingControl") {
      if (action === "GetVolume") {
        return { ok: true, xml: buildSoapEnvelope(service, action, { CurrentVolume: String(this.state.volume) }) };
      }
      if (action === "SetVolume") {
        const v = Number(args.DesiredVolume);
        if (Number.isFinite(v)) this.setVolume(v);
        return { ok: true, xml: buildSoapEnvelope(service, action) };
      }
      if (action === "GetMute") {
        return { ok: true, xml: buildSoapEnvelope(service, action, { CurrentMute: this.state.muted ? "1" : "0" }) };
      }
      if (action === "SetMute") {
        this.setMute(["1", "true"].includes(String(args.DesiredMute ?? "").toLowerCase()));
        return { ok: true, xml: buildSoapEnvelope(service, action) };
      }
      return { ok: false, xml: buildSoapFault(401, "Invalid Action") };
    }

    // AVTransport
    switch (action) {
      case "SetAVTransportURI": {
        const uri = args.CurrentURI ?? "";
        if (!uri) return { ok: false, xml: buildSoapFault(402, "Invalid Args") };
        const meta = args.CurrentURIMetaData ?? "";
        void this.playUri(uri, meta).catch((err) => {
          console.error("[ember-cast] playUri failed:", err);
        });
        return { ok: true, xml: buildSoapEnvelope(service, action) };
      }
      case "SetNextAVTransportURI": {
        this.nextUri = args.NextURI ?? "";
        this.nextMetadata = args.NextURIMetaData ?? "";
        return { ok: true, xml: buildSoapEnvelope(service, action) };
      }
      case "Play": {
        if (this.state.phase === "paused") {
          this.resume();
        } else if (!this.state.active && this.currentUri) {
          void this.playUri(this.currentUri, this.currentMetadata).catch(() => {});
        }
        return { ok: true, xml: buildSoapEnvelope(service, action) };
      }
      case "Pause": {
        this.pause();
        return { ok: true, xml: buildSoapEnvelope(service, action) };
      }
      case "Stop": {
        void this.stopCasting();
        return { ok: true, xml: buildSoapEnvelope(service, action) };
      }
      case "Seek": {
        const sec = parseHmsToSeconds(args.Target ?? "");
        if (sec !== undefined) {
          this.seekToSeconds(sec);
        }
        return { ok: true, xml: buildSoapEnvelope(service, action) };
      }
      case "Next": {
        if (this.nextUri) {
          const u = this.nextUri;
          const m = this.nextMetadata;
          this.nextUri = "";
          this.nextMetadata = "";
          void this.playUri(u, m).catch(() => {});
        }
        return { ok: true, xml: buildSoapEnvelope(service, action) };
      }
      case "Previous": {
        this.seekToSeconds(0);
        return { ok: true, xml: buildSoapEnvelope(service, action) };
      }
      case "GetTransportInfo": {
        return {
          ok: true,
          xml: buildSoapEnvelope(service, action, {
            CurrentTransportState: this.transportStateString(),
            CurrentTransportStatus: "OK",
            CurrentSpeed: "1"
          })
        };
      }
      case "GetPositionInfo": {
        const pos = Math.floor(this.state.position);
        return {
          ok: true,
          xml: buildSoapEnvelope(service, action, {
            Track: this.currentUri ? "1" : "0",
            TrackDuration: formatSecondsToHms(this.state.duration),
            TrackMetaData: this.currentMetadata,
            TrackURI: this.currentUri,
            RelTime: formatSecondsToHms(this.state.position),
            AbsTime: formatSecondsToHms(this.state.position),
            RelCount: String(pos),
            AbsCount: String(pos)
          })
        };
      }
      case "GetMediaInfo": {
        return {
          ok: true,
          xml: buildSoapEnvelope(service, action, {
            NrTracks: this.currentUri ? "1" : "0",
            MediaDuration: formatSecondsToHms(this.state.duration),
            CurrentURI: this.currentUri,
            CurrentURIMetaData: this.currentMetadata,
            NextURI: this.nextUri,
            NextURIMetaData: this.nextMetadata,
            PlayMedium: "NETWORK",
            RecordMedium: "NOT_IMPLEMENTED",
            WriteStatus: "NOT_IMPLEMENTED"
          })
        };
      }
      case "GetDeviceCapabilities": {
        return {
          ok: true,
          xml: buildSoapEnvelope(service, action, {
            PlayMedia: "NETWORK",
            RecMedia: "NOT_IMPLEMENTED",
            RecQualityModes: "NOT_IMPLEMENTED"
          })
        };
      }
      case "GetTransportSettings": {
        return {
          ok: true,
          xml: buildSoapEnvelope(service, action, {
            PlayMode: "NORMAL",
            RecQualityMode: "NOT_IMPLEMENTED"
          })
        };
      }
      case "GetCurrentTransportActions": {
        return {
          ok: true,
          xml: buildSoapEnvelope(service, action, {
            Actions: "Play,Pause,Stop,Seek,Next,Previous"
          })
        };
      }
      default:
        return { ok: false, xml: buildSoapFault(401, "Invalid Action") };
    }
  }

  private handleGenaRequest(
    method: string,
    path: string,
    headers: Map<string, string>,
    sendRaw: (status: string, extraHeaders?: string[], body?: string) => void
  ): void {
    const svc: GenaSubscription["service"] = path.includes("Rendering")
      ? "RenderingControl"
      : path.includes("ConnectionManager")
        ? "ConnectionManager"
        : "AVTransport";

    if (method === "SUBSCRIBE") {
      const callbackHeader = headers.get("callback") ?? "";
      const existingSid = headers.get("sid") ?? "";

      if (callbackHeader) {
        const cbMatch = callbackHeader.match(/<([^>]+)>/);
        const cbUrl = cbMatch?.[1]?.trim() ?? "";
        if (!isSafeLanCallbackUrl(cbUrl)) {
          sendRaw("412 Precondition Failed");
          return;
        }
        const sid = `uuid:${randomUUID()}`;
        this.subscriptions.set(sid, {
          sid,
          service: svc,
          callbackUrl: cbUrl,
          seq: 0,
          expiresAt: Date.now() + 1800 * 1000
        });
        sendRaw("200 OK", [`SID: ${sid}`, "TIMEOUT: Second-1800"]);
        if (svc === "AVTransport" || svc === "RenderingControl") {
          setTimeout(() => this.notifyGenaSubscribers(svc), 50);
        }
        return;
      }

      if (existingSid && this.subscriptions.has(existingSid)) {
        this.subscriptions.get(existingSid)!.expiresAt = Date.now() + 1800 * 1000;
        sendRaw("200 OK", [`SID: ${existingSid}`, "TIMEOUT: Second-1800"]);
        return;
      }
      sendRaw("412 Precondition Failed");
      return;
    }

    if (method === "UNSUBSCRIBE") {
      const sid = headers.get("sid") ?? "";
      if (sid) this.subscriptions.delete(sid);
      sendRaw("200 OK");
      return;
    }

    sendRaw("405 Method Not Allowed");
  }

  // ==================== Bilibili NVA/1.0 Binary Projection ====================

  private attachNvaSession(socket: NetSocket, initial: Buffer, restored: boolean): void {
    let buffer: Buffer = Buffer.from(initial);
    let version = 1;

    const writeBytes = (bytes: Buffer, nextVer: number) => {
      version = nextVer;
      if (!socket.destroyed && socket.writableLength < 1024 * 1024) {
        socket.write(bytes);
      }
    };

    const encodeEvent = (ver: number, ev: { action: string; content: any }) => {
      const next = (ver + 1) >>> 0;
      const cmd = Buffer.from("Command");
      const act = Buffer.from(ev.action);
      const body = Buffer.from(JSON.stringify(ev.content));
      const out = Buffer.alloc(13 + cmd.length + act.length + body.length);
      let off = 0;
      out[off++] = 224;
      out[off++] = 3;
      out.writeUInt32BE(next, off);
      off += 4;
      out[off++] = 1;
      out[off++] = cmd.length;
      cmd.copy(out, off);
      off += cmd.length;
      out[off++] = act.length;
      act.copy(out, off);
      off += act.length;
      out.writeUInt32BE(body.length, off);
      body.copy(out, off + 4);
      return { bytes: out, next };
    };

    const onProto = (ev: { action: string; content: any }) => {
      const enc = encodeEvent(version, ev);
      writeBytes(enc.bytes, enc.next);
    };
    this.protocolListeners.add(onProto);

    const consume = (chunk?: Buffer) => {
      try {
        if (chunk) buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length > 1024 * 1024) {
          socket.destroy();
          return;
        }
        while (buffer.length >= 6) {
          const isCmd = buffer[0] === 224;
          const paramCount = buffer[1]!;
          const frameVer = buffer.readUInt32BE(2);
          let off = 6;
          if (!paramCount) {
            buffer = buffer.subarray(off);
            version = frameVer;
            continue;
          }
          if (!isCmd) {
            if (buffer.length < 10) return;
            const sz = buffer.readUInt32BE(6);
            if (buffer.length < 10 + sz) return;
            buffer = buffer.subarray(10 + sz);
            continue;
          }
          if (buffer.length < off + 2) return;
          off++;
          const cmdLen = buffer[off++]!;
          if (buffer.length < off + cmdLen) return;
          off += cmdLen;
          if (paramCount === 1) {
            buffer = buffer.subarray(off);
            continue;
          }
          if (buffer.length < off + 1) return;
          const actLen = buffer[off++]!;
          if (buffer.length < off + actLen) return;
          const action = buffer.subarray(off, off + actLen).toString("utf8");
          off += actLen;
          let bodyStr = "{}";
          if (paramCount === 3) {
            if (buffer.length < off + 4) return;
            const bodyLen = buffer.readUInt32BE(off);
            off += 4;
            if (buffer.length < off + bodyLen) return;
            bodyStr = buffer.subarray(off, off + bodyLen).toString("utf8");
            off += bodyLen;
          }
          buffer = buffer.subarray(off);
          version = frameVer;

          let content: any = {};
          try {
            content = JSON.parse(bodyStr);
          } catch {}

          if (action === "GetVolume") {
            const b = Buffer.from(JSON.stringify({ volume: this.state.volume }));
            const reply = Buffer.alloc(10 + b.length);
            reply[0] = 192;
            reply[1] = 1;
            reply.writeUInt32BE(version, 2);
            reply.writeUInt32BE(b.length, 6);
            b.copy(reply, 10);
            writeBytes(reply, version);
            continue;
          }

          const empty = Buffer.alloc(6);
          empty[0] = 192;
          empty.writeUInt32BE(version, 2);
          writeBytes(empty, version);

          if (action === "PlayUrl" && typeof content?.url === "string") {
            let startSec = 0;
            let title = "";
            try {
              const ext = JSON.parse(new URL(content.url).searchParams.get("nva_ext") || "{}");
              title = String(ext?.content?.title ?? "");
              startSec = Number(ext?.content?.seekTs ?? 0) || 0;
            } catch {}
            const fakeDidl = title ? `<DIDL-Lite><item><dc:title>${xmlEscape(title)}</dc:title></item></DIDL-Lite>` : "";
            void this.playUri(content.url, fakeDidl, startSec).catch(() => {});
          } else if (action === "Pause") {
            this.pause();
          } else if (action === "Resume") {
            this.resume();
          } else if (action === "Stop") {
            void this.stopCasting();
          } else if (action === "Seek") {
            this.seekToSeconds(Number(content?.seekTs ?? content?.startPosition ?? 0));
          } else if (action === "SetVolume") {
            this.setVolume(Number(content?.volume));
          } else if (action === "SwitchSpeed") {
            this.setSpeed(Number(content?.speed));
          }
        }
      } catch {
        socket.destroy();
      }
    };

    socket.setNoDelay(true);
    socket.on("data", (d) => consume(Buffer.from(d)));
    socket.once("close", () => this.protocolListeners.delete(onProto));
    socket.once("error", () => {
      this.protocolListeners.delete(onProto);
      socket.destroy();
    });
    consume();
    if (restored) {
      onProto({
        action: "OnPlayState",
        content: { playState: !this.state.active ? 7 : this.state.phase === "paused" ? 5 : 4 }
      });
      onProto({
        action: "OnProgress",
        content: { duration: this.state.duration, position: this.state.position }
      });
    }
  }

  private listenHttp(port: number): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const server = createServer((socket) => {
        socket.on("error", () => socket.destroy());
        socket.setTimeout(12_000, () => socket.destroy());
        let buf: Buffer = Buffer.alloc(0);

        const sendResponse = (
          status: string,
          extraHeaders: string[] = [],
          body = "",
          contentType = 'text/xml; charset="utf-8"'
        ) => {
          const bodyBytes = Buffer.byteLength(body, "utf8");
          const head = [
            `HTTP/1.1 ${status}`,
            "Server: Linux/6.0 UPnP/1.0 EmberDLNA/1.5",
            `Content-Type: ${contentType}`,
            `Content-Length: ${bodyBytes}`,
            "Access-Control-Allow-Origin: *",
            "Connection: close",
            ...extraHeaders,
            "",
            ""
          ].join("\r\n");
          socket.end(head + body);
        };

        const onData = (chunk: Buffer) => {
          buf = Buffer.concat([buf, Buffer.from(chunk)]);
          if (buf.length > 1024 * 1024) {
            socket.destroy();
            return;
          }
          const headerEnd = buf.indexOf("\r\n\r\n");
          if (headerEnd < 0) return;

          const headText = buf.subarray(0, headerEnd).toString("utf8");
          const lines = headText.split("\r\n");
          const [rawMethod = "", rawTarget = ""] = (lines[0] ?? "").split(/\s+/);
          const method = rawMethod.toUpperCase();
          const path = rawTarget.startsWith("http")
            ? (() => {
                try {
                  return new URL(rawTarget).pathname;
                } catch {
                  return rawTarget;
                }
              })()
            : rawTarget.split("?")[0] || "/";

          const headers = new Map<string, string>();
          for (const line of lines.slice(1)) {
            const idx = line.indexOf(":");
            if (idx > 0) {
              headers.set(line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim());
            }
          }

          const contentLen = Number.parseInt(headers.get("content-length") ?? "0", 10);
          if (!Number.isFinite(contentLen) || contentLen < 0 || contentLen > 1024 * 1024) {
            sendResponse("400 Bad Request");
            return;
          }
          const totalNeeded = headerEnd + 4 + contentLen;
          if (buf.length < totalNeeded) return;

          socket.off("data", onData);

          if ((method === "SETUP" || method === "RESTORE") && path === "/projection") {
            const session = headers.get("session");
            if (!session) {
              sendResponse("400 Bad Request");
              return;
            }
            socket.setTimeout(0);
            const handshake = [
              "NVA/1.0 200 OK",
              `Session: ${session}`,
              "NvaVersion: 1",
              "Connection: Keep-Alive",
              `UUID: ${this.cfg.uuid}`,
              "User-Agent: Linux/6.0 UPnP/1.0 Platinum/1.0.5.13",
              "Server: Swifter 1.5.0",
              "Content-Length: 0",
              "",
              ""
            ].join("\r\n");
            socket.write(handshake, () => {
              this.attachNvaSession(socket, buf.subarray(totalNeeded), method === "RESTORE");
            });
            return;
          }

          if (method === "GET" || method === "HEAD") {
            if (path === "/description.xml" || path === "/rootDesc.xml") {
              const xml = buildDeviceDescriptionXml(this.cfg);
              sendResponse("200 OK", [], method === "HEAD" ? "" : xml);
              return;
            }
            if (/^\/dlna\/(AVTransport|RenderingControl|ConnectionManager|NirvanaControl)\.xml$/.test(path)) {
              const xml = buildScpdXml(path);
              sendResponse("200 OK", [], method === "HEAD" ? "" : xml);
              return;
            }
            if (path === "/health") {
              sendResponse("200 OK", [], JSON.stringify(this.current), "application/json; charset=utf-8");
              return;
            }
          }

          if (path.endsWith("/event")) {
            this.handleGenaRequest(method, path, headers, (status, extra, b) => sendResponse(status, extra, b ?? ""));
            return;
          }

          if (
            method === "POST" &&
            (path === "/AVTransport/action" ||
              path === "/RenderingControl/action" ||
              path === "/ConnectionManager/action")
          ) {
            const bodyXml = buf.subarray(headerEnd + 4, totalNeeded).toString("utf8");
            const svc = path.startsWith("/Rendering")
              ? "RenderingControl"
              : path.startsWith("/ConnectionManager")
                ? "ConnectionManager"
                : "AVTransport";
            const res = this.handleSoapCall(svc, bodyXml, headers.get("soapaction"));
            sendResponse(res.ok ? "200 OK" : "500 Internal Server Error", ['EXT: ""'], res.xml);
            return;
          }

          sendResponse("404 Not Found");
        };

        socket.on("data", onData);
      });

      server.once("error", reject);
      server.listen(port, "0.0.0.0", () => {
        server.off("error", reject);
        this.httpServer = server;
        const addr = server.address();
        const actualPort = typeof addr === "object" && addr ? addr.port : port;
        resolve(actualPort);
      });
    });
  }

  // ==================== SSDP Multicast Discovery ====================

  private buildSsdpCommonHeaders(): string[] {
    return [
      `LOCATION: http://${this.cfg.ip}:${this.cfg.port}/description.xml`,
      "CACHE-CONTROL: max-age=60",
      "SERVER: Linux/6.0 UPnP/1.0 EmberDLNA/1.5",
      `BOOTID.UPNP.ORG: ${this.bootId}`,
      "CONFIGID.UPNP.ORG: 10177364"
    ];
  }

  private usnForTarget(target: string): string {
    return target === `uuid:${this.cfg.uuid}` ? target : `uuid:${this.cfg.uuid}::${target}`;
  }

  private sendSsdpNotify(kind: "alive" | "byebye"): void {
    const sock = this.ssdpSocket;
    if (!sock || this.stopped) return;
    // Refresh LAN IP dynamically in case DHCP renewed
    const liveIp = detectPrimaryLanIpv4();
    if (liveIp !== "127.0.0.1" && liveIp !== this.cfg.ip) {
      this.cfg.ip = liveIp;
      this.state.ip = liveIp;
    }

    const common = this.buildSsdpCommonHeaders();
    for (const target of ssdpTargetsForDevice(this.cfg.uuid)) {
      const pkt = [
        "NOTIFY * HTTP/1.1",
        `HOST: ${SSDP_MULTICAST_ADDR}:${SSDP_PORT}`,
        ...common,
        `NT: ${target}`,
        `NTS: ssdp:${kind}`,
        `USN: ${this.usnForTarget(target)}`,
        "",
        ""
      ].join("\r\n");
      try {
        sock.send(Buffer.from(pkt, "utf8"), SSDP_PORT, SSDP_MULTICAST_ADDR);
      } catch {}
    }
  }

  private async startSsdp(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const sock = createSocket({ type: "udp4", reuseAddr: true });
      sock.once("error", reject);

      sock.on("message", (msg, peer) => {
        if (this.stopped || msg.length > 8192) return;
        const text = msg.toString("utf8");
        const matchedTargets = matchSsdpSearchTargets(text, this.cfg.uuid);
        if (matchedTargets.length === 0) return;

        const common = this.buildSsdpCommonHeaders();
        const dateHdr = `DATE: ${new Date().toUTCString()}`;
        for (const target of matchedTargets) {
          const reply = [
            "HTTP/1.1 200 OK",
            ...common,
            dateHdr,
            "EXT:",
            `ST: ${target}`,
            `USN: ${this.usnForTarget(target)}`,
            "",
            ""
          ].join("\r\n");
          try {
            sock.send(Buffer.from(reply, "utf8"), peer.port, peer.address);
          } catch {}
        }
      });

      sock.bind(SSDP_PORT, "0.0.0.0", () => {
        sock.off("error", reject);
        sock.on("error", () => {});
        try {
          if (this.cfg.ip !== "127.0.0.1") {
            sock.addMembership(SSDP_MULTICAST_ADDR, this.cfg.ip);
            sock.setMulticastInterface(this.cfg.ip);
          } else {
            sock.addMembership(SSDP_MULTICAST_ADDR);
          }
          sock.setMulticastTTL(2);
          sock.setBroadcast(true);
        } catch (err) {
          console.warn("[ember-cast] multicast membership warning:", err);
        }
        this.ssdpSocket = sock;
        this.sendSsdpNotify("alive");
        this.ssdpTimer = setInterval(() => {
          this.sendSsdpNotify("alive");
        }, 5000);
        resolve();
      });
    });
  }
}
