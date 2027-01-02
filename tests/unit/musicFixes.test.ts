import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  IPC_CHANNELS,
  MUSIC_IPC_CONTRACTS,
  MUSIC_IPC_METHODS,
  validateContractMethod,
} from "../../src/shared/ipc";
import {
  readProviderSessionValue,
  removeProviderSessionValue,
} from "../../vendor/folia/src/services/onlineMusic/providerStorage";
import type { MediaItem } from "../../src/shared/types";

function makeTrack(id: string, title = `Track ${id}`): MediaItem {
  return {
    id,
    type: "music",
    title,
    path: `C:/music/${id}.mp3`,
    folder: "C:/music",
    ext: ".mp3",
    size: 1024,
    modifiedAt: 1000,
    addedAt: 1000,
    favorite: false,
    missing: false,
    libraryIds: ["lib-1"],
    duration: 210,
  };
}

describe("music mode fixes", () => {
  beforeEach(() => {
    removeProviderSessionValue("netease", "cookie");
    removeProviderSessionValue("qq", "cookie");
  });

  it("exposes authSessions in the music IPC contract", () => {
    expect(MUSIC_IPC_METHODS).toContain("authSessions");
    expect(
      validateContractMethod(
        MUSIC_IPC_CONTRACTS,
        IPC_CHANNELS.musicCall,
        "authSessions",
        [],
      ).args,
    ).toEqual([]);
  });

  it("hydrates netease and qq renderer session markers from main process on startup", async () => {
    vi.resetModules();
    vi.doMock(
      "../../vendor/folia/src/services/onlineMusic/providerRegistry",
      () => ({
        listOnlineMusicProviders: () => [],
        requireOnlineMusicProvider: vi.fn(),
        registerOnlineMusicProvider: vi.fn(),
        unregisterOnlineMusicProvider: vi.fn(),
      }),
    );
    const authSessions = vi.fn().mockResolvedValue({ netease: true, qq: true });
    (globalThis as any).window = {
      music: {
        authSessions,
        proxy: vi.fn(),
        request: vi.fn(),
      },
    };
    const runtimeMod = await import("../../src/renderer/src/music/folia-runtime.js");
    const storageMod = await import(
      "../../vendor/folia/src/services/onlineMusic/providerStorage"
    );
    await runtimeMod.runtime();
    expect(authSessions).toHaveBeenCalledTimes(1);
    expect(storageMod.readProviderSessionValue("netease", "cookie")).toBe(
      "main-process-session",
    );
    expect(storageMod.readProviderSessionValue("qq", "cookie")).toBe(
      "main-process-session",
    );
  });

  it("does not restart playback position when play() is called for the currently playing track", async () => {
    vi.resetModules();
    const dispatched: string[] = [];
    (globalThis as any).window = {
      dispatchEvent: (event: Event) => {
        dispatched.push(event.type);
        return true;
      },
      music: {
        opened: vi.fn().mockResolvedValue(undefined),
        saveSession: vi.fn().mockResolvedValue(undefined),
      },
      media: {
        opened: vi.fn().mockResolvedValue(undefined),
        saveMusicSession: vi.fn().mockResolvedValue(undefined),
        libraries: vi.fn().mockResolvedValue([]),
        statistics: vi.fn().mockResolvedValue({
          image: 0,
          music: 0,
          video: 0,
          novel: 0,
          comic: 0,
        }),
      },
    };
    const { usePlayback } = await import("../../src/renderer/src/store");
    const trackA = makeTrack("track-a", "Song A");
    const trackB = makeTrack("track-b", "Song B");

    usePlayback.getState().play(trackA, [trackA, trackB]);
    usePlayback.setState({ position: 64.5, duration: 210, playing: true });
    const seekBefore = usePlayback.getState().seek.serial;
    dispatched.length = 0;

    // Re-calling play() with the same track without restart preserves position and seek serial.
    usePlayback.getState().play(trackA, [trackA, trackB]);
    expect(usePlayback.getState().track?.id).toBe("track-a");
    expect(usePlayback.getState().position).toBe(64.5);
    expect(usePlayback.getState().seek.serial).toBe(seekBefore);
    expect(usePlayback.getState().playing).toBe(true);
    expect(dispatched).not.toContain("music-stop-and-clear");

    // Explicit restart (used by single-track repeat loop) resets position and bumps seek serial.
    usePlayback.getState().play(trackA, undefined, { restart: true });
    expect(usePlayback.getState().position).toBe(0);
    expect(usePlayback.getState().seek.serial).toBe(seekBefore + 1);

    // Switching to a different track resets position and dispatches stop-and-clear.
    usePlayback.setState({ position: 42 });
    usePlayback.getState().play(trackB);
    expect(usePlayback.getState().track?.id).toBe("track-b");
    expect(usePlayback.getState().position).toBe(0);
    expect(dispatched).toContain("music-stop-and-clear");
  });

  it("keeps readProviderSessionValue clean when main process reports no saved sessions", () => {
    expect(readProviderSessionValue("netease", "cookie")).toBeNull();
    expect(readProviderSessionValue("qq", "cookie")).toBeNull();
  });
});
