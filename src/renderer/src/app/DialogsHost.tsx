import { lazy, Suspense } from "react";
import {
  ArrowUpRight,
  BookmarkPlus,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  Folder,
  FolderOpen,
  Heart,
  List,
  MoreHorizontal,
  PanelsTopLeft,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { BrowseMemory } from "../../../shared/types";
import {
  Cover,
  IconButton,
  LibraryModal,
  Modal,
  TYPES,
  typeInfo,
} from "../components";
import { isRemote } from "../music/catalog";
import { act, report, useApp, usePlayback } from "../store";
import { LAYOUTS, renameBaseName } from "./types";
import type { LibrarySession } from "./useLibrarySession";
import type { MediaActions } from "./useMediaActions";
import type { NavigationController } from "./useNavigationController";

const ComicLibraryPanel = lazy(() => import("../ComicLibraryPanel"));
const SettingsPanel = lazy(() => import("../SettingsPanel"));

interface DialogsHostProps {
  nav: NavigationController;
  session: LibrarySession;
  actions: MediaActions;
}

export default function DialogsHost({
  nav,
  session,
  actions,
}: DialogsHostProps) {
  const { libraries, scans } = useApp();
  const {
    scope,
    memory,
    overlay,
    settingsSection,
    createType,
    manage,
    search,
    searchTerm,
    searchInput,
    activeLibrary,
    currentType,
    layoutsForView,
  } = nav;
  const { remoteMusic, media, loadedItems, folders } = session;
  const {
    contextMenu,
    focusedCount,
    renameItem,
    renameValue,
    trashOpen,
    trashPreview,
    comicOrganizer,
  } = actions;

  return (
    <>
      {contextMenu && (
        <div
          className="context-dismiss"
          onMouseDown={() => actions.setContextMenu(null)}
          onContextMenu={(event) => event.preventDefault()}
        >
          <div
            className="media-context-menu"
            role="menu"
            aria-label="文件操作"
            style={{ left: contextMenu.x, top: contextMenu.y }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="context-heading">{contextMenu.item.title}</div>
            {contextMenu.item.type === "comic" && !contextMenu.item.kind && (
              <button
                role="menuitem"
                onClick={() => {
                  const item = contextMenu.item;
                  actions.setContextMenu(null);
                  void window.media.comicHub
                    .set("readLater", { kind: "local", mediaId: item.id }, true)
                    .then(() => useApp.getState().notify("已加入稍后阅读"))
                    .catch(report);
                }}
              >
                <BookmarkPlus size={15} />
                <span>加入稍后阅读</span>
              </button>
            )}
            {contextMenu.item.type === "music" && !contextMenu.item.kind && (
              <>
                {[true, false].map((next) => (
                  <button
                    key={String(next)}
                    role="menuitem"
                    onClick={() => {
                      const p = usePlayback.getState(),
                        item = contextMenu.item;
                      const ids = p.queueIds.filter((id) => id !== item.id);
                      ids.splice(
                        next
                          ? Math.max(0, ids.indexOf(p.track?.id ?? "") + 1)
                          : ids.length,
                        0,
                        item.id,
                      );
                      usePlayback.setState({
                        queue: [
                          ...p.queue.filter((row) => row.id !== item.id),
                          item,
                        ],
                      });
                      p.setQueueIds(ids);
                      actions.setContextMenu(null);
                    }}
                  >
                    <List size={15} />
                    <span>{next ? "下一首播放" : "添加到播放队列"}</span>
                  </button>
                ))}
              </>
            )}
            {focusedCount === 1 && (
              <button
                role="menuitem"
                onClick={() => {
                  actions.setContextMenu(null);
                  void actions.open(contextMenu.item, contextMenu.index);
                }}
              >
                {contextMenu.item.kind === "folder" ? (
                  <FolderOpen size={15} />
                ) : (
                  <ArrowUpRight size={15} />
                )}
                <span>
                  {contextMenu.item.kind === "folder"
                    ? "进入文件夹"
                    : "应用内打开"}
                </span>
              </button>
            )}
            {focusedCount === 1 && !isRemote(contextMenu.item) && (
              <button
                role="menuitem"
                onClick={() => {
                  const item = contextMenu.item;
                  actions.setContextMenu(null);
                  void window.media.openExternal(item.id).catch(report);
                }}
              >
                <ExternalLink size={15} />
                <span>
                  {contextMenu.item.kind === "folder" ||
                  contextMenu.item.ext === "folder"
                    ? "在资源管理器中打开"
                    : "使用系统默认程序打开"}
                </span>
              </button>
            )}
            {!isRemote(contextMenu.item) && (
              <>
                <button
                  role="menuitem"
                  onClick={() => void actions.copyFocused()}
                >
                  <Copy size={15} />
                  <span>
                    {contextMenu.item.kind === "folder"
                      ? "复制文件夹"
                      : "复制文件"}
                  </span>
                  <kbd>Ctrl+C</kbd>
                </button>
                <button
                  role="menuitem"
                  onClick={() => void actions.copyFocused(true)}
                >
                  <Copy size={15} />
                  <span>复制路径</span>
                </button>
                {focusedCount === 1 && (
                  <button
                    role="menuitem"
                    onClick={() => {
                      const id = contextMenu.item.id;
                      actions.setContextMenu(null);
                      void window.media.reveal(id).catch(report);
                    }}
                  >
                    <FolderOpen size={15} />
                    <span>
                      {contextMenu.item.kind === "folder" ||
                      contextMenu.item.ext === "folder"
                        ? "定位文件夹"
                        : "在资源管理器中显示"}
                    </span>
                  </button>
                )}
                {focusedCount === 1 &&
                  !actions.isProtectedRoot(contextMenu.item) && (
                    <button
                      role="menuitem"
                      onClick={() => {
                        actions.setRenameItem(contextMenu.item);
                        actions.setRenameValue(renameBaseName(contextMenu.item));
                        actions.setContextMenu(null);
                      }}
                    >
                      <Pencil size={15} />
                      <span>重命名</span>
                      <kbd>F2</kbd>
                    </button>
                  )}
              </>
            )}
            {focusedCount === 1 && !contextMenu.item.kind && (
              <button
                role="menuitem"
                onClick={() => {
                  actions.favorite(contextMenu.item);
                  actions.setContextMenu(null);
                }}
              >
                <Heart size={15} />
                <span>{contextMenu.item.favorite ? "取消收藏" : "收藏"}</span>
              </button>
            )}
            {contextMenu.item.type === "comic" && !contextMenu.item.kind && (
              <button
                role="menuitem"
                onClick={() => {
                  actions.setComicOrganizer(contextMenu.item);
                  actions.setContextMenu(null);
                }}
              >
                <PanelsTopLeft size={15} />
                <span>设为作品／整理章节</span>
              </button>
            )}
            <div className="context-separator" />
            {!isRemote(contextMenu.item) &&
              !actions.isProtectedRoot(contextMenu.item) && (
                <button
                  role="menuitem"
                  className="danger"
                  onClick={() => void actions.openTrashConfirmation()}
                >
                  <Trash2 size={15} />
                  <span>移到回收站</span>
                  <kbd>Delete</kbd>
                </button>
              )}
          </div>
        </div>
      )}
      {renameItem && (
        <Modal
          title="重命名"
          close={() => actions.setRenameItem(null)}
          className="rename-modal"
        >
          <form
            className="rename-form"
            onSubmit={(event) => void actions.submitRename(event)}
          >
            <label htmlFor="rename-entry">新名称</label>
            <input
              id="rename-entry"
              autoFocus
              value={renameValue}
              onChange={(event) => actions.setRenameValue(event.target.value)}
            />
            <footer>
              <button
                type="button"
                className="button secondary"
                onClick={() => actions.setRenameItem(null)}
              >
                取消
              </button>
              <button className="button primary" type="submit">
                保存
              </button>
            </footer>
          </form>
        </Modal>
      )}
      {trashOpen && (
        <Modal
          title="移到回收站？"
          close={() => actions.setTrashOpen(false)}
          className="confirm-modal"
        >
          <div className="confirm-content">
            <Trash2 size={20} />
            <div>
              <p>
                将所选 {focusedCount}{" "}
                项移到系统回收站。文件夹会连同其中全部内容一起移动。
              </p>
              <ul>
                {trashPreview.map((entry, index) => (
                  <li key={`${entry.title}:${index}`}>
                    <span>
                      {entry.isDirectory ? <Folder size={13} /> : null}
                      {entry.title}
                    </span>
                    <small>
                      {entry.isDirectory ? "文件夹及其内容" : "文件"}
                    </small>
                  </li>
                ))}
              </ul>
              {focusedCount > trashPreview.length && (
                <small>以及其他 {focusedCount - trashPreview.length} 项</small>
              )}
            </div>
          </div>
          <footer>
            <button
              className="button secondary"
              onClick={() => actions.setTrashOpen(false)}
            >
              取消
            </button>
            <button
              className="button danger-button"
              onClick={() => void actions.trashFocused().catch(report)}
            >
              移到回收站
            </button>
          </footer>
        </Modal>
      )}
      {comicOrganizer !== undefined && (
        <Suspense fallback={null}>
          <ComicLibraryPanel
            initialItem={comicOrganizer ?? undefined}
            close={() => actions.setComicOrganizer(undefined)}
            onRead={(item) => {
              actions.setComicOrganizer(undefined);
              void actions.open(item, 0).catch(report);
            }}
          />
        </Suspense>
      )}
      {overlay === "libraries" && (
        <Modal
          title="媒体库"
          close={nav.closeOverlay}
          className="library-picker"
        >
          <div className="library-picker-list">
            {TYPES.filter(
              (type) => !currentType || type.id === currentType,
            ).map((type) => {
              const members = libraries.filter((lib) => lib.type === type.id);
              return members.length ? (
                <section key={type.id}>
                  <h3>{type.name}</h3>
                  {members.map((lib) => (
                    <div className="library-choice" key={lib.id}>
                      <button
                        onClick={() =>
                          nav.navigate({ view: "library", libraryId: lib.id })
                        }
                      >
                        <type.icon size={18} />
                        <span>{lib.name}</span>
                        {scope.libraryId === lib.id && <Check size={14} />}
                      </button>
                      <IconButton
                        label={`管理 ${lib.name}`}
                        onClick={() => {
                          nav.setOverlay(null);
                          nav.setManage(lib);
                        }}
                      >
                        <MoreHorizontal size={16} />
                      </IconButton>
                    </div>
                  ))}
                </section>
              ) : null;
            })}
          </div>
          <footer>
            <button
              className="text-button"
              onClick={() => {
                nav.setOverlay(null);
                nav.setCreateType(currentType ?? "image");
              }}
            >
              <Plus size={15} />
              添加媒体库
            </button>
            <span className="spacer" />
            {activeLibrary && (
              <IconButton
                label="重新扫描媒体库"
                disabled={scans[activeLibrary.id]?.status === "scanning"}
                onClick={() =>
                  void act(() => window.media.scan(activeLibrary.id))
                }
              >
                <RefreshCw size={16} />
              </IconButton>
            )}
          </footer>
        </Modal>
      )}
      {overlay === "layout" && (
        <Modal
          title="显示方式"
          close={nav.closeOverlay}
          className="layout-picker"
        >
          <div className="layout-options">
            {LAYOUTS.filter((layout) => layoutsForView.includes(layout.id)).map(
              (layout) => (
                <button
                  key={layout.id}
                  className={`layout-option ${memory.layout === layout.id ? "selected" : ""}`}
                  aria-label={`切换到${layout.label}`}
                  onClick={() => nav.changeLayout(layout.id)}
                >
                  <span className={`layout-preview preview-${layout.id}`}>
                    {Array.from({ length: 7 }, (_, index) => (
                      <i key={index} />
                    ))}
                  </span>
                  <span>{layout.label}</span>
                  {memory.layout === layout.id && <Check size={14} />}
                </button>
              ),
            )}
          </div>
          {(scope.view === "library" || scope.view === "type") && (
            <div className="layout-browse-options">
              <label htmlFor="browse-sort">排序方式</label>
              <select
                id="browse-sort"
                value={memory.sort}
                onChange={(event) =>
                  nav.changeSort(event.target.value as BrowseMemory["sort"])
                }
              >
                <option value="added">最近添加</option>
                <option value="name">名称</option>
                <option value="recent">最近打开</option>
              </select>
            </div>
          )}
          {currentType === "comic" && scope.view === "library" && (
            <button
              type="button"
              className="layout-comic-organizer"
              onClick={() => {
                nav.setOverlay(null);
                actions.setComicOrganizer(null);
              }}
            >
              <PanelsTopLeft size={17} />
              <span>漫画作品与章节</span>
              <ChevronRight size={15} />
            </button>
          )}
        </Modal>
      )}
      {overlay === "search" && (
        <Modal title="搜索" close={nav.closeOverlay} className="search-panel">
          <div className="search-field">
            <Search size={17} />
            <input
              ref={searchInput}
              aria-label="搜索媒体"
              autoFocus
              placeholder={remoteMusic ? "搜索歌曲" : "搜索媒体"}
              value={search}
              onChange={(event) => nav.setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  nav.setSearchTerm(search.trim());
                  nav.setOverlay(null);
                }
              }}
            />
            {search && (
              <IconButton
                label="清除搜索内容"
                onClick={() => {
                  nav.setSearch("");
                  nav.setSearchTerm("");
                }}
              >
                <X size={14} />
              </IconButton>
            )}
          </div>
          {searchTerm && (
            <div className="search-results">
              {loadedItems.slice(0, 8).map((item) => (
                <button
                  key={item.id}
                  onClick={() => {
                    const index = loadedItems.indexOf(item);
                    nav.setOverlay(null);
                    void actions.open(item, index);
                  }}
                >
                  <Cover item={item} />
                  <span>{item.title}</span>
                  <small>{typeInfo(item.type).name}</small>
                </button>
              ))}
              {!media.total && <p>没有匹配的媒体</p>}
            </div>
          )}
          <footer>
            <span className="muted">
              {activeLibrary
                ? activeLibrary.name
                : remoteMusic
                  ? scope.musicSource === "navidrome"
                    ? "Navidrome"
                    : "当前在线音乐"
                  : "全部媒体"}
              {searchTerm ? ` · ${media.total} 项` : ""}
            </span>
            <span className="spacer" />
            <button
              className="text-button"
              onClick={() => {
                nav.setSearchTerm(search.trim());
                nav.setOverlay(null);
              }}
            >
              查看结果
            </button>
          </footer>
        </Modal>
      )}
      {overlay === "folders" && (
        <Modal
          title="文件夹"
          close={nav.closeOverlay}
          className="folder-picker"
        >
          <div className="folder-choices">
            {folders.length ? (
              folders.map((folder) => (
                <button
                  key={folder.path}
                  title={folder.path}
                  onClick={() => void actions.openFolderChoice(folder.path)}
                >
                  <FolderOpen size={16} />
                  <span>{folder.path}</span>
                  <small>{folder.count}</small>
                </button>
              ))
            ) : (
              <p className="muted">暂无文件夹</p>
            )}
          </div>
        </Modal>
      )}
      {overlay === "settings" && (
        <Suspense fallback={null}>
          <SettingsPanel
            close={nav.closeOverlay}
            section={settingsSection}
            onSectionChange={nav.setSettingsSection}
          />
        </Suspense>
      )}
      {createType && (
        <LibraryModal
          initialType={createType}
          onSaved={(lib) => {
            nav.setCreateType(null);
            nav.navigate({ view: "library", libraryId: lib.id, type: lib.type });
          }}
          close={() => nav.closeSurface(() => nav.setCreateType(null))}
        />
      )}
      {manage && (
        <LibraryModal
          library={manage}
          close={() => nav.closeSurface(() => nav.setManage(null))}
        />
      )}
    </>
  );
}
