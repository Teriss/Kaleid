import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type { MediaItem, MediaQuery } from "../../../shared/types";
import { singleCollectionMedia } from "../layouts/collectionActivation";
import { scopeKey, type BrowseScope } from "../layouts/memory";
import { PagedMediaSource } from "../layouts/source";
import {
  collectionLocation,
  favoriteRemote,
  isRemote,
  musicPage,
  stableQueue,
} from "../music/catalog";
import { act, report, useApp, usePlayback } from "../store";
import {
  hideVideo,
  startVideo,
  stopVideo,
  useVideoSession,
} from "../videoSession";
import {
  isProtectedRoot,
  pathContains,
  type CardVideoSession,
  type ContextMenuState,
  type ContextMenuTriggerEvent,
  type FocusedEntry,
  type TrashPreviewEntry,
  type VideoPlaybackSession,
  type ViewerSession,
} from "./types";
import type { LibrarySession } from "./useLibrarySession";
import type { NavigationController } from "./useNavigationController";

export function useMediaActions(
  nav: NavigationController,
  session: LibrarySession,
) {
  const { libraries } = useApp();
  const [viewer, setViewer] = useState<ViewerSession | null>(null);
  const [videoPlayback, setVideoPlayback] =
    useState<VideoPlaybackSession | null>(null);
  const [videoPiPReason, setVideoPiPReason] = useState<
    "manual" | "automatic"
  >();
  const [cardVideo, setCardVideo] = useState<CardVideoSession | null>(null);
  const cardVideoRef = useRef(cardVideo);
  cardVideoRef.current = cardVideo;
  const cardRequest = useRef(0);
  const inlineMusicAnchor = useRef<
    { anchorId: string; mediaId: string } | undefined
  >(undefined);
  const [comicOrganizer, setComicOrganizer] = useState<
    MediaItem | null | undefined
  >(undefined);
  const [focusedEntry, setFocusedEntry] = useState<FocusedEntry | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [renameItem, setRenameItem] = useState<MediaItem | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashPreview, setTrashPreview] = useState<TrashPreviewEntry[]>([]);
  const [trashTargetIds, setTrashTargetIds] = useState<string[]>([]);
  const [trashTargetPaths, setTrashTargetPaths] = useState<string[]>([]);

  const inlineVideo = viewer?.item.type === "video" ? viewer.item : undefined;
  const activeVideo =
    cardVideo && !cardVideo.expanded
      ? undefined
      : (inlineVideo ?? videoPlayback?.item);

  useEffect(() => {
    if (inlineVideo)
      setVideoPlayback({ item: inlineVideo, sort: nav.memory.sort });
  }, [inlineVideo]);

  useEffect(() => {
    setFocusedEntry(null);
  }, [session.query]);

  useEffect(() => {
    setFocusedEntry((current) => {
      if (!current) return current;
      const index = session.media.source.indexOfId(current.item.id);
      return index < 0 || index === current.index
        ? current
        : { ...current, index };
    });
  }, [session.media.refreshSerial]);

  useEffect(() => {
    const source = viewer?.source;
    if (!source) return;
    let serial = source.getSnapshot().refreshSerial;
    return source.subscribe(() => {
      const snapshot = source.getSnapshot();
      if (serial === snapshot.refreshSerial) return;
      serial = snapshot.refreshSerial;
      setViewer((current) =>
        current?.source === source
          ? { ...current, index: snapshot.anchorIndex }
          : current,
      );
    });
  }, [viewer?.source]);

  function stopCardPlayback(keepControls = false) {
    ++cardRequest.current;
    const current = cardVideoRef.current;
    if (!current) return;
    void hideVideo(current.id);
    if (keepControls) {
      // Keep the captured control window alive until the drag is released.
      void window.video
        .command(current.id, { type: "pause", value: true })
        .catch(() => {});
      return;
    }
    void stopVideo(current.id).catch(report);
    cardVideoRef.current = null;
    setCardVideo(null);
    setVideoPlayback(null);
  }

  useEffect(() => {
    const current = cardVideoRef.current;
    if (
      current &&
      !current.expanded &&
      current.origin !== `${nav.key}:${nav.memory.layout}`
    )
      stopCardPlayback();
  }, [nav.key, nav.memory.layout]);

  function expandCardPlayback() {
    const current = cardVideoRef.current;
    if (!current || useVideoSession.getState().id !== current.id) return;
    void hideVideo(current.id);
    cardVideoRef.current = { ...current, expanded: true };
    setCardVideo(cardVideoRef.current);
    setViewer({ item: current.item, index: 0 });
  }

  function returnToCard() {
    const current = cardVideoRef.current;
    if (
      !current ||
      current.origin !== `${scopeKey(nav.scope)}:${nav.memory.layout}` ||
      current.item.id !== activeVideo?.id ||
      useVideoSession.getState().id !== current.id
    )
      return false;
    void hideVideo(current.id);
    cardVideoRef.current = { ...current, expanded: false };
    setCardVideo(cardVideoRef.current);
    setViewer(null);
    setVideoPlayback(null);
    setVideoPiPReason(undefined);
    void window.video
      .command(current.id, { type: "pause", value: false })
      .catch(report);
    return true;
  }

  async function openMedia(
    item: MediaItem,
    index: number,
    origin: {
      scope: BrowseScope;
      query: MediaQuery;
      items: MediaItem[];
      queueIds?: string[];
    },
    live: () => boolean,
  ) {
    if (cardVideoRef.current && !cardVideoRef.current.expanded)
      stopCardPlayback();
    if (item.type === "music") {
      nav.musicDestination.current = { open: true, id: item.id };
      if (viewer?.item.type === "video") setViewer(null);
      const playback = usePlayback.getState();
      const sameTrack = playback.track?.id === item.id;
      if (!sameTrack) playback.play(item, origin.items);
      usePlayback.setState({ expanded: true, queueVisible: false });
      if (!sameTrack || playback.queueIds.length <= 1) {
        void (
          origin.queueIds
            ? Promise.resolve(origin.queueIds)
            : origin.scope.view === "music"
              ? stableQueue(origin.scope, origin.query.search ?? "")
              : window.media.musicQueueIds(origin.query)
        )
          .then((ids) => {
            if (usePlayback.getState().track?.id === item.id)
              usePlayback.getState().setQueueIds(ids);
          })
          .catch(report);
      }
      return;
    }
    nav.setOverlay(null);
    if (item.type === "image") {
      const source = new PagedMediaSource({
        ...origin.query,
        browse: false,
        type: "image",
        folder: item.folder,
      });
      await source.initialize(item.id);
      if (!live()) {
        source.dispose();
        return;
      }
      setViewer({
        item,
        index: source.getSnapshot().anchorIndex,
        source,
        historyRestore: true,
      });
    } else setViewer({ item, index });
  }

  async function open(
    item: MediaItem,
    index: number,
    onlySingle = false,
  ): Promise<boolean | undefined> {
    const request = ++nav.mediaOpenSerial.current;
    const navigation = nav.navigationSerial.current;
    const typeNavigation = nav.typeNavigationSerial.current;
    const live = () =>
      request === nav.mediaOpenSerial.current &&
      navigation === nav.navigationSerial.current &&
      typeNavigation === nav.typeNavigationSerial.current;
    nav.presentationSnapshot.current = null;
    if (item.missing) {
      useApp.getState().notify("文件不可用，请检查来源文件夹", "error");
      return true;
    }
    nav.remember({ focusId: item.id, focusIndex: index });
    if (item.kind) {
      const destination: BrowseScope =
        item.kind === "collection"
          ? collectionLocation(item)
          : {
              view: "library",
              libraryId: nav.scope.libraryId ?? item.libraryIds[0],
              type: item.type,
              folder: item.path,
            };
      try {
        const single = await singleCollectionMedia(item, (entry) =>
          entry.kind === "folder"
            ? window.media.query({
                libraryId: destination.libraryId,
                type: entry.type,
                folder: entry.path,
                browse: true,
                sort: nav.memory.sort,
                limit: 2,
              })
            : musicPage(destination, { type: "music", offset: 0, limit: 100 }),
        );
        if (!live()) return;
        if (single)
          await openMedia(
            single,
            0,
            {
              scope: destination,
              query: {
                libraryId: destination.libraryId,
                type: single.type,
                folder: single.folder,
                sort: nav.memory.sort,
              },
              items: [single],
              queueIds: [single.id],
            },
            live,
          );
        else if (onlySingle) return false;
        else nav.navigate(destination, true, false, "push");
      } catch (error) {
        if (live()) report(error);
      }
      if (onlySingle && !live()) return;
      return true;
    }
    await openMedia(
      item,
      index,
      {
        scope: nav.scope,
        query: session.query,
        items: session.media.source.cachedItems(),
      },
      live,
    );
    return true;
  }

  async function openFolderChoice(folder: string) {
    const request = ++nav.mediaOpenSerial.current;
    const navigation = nav.navigationSerial.current;
    const typeNavigation = nav.typeNavigationSerial.current;
    const live = () =>
      request === nav.mediaOpenSerial.current &&
      navigation === nav.navigationSerial.current &&
      typeNavigation === nav.typeNavigationSerial.current;
    try {
      const result = await window.media.query({
        libraryId: nav.scope.libraryId,
        folder,
        sort: nav.memory.sort,
        limit: 2,
      });
      if (!live()) return;
      if (
        result.total === 1 &&
        result.items.length === 1 &&
        !result.items[0].kind
      ) {
        const item = result.items[0];
        nav.presentationSnapshot.current = null;
        nav.setOverlay(null);
        await openMedia(
          item,
          0,
          {
            scope: nav.scope,
            query: {
              libraryId: nav.scope.libraryId,
              type: item.type,
              folder: item.folder,
              sort: nav.memory.sort,
            },
            items: [item],
            queueIds: [item.id],
          },
          live,
        );
      } else
        nav.navigate(
          { view: "folders", libraryId: nav.scope.libraryId, folder },
          true,
          false,
          "push",
        );
    } catch (error) {
      if (live()) report(error);
    }
  }

  async function resolveSingleForLayout(entry: MediaItem) {
    if (entry.kind !== "folder") return;
    const navigation = nav.navigationSerial.current,
      typeNavigation = nav.typeNavigationSerial.current;
    const single = await singleCollectionMedia(entry, (child) =>
      child.kind === "folder"
        ? window.media.query({
            libraryId: nav.scope.libraryId ?? child.libraryIds[0],
            type: child.type,
            folder: child.path,
            browse: true,
            sort: nav.memory.sort,
            limit: 2,
          })
        : musicPage(collectionLocation(child), {
            type: "music",
            offset: 0,
            limit: 2,
          }),
    );
    return navigation === nav.navigationSerial.current &&
      typeNavigation === nav.typeNavigationSerial.current
      ? single
      : undefined;
  }

  async function playInline(item: MediaItem, index: number, anchor: MediaItem) {
    if (item.missing) {
      useApp.getState().notify("文件不可用，请检查来源文件夹", "error");
      return;
    }
    nav.remember({ focusId: anchor.id, focusIndex: index });
    if (item.type === "music") {
      const state = usePlayback.getState();
      inlineMusicAnchor.current = { anchorId: anchor.id, mediaId: item.id };
      if (state.track?.id === item.id) state.toggle();
      else {
        state.play(
          item,
          session.media.source.cachedItems().filter((entry) => !entry.kind),
        );
        const queue = anchor.kind
          ? Promise.resolve([item.id])
          : nav.scope.view === "music"
            ? stableQueue(nav.scope, session.query.search ?? "")
            : window.media.musicQueueIds(session.query);
        void queue
          .then((ids) => {
            if (usePlayback.getState().track?.id === item.id)
              usePlayback.getState().setQueueIds(ids);
          })
          .catch(report);
      }
      return;
    }
    const previous = cardVideoRef.current;
    if (
      previous?.item.id === item.id &&
      useVideoSession.getState().id === previous.id &&
      useVideoSession.getState().state?.status !== "error"
    ) {
      const state = useVideoSession.getState().state;
      await window.video
        .command(previous.id, { type: "pause", value: !state?.paused })
        .catch(report);
      return;
    }
    if (previous) stopCardPlayback();
    setViewer(null);
    setVideoPlayback(null);
    const request = ++cardRequest.current,
      id = crypto.randomUUID();
    const started = startVideo(item, true, false, id, "card");
    const value: CardVideoSession = {
      id,
      item,
      anchorId: anchor.id,
      expanded: false,
      origin: `${scopeKey(nav.scope)}:${nav.memory.layout}`,
    };
    cardVideoRef.current = value;
    setCardVideo(value);
    try {
      await started;
    } catch (error) {
      if (request === cardRequest.current) {
        stopCardPlayback();
        report(error);
      }
    }
  }

  const closeViewerDirect = useCallback(() => {
    setViewer((current) => {
      current?.source?.dispose();
      return null;
    });
    useApp.getState().touch();
  }, []);

  const closeViewer = () => nav.closeSurface(closeViewerDirect);

  async function stepViewer(direction: number) {
    if (!viewer?.source) return;
    const nextIndex = viewer.index + direction;
    const item = await viewer.source.at(nextIndex);
    if (item) {
      setViewer({ ...viewer, item, index: nextIndex, historyRestore: false });
      nav.remember({ focusId: item.id });
    }
  }

  function favorite(item: MediaItem) {
    if (item.kind === "folder") return;
    void act(async () => {
      if (isRemote(item)) await favoriteRemote(item, !item.favorite);
      else await window.media.favorite(item.id, !item.favorite);
      session.media.source.patch(item.id, { favorite: !item.favorite });
      usePlayback.setState((current) => ({
        track:
          current.track?.id === item.id
            ? { ...current.track, favorite: !item.favorite }
            : current.track,
        queue: current.queue.map((song) =>
          song.id === item.id ? { ...song, favorite: !item.favorite } : song,
        ),
      }));
      if (nav.scope.view === "favorites") useApp.getState().touch();
    });
  }

  const focusKey = JSON.stringify(session.query);
  const focused = focusedEntry?.queryKey === focusKey ? focusedEntry : null;
  const focusedCount = focused ? 1 : 0;

  function clearFocus() {
    setFocusedEntry(null);
    setContextMenu(null);
  }

  function focusItem(item: MediaItem, index: number) {
    nav.remember({ focusId: item.id, focusIndex: index });
    setFocusedEntry((current) =>
      current?.item === item &&
      current.index === index &&
      current.queryKey === focusKey
        ? current
        : { item, index, queryKey: focusKey },
    );
  }

  function openContext(
    item: MediaItem,
    index: number,
    event: ContextMenuTriggerEvent,
  ) {
    event.preventDefault();
    event.stopPropagation();
    focusItem(item, index);
    setContextMenu({
      item,
      index,
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - 236)),
      y: Math.max(42, Math.min(event.clientY, window.innerHeight - 390)),
    });
  }

  async function openTrashConfirmation() {
    if (focused && isRemote(focused.item)) return;
    if (!focused) return;
    const item = focused.item;
    setTrashTargetIds([item.id]);
    setTrashTargetPaths([item.path]);
    setTrashPreview([
      {
        title: item.title,
        isDirectory: item.kind === "folder" || item.ext === "folder",
      },
    ]);
    setTrashOpen(true);
    setContextMenu(null);
  }

  async function copyFocused(pathsOnly = false) {
    if (focused && isRemote(focused.item)) return;
    if (!focused) return;
    if (pathsOnly) await window.media.copyPaths([focused.item.id]);
    else await window.media.copyFiles([focused.item.id]);
    setContextMenu(null);
    useApp.getState().notify(pathsOnly ? "已复制路径" : "已复制文件");
  }

  async function releasePlaybackUnder(paths: string[]) {
    const state = usePlayback.getState();
    const track = state.track;
    if (!track || !paths.some((target) => pathContains(target, track.path)))
      return;
    usePlayback.setState({
      track: null,
      queue: [],
      playing: false,
      position: 0,
      duration: 0,
      expanded: false,
    });
  }

  async function trashFocused() {
    await releasePlaybackUnder(trashTargetPaths);
    const result = await window.media.trashFiles(trashTargetIds);
    setTrashOpen(false);
    setContextMenu(null);
    clearFocus();
    await useApp.getState().refresh();
    if (result.errors.length)
      useApp
        .getState()
        .notify(
          `已移到回收站 ${result.removed.length} 项，清理失效记录 ${result.cleared.length} 项，${result.errors.length} 项失败：${result.errors[0]}`,
          "error",
        );
    else if (result.cleared.length)
      useApp
        .getState()
        .notify(
          `已移到回收站 ${result.removed.length} 项，清理失效记录 ${result.cleared.length} 项`,
        );
    else useApp.getState().notify(`已移到回收站：${result.removed.length} 项`);
  }

  async function submitRename(event: FormEvent) {
    event.preventDefault();
    if (!renameItem) return;
    try {
      await releasePlaybackUnder([renameItem.path]);
      if (renameItem.kind === "folder")
        await window.media.renameFolder(renameItem.id, renameValue);
      else await window.media.renameFile(renameItem.id, renameValue);
      setRenameItem(null);
      useApp.getState().touch();
      useApp.getState().notify("已重命名");
    } catch (error) {
      report(error);
    }
  }

  const blocked = Boolean(
    nav.overlay ||
      nav.createType ||
      nav.manage ||
      viewer ||
      nav.playerExpanded ||
      contextMenu ||
      trashOpen ||
      renameItem,
  );

  return {
    viewer,
    setViewer,
    videoPlayback,
    setVideoPlayback,
    videoPiPReason,
    setVideoPiPReason,
    cardVideo,
    setCardVideo,
    cardVideoRef,
    inlineMusicAnchor,
    inlineVideo,
    activeVideo,
    comicOrganizer,
    setComicOrganizer,
    focusedEntry,
    setFocusedEntry,
    focusKey,
    focused,
    focusedCount,
    clearFocus,
    focusItem,
    contextMenu,
    setContextMenu,
    openContext,
    renameItem,
    setRenameItem,
    renameValue,
    setRenameValue,
    submitRename,
    trashOpen,
    setTrashOpen,
    trashPreview,
    openTrashConfirmation,
    trashFocused,
    copyFocused,
    stopCardPlayback,
    expandCardPlayback,
    returnToCard,
    playInline,
    open,
    openFolderChoice,
    resolveSingleForLayout,
    closeViewerDirect,
    closeViewer,
    stepViewer,
    favorite,
    blocked,
    isProtectedRoot: (item: MediaItem) => isProtectedRoot(item, libraries),
  };
}

export type MediaActions = ReturnType<typeof useMediaActions>;
