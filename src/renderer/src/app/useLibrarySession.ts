import { useEffect, useMemo, useState, type MutableRefObject } from "react";
import type { MediaQuery, MediaType } from "../../../shared/types";
import { typeInfo } from "../components";
import {
  flushMemory,
  readLastNormalScope,
  readLastScope,
} from "../layouts/memory";
import { useMediaSource } from "../layouts/source";
import { musicItems, musicPage, specialPage } from "../music/catalog";
import useMusicWallFilter from "../music/useMusicWallFilter";
import { report, useApp, usePlayback } from "../store";
import { stopVideo } from "../videoSession";
import type {
  NavigationBridge,
  NavigationController,
} from "./useNavigationController";

export interface LibrarySessionBridge
  extends Pick<
    NavigationBridge,
    "setViewer" | "setFocusedEntry" | "cardVideoRef"
  > {
  setCardVideo: React.Dispatch<
    React.SetStateAction<import("./types").CardVideoSession | null>
  >;
}

export function useLibrarySession(
  nav: NavigationController,
  bridgeRef: MutableRefObject<LibrarySessionBridge>,
) {
  const { libraries, scans, settings, revision } = useApp();
  const [booted, setBooted] = useState(false);
  const [bootError, setBootError] = useState("");
  const [folders, setFolders] = useState<{ path: string; count: number }[]>([]);

  const { scope, memory, memoryRef, key, currentType, searchTerm, overlay } =
    nav;

  const query = useMemo<MediaQuery>(
    () => ({
      libraryId:
        scope.view === "library" || scope.view === "folders"
          ? scope.libraryId
          : undefined,
      type:
        scope.view === "favorites" || scope.view === "recent"
          ? scope.localOnly
            ? currentType
            : undefined
          : currentType,
      favorite: scope.view === "favorites",
      recent: scope.view === "recent",
      folder: searchTerm
        ? undefined
        : scope.view === "library" || scope.view === "folders"
          ? scope.folder
          : undefined,
      search: searchTerm || undefined,
      sort: scope.view === "recent" ? "recent" : memory.sort,
      browse: scope.view === "library" && !searchTerm,
    }),
    [key, currentType, memory.sort, searchTerm],
  );

  const remoteMusic = scope.view === "music";
  const fetchMusic = useMemo(
    () =>
      remoteMusic
        ? (q: MediaQuery) => musicPage(scope, q)
        : scope.view === "favorites" || scope.view === "recent"
          ? (q: MediaQuery) =>
              scope.localOnly
                ? window.media.query(q)
                : specialPage(scope.view as "favorites" | "recent", q)
          : scope.view === "libraries" ||
              scope.view === "comic" ||
              scope.view === "novel"
            ? async () => ({ items: [], total: 0 })
            : undefined,
    [key],
  );

  const media = useMediaSource(query, revision, memoryRef.current, fetchMusic);
  const loadedItems = media.source.cachedItems();
  const wallView =
    scope.view !== "comic" &&
    scope.view !== "novel" &&
    memory.layout === "bravais";
  const musicWall = currentType === "music" && wallView;
  const wallFilter = useMusicWallFilter(
    media.source,
    `${key}:${searchTerm}`,
    wallView,
    () => memoryRef.current,
    (patch) => nav.remember(patch),
  );

  useEffect(() => {
    const notice = (event: Event) =>
      useApp.getState().notify(String((event as CustomEvent).detail));
    window.addEventListener("music:notice", notice);
    return () => window.removeEventListener("music:notice", notice);
  }, []);

  useEffect(() => {
    let live = true;
    void Promise.all([
      useApp.getState().refresh(),
      window.media.settings().then((loaded) => useApp.setState({ settings: loaded })),
    ])
      .then(async () => {
        if (!live) return;
        await window.music.upgrade();
        const libs = useApp.getState().libraries;
        const last = readLastScope();
        if (
          last?.view === "library" &&
          libs.some((lib) => lib.id === last.libraryId)
        )
          nav.navigate(last, false);
        else if (
          last?.view === "music" ||
          last?.view === "novel" ||
          last?.view === "libraries" ||
          last?.view === "favorites"
        )
          nav.navigate(last, false);
        else
          await nav.activateType(
            (last?.type as MediaType | undefined) ??
              (readLastNormalScope()?.type as MediaType | undefined) ??
              libs[0]?.type ??
              "image",
          );
        if (!live) return;
        setBooted(true);
        void window.media
          .musicSession()
          .then(async (localSession) => {
            const saved = await window.music.session();
            const session = saved?.session ?? localSession;
            if (!session?.trackId) return;
            const ids = [
              ...new Set([session.trackId, ...session.queueIds.slice(0, 199)]),
            ];
            const tracks = await musicItems(ids);
            usePlayback.getState().restore(session, tracks);
          })
          .catch(report);
      })
      .catch((error) => {
        if (live) {
          setBootError(String(error));
          setBooted(true);
        }
      });
    const off = window.media.onScan((status) => {
      useApp.setState((state) => ({
        scans: { ...state.scans, [status.libraryId]: status },
      }));
      if (status.status !== "scanning") {
        if (status.reason !== "background")
          void useApp.getState().refresh().catch(report);
        if (
          status.status === "error" ||
          (status.reason === "background" && status.message)
        )
          useApp.getState().notify(status.message ?? "扫描失败", "error");
      }
    });
    const flush = () => flushMemory();
    window.addEventListener("beforeunload", flush);
    return () => {
      live = false;
      off();
      window.removeEventListener("beforeunload", flush);
      flushMemory();
    };
  }, []);

  useEffect(
    () =>
      window.media.onIndexChange((change) => {
        void Promise.all([window.media.libraries(), window.media.statistics()])
          .then(([nextLibraries, counts]) =>
            useApp.setState({ libraries: nextLibraries, counts }),
          )
          .catch(report);
        bridgeRef.current.setViewer((current) => {
          if (!current) return current;
          if (change.removedIds.includes(current.item.id)) {
            current.source?.dispose();
            return null;
          }
          current.source?.applyChange(change, {
            focusId: current.item.id,
            focusIndex: current.index,
          });
          const updated = change.updated.find(
            (item) => item.id === current.item.id,
          );
          return updated ? { ...current, item: updated } : current;
        });
        bridgeRef.current.setFocusedEntry((current) => {
          if (!current) return current;
          if (change.removedIds.includes(current.item.id)) return null;
          const updated = change.updated.find(
            (item) => item.id === current.item.id,
          );
          return updated ? { ...current, item: updated } : current;
        });
        bridgeRef.current.setCardVideo((current) => {
          if (!current) return current;
          if (change.removedIds.includes(current.item.id)) {
            void stopVideo(current.id).catch(report);
            bridgeRef.current.cardVideoRef.current = null;
            return null;
          }
          const updated = change.updated.find(
            (item) => item.id === current.item.id,
          );
          return updated ? { ...current, item: updated } : current;
        });
        const state = usePlayback.getState();
        if (state.track && change.removedIds.includes(state.track.id))
          usePlayback.setState({
            track: null,
            playing: false,
            expanded: false,
          });
        else if (state.track) {
          const updated = change.updated.find(
            (item) => item.id === state.track!.id,
          );
          if (updated) usePlayback.setState({ track: updated });
        }
      }),
    [],
  );

  useEffect(() => {
    document.documentElement.dataset.motion = settings.reducedMotion
      ? "reduced"
      : "full";
  }, [settings.reducedMotion]);

  useEffect(() => {
    if (overlay === "search")
      requestAnimationFrame(() => nav.searchInput.current?.focus());
    if (overlay === "folders")
      void window.media.folders(scope.libraryId).then(setFolders).catch(report);
  }, [overlay, scope.libraryId]);

  useEffect(() => {
    if (booted && scope.view === "library" && !nav.activeLibrary)
      nav.navigate(
        {
          view: "libraries",
          type: (scope.type as MediaType | undefined) ?? "image",
        },
        false,
      );
  }, [booted, nav.activeLibrary, scope.view]);

  useEffect(() => {
    if (
      !booted ||
      scope.view !== "library" ||
      !scope.folder ||
      !media.ready ||
      media.error ||
      media.total !== 0 ||
      memory.layout === "bravais" ||
      searchTerm
    )
      return;
    if (scans[scope.libraryId ?? ""]?.status === "scanning") return;
    nav.goParent();
  }, [
    booted,
    scope.view,
    scope.folder,
    scope.libraryId,
    media.ready,
    media.error,
    media.total,
    memory.layout,
    searchTerm,
    scans,
  ]);

  const activeScans = Object.values(scans).filter(
    (scan) => scan.status === "scanning" && scan.reason !== "background",
  );

  const title =
    scope.view === "library"
      ? (nav.activeLibrary?.name ?? "媒体库")
      : scope.view === "libraries"
        ? currentType === "comic"
          ? "本地漫画"
          : currentType === "novel"
            ? "本地小说"
            : currentType
              ? typeInfo(currentType).name
              : "媒体库"
        : scope.view === "favorites"
          ? "收藏"
          : scope.view === "recent"
            ? "最近"
            : scope.view === "folders"
              ? (scope.folder?.split(/[\\/]/).at(-1) ?? "文件夹")
              : currentType
                ? typeInfo(currentType).name
                : "全部";

  return {
    booted,
    bootError,
    query,
    remoteMusic,
    media,
    loadedItems,
    wallView,
    musicWall,
    wallFilter,
    folders,
    activeScans,
    title,
    libraries,
  };
}

export type LibrarySession = ReturnType<typeof useLibrarySession>;
