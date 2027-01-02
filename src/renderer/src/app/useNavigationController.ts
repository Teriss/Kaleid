import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import {
  ParentNavigationStack,
  SuspendedSearchSessions,
  containsSingleSourceSearch,
  hasSingleSourceSearch,
  leavesAggregateReadingSearch,
  parentLibraryLocation,
  readingHubHomeLocation,
  type NavigationMode,
  type NavigationSnapshot,
  type NavigationSurface,
  type ReadingSearchView,
} from "../../../shared/navigation";
import type {
  BrowseMemory,
  Library,
  MediaItem,
  MediaLayout,
  MediaType,
} from "../../../shared/types";
import {
  availableScope,
  flushMemory,
  readLastNormalScope,
  readLastScope,
  readLastTypeScope,
  readMemory,
  saveLastNormalScope,
  saveLastScope,
  saveMemory,
  scopeKey,
  type BrowseScope,
} from "../layouts/memory";
import { normalizeLayout, supportedLayouts } from "../layouts/policy";
import { PagedMediaSource } from "../layouts/source";
import useBrowseTransition from "../layouts/useBrowseTransition";
import { cachedMusic, musicItems } from "../music/catalog";
import {
  report,
  setPlaybackBrowseOrigin,
  useApp,
  usePlayback,
} from "../store";
import { useNavigationStore } from "../stores";
import type {
  CardVideoSession,
  ContextMenuState,
  FocusedEntry,
  Overlay,
  VideoPlaybackSession,
  ViewerSession,
} from "./types";

export interface NavigationBridge {
  booted: boolean;
  viewer: ViewerSession | null;
  setViewer: Dispatch<SetStateAction<ViewerSession | null>>;
  inlineVideo?: MediaItem;
  activeVideo?: MediaItem;
  setVideoPlayback: Dispatch<SetStateAction<VideoPlaybackSession | null>>;
  setVideoPiPReason: Dispatch<
    SetStateAction<"manual" | "automatic" | undefined>
  >;
  cardVideoRef: MutableRefObject<CardVideoSession | null>;
  stopCardPlayback: (keepControls?: boolean) => void;
  closeViewer: () => void;
  setFocusedEntry: Dispatch<SetStateAction<FocusedEntry | null>>;
  contextMenu: ContextMenuState | null;
  setContextMenu: Dispatch<SetStateAction<ContextMenuState | null>>;
  trashOpen: boolean;
  setTrashOpen: Dispatch<SetStateAction<boolean>>;
  renameItem: MediaItem | null;
  setRenameItem: Dispatch<SetStateAction<MediaItem | null>>;
}

