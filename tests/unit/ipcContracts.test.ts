import { describe, expect, it } from "vitest";
import {
  APP_IPC_CONTRACTS,
  IPC_CHANNELS,
  IpcValidationError,
  MEDIA_IPC_CONTRACTS,
  MEDIA_IPC_METHODS,
  MUSIC_IPC_CONTRACTS,
  MUSIC_IPC_METHODS,
  ONLINE_COMICS_IPC_CONTRACTS,
  ONLINE_COMICS_IPC_METHODS,
  ONLINE_NOVELS_IPC_CONTRACTS,
  ONLINE_NOVELS_IPC_METHODS,
  VIDEO_CALL_METHODS,
  VIDEO_IPC_CONTRACTS,
  musicCommandArgsSchema,
  parseIpcArgs,
  validateContractMethod,
  videoOverlayArgsSchema,
} from "../../src/shared/ipc";

describe("IPC contract registries", () => {
  it("defines schemas for every declared preload method across all domains", () => {
    expect(Object.keys(MEDIA_IPC_CONTRACTS).sort()).toEqual(
      [...MEDIA_IPC_METHODS].sort(),
    );
    expect(Object.keys(VIDEO_IPC_CONTRACTS).sort()).toEqual(
      [...VIDEO_CALL_METHODS].sort(),
    );
    expect(Object.keys(MUSIC_IPC_CONTRACTS).sort()).toEqual(
      [...MUSIC_IPC_METHODS].sort(),
    );
    expect(Object.keys(ONLINE_COMICS_IPC_CONTRACTS).sort()).toEqual(
      [...ONLINE_COMICS_IPC_METHODS].sort(),
    );
    expect(Object.keys(ONLINE_NOVELS_IPC_CONTRACTS).sort()).toEqual(
      [...ONLINE_NOVELS_IPC_METHODS].sort(),
    );
  });

  it("rejects unknown methods and non-array arguments with IpcValidationError", () => {
    expect(() =>
      validateContractMethod(
        MEDIA_IPC_CONTRACTS,
        IPC_CHANNELS.mediaCall,
        "nonExistentMethod",
        [],
      ),
    ).toThrow(IpcValidationError);

    expect(() =>
      validateContractMethod(
        MEDIA_IPC_CONTRACTS,
        IPC_CHANNELS.mediaCall,
        "libraries",
        "not-an-array",
      ),
    ).toThrow(IpcValidationError);
  });
});

describe("media IPC contracts", () => {
  it("accepts valid payloads and optional trailing arguments", () => {
    expect(
      validateContractMethod(
        MEDIA_IPC_CONTRACTS,
        IPC_CHANNELS.mediaCall,
        "createLibrary",
        [{ name: "Movies", type: "video", roots: ["D:/Movies"] }],
      ).args,
    ).toEqual([{ name: "Movies", type: "video", roots: ["D:/Movies"] }]);

    expect(
      validateContractMethod(
        MEDIA_IPC_CONTRACTS,
        IPC_CHANNELS.mediaCall,
        "query",
        [{ type: "comic", search: "test", limit: 50, offset: 0 }],
      ).args[0],
    ).toMatchObject({ type: "comic", search: "test", limit: 50 });

    expect(
      validateContractMethod(
        MEDIA_IPC_CONTRACTS,
        IPC_CHANNELS.mediaCall,
        "folders",
        [],
      ).args,
    ).toEqual([]);

    expect(
      validateContractMethod(
        MEDIA_IPC_CONTRACTS,
        IPC_CHANNELS.mediaCall,
        "readText",
        ["abc", "utf-8"],
      ).args,
    ).toEqual(["abc", "utf-8"]);
  });

  it("rejects malformed library creation, bad query fields, and invalid recent IDs", () => {
    expect(() =>
      validateContractMethod(
        MEDIA_IPC_CONTRACTS,
        IPC_CHANNELS.mediaCall,
        "createLibrary",
        [{ name: "   ", type: "video", roots: ["D:/Movies"] }],
      ),
    ).toThrow(IpcValidationError);

    expect(() =>
      validateContractMethod(
        MEDIA_IPC_CONTRACTS,
        IPC_CHANNELS.mediaCall,
        "createLibrary",
        [{ name: "Movies", type: "invalid", roots: ["D:/Movies"] }],
      ),
    ).toThrow(IpcValidationError);

    expect(() =>
      validateContractMethod(
        MEDIA_IPC_CONTRACTS,
        IPC_CHANNELS.mediaCall,
        "query",
        [{ search: 123 }],
      ),
    ).toThrow(IpcValidationError);

    expect(() =>
      validateContractMethod(
        MEDIA_IPC_CONTRACTS,
        IPC_CHANNELS.mediaCall,
        "removeRecent",
        [""],
      ),
    ).toThrow(IpcValidationError);

    expect(() =>
      validateContractMethod(
        MEDIA_IPC_CONTRACTS,
        IPC_CHANNELS.mediaCall,
        "favorite",
        ["media-1", "yes"],
      ),
    ).toThrow(IpcValidationError);
  });
});

