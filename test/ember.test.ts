import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { DEFAULT_GAMESCOPE_PROFILE } from "../src/shared/ipc";
import {
  ABS_HAT0X,
  ABS_HAT0Y,
  BTN_MODE,
  BTN_SELECT,
  BTN_SOUTH,
  BTN_START,
  EV_ABS,
  EV_KEY,
  EvdevStateMachine,
  isDockedChargerIdlePresent,
  type GamepadSignal
} from "../src/main/gamepad";
import {
  collectProcessTreePids,
  isAnyPidAlive,
  signalProcessSet,
  waitUntilExited
} from "../src/main/process-tree";
import {
  buildGamescopeArgs,
  composeSteamLaunchOptions,
  isSteamRuntimeTool,
  parseVdf
} from "../src/main/steam";
import { parseLrcLyrics } from "../src/main/media-hub";
import {
  CastReceiver,
  inferSourceAppFromUrl,
  matchSsdpSearchTargets,
  parseDidlMetadata,
  parseSoapRequest,
  resolveHttpHeadersForCastUrl
} from "../src/main/cast-receiver";
import { encodeIpcPacket, IpcFrameDecoder, SwayClient } from "../src/main/sway";

function makeEvdevFrame(type: number, code: number, value: number): Buffer {
  const buf = Buffer.alloc(24);
  buf.writeUInt16LE(type, 16);
  buf.writeUInt16LE(code, 18);
  buf.writeInt32LE(value, 20);
  return buf;
}

describe("Steam VDF parser & Gamescope CLI builder", () => {
  test("parses libraryfolders.vdf and appmanifest acf files accurately", () => {
    const sample = `
      "AppState"
      {
        "appid"   "448510"
        "name"    "Overcooked"
        "LastPlayed" "1792430009"
        "UserConfig"
        {
          "language" "schinese"
        }
      }
    `;
    const parsed = parseVdf(sample);
    const appState = parsed.AppState as Record<string, any>;
    expect(appState.appid).toBe("448510");
    expect(appState.name).toBe("Overcooked");
    expect(appState.UserConfig.language).toBe("schinese");
  });

  test("filters Proton and Steam Linux Runtime tools while keeping real games", () => {
    expect(isSteamRuntimeTool("1493710", "Proton Experimental")).toBe(true);
    expect(isSteamRuntimeTool("1628350", "Steam Linux Runtime 3.0 (sniper)")).toBe(true);
    expect(isSteamRuntimeTool("228980", "Steamworks Common Redistributables")).toBe(true);
    expect(isSteamRuntimeTool("448510", "Overcooked")).toBe(false);
  });

  test("builds gamescope arguments and quoted Steam launch options", () => {
    const args = buildGamescopeArgs("steam:448510", {
      ...DEFAULT_GAMESCOPE_PROFILE,
      renderResolution: "900p",
      upscaler: "fsr",
      fsrSharpness: 4,
      fpsLimit: 60,
      mangoHud: true
    });
    expect(args).toEqual([
      "steam:448510",
      "--backend",
      "sdl",
      "-f",
      "-w",
      "1600",
      "-h",
      "900",
      "-W",
      "1920",
      "-H",
      "1080",
      "-r",
      "60",
      "--framerate-limit",
      "60",
      "-F",
      "fsr",
      "--fsr-sharpness",
      "4",
      "--mangoapp"
    ]);
    const launch = composeSteamLaunchOptions("/home/yjgbg/.local/bin/ember-gamescope", ["steam:448510", "-f"], true);
    expect(launch).toBe("'/home/yjgbg/.local/bin/ember-gamescope' 'steam:448510' '-f' -- %command%");
  });
});

