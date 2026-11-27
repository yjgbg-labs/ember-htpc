import { app, BrowserWindow, ipcMain, net, protocol } from "electron";
import { existsSync } from "node:fs";
import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { CustomGameSpec, GamescopeProfile } from "../shared/ipc";
import { ConsoleSupervisor } from "./supervisor";

app.setName("ember-shell");
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-renderer-backgrounding");

protocol.registerSchemesAsPrivileged([
  {
    scheme: "ember-asset",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true
    }
  }
]);

const appRoot = process.env.EMBER_APP_ROOT || app.getAppPath();
let mainWindow: BrowserWindow | null = null;
let supervisor: ConsoleSupervisor | null = null;

// Ensure single instance
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

function mimeForExt(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    default:
      return "image/jpeg";
  }
}

function registerIpc(sup: ConsoleSupervisor): void {
  ipcMain.handle("ember:getState", () => sup.getSnapshot());
  ipcMain.handle("ember:listGames", () => sup.listGames());
  ipcMain.handle("ember:saveCustomGame", (_e, spec: CustomGameSpec) => sup.saveCustomGame(spec));
  ipcMain.handle("ember:removeCustomGame", (_e, id: string) => sup.removeCustomGame(id));
  ipcMain.handle("ember:saveDisplayProfile", (_e, id: string, profile: GamescopeProfile) =>
    sup.saveDisplayProfile(id, profile)
  );
  ipcMain.handle("ember:launchGame", (_e, id: string) => sup.launchGame(id));
  ipcMain.handle("ember:resumeGame", () => sup.resumeGame());
  ipcMain.handle("ember:returnHomeKeepSuspended", () => sup.returnHomeKeepSuspended());
  ipcMain.handle("ember:quitGame", (_e, force?: boolean) => sup.quitGame(force));
  ipcMain.handle("ember:sleepAndPause", () => sup.sleepAndPause());
  ipcMain.handle("ember:wakeTv", () => sup.wakeTv());
  ipcMain.handle("ember:adjustVolume", (_e, target: "htpc" | "tv", delta: number) =>
    sup.adjustVolume(target, delta)
  );
  ipcMain.handle("ember:toggleMute", () => sup.toggleMute());
  ipcMain.handle("ember:openSteamClient", () => sup.openSteamClient());

  sup.onStateChange((state) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("ember:state", state);
    }
  });
  sup.onNavInput((nav) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("ember:nav", nav);
    }
  });
}

async function createWindow(): Promise<void> {
  protocol.handle("ember-asset", (request) => {
    const url = new URL(request.url);
    if (url.hostname === "capture") {
      const buf = supervisor?.latestScreenshotBuffer;
      if (!buf) return new Response("Not found", { status: 404 });
      return new Response(new Uint8Array(buf), {
        headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" }
      });
    }
    if (url.hostname === "local") {
      const filePath = url.searchParams.get("path");
      if (!filePath || !existsSync(filePath)) {
        return new Response("Not found", { status: 404 });
      }
      return net.fetch(pathToFileURL(filePath).toString(), { bypassCustomProtocolHandlers: true }).then((res) => {
        const headers = new Headers(res.headers);
        headers.set("Content-Type", mimeForExt(filePath));
        return new Response(res.body, { status: res.status, headers });
      });
    }
    return new Response("Bad request", { status: 400 });
  });

  supervisor = new ConsoleSupervisor(appRoot);
  registerIpc(supervisor);
  await supervisor.start();

  const preloadPath = resolve(appRoot, "dist/preload/index.cjs");
  mainWindow = new BrowserWindow({
    title: "Ember Console",
    width: 1920,
    height: 1080,
    fullscreen: true,
    frame: false,
    autoHideMenuBar: true,
    backgroundColor: "#090b10",
    webPreferences: {
      preload: preloadPath,
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });

  mainWindow.webContents.on("preload-error", (_event, path, error) => {
    console.error(`[ember] preload-error (${path}):`, error);
  });

  const devUrl = process.env.EMBER_DEV_URL;
  if (devUrl) {
    await mainWindow.loadURL(devUrl);
  } else {
    await mainWindow.loadFile(resolve(appRoot, "dist/renderer/index.html"));
  }
}

app.whenReady().then(createWindow);

app.on("before-quit", () => {
  supervisor?.stop();
});

app.on("window-all-closed", () => {
  app.quit();
});