describe("video IPC contracts", () => {
  const validMediaId = "0123456789abcdef0123456789abcdef";

  it("accepts valid open, command, bounds, and overlay payloads", () => {
    expect(
      validateContractMethod(VIDEO_IPC_CONTRACTS, IPC_CHANNELS.videoCall, "open", [
        {
          mediaId: validMediaId,
          sessionId: "session_1",
          autoPlay: true,
          presentation: "embedded",
        },
      ]).args[0],
    ).toMatchObject({ mediaId: validMediaId, autoPlay: true });

    expect(
      validateContractMethod(
        VIDEO_IPC_CONTRACTS,
        IPC_CHANNELS.videoCall,
        "command",
        ["session_1", { type: "seek", value: 42.5, relative: true }],
      ).args[1],
    ).toEqual({ type: "seek", value: 42.5, relative: true });

    expect(
      parseIpcArgs(
        videoOverlayArgsSchema,
        [
          {
            visible: true,
            regions: [{ x: 10, y: 20, width: 300, height: 60 }],
          },
        ],
        IPC_CHANNELS.videoOverlay,
      )[0].visible,
    ).toBe(true);
  });

  it("rejects invalid mediaId, NaN coordinates, invalid command variants, and >8 overlay regions", () => {
    expect(() =>
      validateContractMethod(VIDEO_IPC_CONTRACTS, IPC_CHANNELS.videoCall, "open", [
        { mediaId: "not-hex", sessionId: "session_1", autoPlay: true },
      ]),
    ).toThrow(IpcValidationError);

    expect(() =>
      validateContractMethod(
        VIDEO_IPC_CONTRACTS,
        IPC_CHANNELS.videoCall,
        "bounds",
        ["session_1", { x: Number.NaN, y: 0, width: 100, height: 100, visible: true }],
      ),
    ).toThrow(IpcValidationError);

    expect(() =>
      validateContractMethod(
        VIDEO_IPC_CONTRACTS,
        IPC_CHANNELS.videoCall,
        "command",
        ["session_1", { type: "track", kind: "video", id: 1 }],
      ),
    ).toThrow(IpcValidationError);

    const tooManyRegions = Array.from({ length: 9 }, (_, i) => ({
      x: i,
      y: i,
      width: 10,
      height: 10,
    }));
    expect(() =>
      parseIpcArgs(
        videoOverlayArgsSchema,
        [{ visible: true, regions: tooManyRegions }],
        IPC_CHANNELS.videoOverlay,
      ),
    ).toThrow(IpcValidationError);
  });
});

