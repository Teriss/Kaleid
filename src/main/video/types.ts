import type { BrowserWindow } from "electron";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type net from "node:net";
import type { MediaItem } from "../../shared/types";
import type { VideoBounds, VideoState } from "../../shared/video";
import type { VideoEnhancer } from "../videoEnhancement";

export type VideoCall = (method: string, ...args: any[]) => Promise<any>;

export interface VideoOverlayBridge {
  setHostWindow(window: BrowserWindow): void;
  refresh(): void;
  suspend(value: boolean): void;
  focusControls(reverse: boolean): boolean;
  onEdgeActivity(callback: (active: boolean) => void): void;
}

export interface Playback {
  state: VideoState;
  item?: MediaItem;
  host?: ChildProcessWithoutNullStreams;
  mpv?: ChildProcessWithoutNullStreams;
  socket?: net.Socket;
  pending: Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
  requestId: number;
  closed: boolean;
  timer?: ReturnType<typeof setInterval>;
  publishTimer?: ReturnType<typeof setTimeout>;
  blocker?: number;
  bounds?: VideoBounds;
  logicalBounds?: VideoBounds;
  log: string;
  completed: boolean;
  saveJob: Promise<unknown>;
  cleanupJob?: Promise<void>;
  dialogOpen?: boolean;
  preferencesLoaded?: boolean;
  enhancer?: VideoEnhancer;
  audioTicket?: number;
  hostMoves?: Map<
    string,
    {
      resolve(): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
}

export const OBSERVED_MPV_PROPERTIES = [
  "pause",
  "time-pos",
  "duration",
  "track-list",
  "volume",
  "mute",
  "speed",
  "eof-reached",
] as const;
