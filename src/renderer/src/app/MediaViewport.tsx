import { lazy, Suspense, useEffect, useRef, type ReactNode } from "react";
import { FolderOpen, LoaderCircle, Plus } from "lucide-react";
import type { MediaItem, MediaType } from "../../../shared/types";
import { typeInfo } from "../components";
import BravaisWall from "../layouts/BravaisWall";
import { ContentNavigationContext } from "../layouts/ContentNavigation";
import StandardGrid from "../layouts/StandardGrid";
import { collectionLocation } from "../music/catalog";
import { useApp, usePlayback } from "../store";
import type { ContextMenuTriggerEvent } from "./types";
import type { LibrarySession } from "./useLibrarySession";
import type { MediaActions } from "./useMediaActions";
import type { NavigationController } from "./useNavigationController";

const ArchiveShelf = lazy(() => import("../layouts/ArchiveShelf"));
const HorizontalGallery = lazy(() => import("../layouts/HorizontalGallery"));
const LibraryCarousel = lazy(() => import("../layouts/LibraryCarousel"));
const PhotoLightbox = lazy(() => import("../layouts/PhotoLightbox"));
const RecordCrate = lazy(() => import("../layouts/RecordCrate"));
const ScreeningRoom = lazy(() => import("../layouts/ScreeningRoom"));
const SpatialGrid = lazy(() => import("../layouts/SpatialGrid"));
const OnlineComics = lazy(() => import("../OnlineComics"));
const OnlineNovels = lazy(() => import("../OnlineNovels"));

const viewportLoadingFallback = (
  <div className="scene-loading">
    <LoaderCircle size={21} className="spin" />
  </div>
);

interface MediaViewportProps {
  nav: NavigationController;
  session: LibrarySession;
  actions: MediaActions;
  contentNavigation: ReactNode;
}

