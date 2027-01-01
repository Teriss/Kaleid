import { ArrowLeft, LoaderCircle } from "lucide-react";
import type { BrowseLocation, NavigationMode } from "../../shared/navigation";
import type { BrowseMemory, MediaItem } from "../../shared/types";
import { HubContextMenu, ReadingHubMenu, ReadingPageShell } from "./ReadingHub";
import { COMIC_MENU_ITEMS, newComicSearchId } from "./onlineComics/shared";
import { useOnlineComicsController } from "./onlineComics/useOnlineComicsController";
import { ComicSourceDialogs } from "./onlineComics/SourceActionModal";
import SourceManager from "./onlineComics/SourceManager";
import {
  ComicDownloadQueueModal,
  ComicDownloadsToolbarControls,
} from "./onlineComics/ComicDownloads";
import { ComicHomeView, buildComicHubMenuItems } from "./onlineComics/ComicHub";
import { ComicSearchPanelView } from "./onlineComics/ComicSearch";
import {
  ComicBrowseSection,
  ComicExploreToolbar,
} from "./onlineComics/ComicExplore";
import ComicDetail, {
  ComicDetailToolbar,
  ComicReaderSurface,
} from "./onlineComics/ComicDetail";
import "./onlineComics.css";

export { ComicSourceDialogs };

