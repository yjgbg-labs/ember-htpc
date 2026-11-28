import { contextBridge, ipcRenderer } from "electron";
import type {
  ConsoleStateSnapshot,
  CustomGameSpec,
  EmberApi,
  GamescopeProfile,
  NavAction
} from "../shared/ipc";

const api: EmberApi = {
  getState: () => ipcRenderer.invoke("ember:getState"),
  listGames: () => ipcRenderer.invoke("ember:listGames"),
  saveCustomGame: (spec: CustomGameSpec) => ipcRenderer.invoke("ember:saveCustomGame", spec),
  removeCustomGame: (gameId: string) => ipcRenderer.invoke("ember:removeCustomGame", gameId),
  saveDisplayProfile: (gameId: string, profile: GamescopeProfile) =>
    ipcRenderer.invoke("ember:saveDisplayProfile", gameId, profile),
  launchGame: (gameId: string) => ipcRenderer.invoke("ember:launchGame", gameId),
  resumeGame: () => ipcRenderer.invoke("ember:resumeGame"),
  returnHomeKeepSuspended: () => ipcRenderer.invoke("ember:returnHomeKeepSuspended"),
  quitGame: (force?: boolean) => ipcRenderer.invoke("ember:quitGame", force),
  sleepAndPause: () => ipcRenderer.invoke("ember:sleepAndPause"),
  wakeTv: () => ipcRenderer.invoke("ember:wakeTv"),
  adjustVolume: (target: "htpc" | "tv", deltaPercent: number) =>
    ipcRenderer.invoke("ember:adjustVolume", target, deltaPercent),
  toggleMute: () => ipcRenderer.invoke("ember:toggleMute"),
  openSteamClient: () => ipcRenderer.invoke("ember:openSteamClient"),
  downloadSteamGame: (appId: string) => ipcRenderer.invoke("ember:downloadSteamGame", appId),
  pauseSteamDownload: (appId: string) => ipcRenderer.invoke("ember:pauseSteamDownload", appId),
  resumeSteamDownload: (appId: string) => ipcRenderer.invoke("ember:resumeSteamDownload", appId),
  mediaGetAuth: (provider, refresh) => ipcRenderer.invoke("ember:mediaGetAuth", provider, refresh),
  mediaStartQrLogin: (provider) => ipcRenderer.invoke("ember:mediaStartQrLogin", provider),
  mediaPollQrLogin: (provider, token) => ipcRenderer.invoke("ember:mediaPollQrLogin", provider, token),
  mediaLogout: (provider) => ipcRenderer.invoke("ember:mediaLogout", provider),
  mediaBrowse: (provider, query, page, category) =>
    ipcRenderer.invoke("ember:mediaBrowse", provider, query, page, category),
  mediaFolders: (provider) => ipcRenderer.invoke("ember:mediaFolders", provider),
  mediaFolderDetail: (provider, folderId, page) =>
    ipcRenderer.invoke("ember:mediaFolderDetail", provider, folderId, page),
  mediaDetail: (provider, id) => ipcRenderer.invoke("ember:mediaDetail", provider, id),
  mediaPlaySong: (id) => ipcRenderer.invoke("ember:mediaPlaySong", id),
  mediaLaunchTencentVideo: (cid, vid, title) =>
    ipcRenderer.invoke("ember:mediaLaunchTencentVideo", cid, vid, title),
  castControl: (action, value) => ipcRenderer.invoke("ember:castControl", action, value),
  onStateChange: (cb: (state: ConsoleStateSnapshot) => void) => {
    const listener = (_event: unknown, state: ConsoleStateSnapshot) => cb(state);
    ipcRenderer.on("ember:state", listener);
    return () => ipcRenderer.removeListener("ember:state", listener);
  },
  onNavInput: (cb: (nav: NavAction) => void) => {
    const listener = (_event: unknown, nav: NavAction) => cb(nav);
    ipcRenderer.on("ember:nav", listener);
    return () => ipcRenderer.removeListener("ember:nav", listener);
  }
};

contextBridge.exposeInMainWorld("ember", api);
