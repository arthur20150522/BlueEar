import { contextBridge, ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";
import { channels, type BlueEarApi, type DesktopSnapshot } from "./shared";

const bridge: BlueEarApi = {
  getSnapshot: () => ipcRenderer.invoke(channels.getSnapshot),
  command: (command) => ipcRenderer.invoke(channels.command, command),
  subscribe(listener) {
    const onSnapshot = (_event: IpcRendererEvent, snapshot: DesktopSnapshot) => listener(snapshot);
    ipcRenderer.on(channels.snapshot, onSnapshot);
    return () => ipcRenderer.removeListener(channels.snapshot, onSnapshot);
  },
};

contextBridge.exposeInMainWorld("blueear", bridge);
