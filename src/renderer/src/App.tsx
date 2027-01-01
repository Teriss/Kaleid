import { useRef } from "react";
import AppShell from "./app/AppShell";
import { useGlobalShortcuts } from "./app/useGlobalShortcuts";
import {
  useLibrarySession,
  type LibrarySessionBridge,
} from "./app/useLibrarySession";
import { useMediaActions } from "./app/useMediaActions";
import {
  useNavigationController,
  type NavigationBridge,
} from "./app/useNavigationController";

type CombinedBridge = NavigationBridge & LibrarySessionBridge;

export default function App() {
  const noopSetState = () => {};
  const bridgeRef = useRef<CombinedBridge>({
    booted: false,
    viewer: null,
    setViewer: noopSetState,
    inlineVideo: undefined,
    activeVideo: undefined,
    setVideoPlayback: noopSetState,
    setVideoPiPReason: noopSetState,
    cardVideoRef: { current: null },
    setCardVideo: noopSetState,
    stopCardPlayback: noopSetState,
    closeViewer: noopSetState,
    setFocusedEntry: noopSetState,
    contextMenu: null,
    setContextMenu: noopSetState,
    trashOpen: false,
    setTrashOpen: noopSetState,
    renameItem: null,
    setRenameItem: noopSetState,
  });

  const nav = useNavigationController(bridgeRef);
  const session = useLibrarySession(nav, bridgeRef);
  const actions = useMediaActions(nav, session);

  bridgeRef.current = {
    booted: session.booted,
    viewer: actions.viewer,
    setViewer: actions.setViewer,
    inlineVideo: actions.inlineVideo,
    activeVideo: actions.activeVideo,
    setVideoPlayback: actions.setVideoPlayback,
    setVideoPiPReason: actions.setVideoPiPReason,
    cardVideoRef: actions.cardVideoRef,
    setCardVideo: actions.setCardVideo,
    stopCardPlayback: actions.stopCardPlayback,
    closeViewer: actions.closeViewer,
    setFocusedEntry: actions.setFocusedEntry,
    contextMenu: actions.contextMenu,
    setContextMenu: actions.setContextMenu,
    trashOpen: actions.trashOpen,
    setTrashOpen: actions.setTrashOpen,
    renameItem: actions.renameItem,
    setRenameItem: actions.setRenameItem,
  };

  nav.useTransitionSync(session.media, session.wallView);
  nav.usePersistenceSync(
    session.booted,
    session.media.ready,
    actions.viewer?.item.id,
  );
  useGlobalShortcuts(nav, session, actions);

  return <AppShell nav={nav} session={session} actions={actions} />;
}