describe("music, onlineComics, onlineNovels, and app IPC contracts", () => {
  it("validates music contracts and command events", () => {
    expect(
      validateContractMethod(
        MUSIC_IPC_CONTRACTS,
        IPC_CHANNELS.musicCall,
        "savePlaylist",
        [{ name: "Favorites", songIds: ["a", "b"] }],
      ).args[0],
    ).toMatchObject({ name: "Favorites", songIds: ["a", "b"] });

    expect(() =>
      validateContractMethod(
        MUSIC_IPC_CONTRACTS,
        IPC_CHANNELS.musicCall,
        "savePlaylist",
        [{ name: "   ", songIds: [] }],
      ),
    ).toThrow(IpcValidationError);

    expect(
      parseIpcArgs(musicCommandArgsSchema, ["seek", 12.5], IPC_CHANNELS.musicCommand),
    ).toEqual(["seek", 12.5]);

    expect(() =>
      parseIpcArgs(musicCommandArgsSchema, ["unknown-cmd"], IPC_CHANNELS.musicCommand),
    ).toThrow(IpcValidationError);
  });

  it("validates onlineComics and onlineNovels contracts while preserving extra ref fields", () => {
    const comicDetailsLike = {
      sourceId: "src1",
      comicId: "c1",
      title: "Extra Title Field",
    };
    const parsedComic = validateContractMethod(
      ONLINE_COMICS_IPC_CONTRACTS,
      IPC_CHANNELS.onlineComicsCall,
      "enqueue",
      [comicDetailsLike, ["ch1", null]],
    );
    expect(parsedComic.args[0]).toEqual(comicDetailsLike);

    expect(() =>
      validateContractMethod(
        ONLINE_COMICS_IPC_CONTRACTS,
        IPC_CHANNELS.onlineComicsCall,
        "hubSet",
        ["readLater", { kind: "unknown", mediaId: "x" }, true],
      ),
    ).toThrow(IpcValidationError);

    const novelDetailsLike = {
      sourceId: "wenku8",
      novelId: "100",
      title: "Novel Title",
    };
    expect(
      validateContractMethod(
        ONLINE_NOVELS_IPC_CONTRACTS,
        IPC_CHANNELS.onlineNovelsCall,
        "enqueue",
        [novelDetailsLike, ["ch-1"]],
      ).args[0],
    ).toEqual(novelDetailsLike);

    expect(() =>
      validateContractMethod(
        ONLINE_NOVELS_IPC_CONTRACTS,
        IPC_CHANNELS.onlineNovelsCall,
        "downloadAction",
        ["task-1", "destroy"],
      ),
    ).toThrow(IpcValidationError);
  });

  it("validates app update and window control channels", () => {
    expect(
      parseIpcArgs(
        APP_IPC_CONTRACTS[IPC_CHANNELS.appUpdatePackageDelete],
        ["pending/Kaleid-0.5.2-x64-Setup.exe"],
        IPC_CHANNELS.appUpdatePackageDelete,
      ),
    ).toEqual(["pending/Kaleid-0.5.2-x64-Setup.exe"]);

    expect(() =>
      parseIpcArgs(
        APP_IPC_CONTRACTS[IPC_CHANNELS.appUpdatePackageDelete],
        ["../evil.exe"],
        IPC_CHANNELS.appUpdatePackageDelete,
      ),
    ).toThrow(IpcValidationError);

    expect(
      parseIpcArgs(
        APP_IPC_CONTRACTS[IPC_CHANNELS.appWindowDrag],
        [{ phase: "update", x: 320, y: 120 }],
        IPC_CHANNELS.appWindowDrag,
      ),
    ).toEqual([{ phase: "update", x: 320, y: 120 }]);

    expect(() =>
      parseIpcArgs(
        APP_IPC_CONTRACTS[IPC_CHANNELS.appWindowDrag],
        [{ phase: "update", x: Number.POSITIVE_INFINITY, y: 120 }],
        IPC_CHANNELS.appWindowDrag,
      ),
    ).toThrow(IpcValidationError);

    expect(() =>
      parseIpcArgs(
        APP_IPC_CONTRACTS[IPC_CHANNELS.appWindowCommand],
        ["destroy-window"],
        IPC_CHANNELS.appWindowCommand,
      ),
    ).toThrow(IpcValidationError);
  });
});