export function useNavigationController(
  bridgeRef: MutableRefObject<NavigationBridge>,
) {
  const { libraries, settings } = useApp();
  const [scope, setScope] = useState<BrowseScope>(
    () => readLastScope() ?? { view: "type", type: "image" },
  );
  const scopeRef = useRef(scope);
  const backRef = useRef<() => void>(() => {});
  const [memory, setMemory] = useState<BrowseMemory>(() => readMemory(scope));
  const memoryRef = useRef(memory);
  const browseTransition = useBrowseTransition(settings.reducedMotion);
  const [navigationRetry, setNavigationRetry] = useState<BrowseScope | null>(
    null,
  );
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [settingsSection, setSettingsSection] = useState("appearance");
  const parents = useRef(new ParentNavigationStack());
  const suspendedSearches = useRef(new SuspendedSearchSessions());
  const parentStackRollback = useRef<NavigationSnapshot[] | null>(null);
  const restoringNavigation = useRef(false);
  const surfaces = useRef<NavigationSurface[]>([]);
  const navigationSerial = useRef(0);
  const typeNavigationSerial = useRef(0);
  const mediaOpenSerial = useRef(0);
  const closeSurfaceRef = useRef<() => void>(() => {});
  const [createType, setCreateType] = useState<MediaType | null>(null);
  const [manage, setManage] = useState<Library | null>(null);
  const [search, setSearch] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const presentationSnapshot = useRef<NavigationSnapshot | null>(null);

  const playerExpanded = usePlayback((state) => state.expanded);
  const playingTrack = usePlayback((state) => state.track);
  const queueVisible = usePlayback((state) => state.queueVisible);
  const matchOpen = usePlayback((state) => state.matchOpen);

  // Queue/transport changes update the player, not the detail destination
  // that was explicitly opened by the user.
  const musicDestination = useRef<{ open: boolean; id?: string }>({
    open: false,
  });
  if (!playerExpanded) musicDestination.current.open = false;
  else if (!musicDestination.current.open)
    musicDestination.current = { open: true, id: playingTrack?.id };

  const activeLibrary = libraries.find((lib) => lib.id === scope.libraryId);
  const previousNormal = readLastNormalScope();
  const previousLibrary = libraries.find(
    (lib) => lib.id === previousNormal?.libraryId,
  );
  const previousType =
    (previousNormal?.type as MediaType | undefined) ?? previousLibrary?.type;
  const currentType = ["type", "libraries", "music", "comic", "novel"].includes(
    scope.view,
  )
    ? (scope.type as MediaType)
    : (activeLibrary?.type ??
      (scope.view === "favorites" || scope.view === "recent"
        ? ((scope.type as MediaType | undefined) ?? previousType)
        : undefined));

  const layoutMediaType =
    scope.view === "novel"
      ? "novel"
      : scope.view === "comic"
        ? "comic"
        : currentType;

  const layoutsForView = supportedLayouts(layoutMediaType).filter((layout) =>
    scope.view === "novel" || scope.view === "comic"
      ? ["grid", "archiveShelf", "carousel"].includes(layout)
      : ["recordCrate", "screeningRoom", "photoLightbox"].includes(layout)
        ? !["favorites", "recent"].includes(scope.view) ||
          Boolean(scope.localOnly)
        : layout !== "archiveShelf" ||
          Boolean(scope.type) ||
          scope.view === "library",
  );

  useLayoutEffect(() => {
    const readingHub = scope.view === "novel" || scope.view === "comic";
    const layout = readingHub
      ? layoutsForView.includes(memoryRef.current.layout)
        ? memoryRef.current.layout
        : "grid"
      : normalizeLayout(
          memoryRef.current.layout,
          !layoutsForView.includes(memoryRef.current.layout)
            ? "mixed"
            : (currentType ?? "mixed"),
        );
    if (layout !== memoryRef.current.layout) {
      memoryRef.current = { ...memoryRef.current, layout };
      setMemory(memoryRef.current);
    }
  }, [currentType, scope, memory.layout]);

  if (currentType === "music")
    setPlaybackBrowseOrigin({ ...scope, search: searchTerm });

  const key = scopeKey(scope);
  const canReturnToParent =
    scope.view !== "comic" &&
    scope.view !== "novel" &&
    (parents.current.canBack ||
      Boolean(parentLibraryLocation(scope, activeLibrary?.roots)));

  // Mirror navigation UI state into the shared Zustand navigation store.
  useEffect(() => {
    useNavigationStore.setState({
      scope,
      search: searchTerm,
      overlay,
      settingsSection,
      canBack: canReturnToParent,
    });
  }, [scope, searchTerm, overlay, settingsSection, canReturnToParent]);

  const remember = useCallback(
    (patch: Partial<BrowseMemory>) => {
      if (scopeKey(scopeRef.current) !== key) return;
      memoryRef.current = { ...memoryRef.current, ...patch };
      saveMemory(scope, patch);
    },
    [key],
  );

  const revealFocus = useCallback(
    (patch: Partial<BrowseMemory>) => {
      if (scopeKey(scopeRef.current) !== key) return;
      const nextPatch: Partial<BrowseMemory> = {
        ...patch,
        revealFocus: true,
        focusRequest: Math.max(
          Date.now(),
          (memoryRef.current.focusRequest ?? 0) + 1,
        ),
      };
      memoryRef.current = { ...memoryRef.current, ...nextPatch };
      saveMemory(scope, nextPatch);
      setMemory(memoryRef.current);
    },
    [key],
  );

  function snapshot(): NavigationSnapshot {
    window.dispatchEvent(new Event("wall:flush"));
    const viewer = bridgeRef.current.viewer;
    const active: NavigationSurface[] = [];
    if (viewer || presentationSnapshot.current?.viewer) active.push("viewer");
    if (playerExpanded) active.push("music");
    if (queueVisible) active.push("queue");
    if (matchOpen) active.push("match");
    if (overlay && overlay !== "layout") active.push("overlay");
    if (createType) active.push("create");
    if (manage) active.push("manage");
    surfaces.current = [
      ...surfaces.current.filter((s) => active.includes(s)),
      ...active.filter((s) => !surfaces.current.includes(s)),
    ];
    return {
      surfaceStack: [...surfaces.current],
      scope,
      memory: { ...memoryRef.current },
      search: searchTerm,
      overlay: overlay === "layout" ? null : overlay,
      settingsSection,
      viewer: presentationSnapshot.current
        ? presentationSnapshot.current.viewer
        : viewer
          ? { id: viewer.item.id, index: viewer.index }
          : undefined,
      musicDetailId: playerExpanded ? musicDestination.current.id : undefined,
      musicExpanded: playerExpanded,
      queueOpen: queueVisible,
      matchOpen,
      createType,
      manageId: manage?.id,
    };
  }
  const snapshotRef = useRef<() => NavigationSnapshot>(() => snapshot());
  snapshotRef.current = snapshot;

  function closeSurface(fallback: () => void) {
    fallback();
    const active = snapshotRef.current().surfaceStack ?? [];
    surfaces.current = surfaces.current.filter((surface) =>
      active.includes(surface),
    );
  }

  closeSurfaceRef.current = () => {
    if (usePlayback.getState().queueVisible) {
      usePlayback.setState({ queueVisible: false });
      return;
    }
    if (usePlayback.getState().matchOpen) {
      usePlayback.setState({ matchOpen: false });
      return;
    }
    closeSurface(() => {
      usePlayback.setState({ expanded: false });
    });
  };

  function closeOverlay() {
    ++mediaOpenSerial.current;
    if (overlay === "layout") {
      setOverlay(null);
      return;
    }
    closeSurface(() => setOverlay(null));
  }

  function navigate(
    next: BrowseScope,
    rememberScope = true,
    restoring = false,
    mode: NavigationMode = "root",
  ) {
    const bridge = bridgeRef.current;
    if (next.view === "recent")
      next = { view: "type", type: next.type ?? currentType ?? "image" };
    if (bridge.cardVideoRef.current && !bridge.cardVideoRef.current.expanded)
      bridge.stopCardPlayback();
    next = availableScope(next);
    if (bridge.inlineVideo) {
      if (!settings.videoAutoPictureInPicture) bridge.setVideoPlayback(null);
      else bridge.setVideoPiPReason("automatic");
    }
    presentationSnapshot.current = null;
    ++typeNavigationSerial.current;
    if (!restoring) {
      ++navigationSerial.current;
      restoringNavigation.current = false;
    }
    const resolved: BrowseScope = {
      ...next,
      type:
        next.type ??
        useApp.getState().libraries.find((lib) => lib.id === next.libraryId)
          ?.type ??
        currentType,
    };
    if (bridge.booted && !restoring && mode === "root") {
      const currentScope = scopeRef.current;
      const currentView =
        currentScope.view === "comic" || currentScope.view === "novel"
          ? currentScope.view
          : null;
      if (currentView) {
        const leavingAggregateSearch = leavesAggregateReadingSearch(
          currentScope,
          resolved,
        );
        const openingAggregateSearch =
          resolved.view === currentView &&
          resolved.section === "search" &&
          resolved.searchMode !== "single";
        if (leavingAggregateSearch || openingAggregateSearch) {
          suspendedSearches.current.clear(currentView);
        } else if (
          scopeKey(currentScope) !== scopeKey(resolved) &&
          containsSingleSourceSearch(currentScope, parents.current.snapshot())
        ) {
          suspendedSearches.current.save({
            view: currentView,
            current: snapshotRef.current(),
            parents: parents.current.snapshot(),
          });
        }
      }
    }
    if (
      bridge.booted &&
      !restoring &&
      hasSingleSourceSearch(resolved) &&
      !containsSingleSourceSearch(scopeRef.current, parents.current.snapshot())
    ) {
      suspendedSearches.current.clear(resolved.view);
    }
    const isComicDetail = (location: BrowseScope) =>
      location.view === "comic" &&
      Boolean(location.remoteId) &&
      location.remoteKind !== "chapter";
    if (
      bridge.booted &&
      (isComicDetail(scopeRef.current) || isComicDetail(resolved))
    )
      browseTransition.cancel();
    else if (bridge.booted)
      browseTransition.start(
        snapshotRef.current(),
        resolved,
        readMemory(resolved).layout,
      );
    if (bridge.booted && !restoring) {
      const scopeChanged = scopeKey(resolved) !== scopeKey(scopeRef.current);
      if (scopeChanged && !parentStackRollback.current)
        parentStackRollback.current = parents.current.snapshot();
      if (mode === "root") parents.current.reset();
      else if (mode === "push" && scopeChanged)
        parents.current.push(snapshotRef.current());
    }
    setNavigationRetry(null);
    flushMemory();
    scopeRef.current = resolved;
    setScope(resolved);
    bridge.setViewer((current) => {
      current?.source?.dispose();
      return null;
    });
    usePlayback.setState({
      expanded: false,
      queueVisible: false,
      matchOpen: false,
    });
    const value = readMemory(resolved);
    memoryRef.current = value;
    setMemory(value);
    if (rememberScope) {
      saveLastScope(resolved);
      saveLastNormalScope(resolved);
    }
    setSearch(next.search ?? "");
    setSearchTerm(next.search ?? "");
    setOverlay(null);
    bridge.setFocusedEntry(null);
    bridge.setContextMenu(null);
  }

  async function restoreEntry(entry: NavigationSnapshot) {
    const bridge = bridgeRef.current;
    const serial = ++navigationSerial.current;
    restoringNavigation.current = true;
    try {
      let next = entry.scope;
      if (next.libraryId) {
        const lib = useApp
          .getState()
          .libraries.find((lib) => lib.id === next.libraryId);
        if (!lib) next = { view: "libraries", type: next.type ?? "image" };
        else
          next = {
            ...next,
            folder:
              (await window.media.resolveBrowseLocation(lib.id, next.folder)) ??
              undefined,
          };
      }
      if (serial !== navigationSerial.current) return;
      navigate(next, false, true);
      const restoredMemory = {
        ...entry.memory,
        sort: readMemory(next).sort,
        layout: normalizeLayout(
          readMemory(next).layout,
          next.type ?? currentType ?? "mixed",
        ),
      };
      saveMemory(next, restoredMemory);
      memoryRef.current = restoredMemory;
      setMemory(restoredMemory);
      saveLastScope(next);
      saveLastNormalScope(next);
      setSearch(entry.search);
      setSearchTerm(entry.search);
      setSettingsSection(entry.settingsSection ?? "appearance");
      setCreateType(null);
      setManage(null);
      if (entry.viewer) {
        try {
          const item = await window.media.item(entry.viewer.id);
          if (serial !== navigationSerial.current) return;
          if (item.type === "image") {
            const source = new PagedMediaSource({
              libraryId: next.libraryId,
              type: "image",
              folder: item.folder,
              search: entry.search || undefined,
              sort: restoredMemory.sort,
            });
            await source.initialize(item.id);
            if (serial !== navigationSerial.current) {
              source.dispose();
              return;
            }
            bridge.setViewer({
              item,
              index: source.getSnapshot().anchorIndex,
              source,
              historyRestore: true,
            });
          } else
            bridge.setViewer({
              item,
              index: entry.viewer.index,
              historyRestore: true,
            });
        } catch {
          useApp.getState().notify("该内容已不可用，已返回浏览页");
        }
      }
      if (entry.musicExpanded && entry.musicDetailId) {
        try {
          const item =
            cachedMusic(entry.musicDetailId) ??
            (await musicItems([entry.musicDetailId]))[0];
          if (!item) throw new Error("歌曲不可用");
          musicDestination.current = { open: true, id: item.id };
          const playback = usePlayback.getState();
          if (playback.track?.id !== item.id) playback.play(item);
          usePlayback.setState({ expanded: true, queueVisible: false });
        } catch {
          useApp.getState().notify("该歌曲已不可用");
        }
      }
      surfaces.current = entry.surfaceStack ?? [];
      setOverlay(null);
      usePlayback.setState({
        queueVisible: false,
        matchOpen: false,
      });
    } finally {
      if (serial === navigationSerial.current)
        requestAnimationFrame(() => {
          restoringNavigation.current = false;
        });
    }
  }

  function returnToPrevious() {
    const previous = readLastNormalScope();
    const libraryExists =
      !previous?.libraryId ||
      libraries.some((lib) => lib.id === previous.libraryId);
    navigate(
      previous && libraryExists
        ? previous
        : {
            view: "libraries",
            type: (previous?.type as MediaType | undefined) ?? "image",
          },
    );
  }

  function toggleSpecial(view: "favorites") {
    if (scope.view === view) returnToPrevious();
    else navigate({ view });
  }

  function popParentPage() {
    const home = readingHubHomeLocation(scopeRef.current);
    if (home) {
      navigate(home, true, false, "root");
      return true;
    }
    if (!parentStackRollback.current)
      parentStackRollback.current = parents.current.snapshot();
    const parent = parents.current.pop();
    if (parent) {
      void restoreEntry(parent).catch(report);
      return true;
    }
    const parentScope = parentLibraryLocation(
      scopeRef.current,
      libraries.find((lib) => lib.id === scopeRef.current.libraryId)?.roots,
    );
    if (!parentScope) {
      parentStackRollback.current = null;
      return false;
    }
    const current = snapshotRef.current();
    void restoreEntry({
      ...current,
      surfaceStack: [],
      scope: parentScope,
      memory: readMemory(parentScope),
      search: "",
      overlay: null,
      viewer: undefined,
      musicDetailId: undefined,
      musicExpanded: false,
      queueOpen: false,
      matchOpen: false,
      createType: null,
      manageId: undefined,
    }).catch(report);
    return true;
  }

  function resumeSearch(view: ReadingSearchView) {
    const session = suspendedSearches.current.take(view);
    if (!session) return false;
    void restoreEntry(session.current)
      .then(() => {
        parents.current.restore(session.parents);
        parentStackRollback.current = null;
      })
      .catch(report);
    return true;
  }

  function goParent() {
    popParentPage();
  }

  function changeLayout(layout: MediaLayout) {
    const bridge = bridgeRef.current;
    if (bridge.cardVideoRef.current && !bridge.cardVideoRef.current.expanded)
      bridge.stopCardPlayback();
    if (!layoutsForView.includes(layout)) return;
    ++mediaOpenSerial.current;
    browseTransition.start(snapshotRef.current(), scope, layout);
    remember({ layout });
    setMemory({ ...memoryRef.current, layout });
    setOverlay(null);
  }

  function changeSort(sort: BrowseMemory["sort"]) {
    const bridge = bridgeRef.current;
    if (bridge.cardVideoRef.current && !bridge.cardVideoRef.current.expanded)
      bridge.stopCardPlayback();
    ++mediaOpenSerial.current;
    remember({ sort, focusId: undefined, focusIndex: 0, scrollTop: 0 });
    setMemory({ ...memoryRef.current, sort });
  }

  async function activateType(type: MediaType) {
    const serial = ++typeNavigationSerial.current;
    if (type === "novel") {
      navigate({ view: "novel", type: "novel", section: "home" });
      return;
    }
    if (type === "comic") {
      navigate({
        view: "comic",
        type: "comic",
        section: "home",
        providerId: localStorage.getItem("comic:active-source") || undefined,
      });
      return;
    }
    const members = useApp
      .getState()
      .libraries.filter((lib) => lib.type === type);
    const saved = readLastTypeScope(type);
    if (saved?.view === "music") {
      navigate(saved);
      return;
    }
    if (saved?.libraryId && members.some((lib) => lib.id === saved.libraryId)) {
      const folder = await window.media.resolveBrowseLocation(
        saved.libraryId,
        saved.folder,
      );
      if (serial !== typeNavigationSerial.current) return;
      navigate({ ...saved, folder: folder ?? undefined });
      return;
    }
    if (members.length === 1)
      navigate({ view: "library", libraryId: members[0].id, type });
    else navigate({ view: "libraries", type });
  }

  function goBack() {
    const bridge = bridgeRef.current;
    const dialogs =
      document.querySelectorAll<HTMLDialogElement>("dialog[open]");
    const topDialog = dialogs.item(dialogs.length - 1);
    if (topDialog) {
      topDialog.dispatchEvent(new Event("cancel", { cancelable: true }));
      return;
    }
    if (overlay) {
      setOverlay(null);
      return;
    }
    const wallSearchClose = document.querySelector<HTMLButtonElement>(
      ".music-wall-menu.is-search button[aria-label^='关闭']",
    );
    if (wallSearchClose) {
      wallSearchClose.click();
      return;
    }
    if (createType || manage) {
      setCreateType(null);
      setManage(null);
      return;
    }
    if (matchOpen || queueVisible) {
      if (matchOpen) usePlayback.setState({ matchOpen: false });
      else usePlayback.setState({ queueVisible: false });
      return;
    }
    const platformMenu = document.querySelector<HTMLDetailsElement>(
      ".music-platform-menu[open]",
    );
    if (platformMenu) {
      platformMenu.open = false;
      return;
    }
    if (bridge.contextMenu) {
      bridge.setContextMenu(null);
      return;
    }
    if (bridge.trashOpen || bridge.renameItem) {
      bridge.setTrashOpen(false);
      bridge.setRenameItem(null);
      return;
    }
    if (
      scopeRef.current.view === "comic" &&
      scopeRef.current.remoteKind === "chapter"
    ) {
      window.dispatchEvent(new Event("comic:back"));
      return;
    }
    if (bridge.activeVideo) {
      window.dispatchEvent(new Event("video:back"));
      return;
    }
    if (bridge.viewer?.item.type === "video") {
      bridge.setVideoPlayback(null);
      bridge.closeViewer();
      return;
    }
    if (bridge.viewer) {
      bridge.closeViewer();
      return;
    }
    if (playerExpanded) {
      closeSurface(() => usePlayback.setState({ expanded: false }));
      return;
    }
    popParentPage();
  }
  backRef.current = goBack;

  function useTransitionSync(
    media: {
      ready: boolean;
      error: string;
      errorCode?: string;
      total: number;
    },
    wallView: boolean,
  ) {
    useEffect(() => {
      if (!browseTransition.pending) return;
      let frame = 0,
        live = true,
        recovering = false;
      const poll = () => {
        if (!live) return;
        if (media.errorCode === "auth-required" || (wallView && media.error)) {
          browseTransition.cancel();
          return;
        }
        if (media.error && !recovering) {
          recovering = true;
          const previous = browseTransition.previous(),
            target = browseTransition.target();
          if (parentStackRollback.current) {
            parents.current.restore(parentStackRollback.current);
            parentStackRollback.current = null;
          }
          if (previous)
            void restoreEntry(previous)
              .then(() => {
                if (
                  target &&
                  scopeKey(scopeRef.current) === scopeKey(previous.scope)
                )
                  setNavigationRetry(target);
              })
              .catch(report);
          report(new Error(media.error));
          return;
        }
        if (media.ready)
          void browseTransition.reveal().then(() => {
            parentStackRollback.current = null;
          });
        frame = requestAnimationFrame(poll);
      };
      frame = requestAnimationFrame(poll);
      return () => {
        live = false;
        cancelAnimationFrame(frame);
      };
    }, [
      browseTransition.pending,
      media.ready,
      media.error,
      media.errorCode,
      media.total,
      wallView,
      key,
    ]);
  }

  function usePersistenceSync(
    booted: boolean,
    mediaReady: boolean,
    viewerItemId?: string,
  ) {
    useLayoutEffect(() => {
      if (
        !booted ||
        restoringNavigation.current ||
        (browseTransition.pending && !mediaReady)
      )
        return;
      saveLastScope({ ...scope, search: searchTerm });
      saveLastNormalScope({ ...scope, search: searchTerm });
    }, [
      booted,
      browseTransition.pending,
      mediaReady,
      key,
      memory.layout,
      memory.sort,
      searchTerm,
      overlay,
      settingsSection,
      viewerItemId,
      playerExpanded,
      queueVisible,
      matchOpen,
      createType,
      manage?.id,
    ]);
  }

  return {
    scope,
    scopeRef,
    memory,
    memoryRef,
    key,
    browseTransition,
    navigationRetry,
    overlay,
    setOverlay,
    settingsSection,
    setSettingsSection,
    createType,
    setCreateType,
    manage,
    setManage,
    search,
    setSearch,
    searchTerm,
    setSearchTerm,
    searchInput,
    activeLibrary,
    currentType,
    layoutsForView,
    canReturnToParent,
    playerExpanded,
    playingTrack,
    queueVisible,
    matchOpen,
    backRef,
    snapshotRef,
    closeSurfaceRef,
    surfaces,
    navigationSerial,
    typeNavigationSerial,
    mediaOpenSerial,
    presentationSnapshot,
    musicDestination,
    remember,
    revealFocus,
    navigate,
    restoreEntry,
    toggleSpecial,
    popParentPage,
    resumeSearch,
    goParent,
    changeLayout,
    changeSort,
    activateType,
    closeSurface,
    closeOverlay,
    goBack,
    useTransitionSync,
    usePersistenceSync,
  };
}

export type NavigationController = ReturnType<typeof useNavigationController>;