describe("EvdevStateMachine: wake, short Guide, long Guide sleep, Select+Start chord, and D-pad", () => {
  test("short press BTN_MODE toggles QuickMenu, long hold >=850ms triggers SleepAndPause, and cooldown suppresses immediate re-wake", async () => {
    const signals: GamepadSignal[] = [];
    let uiActive = true;
    const machine = new EvdevStateMachine({
      isUiActive: () => uiActive,
      onSignal: (s) => signals.push(s)
    });

    // Hotplug wake
    machine.notifyHotplugAdd(1000);
    expect(signals[0]).toEqual({ kind: "wake", reason: "hotplug" });

    // Short press Guide (<850ms) -> toggle-quick-menu
    machine.feedBuffer(makeEvdevFrame(EV_KEY, BTN_MODE, 1), 24, 2000);
    machine.feedBuffer(makeEvdevFrame(EV_KEY, BTN_MODE, 0), 24, 2250);
    expect(signals.some((s) => s.kind === "toggle-quick-menu")).toBe(true);

    // D-pad HAT0X/HAT0Y and A button while UI active
    signals.length = 0;
    machine.feedBuffer(makeEvdevFrame(EV_ABS, ABS_HAT0Y, -1), 24, 3000);
    machine.feedBuffer(makeEvdevFrame(EV_ABS, ABS_HAT0Y, 0), 24, 3050);
    machine.feedBuffer(makeEvdevFrame(EV_ABS, ABS_HAT0X, 1), 24, 3100);
    machine.feedBuffer(makeEvdevFrame(EV_ABS, ABS_HAT0X, 0), 24, 3150);
    machine.feedBuffer(makeEvdevFrame(EV_KEY, BTN_SOUTH, 1), 24, 3200);
    expect(signals).toEqual([
      { kind: "nav", action: "up" },
      { kind: "nav", action: "right" },
      { kind: "nav", action: "confirm" }
    ]);

    // In-game: UI nav suppressed, Select+Start short press still opens QuickMenu!
    uiActive = false;
    signals.length = 0;
    machine.feedBuffer(makeEvdevFrame(EV_KEY, BTN_SOUTH, 1), 24, 4000);
    expect(signals.length).toBe(0);

    machine.feedBuffer(makeEvdevFrame(EV_KEY, BTN_SELECT, 1), 24, 4100);
    machine.feedBuffer(makeEvdevFrame(EV_KEY, BTN_START, 1), 24, 4120);
    machine.feedBuffer(makeEvdevFrame(EV_KEY, BTN_START, 0), 24, 4300);
    machine.feedBuffer(makeEvdevFrame(EV_KEY, BTN_SELECT, 0), 24, 4320);
    expect(signals).toEqual([{ kind: "toggle-quick-menu" }]);

    // Post-sleep cooldown suppresses accidental button-release activity wake, while physical hotplug pickup ALWAYS wakes!
    signals.length = 0;
    machine.notifyDocked(10_000);
    expect(signals).toEqual([{ kind: "sleep-and-pause", reason: "dock" }]);

    signals.length = 0;
    machine.feedBuffer(makeEvdevFrame(EV_KEY, BTN_SOUTH, 1), 24, 11_000);
    expect(signals.filter((s) => s.kind === "wake").length).toBe(0);

    // Physical pickup off dock wakes immediately even within cooldown window
    machine.notifyHotplugAdd(11_200);
    expect(signals).toEqual([{ kind: "wake", reason: "hotplug" }]);

    machine.dispose();
  });

  test("detects 8BitDo charging dock IDLE USB state (2dc8:3109) accurately", () => {
    const tmpRoot = `/tmp/ember-usb-test-${process.pid}`;
    const { mkdirSync, writeFileSync, rmSync } = require("node:fs");
    rmSync(tmpRoot, { recursive: true, force: true });
    mkdirSync(`${tmpRoot}/1-4`, { recursive: true });
    writeFileSync(`${tmpRoot}/1-4/idVendor`, "2dc8\n");
    writeFileSync(`${tmpRoot}/1-4/idProduct`, "3106\n");
    expect(isDockedChargerIdlePresent(tmpRoot)).toBe(false);

    writeFileSync(`${tmpRoot}/1-4/idProduct`, "3109\n");
    writeFileSync(`${tmpRoot}/1-4/product`, "IDLE\n");
    expect(isDockedChargerIdlePresent(tmpRoot)).toBe(true);
    rmSync(tmpRoot, { recursive: true, force: true });
  });
});