export default function OnlineComics({
  scope,
  navigate,
  onBack,
  resumeSearch,
  local,
  openLocal,
  memory,
  remember,
}: {
  scope: BrowseLocation;
  navigate(scope: BrowseLocation, mode?: NavigationMode): void;
  onBack(): boolean;
  resumeSearch(): boolean;
  local(): void;
  openLocal(item: MediaItem): void;
  openLayout(): void;
  memory: BrowseMemory;
  remember(patch: Partial<BrowseMemory>): void;
}) {
  const ctrl = useOnlineComicsController({
    scope,
    navigate,
    openLocal,
    memory,
    remember,
  });

  return (
    <ReadingPageShell
      ref={ctrl.comicRoot}
      className={`${ctrl.detailPage ? " is-detail-page" : ""}${ctrl.coverFlight.detailFallbackFade ? " is-detail-fallback-fade" : ""}`}
      aria-label="在线漫画"
      onScroll={(event) => {
        if (ctrl.detailPage && ctrl.details)
          ctrl.detailScroll.current.set(
            ctrl.detailKey,
            event.currentTarget.scrollTop,
          );
      }}
      onMouseMove={(event) => {
        const onBackButton =
          event.target instanceof Element &&
          Boolean(
            event.target.closest(".comic-detail-toolbar .comic-detail-back"),
          );
        if (!onBackButton && event.clientX <= 44) ctrl.setComicMenuOpen(true);
        if (!onBackButton) ctrl.searchPanelState.onSearchPointerMove(event);
      }}
      onClickCapture={(event) =>
        ctrl.coverFlight.captureComicCardOrigin(event.target as Element)
      }
      onPointerDownCapture={ctrl.searchPanelState.onSearchPointerDown}
    >
      {ctrl.section === "sourceManager" ? (
        <SourceManager
          sources={ctrl.homeSources}
          refresh={ctrl.refresh}
          close={() => {
            if (!onBack()) ctrl.go({ section: "home" }, "replace");
          }}
        />
      ) : (
        <>
          <ReadingHubMenu
            title="漫画"
            open={ctrl.comicMenuOpen}
            close={() => ctrl.setComicMenuOpen(false)}
            section={ctrl.section}
            items={COMIC_MENU_ITEMS}
            navigate={(key) =>
              key === "search" && resumeSearch()
                ? undefined
                : ctrl.go(
                    {
                      section: key,
                      search: undefined,
                      searchMode: "aggregate",
                      ...(key === "search"
                        ? { comicSearchId: newComicSearchId() }
                        : {}),
                    },
                    "root",
                  )
            }
          />
          {!scope.remoteId && ctrl.section !== "home" && (
            <header className="comic-detail-toolbar">
              <button
                className="text-button comic-detail-back"
                aria-label="返回漫画首页"
                title="返回漫画首页"
                onClick={() => {
                  if (!onBack()) ctrl.go({ section: "home" }, "replace");
                }}
              >
                <ArrowLeft size={17} />
              </button>
              <strong>{ctrl.title}</strong>
              {ctrl.section === "downloads" ? (
                <ComicDownloadsToolbarControls
                  active
                  totalMatches={
                    ctrl.downloadsView.downloadSearchMatches.matches.length
                  }
                  sourceTabs={ctrl.downloadsView.downloadSourceTabs}
                  queueTaskCount={ctrl.queueTaskCount}
                />
              ) : (
                <>
                  <ComicDownloadsToolbarControls
                    active={false}
                    totalMatches={0}
                    sourceTabs={[]}
                    queueTaskCount={0}
                  />
                  <span className="spacer" />
                </>
              )}
              {ctrl.section === "history" && (
                <button
                  className="text-button"
                  disabled={
                    !ctrl.onlineHistory.length && !ctrl.localRecent.length
                  }
                  onClick={() => void ctrl.clearComicHistory()}
                >
                  清空历史
                </button>
              )}
            </header>
          )}
          {!scope.remoteId &&
            ["discover", "categories", "categoryResults"].includes(
              ctrl.section,
            ) && (
              <ComicExploreToolbar
                section={ctrl.section}
                sourceId={ctrl.sourceId}
                current={ctrl.current}
                homeSources={ctrl.homeSources}
                exploreTabs={ctrl.exploreTabs}
                activeExploreTab={ctrl.activeExploreTab}
                needsSource={ctrl.needsSource}
                singleResultPage={ctrl.singleResultPage}
                resultLayout={ctrl.resultLayout}
                resultMode={ctrl.resultMode}
                busy={ctrl.busy}
                parts={ctrl.parts}
                options={ctrl.options}
                setOptions={ctrl.setOptions}
                setExploreIndex={ctrl.setExploreIndex}
                refreshDiscover={ctrl.refreshDiscover}
                saveResultPreference={ctrl.saveResultPreference}
                openSingleSearchPage={ctrl.openSingleSearchPage}
                go={ctrl.go}
              />
            )}
          {ctrl.detailPage && (
            <ComicDetailToolbar
              sourceName={ctrl.sourceName}
              detailStatus={ctrl.detailStatus}
              busy={ctrl.busy}
              onBack={() => {
                if (!onBack())
                  ctrl.go(
                    {
                      remoteId: undefined,
                      remoteKind: undefined,
                      comicChapterId: undefined,
                    },
                    "replace",
                  );
              }}
              onRefresh={() => void ctrl.refreshDetail()}
            />
          )}
          {!scope.remoteId && ctrl.section === "search" && (
            <ComicSearchPanelView
              searchMode={ctrl.searchMode}
              current={ctrl.current}
              hasQuery={!!scope.search}
              displaySearchQuery={ctrl.displaySearchQuery}
              displaySearchOptions={ctrl.displaySearchOptions}
              displayResultLayout={ctrl.displayResultLayout}
              displayResultMode={ctrl.displayResultMode}
              singleResultPage={ctrl.singleResultPage}
              canSearch={ctrl.canSearch}
              visible={ctrl.searchPanelState.searchPanelVisible}
              inputRef={ctrl.searchPanelState.searchInput}
              panelRef={ctrl.searchPanelState.searchPanel}
              searchableSources={ctrl.searchableSources}
              aggregateIds={ctrl.aggregateIds}
              selectAggregateIds={ctrl.setAggregateIds}
              onQueryChange={ctrl.setSearchQueryDraft}
              onOptionsChange={ctrl.setSearchOptionsDraft}
              onSubmit={ctrl.submitSearch}
              onClear={() => {
                ctrl.setSearchQueryDraft("");
                ctrl.go({ search: undefined });
              }}
              onSaveResultPreference={ctrl.saveResultPreference}
            />
          )}
          {ctrl.displayError &&
            !scope.remoteId &&
            !(
              ctrl.singleResultPage &&
              ctrl.displayResultMode === "waterfall" &&
              ctrl.displayCards.length
            ) && (
              <div className="online-error" role="alert">
                {ctrl.displayError}
                <button
                  className="text-button"
                  onClick={() => void ctrl.loadVisiblePage(ctrl.displayPage)}
                >
                  重试
                </button>
              </div>
            )}
          {ctrl.displayBusy && !scope.remoteId && (
            <div
              className={`online-loading${ctrl.section === "search" ? " is-search-loading" : ""}`}
              role="status"
            >
              <LoaderCircle className="spin" size={20} /> 正在加载…
            </div>
          )}
          {ctrl.detailPage ? (
            <ComicDetail
              scope={scope}
              detailKey={ctrl.detailKey}
              detailIdentity={ctrl.detailIdentity}
              sourceName={ctrl.sourceName}
              details={ctrl.details}
              detailStatus={ctrl.detailStatus}
              detailError={ctrl.detailError}
              busy={ctrl.busy}
              detailPreview={ctrl.coverFlight.detailPreview}
              skeletonExitIdentity={ctrl.coverFlight.skeletonExitIdentity}
              follows={ctrl.follows}
              laterIds={ctrl.laterIds}
              taskOf={ctrl.taskOf}
              previewSession={ctrl.previewSession}
              rememberDetailCover={ctrl.coverFlight.rememberDetailCover}
              onSaveDetailScroll={() =>
                ctrl.detailScroll.current.set(
                  ctrl.detailKey,
                  ctrl.comicRoot.current?.scrollTop || 0,
                )
              }
              retryDetail={ctrl.retryDetail}
              openComicTag={ctrl.openComicTag}
              setLater={ctrl.setLater}
              onFollowUpdated={ctrl.onFollowUpdated}
              run={ctrl.run}
              go={ctrl.go}
            />
          ) : ctrl.section === "home" ? (
            <ComicHomeView
              sources={ctrl.sources}
              homeSources={ctrl.homeSources}
              sourceQuickMenuRef={ctrl.sourceQuickMenu}
              sourceQuickBusy={ctrl.sourceQuickBusy}
              onlineHistory={ctrl.onlineHistory}
              localRecent={ctrl.localRecent}
              laterItems={ctrl.laterItems}
              laterIds={ctrl.laterIds}
              localLibrary={ctrl.localLibrary}
              follows={ctrl.follows}
              followItems={ctrl.followItems}
              downloaded={ctrl.downloaded}
              latestDownloadedCards={ctrl.downloadsView.latestDownloadedCards}
              downloadQueueGroups={ctrl.downloadQueueGroups}
              busy={ctrl.busy}
              go={ctrl.go}
              resumeSearch={resumeSearch}
              local={local}
              openLocal={openLocal}
              openHubItem={ctrl.openHubItem}
              readDownloaded={ctrl.readDownloaded}
              setLater={ctrl.setLater}
              openHubMenu={ctrl.openHubMenu}
              setQuickSourceEnabled={ctrl.setQuickSourceEnabled}
              setAllQuickSourcesEnabled={ctrl.setAllQuickSourcesEnabled}
              reorderHomeSources={ctrl.reorderHomeSources}
              checkFollowing={ctrl.checkFollowing}
            />
          ) : (
            <ComicBrowseSection
              ctrl={ctrl}
              scope={scope}
              memory={memory}
              remember={remember}
            />
          )}
          {scope.remoteKind === "chapter" && ctrl.reader && (
            <ComicReaderSurface
              scope={scope}
              reader={ctrl.reader}
              onBack={onBack}
              go={ctrl.go}
            />
          )}
        </>
      )}
      <ComicSourceDialogs
        pageKey={`${ctrl.section}:${scope.providerId || ""}:${scope.remoteId || ""}:${scope.remoteKind || ""}:${scope.comicChapterId || ""}:${scope.search || ""}`}
      />
      {ctrl.hubMenu && (
        <HubContextMenu
          items={buildComicHubMenuItems({
            item: ctrl.hubMenu.item,
            tasks: ctrl.tasks,
            follows: ctrl.follows,
            onlineFavorites: ctrl.onlineFavorites,
            laterIds: ctrl.laterIds,
            open: ctrl.open,
            run: ctrl.run,
            setLater: ctrl.setLater,
            refresh: ctrl.refresh,
            toggleFollow: ctrl.toggleFollow,
          })}
          point={ctrl.hubMenu}
          close={() => ctrl.setHubMenu(undefined)}
        />
      )}
      {ctrl.downloadQueueOpen && (
        <ComicDownloadQueueModal
          groups={ctrl.downloadQueueGroups}
          close={() => ctrl.setDownloadQueueOpen(false)}
          run={ctrl.run}
        />
      )}
    </ReadingPageShell>
  );
}
