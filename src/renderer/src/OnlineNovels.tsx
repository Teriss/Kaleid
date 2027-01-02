import { ArrowLeft, Grid2X2, Menu, RefreshCw } from "lucide-react";
import type { BrowseLocation, NavigationMode } from "../../shared/navigation";
import type { BrowseMemory, MediaItem } from "../../shared/types";
import { IconButton } from "./components";
import { act } from "./store";
import { HubContextMenu, ReadingHubMenu, ReadingPageShell } from "./ReadingHub";
import {
  NOVEL_MENU_ITEMS,
  api,
  type NovelLibraryKey,
} from "./onlineNovels/shared";
import { useOnlineNovelsController } from "./onlineNovels/useOnlineNovelsController";
import SourceManager from "./onlineNovels/SourceManager";
import NovelExplore from "./onlineNovels/NovelExplore";
import NovelDetail from "./onlineNovels/NovelDetail";
import NovelDownloadModal from "./onlineNovels/NovelDownloadModal";
import {
  buildNovelHubMenuItems,
  NovelDownloadsToolbarControls,
  NovelHomeView,
  NovelLibraryView,
} from "./onlineNovels/NovelHub";
import "./onlineComics.css";
import "./onlineNovels.css";
import novelStyles from "./onlineNovels/OnlineNovels.module.css";

