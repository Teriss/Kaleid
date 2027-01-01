import { dialog, shell, type BrowserWindow } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import { IPC_CHANNELS, VIDEO_IPC_CONTRACTS } from "../../shared/ipc";
import type {
  VideoBounds,
  VideoCommand,
  VideoExportRequest,
} from "../../shared/video";
import { mainWindowSenderVerifier, registerIpcDispatch } from "../ipcRouter";
import {
  inspectExportSource,
  validateExport,
  type VideoExports,
} from "../videoExport";
import type { PlaybackSessionController } from "./playbackSession";
import type { VideoCall, VideoOverlayBridge } from "./types";

export function registerVideoIpc(deps: {
  getWindow: () => BrowserWindow | null;
  call: VideoCall;
  overlay?: VideoOverlayBridge;
  exports: VideoExports;
  sessions: PlaybackSessionController;
}) {
  const { getWindow, call, overlay, exports, sessions } = deps;
  registerIpcDispatch({
    channel: IPC_CHANNELS.videoCall,
    contract: VIDEO_IPC_CONTRACTS,
    wireFormat: "spread",
    verifySender: mainWindowSenderVerifier(getWindow, "无权访问视频播放"),
    dispatch: async (method, rawArgs, window) => {
      const args = rawArgs as any[];
      if (method === "open") return sessions.openSession(args[0], window);
      if (method === "queue") return call("videoQueue", args[0], args[1]);
      if (method === "audioFocusAck") {
        sessions.audioFocusAck(args[0]);
        return;
      }
      if (method === "musicFocus") return sessions.musicFocus();
      if (method === "exports") return exports.list();
      if (method === "cancelExport") {
        await exports.cancel(String(args[0]));
        return;
      }
      if (method === "revealExport") {
        const job = exports
          .list()
          .find((entry) => entry.id === args[0] && entry.status === "completed");
        if (!job) throw new Error("导出文件不可用");
        shell.showItemInFolder(job.output);
        return;
      }
      if (method === "export") {
        const input = args[0] as VideoExportRequest;
        const p = sessions.active(input?.sessionId);
        if (
          input.mediaId !== p.state.mediaId ||
          !["ready", "ended"].includes(p.state.status)
        )
          throw new Error("视频尚未准备好");
        validateExport(input, p.state.duration);
        const file = await call("videoFile", p.state.mediaId);
        const selected = p.state.tracks.find(
          (track) => track.type === "audio" && track.selected,
        );
        if (input.audio && selected && typeof selected["ff-index"] !== "number")
          throw new Error("无法确定当前音轨，请重新打开视频");
        const source = await inspectExportSource(
          file.path,
          file.item.title,
          input.audio ? selected?.["ff-index"] : undefined,
        );
        if (p.closed || sessions.getCurrent() !== p)
          throw new Error("播放会话已失效");
        validateExport(input, source.duration);
        const mark = (n: number) => n.toFixed(3).replace(".", "-");
        p.dialogOpen = true;
        overlay?.suspend(true);
        if (p.bounds)
          p.host?.stdin.write(
            JSON.stringify({ ...p.bounds, visible: false }) + "\n",
          );
        let result;
        try {
          result = await dialog.showSaveDialog(window, {
            title:
              input.format === "gif" ? "导出 GIF 动图" : "导出 MP4 片段（SDR）",
            defaultPath: path.join(
              path.dirname(source.file),
              `${source.title.replace(/[<>:"/\\|?*]/g, "_")}_${mark(input.start)}_${mark(input.end)}.${input.format}`,
            ),
            filters: [
              { name: input.format.toUpperCase(), extensions: [input.format] },
            ],
            properties: ["showOverwriteConfirmation", "createDirectory"],
          });
        } finally {
          p.dialogOpen = false;
          overlay?.suspend(false);
          if (!p.closed && sessions.getCurrent() === p && p.bounds)
            p.host?.stdin.write(
              JSON.stringify({ ...p.bounds, visible: true }) + "\n",
            );
        }
        if (result.canceled || !result.filePath) return null;
        if (p.closed || sessions.getCurrent() !== p)
          throw new Error("播放会话已失效");
        if (path.extname(result.filePath).toLowerCase() !== `.${input.format}`)
          throw new Error("文件扩展名必须与导出格式一致");
        return exports.add(source, input, result.filePath);
      }
      if (method === "close") {
        await sessions.closeSession(args[0], window);
        return;
      }
      const p = sessions.active(args[0]);
      if (method === "windowGesture") {
        return sessions.floatingController.handleWindowGesture(p, args[1]);
      }
      if (method === "present") {
        await sessions.presentSession(p, args[1], args[2]);
        return;
      }
      if (method === "pin") {
        sessions.floatingController.setPin(p, args[1]);
        sessions.send(p, true);
        return;
      }
      if (method === "bounds") {
        await sessions.synchronizeSurface(p, args[1] as VideoBounds);
        return;
      }
      if (method === "subtitle") {
        p.dialogOpen = true;
        overlay?.suspend(true);
        if (p.bounds)
          p.host?.stdin.write(
            JSON.stringify({ ...p.bounds, visible: false }) + "\n",
          );
        let result;
        try {
          result = await dialog.showOpenDialog(window, {
            title: "选择外挂字幕",
            properties: ["openFile"],
            filters: [
              { name: "字幕", extensions: ["srt", "ass", "ssa", "vtt"] },
            ],
          });
        } finally {
          p.dialogOpen = false;
          overlay?.suspend(false);
        }
        if (
          result.canceled ||
          !result.filePaths[0] ||
          sessions.getCurrent() !== p ||
          p.closed
        )
          return;
        const file = await fs.realpath(result.filePaths[0]);
        if (
          !/\.(srt|ass|ssa|vtt)$/i.test(file) ||
          !(await fs.stat(file)).isFile()
        )
          throw new Error("请选择支持的字幕文件");
        await sessions.raw(p, ["sub-add", file, "select"]);
        return;
      }
      if (method !== "command") throw new Error("不支持的视频操作");
      await sessions.applyCommand(p, args[1] as VideoCommand, window);
    },
  });
}