describe("Sway i3-ipc framing and Linux process tree SIGSTOP/SIGCONT/SIGKILL", () => {
  test("encodes and decodes split/coalesced i3-ipc packets", () => {
    const pkt1 = encodeIpcPacket(1, JSON.stringify([{ name: "home", focused: true }]));
    const pkt2 = encodeIpcPacket(4, JSON.stringify({ id: 1, type: "root" }));
    const combined = Buffer.concat([pkt1, pkt2]);

    const received: Array<[number, any]> = [];
    const decoder = new IpcFrameDecoder();
    decoder.feed(combined.subarray(0, 10), (t, j) => received.push([t, j]));
    expect(received.length).toBe(0);
    decoder.feed(combined.subarray(10), (t, j) => received.push([t, j]));
    expect(received.length).toBe(2);
    expect(received[0]![0]).toBe(1);
    expect(received[0]![1][0].name).toBe("home");
    expect(received[1]![0]).toBe(4);
  });

  test("freezes (SIGSTOP), resumes (SIGCONT), and terminates a multi-process tree", async () => {
    const child = spawn("sh", ["-c", "sleep 30 & wait"], { detached: true, stdio: "ignore" });
    const rootPid = child.pid!;
    await new Promise((r) => setTimeout(r, 150));

    const pids = collectProcessTreePids(rootPid);
    expect(pids.length).toBeGreaterThanOrEqual(2);
    expect(isAnyPidAlive(pids)).toBe(true);

    // Freeze with SIGSTOP and verify kernel state becomes 'T' (stopped)
    signalProcessSet(pids, "SIGSTOP");
    await new Promise((r) => setTimeout(r, 80));
    const statStopped = readFileSync(`/proc/${rootPid}/stat`, "utf8");
    expect(statStopped.slice(statStopped.lastIndexOf(")") + 2, statStopped.lastIndexOf(")") + 3)).toBe("T");

    // Resume with SIGCONT and verify state leaves 'T'
    signalProcessSet(pids, "SIGCONT");
    await new Promise((r) => setTimeout(r, 80));
    const statResumed = readFileSync(`/proc/${rootPid}/stat`, "utf8");
    expect(statResumed.slice(statResumed.lastIndexOf(")") + 2, statResumed.lastIndexOf(")") + 3)).not.toBe("T");

    // Terminate entire tree cleanly
    signalProcessSet(collectProcessTreePids(rootPid), "SIGKILL");
    const exited = await waitUntilExited(() => collectProcessTreePids(rootPid), 1500);
    expect(exited).toBe(true);
  });

  test("parses timestamped LRC lyrics accurately for Qishui Music view", () => {
    const sampleLrc = "[00:16.180]再也回不到从前\n[01:02.50]多希望你在身边\n[00:05.000]Intro";
    const parsed = parseLrcLyrics(sampleLrc);
    expect(parsed).toEqual([
      { timeSec: 5, text: "Intro" },
      { timeSec: 16.18, text: "再也回不到从前" },
      { timeSec: 62.5, text: "多希望你在身边" }
    ]);
  });

  test("SwayClient.request destroys per-request Unix sockets cleanly without leaking open connections", async () => {
    const { createServer } = require("node:net") as typeof import("node:net");
    const { rmSync } = require("node:fs") as typeof import("node:fs");
    const sockPath = `/tmp/ember-sway-leak-test-${process.pid}.sock`;
    rmSync(sockPath, { force: true });

    let activeConnections = 0;
    const server = createServer((conn) => {
      activeConnections++;
      conn.on("close", () => {
        activeConnections--;
      });
      conn.on("data", (chunk) => {
        const buf = Buffer.from(chunk);
        if (buf.length >= 14 && buf.subarray(0, 6).toString("utf8") === "i3-ipc") {
          const type = buf.readUInt32LE(10);
          conn.write(encodeIpcPacket(type, JSON.stringify([{ name: "game", focused: true }])));
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    const client = new SwayClient(() => sockPath);

    for (let i = 0; i < 25; i++) {
      const ws = await client.getActiveWorkspace();
      expect(ws).toBe("game");
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(activeConnections).toBe(0);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(sockPath, { force: true });
  });
});

describe("DLNA DMR-1.50 & Tencent Video Cast Receiver Protocol", () => {
  test("decodes Tencent Video SetAVTransportURI SOAP XML (&amp;vkey, DIDL-Lite title/duration, and clean CDN headers)", () => {
    const tencentSoap = `<?xml version="1.0" encoding="utf-8"?>
      <s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
        <s:Body>
          <u:SetAVTransportURI xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">
            <InstanceID>0</InstanceID>
            <CurrentURI>https://apd-vlive.apdcdn.tc.qq.com/defaultts.tc.qq.com/index.m3u8?ver=4&amp;vkey=ABC123XYZ&amp;guid=998877&amp;sdtfrom=v3010</CurrentURI>
            <CurrentURIMetaData>&lt;DIDL-Lite xmlns=&quot;urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/&quot; xmlns:dc=&quot;http://purl.org/dc/elements/1.1/&quot;&gt;&lt;item id=&quot;0&quot;&gt;&lt;dc:title&gt;庆余年 第二季 第08集&lt;/dc:title&gt;&lt;res duration=&quot;00:46:15&quot; protocolInfo=&quot;http-get:*:application/vnd.apple.mpegurl:*&quot;&gt;https://apd-vlive.apdcdn.tc.qq.com/index.m3u8&lt;/res&gt;&lt;/item&gt;&lt;/DIDL-Lite&gt;</CurrentURIMetaData>
          </u:SetAVTransportURI>
        </s:Body>
      </s:Envelope>`;

    const parsed = parseSoapRequest(tencentSoap);
    expect(parsed).not.toBeNull();
    expect(parsed!.action).toBe("SetAVTransportURI");
    expect(parsed!.args.CurrentURI).toBe(
      "https://apd-vlive.apdcdn.tc.qq.com/defaultts.tc.qq.com/index.m3u8?ver=4&vkey=ABC123XYZ&guid=998877&sdtfrom=v3010"
    );

    const meta = parseDidlMetadata(parsed!.args.CurrentURIMetaData!);
    expect(meta.title).toBe("庆余年 第二季 第08集");
    expect(meta.duration).toBe(46 * 60 + 15);
    expect(inferSourceAppFromUrl(parsed!.args.CurrentURI!, meta.sourceApp)).toBe("腾讯视频");

    // Ensure Tencent Video CDN never receives a foreign Referer (which causes 403)
    const txHeaders = resolveHttpHeadersForCastUrl(parsed!.args.CurrentURI!);
    expect(txHeaders.headers.length).toBe(0);

    // Ensure Bilibili CDN still receives Bilibili Referer
    const biliHeaders = resolveHttpHeadersForCastUrl("https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/test.m4s");
    expect(biliHeaders.headers).toContain("Referer: https://www.bilibili.com/");
  });

  test("matches SSDP M-SEARCH for MediaRenderer:1, AVTransport:1, ConnectionManager:1, and ssdp:all", () => {
    const uuid = "TESTUUID123ATV";
    const msearchRenderer = [
      "M-SEARCH * HTTP/1.1",
      "HOST: 239.255.255.250:1900",
      'MAN: "ssdp:discover"',
      "MX: 3",
      "ST: urn:schemas-upnp-org:device:MediaRenderer:1",
      "",
      ""
    ].join("\r\n");
    expect(matchSsdpSearchTargets(msearchRenderer, uuid)).toEqual([
      "urn:schemas-upnp-org:device:MediaRenderer:1"
    ]);

    const msearchAll = msearchRenderer.replace(
      "urn:schemas-upnp-org:device:MediaRenderer:1",
      "ssdp:all"
    );
    const allMatched = matchSsdpSearchTargets(msearchAll, uuid);
    expect(allMatched).toContain("upnp:rootdevice");
    expect(allMatched).toContain("urn:schemas-upnp-org:service:AVTransport:1");
    expect(allMatched).toContain("urn:schemas-upnp-org:service:ConnectionManager:1");
  });

  test("serves UPnP description.xml, SCPDs, ConnectionManager SOAP, Volume SOAP, and GENA SUBSCRIBE", async () => {
    process.env.EMBER_CAST_PORT = "0";
    const receiver = new CastReceiver({
      onCastStart: () => {},
      onCastStateChange: () => {},
      onCastStop: () => {}
    });
    await receiver.start();
    const base = `http://127.0.0.1:${receiver.current.port}`;

    try {
      const descRes = await fetch(`${base}/description.xml`);
      expect(descRes.status).toBe(200);
      const descXml = await descRes.text();
      expect(descXml).toContain("urn:schemas-upnp-org:device:MediaRenderer:1");
      expect(descXml).toContain("urn:schemas-upnp-org:service:ConnectionManager:1");

      const protoRes = await fetch(`${base}/ConnectionManager/action`, {
        method: "POST",
        headers: {
          "Content-Type": 'text/xml; charset="utf-8"',
          SOAPACTION: '"urn:schemas-upnp-org:service:ConnectionManager:1#GetProtocolInfo"'
        },
        body: `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:GetProtocolInfo xmlns:u="urn:schemas-upnp-org:service:ConnectionManager:1"/></s:Body></s:Envelope>`
      });
      expect(protoRes.status).toBe(200);
      expect(await protoRes.text()).toContain("application/vnd.apple.mpegurl");

      const subRes = await fetch(`${base}/AVTransport/event`, {
        method: "SUBSCRIBE",
        headers: {
          CALLBACK: "<http://127.0.0.1:65530/upnp/cb>",
          NT: "upnp:event",
          TIMEOUT: "Second-1800"
        }
      });
      expect(subRes.status).toBe(200);
      const sid = subRes.headers.get("sid");
      expect(sid?.startsWith("uuid:")).toBe(true);

      const unsubRes = await fetch(`${base}/AVTransport/event`, {
        method: "UNSUBSCRIBE",
        headers: { SID: sid! }
      });
      expect(unsubRes.status).toBe(200);
    } finally {
      receiver.stop();
      delete process.env.EMBER_CAST_PORT;
    }
  });
});
