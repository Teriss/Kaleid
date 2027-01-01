import { app, type BrowserWindow } from "electron";
import path from "node:path";
import { VideoExports } from "./videoExport";
import { createPlaybackSessionController } from "./video/playbackSession";
import { registerVideoIpc } from "./video/ipc";
import type { VideoCall, VideoOverlayBridge } from "./video/types";

export function installVideo(
  getWindow: () => BrowserWindow | null,
  call: VideoCall,
  overlay?: VideoOverlayBridge,
) {
  const exports = new VideoExports(
    path.join(app.getPath("userData"), "video-export-temporaries.json"),
    (jobs) => getWindow()?.webContents.send("video:exports", jobs),
  );
  const sessions = createPlaybackSessionController({
    getWindow,
    call,
    overlay,
    exports,
  });
  registerVideoIpc({
    getWindow,
    call,
    overlay,
    exports,
    sessions,
  });
  return { bindWindow: sessions.bindWindow };
}
