import { Search, Settings } from "lucide-react";
import type { ReactNode } from "react";
import type { BrowseMemory } from "../../../shared/types";
import { availableScope } from "../layouts/memory";
import WallMenu, { openWallSearch } from "../layouts/WallMenu";
import MusicSources from "../music/MusicSources";
import styles from "./AppShell.module.css";
import type { LibrarySession } from "./useLibrarySession";
import type { NavigationController } from "./useNavigationController";

export function buildContentNavigation(
  nav: NavigationController,
  session: LibrarySession,
): ReactNode {
  const { scope, memory, currentType, searchTerm, key, overlay } = nav;
  const {
    libraries,
    remoteMusic,
    wallView,
    musicWall,
    wallFilter,
    title,
  } = session;

  function submitWallSearch(value: string) {
    nav.navigate(
      remoteMusic
        ? {
            ...scope,
            section: "search",
            remoteId: undefined,
            remoteKind: undefined,
            search: value,
          }
        : {
            view: scope.libraryId ? "library" : "type",
            libraryId: scope.libraryId,
            type: currentType,
            search: value,
          },
      true,
      false,
      remoteMusic ? "push" : "replace",
    );
  }

  const basicContentNavigation =
    currentType === "music" &&
    (musicWall || (scope.view !== "favorites" && scope.view !== "recent")) ? (
      <div className={`content-navigation-body ${styles.contentNavigationBody}`}>
        <MusicSources
          wall={musicWall && remoteMusic}
          filter={wallFilter}
          submitSearch={submitWallSearch}
          settings={() => nav.setOverlay("settings")}
          scope={scope}
          navigate={nav.navigate}
          local={() => {
            const members = libraries.filter((lib) => lib.type === "music");
            nav.navigate(
              members.length === 1
                ? {
                    view: "library",
                    type: "music",
                    libraryId: members[0].id,
                  }
                : { view: "libraries", type: "music" },
            );
          }}
          accountOpen={overlay === "music-account"}
          account={() => nav.setOverlay("music-account")}
          closeAccount={nav.closeOverlay}
        />
      </div>
    ) : null;

  if (wallView && scope.view !== "libraries" && (!musicWall || !remoteMusic)) {
    return (
      <div className={`content-navigation-body ${styles.contentNavigationBody}`}>
        <WallMenu
          identity={key + ":" + searchTerm}
          title={title}
          music={musicWall}
          filter={wallFilter}
          submit={submitWallSearch}
        >
          <strong className="music-wall-heading">书库</strong>
          {musicWall && (
            <div
              className="music-source-tabs"
              role="group"
              aria-label="音乐来源"
            >
              <button className="active" aria-pressed="true">
                本地
              </button>
              <button
                aria-pressed="false"
                onClick={() =>
                  nav.navigate(
                    availableScope({
                      view: "music",
                      type: "music",
                      musicSource: "online",
                      providerId:
                        localStorage.getItem("music:active-provider") ??
                        "netease",
                      section: "discover",
                    }),
                  )
                }
              >
                在线
              </button>
            </div>
          )}
          <nav className="music-wall-sections" aria-label="墙面栏目">
            <button
              aria-label="切换媒体库"
              onClick={() => nav.setOverlay("libraries")}
            >
              {title}
            </button>
            {scope.folder && (
              <button aria-label="返回上级文件夹" onClick={nav.goParent}>
                上一级
              </button>
            )}
            <button onClick={() => nav.setOverlay("folders")}>文件夹</button>
            <button
              onClick={() =>
                nav.navigate({
                  view: "favorites",
                  type: currentType,
                  localOnly: true,
                })
              }
            >
              {musicWall ? "我喜欢的音乐" : "收藏"}
            </button>
          </nav>
          <div className="music-wall-bottom">
            <select
              aria-label="排序方式"
              value={memory.sort}
              onChange={(e) =>
                nav.changeSort(e.target.value as BrowseMemory["sort"])
              }
            >
              <option value="added">最近添加</option>
              <option value="name">名称</option>
              <option value="recent">最近打开</option>
            </select>
            {wallFilter.query && (
              <button
                aria-label="清除当前视图过滤"
                onClick={() => wallFilter.update("")}
              >
                {wallFilter.query} ×
              </button>
            )}
            {searchTerm && (
              <button
                aria-label="清除搜索"
                onClick={() =>
                  nav.navigate(
                    { ...scope, search: undefined },
                    true,
                    false,
                    "replace",
                  )
                }
              >
                {searchTerm} ×
              </button>
            )}
            <div className="music-wall-tools">
              <button aria-label="墙面搜索" onClick={() => openWallSearch()}>
                <Search size={20} />
              </button>
              <button
                aria-label="墙面设置"
                onClick={() => nav.setOverlay("settings")}
              >
                <Settings size={20} />
              </button>
            </div>
          </div>
        </WallMenu>
      </div>
    );
  }

  return basicContentNavigation;
}
