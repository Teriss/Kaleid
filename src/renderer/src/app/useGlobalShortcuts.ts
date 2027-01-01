import { useEffect } from "react";
import { isTextEntryTarget } from "../desktopInteraction";
import { openWallSearch } from "../layouts/WallMenu";
import { isRemote } from "../music/catalog";
import {
  isPlaybackSpaceShortcut,
  shouldPreventPlaybackSpace,
} from "../playbackSpace";
import { report, usePlayback } from "../store";
import { renameBaseName } from "./types";
import type { LibrarySession } from "./useLibrarySession";
import type { MediaActions } from "./useMediaActions";
import type { NavigationController } from "./useNavigationController";

export function useGlobalShortcuts(
  nav: NavigationController,
  session: LibrarySession,
  actions: MediaActions,
) {
  // Capture-phase mouse back/forward, Alt+Left/Right, Escape for music overlays,
  // and native video back events.
  useEffect(() => {
    const typing = (event: Event) =>
      (event.target as HTMLElement)?.closest(
        "input,textarea,select,[contenteditable=true]",
      );
    const mouseDown = (event: MouseEvent) => {
      if (event.button === 3 || event.button === 4) event.preventDefault();
    };
    const mouseUp = (event: MouseEvent) => {
      if (event.button !== 3 && event.button !== 4) return;
      event.preventDefault();
      if (event.button === 3) nav.backRef.current();
    };
    const keyboard = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !document.querySelector(
          "dialog[open],.music-quick-panel,.music-platform-menu[open]",
        ) &&
        (usePlayback.getState().queueVisible ||
          nav.snapshotRef.current().musicExpanded)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        nav.closeSurfaceRef.current();
        return;
      }
      if (
        typing(event) ||
        !event.altKey ||
        !["ArrowLeft", "ArrowRight"].includes(event.key)
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === "ArrowLeft") nav.backRef.current();
    };
    window.addEventListener("mousedown", mouseDown, true);
    window.addEventListener("mouseup", mouseUp, true);
    window.addEventListener("keydown", keyboard, true);
    const videoNavigate = (event: Event) => {
      if ((event as CustomEvent).detail === "back") nav.backRef.current();
    };
    window.addEventListener("video:navigate", videoNavigate);
    return () => {
      window.removeEventListener("mousedown", mouseDown, true);
      window.removeEventListener("mouseup", mouseUp, true);
      window.removeEventListener("keydown", keyboard, true);
      window.removeEventListener("video:navigate", videoNavigate);
    };
  }, []);

  // Bubble-phase Escape for clearing focus or navigating back.
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.isComposing ||
        event.defaultPrevented ||
        document.querySelector("dialog[open]")
      )
        return;
      setTimeout(() => {
        if (event.defaultPrevented) return;
        event.preventDefault();
        if (actions.focusedEntry) {
          actions.clearFocus();
          return;
        }
        nav.goBack();
      }, 0);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [actions.focusedEntry]);

  // Browse keyboard shortcuts: search, file actions, layout open, playback Space.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (nav.scope.view === "comic" || nav.scope.view === "novel") return;
      const target = event.target as HTMLElement;
      const typing =
        isTextEntryTarget(event.target) || !!target?.closest("select");
      if (
        (event.ctrlKey || event.metaKey) &&
        ["k", "f"].includes(event.key.toLowerCase()) &&
        !actions.viewer &&
        !nav.playerExpanded &&
        (!document.querySelector("dialog[open]") || nav.overlay === "search") &&
        (!typing || nav.overlay === "search")
      ) {
        event.preventDefault();
        if (session.wallView) {
          openWallSearch();
          return;
        }
        nav.setOverlay("search");
        requestAnimationFrame(() => {
          nav.searchInput.current?.focus();
          nav.searchInput.current?.select();
        });
        return;
      }
      if (session.musicWall && !typing && event.key === "/" && !actions.blocked) {
        event.preventDefault();
        window.dispatchEvent(
          new CustomEvent("wall:search", { detail: "search" }),
        );
        return;
      }
      if (event.key === "Escape" && actions.contextMenu) {
        event.preventDefault();
        actions.setContextMenu(null);
        return;
      }
      if (
        !typing &&
        actions.contextMenu &&
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "c" &&
        actions.focusedCount
      ) {
        event.preventDefault();
        void actions.copyFocused().catch(report);
        return;
      }
      if (
        !typing &&
        actions.contextMenu &&
        event.key === "F2" &&
        actions.focusedCount === 1 &&
        !isRemote(actions.contextMenu.item) &&
        !actions.isProtectedRoot(actions.contextMenu.item)
      ) {
        event.preventDefault();
        actions.setRenameItem(actions.contextMenu.item);
        actions.setRenameValue(renameBaseName(actions.contextMenu.item));
        actions.setContextMenu(null);
        return;
      }
      if (
        !typing &&
        actions.contextMenu &&
        event.key === "Delete" &&
        actions.focusedCount
      ) {
        event.preventDefault();
        void actions.openTrashConfirmation();
        actions.setContextMenu(null);
        return;
      }
      if (
        event.key === "Escape" &&
        !document.querySelector("dialog[open]") &&
        !nav.queueVisible &&
        nav.playerExpanded
      ) {
        nav.closeSurface(() => usePlayback.setState({ expanded: false }));
        event.preventDefault();
      }
      if (!typing && !actions.blocked) {
        if (
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === "a"
        ) {
          event.preventDefault();
        } else if (
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === "c" &&
          actions.focusedCount
        ) {
          event.preventDefault();
          void actions.copyFocused().catch(report);
        } else if (event.key === "Delete" && actions.focusedCount) {
          event.preventDefault();
          void actions.openTrashConfirmation();
          actions.setContextMenu(null);
        } else if (event.key === "F2" && actions.focusedCount === 1) {
          event.preventDefault();
          const item = actions.focused?.item;
          if (item && !isRemote(item) && !actions.isProtectedRoot(item)) {
            actions.setRenameItem(item);
            actions.setRenameValue(renameBaseName(item));
          }
        } else if (
          event.key === "Enter" &&
          actions.focusedCount === 1 &&
          ["grid", "gallery", "verticalGallery"].includes(nav.memory.layout)
        ) {
          event.preventDefault();
          if (actions.focused)
            void actions.open(actions.focused.item, actions.focused.index);
        } else if (event.key === "Escape" && actions.focusedCount) {
          if (!["bravais", "spatial"].includes(nav.memory.layout))
            event.preventDefault();
          actions.clearFocus();
        }
      }
      if (
        shouldPreventPlaybackSpace(event) &&
        !actions.viewer &&
        !nav.overlay &&
        !nav.createType &&
        !nav.manage &&
        (!actions.blocked ||
          (nav.playerExpanded &&
            !actions.contextMenu &&
            !actions.trashOpen &&
            !actions.renameItem)) &&
        usePlayback.getState().track
      ) {
        const shouldToggle = isPlaybackSpaceShortcut(event);
        event.preventDefault();
        if (shouldToggle) usePlayback.getState().toggle();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    actions.viewer,
    nav.overlay,
    nav.createType,
    nav.manage,
    nav.playerExpanded,
    actions.blocked,
    actions.focusKey,
    actions.focusedCount,
    session.media.total,
    actions.focused,
    actions.contextMenu,
    nav.scope.view,
    nav.scope.folder,
    nav.scope.libraryId,
    nav.activeLibrary,
    actions.copyFocused,
    actions.open,
    nav.goParent,
    actions.clearFocus,
    actions.openTrashConfirmation,
    nav.memory.layout,
  ]);
}
