import { lazy, Suspense } from "react";
import {
  ChevronLeft,
  FolderOpen,
  Grid2X2,
  Heart,
  Layers3,
  LoaderCircle,
  Search,
  Settings,
  X,
} from "lucide-react";
import AppUpdatePrompt from "../AppUpdatePrompt";
import { IconButton, TYPES } from "../components";
import AutoHideNavigation from "../components/AutoHideNavigation";
import WindowTitleBar from "../components/WindowTitleBar";
import { openWallSearch } from "../layouts/WallMenu";
import MusicQuickPanel from "../music/MusicQuickPanel";
import Player from "../Player";
import { act, useApp, usePlayback } from "../store";
import VideoExportTasks from "../VideoExportTasks";
import { buildContentNavigation } from "./ContentNavigationBar";
import DialogsHost from "./DialogsHost";
import MediaViewport from "./MediaViewport";
import styles from "./AppShell.module.css";
import type { LibrarySession } from "./useLibrarySession";
import type { MediaActions } from "./useMediaActions";
import type { NavigationController } from "./useNavigationController";

const VideoPlayer = lazy(() => import("../VideoPlayer"));
const Viewer = lazy(() => import("../Viewers"));

interface AppShellProps {
  nav: NavigationController;
  session: LibrarySession;
  actions: MediaActions;
}

