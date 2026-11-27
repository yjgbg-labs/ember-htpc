import type { EmberApi } from "../shared/ipc";

declare global {
  interface Window {
    ember: EmberApi;
  }
}

export {};