export default function MediaViewport({
  nav,
  session,
  actions,
  contentNavigation,
}: MediaViewportProps) {
  const { settings } = useApp();
  const {
    scope,
    memory,
    memoryRef,
    key,
    currentType,
    activeLibrary,
    searchTerm,
    browseTransition,
    playerExpanded,
  } = nav;
  const {
    booted,
    bootError,
    query,
    remoteMusic,
    media,
    wallView,
    musicWall,
    wallFilter,
    title,
    libraries,
  } = session;

  const activeSource = wallFilter.active ? wallFilter.source : media.source;
  const activeReady = activeSource.getSnapshot().ready;
  const playingTrackId = usePlayback((state) => state.track?.id);
  const previousTrackId = useRef<string | undefined>(playingTrackId);

  useEffect(() => {
    const previousId = previousTrackId.current;
    previousTrackId.current = playingTrackId;
    if (!playingTrackId || playingTrackId === previousId) return;
    if (!usePlayback.getState().playing) return;
    if (
      !booted ||
      !activeReady ||
      !activeSource.total ||
      (currentType !== "music" && activeSource.query.type !== "music") ||
      scope.view === "libraries" ||
      scope.view === "comic" ||
      scope.view === "novel"
    )
      return;

    let live = true;
    const locateCurrentTrack = async () => {
      let index = activeSource.indexOfId(playingTrackId);
      if (index < 0 && !activeSource.external) {
        try {
          const probe = await window.media.query({
            ...activeSource.query,
            offset: 0,
            limit: 1,
            anchorId: playingTrackId,
          });
          if (!live || usePlayback.getState().track?.id !== playingTrackId)
            return;
          if (
            typeof probe.anchorIndex === "number" &&
            probe.anchorIndex >= 0 &&
            probe.anchorIndex < activeSource.total
          ) {
            const candidate = await activeSource.at(probe.anchorIndex);
            if (candidate?.id === playingTrackId) index = probe.anchorIndex;
          }
        } catch {
          // Ignore probe errors if the track belongs to another scope.
        }
      }
      if (index < 0 && activeSource.external && !wallFilter.active) {
        const queueIndex = usePlayback
          .getState()
          .queueIds.indexOf(playingTrackId);
        if (queueIndex >= 0 && queueIndex < activeSource.total) {
          const candidate = await activeSource.at(queueIndex);
          if (candidate?.id === playingTrackId) index = queueIndex;
        }
      }
      if (
        !live ||
        index < 0 ||
        usePlayback.getState().track?.id !== playingTrackId
      )
        return;
      const item = activeSource.peek(index) ?? (await activeSource.at(index));
      if (
        !live ||
        !item ||
        item.id !== playingTrackId ||
        usePlayback.getState().track?.id !== playingTrackId
      )
        return;
      const currentMemory = wallFilter.active
        ? wallFilter.memory
        : memoryRef.current;
      if (currentMemory.focusId === item.id) return;
      const focusPatch = {
        focusId: item.id,
        focusIndex: index,
        wallFocusedSlotKey: undefined,
        carouselPosition: index,
        galleryOffset: undefined,
        verticalGalleryOffset: undefined,
        scrollTop: undefined,
        spatialCamera: undefined,
      };
      actions.focusItem(
        item,
        wallFilter.active
          ? Math.max(0, wallFilter.originalIndex(item.id))
          : index,
      );
      if (wallFilter.active) wallFilter.reveal(focusPatch);
      else nav.revealFocus(focusPatch);
    };
    void locateCurrentTrack();
    return () => {
      live = false;
    };
  }, [playingTrackId, booted, activeReady, activeSource, currentType, scope.view]);

  const layoutProps = {
    scope,
    source: activeSource,
    memory: wallFilter.active ? wallFilter.memory : memoryRef.current,
    remember: wallFilter.active ? wallFilter.remember : nav.remember,
    open: (item: MediaItem, index: number) => {
      if (memory.layout === "recordCrate" && item.kind === "collection") {
        nav.remember({ focusId: item.id, focusIndex: index });
        nav.navigate(collectionLocation(item), true, false, "push");
        return;
      }
      if (
        actions.cardVideoRef.current?.anchorId === item.id &&
        !actions.cardVideoRef.current.expanded
      ) {
        actions.expandCardPlayback();
        return;
      }
      const state = usePlayback.getState();
      if (
        memory.layout === "recordCrate" &&
        (state.track?.id === item.id ||
          (actions.inlineMusicAnchor.current?.anchorId === item.id &&
            state.track?.id === actions.inlineMusicAnchor.current.mediaId))
      ) {
        usePlayback.setState({ expanded: true, queueVisible: false });
        return;
      }
      void actions.open(
        item,
        wallFilter.active
          ? Math.max(0, wallFilter.originalIndex(item.id))
          : index,
      );
    },
    resolveSingle: actions.resolveSingleForLayout,
    playInline:
      memory.layout === "recordCrate" || memory.layout === "screeningRoom"
        ? actions.playInline
        : undefined,
    playCardMusic: (item: MediaItem, index: number) =>
      actions.playInline(
        item,
        wallFilter.active
          ? Math.max(0, wallFilter.originalIndex(item.id))
          : index,
        item,
      ),
    onBrowseMotion:
      memory.layout === "screeningRoom"
        ? (keepControls?: boolean) => actions.stopCardPlayback(keepControls)
        : undefined,
    cardVideo: actions.cardVideo ?? undefined,
    inlineMusic:
      actions.inlineMusicAnchor.current &&
      usePlayback.getState().track?.id ===
        actions.inlineMusicAnchor.current.mediaId
        ? {
            anchorId: actions.inlineMusicAnchor.current.anchorId,
            item: usePlayback.getState().track!,
          }
        : undefined,
    stopCardVideo: () => actions.stopCardPlayback(),
    expandCardVideo: actions.expandCardPlayback,
    openSingle: (item: MediaItem, index: number) =>
      actions.open(
        item,
        wallFilter.active
          ? Math.max(0, wallFilter.originalIndex(item.id))
          : index,
        true,
      ),
    favorite: actions.favorite,
    selected: (item: MediaItem) => actions.focused?.item.id === item.id,
    clearFocus: actions.clearFocus,
    select: (item: MediaItem, index: number) =>
      actions.focusItem(
        item,
        wallFilter.active
          ? Math.max(0, wallFilter.originalIndex(item.id))
          : index,
      ),
    contextMenu: (
      item: MediaItem,
      index: number,
      event: ContextMenuTriggerEvent,
    ) =>
      actions.openContext(
        item,
        wallFilter.active
          ? Math.max(0, wallFilter.originalIndex(item.id))
          : index,
        event,
      ),
    interactive: !actions.blocked,
    reducedMotion: settings.reducedMotion,
  };

  const wallEmpty = !media.ready
    ? { message: "正在加载…", loading: true }
    : media.errorCode === "auth-required"
      ? {
          message: "登录后查看此栏目",
          requiresNavigation: true,
          actionLabel: "登录音乐平台",
          action: () => nav.setOverlay("music-account"),
        }
      : media.error && !media.total
        ? {
            message: "暂时无法加载内容",
            actionLabel: "重试",
            action: () => {
              media.source.retry();
            },
          }
        : (wallFilter.active ? wallFilter.total : media.total) === 0
          ? {
              message:
                wallFilter.query || searchTerm ? "没有匹配的媒体" : "暂无媒体",
            }
          : undefined;

  const wallNavigation = {
    content: contentNavigation,
    spineContent: contentNavigation,
    title,
    sourceKind: remoteMusic ? ("online" as const) : ("local" as const),
    empty: wallEmpty,
    filter: { query: wallFilter.query, clear: () => wallFilter.update("") },
  };

  if (booted && scope.view === "novel") {
    return (
      <Suspense fallback={viewportLoadingFallback}>
        <OnlineNovels
          scope={scope}
          navigate={(next, mode = "root") =>
            nav.navigate(next, true, false, mode)
          }
          onBack={nav.popParentPage}
          resumeSearch={() => nav.resumeSearch("novel")}
          memory={memory}
          remember={nav.remember}
          local={() =>
            nav.navigate(
              { view: "libraries", type: "novel" },
              true,
              false,
              "push",
            )
          }
          openLocal={(item) => void actions.open(item, 0)}
          openLayout={() => nav.setOverlay("layout")}
        />
      </Suspense>
    );
  }

  if (booted && scope.view === "comic") {
    return (
      <Suspense fallback={viewportLoadingFallback}>
        <OnlineComics
          scope={scope}
          navigate={(next, mode = "root") =>
            nav.navigate(next, true, false, mode)
          }
          onBack={nav.popParentPage}
          resumeSearch={() => nav.resumeSearch("comic")}
          memory={memory}
          remember={nav.remember}
          local={() =>
            nav.navigate(
              { view: "libraries", type: "comic" },
              true,
              false,
              "push",
            )
          }
          openLocal={(item) => void actions.open(item, 0)}
          openLayout={() => nav.setOverlay("layout")}
        />
      </Suspense>
    );
  }

  if (booted && wallView && scope.view !== "libraries" && !bootError) {
    return (
      <div
        className="layout-surface"
        inert={Boolean(actions.viewer || playerExpanded)}
        data-background-locked={Boolean(actions.viewer || playerExpanded)}
      >
        <ContentNavigationContext.Provider value={wallNavigation}>
          <BravaisWall {...layoutProps} />
        </ContentNavigationContext.Provider>
      </div>
    );
  }

  if (
    !booted ||
    (!media.ready &&
      !browseTransition.pending &&
      (libraries.length > 0 || remoteMusic))
  ) {
    return (
      <div className="scene-loading">
        <LoaderCircle size={21} className="spin" />
      </div>
    );
  }

  if (media.errorCode === "auth-required" && media.error) {
    return (
      <div className="minimal-empty login-required-page">
        <p>登录后查看此栏目</p>
        <button
          className="button primary"
          onClick={() => nav.setOverlay("music-account")}
        >
          登录音乐平台
        </button>
      </div>
    );
  }

  if (bootError || (media.error && !media.total)) {
    return (
      <div className="minimal-empty">
        <p>{bootError || media.error}</p>
        <button className="button secondary" onClick={() => location.reload()}>
          重新加载
        </button>
      </div>
    );
  }

  if (scope.view === "libraries") {
    return (
      <div
        className="type-library-page"
        aria-label={`${typeInfo((scope.type as MediaType) ?? "image").name}媒体库`}
      >
        {["spatial", "carousel"].includes(memory.layout) ? (
          <Suspense fallback={viewportLoadingFallback}>
            <LibraryCarousel
              memory={memory}
              remember={nav.remember}
              reducedMotion={settings.reducedMotion}
              libraries={libraries.filter((lib) => lib.type === scope.type)}
              open={(lib) =>
                nav.navigate(
                  {
                    view: "library",
                    libraryId: lib.id,
                    type: lib.type,
                  },
                  true,
                  false,
                  "push",
                )
              }
              create={() =>
                nav.setCreateType((scope.type as MediaType) ?? "image")
              }
            />
          </Suspense>
        ) : (
          <>
            {libraries
              .filter((lib) => lib.type === scope.type)
              .map((lib) => (
                <button
                  key={lib.id}
                  className="type-library-entry"
                  onClick={() =>
                    nav.navigate(
                      {
                        view: "library",
                        libraryId: lib.id,
                        type: lib.type,
                      },
                      true,
                      false,
                      "push",
                    )
                  }
                >
                  <FolderOpen size={25} />
                  <span>{lib.name}</span>
                </button>
              ))}
            <button
              className="type-library-entry create-library-entry"
              onClick={() =>
                nav.setCreateType((scope.type as MediaType) ?? "image")
              }
            >
              <Plus size={24} />
              <span>
                {libraries.some((lib) => lib.type === scope.type)
                  ? "添加媒体库"
                  : "创建媒体库"}
              </span>
            </button>
          </>
        )}
      </div>
    );
  }

  if (!libraries.length && !remoteMusic) {
    return (
      <div className="minimal-empty">
        <span className="empty-brand">Kaleid</span>
        <button
          className="button primary"
          onClick={() => nav.setCreateType("image")}
        >
          <Plus size={17} />
          创建媒体库
        </button>
      </div>
    );
  }

  if (!media.total && !browseTransition.pending) {
    return (
      <div className="minimal-empty">
        <p>{searchTerm ? "没有匹配的媒体" : "暂无媒体"}</p>
        {!searchTerm && activeLibrary && (
          <button
            className="text-button"
            onClick={() => nav.setManage(activeLibrary)}
          >
            管理来源文件夹
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      className="layout-surface"
      inert={Boolean(
        actions.viewer ||
          playerExpanded ||
          (browseTransition.pending && !media.ready),
      )}
      data-background-locked={Boolean(actions.viewer || playerExpanded)}
      key={
        memory.layout === "bravais"
          ? "bravais"
          : `${key}:${memory.layout}:${JSON.stringify(query)}`
      }
    >
      {memory.layout === "bravais" ? (
        <ContentNavigationContext.Provider
          value={
            (scope.view === "recent" && !musicWall) || currentType === "image"
              ? null
              : {
                  content: contentNavigation,
                  title,
                  spineContent: musicWall ? contentNavigation : undefined,
                }
          }
        >
          <BravaisWall {...layoutProps} />
        </ContentNavigationContext.Provider>
      ) : memory.layout === "spatial" || memory.layout === "carousel" ? (
        <Suspense fallback={viewportLoadingFallback}>
          <SpatialGrid
            {...layoutProps}
            forceCarousel={memory.layout === "carousel"}
          />
        </Suspense>
      ) : memory.layout === "gallery" || memory.layout === "verticalGallery" ? (
        <Suspense fallback={viewportLoadingFallback}>
          <HorizontalGallery
            {...layoutProps}
            vertical={memory.layout === "verticalGallery"}
          />
        </Suspense>
      ) : memory.layout === "archiveShelf" ? (
        <Suspense fallback={viewportLoadingFallback}>
          <ArchiveShelf {...layoutProps} />
        </Suspense>
      ) : memory.layout === "recordCrate" ? (
        <Suspense fallback={viewportLoadingFallback}>
          <RecordCrate {...layoutProps} />
        </Suspense>
      ) : memory.layout === "screeningRoom" ? (
        <Suspense fallback={viewportLoadingFallback}>
          <ScreeningRoom {...layoutProps} />
        </Suspense>
      ) : memory.layout === "photoLightbox" ? (
        <Suspense fallback={viewportLoadingFallback}>
          <PhotoLightbox {...layoutProps} />
        </Suspense>
      ) : (
        <StandardGrid {...layoutProps} />
      )}
    </div>
  );
}