export default function AppShell({ nav, session, actions }: AppShellProps) {
  const { libraries, settings, toast, toastKind } = useApp();
  const {
    scope,
    memory,
    overlay,
    searchTerm,
    currentType,
    canReturnToParent,
    navigationRetry,
    playingTrack,
  } = nav;
  const { media, loadedItems, wallView, activeScans, title } = session;

  const sideNavigation =
    settings.navigationPosition === "left" ||
    settings.navigationPosition === "right";

  const contentNavigation = buildContentNavigation(nav, session);

  const navigationTabs = (
    <>
      {TYPES.map((type) => (
        <button
          key={type.id}
          className={`media-tab ${currentType === type.id ? "selected" : ""}`}
          aria-label={`浏览${type.name}`}
          onClick={() => void nav.activateType(type.id)}
        >
          <type.icon size={17} />
          <span>{type.name}</span>
        </button>
      ))}
    </>
  );

  const chromeActions = (
    <>
      <IconButton
        label="媒体库"
        active={scope.view === "library"}
        onClick={() => nav.setOverlay("libraries")}
      >
        <Layers3 size={17} />
      </IconButton>
      <IconButton
        label="收藏"
        active={scope.view === "favorites"}
        onClick={() =>
          scope.view === "novel"
            ? nav.navigate({ view: "novel", type: "novel", section: "shelf" })
            : scope.view === "comic"
              ? nav.navigate({
                  view: "comic",
                  type: "comic",
                  providerId: scope.providerId,
                  section: "favorites",
                })
              : nav.toggleSpecial("favorites")
        }
      >
        <Heart size={17} />
      </IconButton>
      <IconButton
        label="文件夹"
        active={scope.view === "folders"}
        disabled={scope.view === "comic" || scope.view === "novel"}
        onClick={() => nav.setOverlay("folders")}
      >
        <FolderOpen size={17} />
      </IconButton>
      <IconButton
        label="搜索"
        active={Boolean(searchTerm)}
        onClick={() =>
          scope.view === "novel"
            ? nav.resumeSearch("novel") ||
              nav.navigate({
                view: "novel",
                type: "novel",
                section: "search",
                searchMode: "aggregate",
              })
            : scope.view === "comic"
              ? nav.resumeSearch("comic") ||
                nav.navigate({
                  view: "comic",
                  type: "comic",
                  providerId: scope.providerId,
                  section: "search",
                  searchMode: "aggregate",
                  remoteId: undefined,
                  remoteKind: undefined,
                  comicChapterId: undefined,
                })
              : wallView
                ? openWallSearch()
                : nav.setOverlay("search")
        }
      >
        <Search size={17} />
      </IconButton>
      {!(
        (scope.view === "comic" || scope.view === "novel") &&
        scope.section === "search"
      ) && (
        <IconButton label="显示方式" onClick={() => nav.setOverlay("layout")}>
          <Grid2X2 size={17} />
        </IconButton>
      )}
      <IconButton label="设置" onClick={() => nav.setOverlay("settings")}>
        <Settings size={17} />
      </IconButton>
    </>
  );

  return (
    <div
      className={`browser-shell layout-${memory.layout} ${currentType === "music" && !["favorites", "recent"].includes(scope.view) ? "music-browse" : ""} ${playingTrack ? "has-player" : ""}`}
      data-navigation={settings.navigationPosition}
    >
      <WindowTitleBar />
      <div className="browser-content" inert={actions.blocked}>
        <MediaViewport
          nav={nav}
          session={session}
          actions={actions}
          contentNavigation={contentNavigation}
        />
        <AutoHideNavigation
          edge={settings.navigationPosition}
          locked={Boolean(overlay)}
          alwaysAutoHide={scope.view === "comic" || scope.view === "novel"}
          className="main-chrome"
        >
          {sideNavigation ? (
            <nav
              className={`side-rail nav-${settings.navigationPosition}`}
              aria-label="媒体导航"
            >
              <button
                className="rail-brand"
                onClick={() => nav.setOverlay("libraries")}
                title={title}
              >
                {title}
              </button>
              <div className="rail-types">{navigationTabs}</div>
              <div className="rail-actions">{chromeActions}</div>
            </nav>
          ) : (
            <header
              className={`floating-header nav-${settings.navigationPosition}`}
            >
              <button
                className="wordmark"
                onClick={() => nav.setOverlay("libraries")}
              >
                Kaleid
              </button>
              <nav className="top-types" aria-label="媒体导航">
                {navigationTabs}
              </nav>
              <div className="top-actions">{chromeActions}</div>
            </header>
          )}
        </AutoHideNavigation>
        {canReturnToParent && (
          <nav className={styles.browseBackNav} aria-label="返回导航">
            <button
              type="button"
              className={`text-button ${styles.browseBackButton}`}
              aria-label="返回上一级"
              title="返回上一级"
              onClick={nav.goBack}
            >
              <ChevronLeft size={17} />
            </button>
            <strong className={styles.browseBackTitle}>{title}</strong>
          </nav>
        )}
        {contentNavigation &&
          scope.view !== "comic" &&
          scope.view !== "novel" &&
          (!wallView || scope.view === "libraries") && (
            <AutoHideNavigation
              edge="top"
              className="content-chrome"
              locked={Boolean(overlay)}
            >
              {contentNavigation}
            </AutoHideNavigation>
          )}
        {activeScans.length > 0 && (
          <div className={styles.scanCapsule}>
            <LoaderCircle size={12} className="spin" />
            <span>{activeScans[0].processed}</span>
            <button
              aria-label="取消扫描"
              onClick={() =>
                void act(() =>
                  window.media.cancelScan(activeScans[0].libraryId),
                )
              }
            >
              <X size={12} />
            </button>
          </div>
        )}
        {media.error && media.total > 0 && (
          <button
            className={styles.pageRetry}
            onClick={() => {
              media.source.retry();
              void media.source.ensure([media.anchorIndex]);
            }}
          >
            部分媒体未能载入，重试
          </button>
        )}
        {navigationRetry && (
          <button
            className={styles.pageRetry}
            onClick={() =>
              nav.navigate(navigationRetry, true, false, "replace")
            }
          >
            页面未能载入，重试
          </button>
        )}
      </div>
      <DialogsHost nav={nav} session={session} actions={actions} />
      <MusicQuickPanel
        scope={scope}
        navigate={nav.navigate}
        libraries={libraries}
      />
      <Player
        closeUI={nav.closeSurface}
        closeDetail={() =>
          nav.closeSurface(() => usePlayback.setState({ expanded: false }))
        }
      />
      {actions.activeVideo && (
        <Suspense fallback={null}>
          <VideoPlayer
            item={actions.activeVideo}
            autoPlay={!actions.viewer?.historyRestore}
            sort={actions.videoPlayback?.sort ?? memory.sort}
            floating={!actions.inlineVideo}
            floatingReason={actions.videoPiPReason}
            sharedSessionId={
              actions.cardVideo?.expanded &&
              actions.cardVideo.item.id === actions.activeVideo.id
                ? actions.cardVideo.id
                : undefined
            }
            leave={() => {
              if (actions.returnToCard()) return;
              if (actions.cardVideoRef.current) {
                actions.stopCardPlayback();
                actions.setViewer(null);
                return;
              }
              if (settings.videoAutoPictureInPicture) {
                actions.setVideoPiPReason("automatic");
                nav.presentationSnapshot.current ??= nav.snapshotRef.current();
                actions.setViewer(null);
              } else {
                actions.setVideoPlayback(null);
                const original = nav.presentationSnapshot.current;
                if (original && !original.viewer) actions.closeViewerDirect();
                else actions.closeViewer();
                nav.presentationSnapshot.current = null;
              }
            }}
            minimize={() => {
              actions.setVideoPiPReason("manual");
              nav.presentationSnapshot.current ??= nav.snapshotRef.current();
              actions.setViewer(null);
            }}
            restore={() => {
              actions.setVideoPiPReason(undefined);
              nav.presentationSnapshot.current ??= nav.snapshotRef.current();
              actions.setViewer({ item: actions.activeVideo!, index: 0 });
            }}
            close={() => {
              if (actions.cardVideoRef.current) {
                actions.stopCardPlayback();
                actions.setViewer(null);
                return;
              }
              actions.setVideoPlayback(null);
              const original = nav.presentationSnapshot.current;
              if (actions.inlineVideo) {
                if (original && !original.viewer) actions.closeViewerDirect();
                else actions.closeViewer();
              } else if (original?.viewer) actions.closeViewer();
              nav.presentationSnapshot.current = null;
            }}
            switchItem={(item) => {
              actions.cardVideoRef.current = null;
              actions.setCardVideo(null);
              nav.presentationSnapshot.current ??= nav.snapshotRef.current();
              actions.setVideoPlayback({
                item,
                sort: actions.videoPlayback?.sort ?? memory.sort,
              });
              if (actions.inlineVideo) actions.setViewer({ item, index: 0 });
            }}
          />
        </Suspense>
      )}
      {actions.viewer && actions.viewer.item.type !== "video" && (
        <Suspense fallback={null}>
          <Viewer
            videoSort={memory.sort}
            item={actions.viewer.item}
            passive={actions.viewer.historyRestore}
            items={actions.viewer.source?.cachedItems() ?? loadedItems}
            close={actions.closeViewer}
            switchItem={(item) =>
              actions.setViewer({
                ...actions.viewer!,
                item,
                historyRestore: false,
              })
            }
            navigation={
              actions.viewer.source
                ? {
                    index: actions.viewer.index,
                    total: actions.viewer.source.total,
                    step: actions.stepViewer,
                  }
                : undefined
            }
          />
        </Suspense>
      )}
      <VideoExportTasks />
      {toast && (
        <div
          className={`toast ${styles.toast}${toastKind === "error" ? ` error ${styles.toastError}` : toastKind ? ` ${toastKind}` : ""}`}
          role="status"
        >
          <span>{toast}</span>
          <button
            aria-label="关闭提示"
            onClick={() => useApp.setState({ toast: "" })}
          >
            <X size={14} />
          </button>
        </div>
      )}
      <AppUpdatePrompt />
    </div>
  );
}