export default function OnlineNovels({
  scope,
  navigate,
  onBack,
  resumeSearch,
  memory,
  remember,
  local,
  openLocal,
  openLayout,
}: {
  scope: BrowseLocation;
  navigate(next: BrowseLocation, mode?: NavigationMode): void;
  onBack(): boolean;
  resumeSearch(): boolean;
  memory: BrowseMemory;
  remember(patch: Partial<BrowseMemory>): void;
  local(): void;
  openLocal(item: MediaItem): void;
  openLayout(): void;
}) {
  const ctrl = useOnlineNovelsController({
    scope,
    navigate,
    onBack,
    memory,
    remember,
  });

  return (
    <ReadingPageShell
      ref={ctrl.root}
      aria-label="在线小说"
      className={`online-novels${ctrl.ref ? " is-detail-page" : ""}${scope.novelChapterId ? " has-novel-reader" : ""}`}
      onMouseMove={(event) => {
        if (
          (event.target as Element).closest(
            ".comic-single-search-back, .comic-main-menu-layer",
          )
        )
          return;
        if (
          event.clientX <= 44 &&
          !(event.target as Element).closest(
            "button, input, select, a, label",
          ) &&
          !scope.novelChapterId &&
          ctrl.section !== "sources"
        )
          ctrl.setMenuOpen(true);
        ctrl.searchPanelState.onSearchPointerMove(event);
      }}
      onPointerDownCapture={ctrl.searchPanelState.onSearchPointerDown}
      onScroll={(event) => {
        if (event.target === event.currentTarget)
          ctrl.rememberScroll(event.currentTarget);
      }}
      onClickCapture={(event) => {
        const button = (event.target as Element).closest(
          ".comic-hub-cover, .novel-volume .online-chapters button:not(.icon-button)",
        );
        if (button) {
          const row = button.closest<HTMLElement>("[data-hub-id]");
          if (row) ctrl.rememberHub({ focusId: `hub:${row.dataset.hubId}` });
        }
      }}
    >
      {ctrl.section !== "sources" && (
        <>
          <button
            className={`${novelStyles.readingMenuTrigger} icon-button`}
            aria-label="打开小说菜单"
            onClick={() => ctrl.setMenuOpen(true)}
          >
            <Menu size={18} />
          </button>
          <ReadingHubMenu
            title="小说"
            open={ctrl.menuOpen}
            close={() => ctrl.setMenuOpen(false)}
            section={ctrl.section}
            items={NOVEL_MENU_ITEMS}
            navigate={(key) =>
              key === "search" && resumeSearch()
                ? undefined
                : key === "local"
                  ? local()
                  : ctrl.go(
                      {
                        section: key,
                        providerId: ctrl.sourceId,
                        searchMode: "aggregate",
                      },
                      "root",
                    )
            }
          />
        </>
      )}
      {ctrl.section !== "home" &&
        ctrl.section !== "sources" &&
        !scope.novelChapterId && (
          <header className="comic-detail-toolbar">
            <button
              className={`text-button comic-detail-back${ctrl.singleSearch ? " comic-single-search-back" : ""}`}
              aria-label={`返回${ctrl.ref ? "小说详情" : "小说首页"}`}
              title={`返回${ctrl.ref ? "小说详情" : "小说首页"}`}
              onClick={ctrl.back}
            >
              <ArrowLeft size={16} />
            </button>
            <strong>
              {ctrl.ref
                ? ctrl.sourceName
                : NOVEL_MENU_ITEMS.find((item) => item.section === ctrl.section)
                    ?.label || "发现"}
            </strong>
            {ctrl.section === "downloads" && !ctrl.ref ? (
              <NovelDownloadsToolbarControls
                active
                totalMatches={ctrl.downloadsView.downloadSearchMatches.matches.length}
                sourceTabs={ctrl.downloadsView.downloadSourceTabs}
                queueTaskCount={ctrl.queueTaskCount}
              />
            ) : (
              <>
                <NovelDownloadsToolbarControls
                  active={false}
                  totalMatches={0}
                  sourceTabs={[]}
                  queueTaskCount={0}
                />
                <span className="spacer" />
              </>
            )}
            {!ctrl.ref && ctrl.section !== "search" && (
              <IconButton label="小说显示方式" onClick={openLayout}>
                <Grid2X2 size={17} />
              </IconButton>
            )}
            <IconButton label="刷新小说页面" onClick={ctrl.bumpRefresh}>
              <RefreshCw size={17} />
            </IconButton>
            {ctrl.section === "history" && !!ctrl.lists.history?.length && (
              <button
                className="text-button"
                onClick={() => void act(() => api().removeHistory())}
              >
                清空历史
              </button>
            )}
          </header>
        )}
      {ctrl.section === "home" && (
        <NovelHomeView
          homeRef={ctrl.home}
          quickMenuRef={ctrl.quickMenu}
          sources={ctrl.sources}
          homeSources={ctrl.homeSources}
          sourceId={ctrl.sourceId}
          sourceBusy={ctrl.sourceBusy}
          lists={ctrl.lists}
          localItems={ctrl.localItems}
          follows={ctrl.follows}
          followingBusy={ctrl.followingBusy}
          latestDownloadedNovels={ctrl.downloadsView.latestDownloadedNovels}
          downloadQueueGroups={ctrl.downloadQueueGroups}
          go={ctrl.go}
          resumeSearch={resumeSearch}
          local={local}
          open={ctrl.open}
          openLocal={openLocal}
          readDownloaded={ctrl.readDownloaded}
          openHubMenu={ctrl.openHubMenu}
          hasInList={ctrl.hasInList}
          updateHub={ctrl.updateHub}
          updateSources={ctrl.updateSources}
          reorderHomeSources={ctrl.reorderHomeSources}
          checkFollowing={ctrl.checkFollowing}
          onScroll={ctrl.rememberScroll}
        />
      )}
      <SourceManager
        active={ctrl.section === "sources"}
        sources={ctrl.sources}
        homeSources={ctrl.homeSources}
        sourceBusy={ctrl.sourceBusy}
        managerRef={ctrl.manager}
        onBack={ctrl.back}
        onScroll={ctrl.rememberScroll}
        onUpdateSources={ctrl.updateSources}
        onBusyChange={ctrl.setSourceBusy}
      />
      <NovelExplore
        scope={scope}
        section={ctrl.section}
        page={ctrl.page}
        sourceId={ctrl.sourceId}
        sourceName={ctrl.sourceName}
        sources={ctrl.sources}
        homeSources={ctrl.homeSources}
        singleSearch={ctrl.singleSearch}
        emptySearch={ctrl.emptySearch}
        locationKey={ctrl.locationKey}
        memory={memory}
        remember={remember}
        navigate={navigate}
        go={ctrl.go}
        open={ctrl.open}
        openHubMenu={ctrl.openHubMenu}
        favorite={ctrl.favorite}
        searchPanelVisible={ctrl.searchPanelState.searchPanelVisible}
        setSearchPanelVisible={ctrl.searchPanelState.setSearchPanelVisible}
        searchInput={ctrl.searchPanelState.searchInput}
        searchPanel={ctrl.searchPanelState.searchPanel}
        clearSearchPanelHideTimer={
          ctrl.searchPanelState.clearSearchPanelHideTimer
        }
        onGroupsSignatureChange={ctrl.setGroupsSignature}
      />
      {ctrl.isLibrarySection && (
        <NovelLibraryView
          section={ctrl.section as NovelLibraryKey}
          novels={ctrl.libraryNovels}
          followingList={ctrl.lists.following || []}
          follows={ctrl.follows}
          followingBusy={ctrl.followingBusy}
          downloadSearchTerms={ctrl.downloadsView.downloadSearchTerms}
          memory={memory}
          remember={remember}
          open={ctrl.open}
          readDownloaded={ctrl.readDownloaded}
          openHubMenu={ctrl.openHubMenu}
          favorite={ctrl.favorite}
          checkFollowing={ctrl.checkFollowing}
        />
      )}
      <NovelDetail
        novelRef={ctrl.ref}
        chapterId={scope.novelChapterId}
        sourceId={ctrl.sourceId}
        sourceName={ctrl.sourceName}
        details={ctrl.details}
        detailError={ctrl.detailError}
        reading={ctrl.reading}
        readerBusy={ctrl.readerBusy}
        readerError={ctrl.readerError}
        tasks={ctrl.tasks}
        hasInList={ctrl.hasInList}
        updateHub={ctrl.updateHub}
        read={ctrl.read}
        back={ctrl.back}
      />
      {ctrl.hubMenu && (
        <HubContextMenu
          items={buildNovelHubMenuItems({
            item: ctrl.hubMenu.item,
            tasks: ctrl.tasks,
            queryClient: ctrl.queryClient,
            open: ctrl.open,
            hasInList: ctrl.hasInList,
            updateHub: ctrl.updateHub,
          })}
          point={ctrl.hubMenu}
          close={() => ctrl.setHubMenu(undefined)}
        />
      )}
      {ctrl.downloadQueueOpen && (
        <NovelDownloadModal
          groups={ctrl.downloadQueueGroups}
          close={() => ctrl.setDownloadQueueOpen(false)}
        />
      )}
    </ReadingPageShell>
  );
}
