import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type {
  ComicCardOrigin,
  ComicDetailPreview,
  ComicTransitionRect,
} from "./shared";

export function useComicCoverFlight({
  comicRoot,
  detailPage,
  detailIdentity,
  detailsCover,
  remoteKind,
  remoteId,
  reducedMotion,
}: {
  comicRoot: RefObject<HTMLElement | null>;
  detailPage: boolean;
  detailIdentity: string;
  detailsCover?: string;
  remoteKind?: string;
  remoteId?: string;
  reducedMotion: boolean;
}) {
  const cardOrigin = useRef<ComicCardOrigin | null>(null);
  const detailPreview = useRef<ComicDetailPreview | null>(null);
  const previousDetailPage = useRef(false);
  const previousRemoteKind = useRef(remoteKind);
  const lastDetailCover = useRef<ComicCardOrigin | null>(null);
  const enteringDetailIdentity = useRef<string | null>(null);
  const activeComicFlight = useRef<{
    node: HTMLImageElement;
    target: HTMLElement;
    originalVisibility: string;
    animation?: Animation;
  } | null>(null);
  const comicFlightToken = useRef(0);
  const comicFlightFrame = useRef<number | undefined>(undefined);
  const detailSkeletonExitKey = useRef<string | null>(null);
  const detailSkeletonExitTimer = useRef<number | undefined>(undefined);
  const detailFallbackFadeTimer = useRef<number | undefined>(undefined);
  const [skeletonExitIdentity, setSkeletonExitIdentity] = useState<
    string | null
  >(null);
  const [detailFallbackFade, setDetailFallbackFade] = useState(false);

  const finishDetailSkeleton = (key: string) => {
    if (detailSkeletonExitTimer.current != null)
      window.clearTimeout(detailSkeletonExitTimer.current);
    if (reducedMotion) {
      detailSkeletonExitKey.current = null;
      setSkeletonExitIdentity(null);
      detailSkeletonExitTimer.current = undefined;
      return;
    }
    detailSkeletonExitKey.current = key;
    setSkeletonExitIdentity(key);
    detailSkeletonExitTimer.current = window.setTimeout(() => {
      if (detailSkeletonExitKey.current !== key) return;
      detailSkeletonExitKey.current = null;
      setSkeletonExitIdentity(null);
      detailSkeletonExitTimer.current = undefined;
    }, 240);
  };

  function rememberDetailCover(image: HTMLImageElement) {
    if (!image.complete || image.naturalWidth <= 0) return;
    const rect = image.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    lastDetailCover.current = {
      identity: detailIdentity,
      cover: image.currentSrc || image.src,
      rect: {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      },
    };
  }

  function captureComicCardOrigin(target: Element) {
    const hubCover = target.closest<HTMLElement>(".comic-hub-cover");
    const hubCard = hubCover?.closest<HTMLElement>(".comic-hub-card");
    const poster = target.closest<HTMLElement>(".poster");
    const node = hubCover || poster;
    const identity =
      hubCard?.dataset.comicTransitionId || poster?.dataset.mediaId || "";
    const rect = node?.getBoundingClientRect();
    const image = node?.querySelector<HTMLImageElement>("img");
    const cover =
      image?.complete && image.naturalWidth > 0
        ? image.currentSrc || image.src
        : "";
    cardOrigin.current =
      node && rect && rect.width > 0 && rect.height > 0
        ? {
            identity,
            cover,
            rect: {
              left: rect.left,
              top: rect.top,
              width: rect.width,
              height: rect.height,
            },
          }
        : null;
  }

  function showDetailFallbackFade() {
    if (reducedMotion) return;
    if (detailFallbackFadeTimer.current != null)
      window.clearTimeout(detailFallbackFadeTimer.current);
    setDetailFallbackFade(true);
    detailFallbackFadeTimer.current = window.setTimeout(() => {
      setDetailFallbackFade(false);
      detailFallbackFadeTimer.current = undefined;
    }, 280);
  }

  function clearComicFlight() {
    comicFlightToken.current++;
    const flight = activeComicFlight.current;
    activeComicFlight.current = null;
    if (!flight) return;
    flight.animation?.cancel();
    if (flight.target.isConnected)
      flight.target.style.visibility = flight.originalVisibility;
    flight.node.remove();
  }

  function flyComicCover(
    src: string,
    from: ComicTransitionRect,
    target: HTMLElement,
  ) {
    if (reducedMotion) return;
    if (!src || !target.isConnected || from.width <= 0 || from.height <= 0) {
      showDetailFallbackFade();
      return;
    }
    clearComicFlight();
    const token = comicFlightToken.current;
    const image = document.createElement("img");
    image.className = "comic-detail-cover-flight";
    Object.assign(image.style, {
      left: `${from.left}px`,
      top: `${from.top}px`,
      width: `${from.width}px`,
      height: `${from.height}px`,
      borderRadius: "10px",
    });
    const flight = {
      node: image,
      target,
      originalVisibility: target.style.visibility,
      animation: undefined as Animation | undefined,
    };
    let imageHandled = false;
    activeComicFlight.current = flight;
    const finishWithoutFlight = (fade: boolean) => {
      if (
        comicFlightToken.current !== token ||
        activeComicFlight.current !== flight
      )
        return;
      activeComicFlight.current = null;
      image.remove();
      if (fade) showDetailFallbackFade();
    };
    image.onload = () => {
      if (imageHandled) return;
      imageHandled = true;
      if (
        comicFlightToken.current !== token ||
        activeComicFlight.current !== flight
      )
        return;
      if (image.naturalWidth <= 0) {
        finishWithoutFlight(true);
        return;
      }
      void image
        .decode()
        .catch(() => {})
        .then(() => {
          if (
            comicFlightToken.current !== token ||
            activeComicFlight.current !== flight
          )
            return;
          const liveTarget = target.isConnected
            ? target
            : comicRoot.current?.querySelector<HTMLElement>(
                ".comic-detail-cover, .comic-detail-cover-empty",
              );
          if (!liveTarget) {
            finishWithoutFlight(false);
            return;
          }
          const to = liveTarget.getBoundingClientRect();
          if (to.width <= 0 || to.height <= 0) {
            finishWithoutFlight(true);
            return;
          }
          flight.target = liveTarget;
          flight.originalVisibility = liveTarget.style.visibility;
          liveTarget.style.visibility = "hidden";
          document.body.append(image);
          const animation = image.animate(
            [
              {
                left: `${from.left}px`,
                top: `${from.top}px`,
                width: `${from.width}px`,
                height: `${from.height}px`,
                borderRadius: "10px",
              },
              {
                left: `${to.left}px`,
                top: `${to.top}px`,
                width: `${to.width}px`,
                height: `${to.height}px`,
                borderRadius:
                  getComputedStyle(liveTarget).borderRadius || "10px",
              },
            ],
            {
              duration: 420,
              easing: "cubic-bezier(.2,.75,.25,1)",
              fill: "both",
            },
          );
          flight.animation = animation;
          void animation.finished
            .catch(() => {})
            .then(() => {
              if (
                comicFlightToken.current !== token ||
                activeComicFlight.current !== flight
              )
                return;
              if (liveTarget.isConnected)
                liveTarget.style.visibility = flight.originalVisibility;
              image.remove();
              activeComicFlight.current = null;
            });
        });
    };
    image.onerror = () => {
      if (imageHandled) return;
      imageHandled = true;
      finishWithoutFlight(true);
    };
    image.src = src;
    if (image.complete)
      queueMicrotask(() => {
        if (image.naturalWidth > 0) image.onload?.(new Event("load"));
        else image.onerror?.(new Event("error"));
      });
  }

  function findComicCardTarget(identity: string) {
    const candidates = comicRoot.current?.querySelectorAll<HTMLElement>(
      ".poster[data-media-id],[data-comic-transition-id]",
    );
    const card = Array.from(candidates || []).find(
      (node) =>
        (node.dataset.comicTransitionId || node.dataset.mediaId) === identity,
    );
    return card?.querySelector<HTMLElement>("img") || card;
  }

  useLayoutEffect(() => {
    if (detailPage) {
      const root = comicRoot.current;
      const cover = root?.querySelector<HTMLElement>(
        ".comic-detail-cover, .comic-detail-cover-empty",
      );
      const preview = detailPreview.current;
      if (lastDetailCover.current?.identity !== detailIdentity)
        lastDetailCover.current = null;
      if (cover) {
        const image =
          cover instanceof HTMLImageElement
            ? cover
            : cover.querySelector("img");
        if (image) rememberDetailCover(image);
      }
      previousDetailPage.current = true;
      if (enteringDetailIdentity.current !== detailIdentity) {
        enteringDetailIdentity.current = detailIdentity;
        const fromChapter = previousRemoteKind.current === "chapter";
        const target = root?.querySelector<HTMLElement>(
          ".comic-detail-cover, .comic-detail-cover-empty",
        );
        if (!fromChapter && !reducedMotion) {
          if (
            preview?.identity === detailIdentity &&
            preview.origin &&
            preview.cover &&
            target
          )
            flyComicCover(preview.cover, preview.origin, target);
          else showDetailFallbackFade();
        }
      }
    } else {
      const leavingDetail = previousDetailPage.current;
      previousDetailPage.current = false;
      if (leavingDetail && !remoteId) {
        const source = lastDetailCover.current;
        let attempts = 0;
        const findTarget = () => {
          if (!source) {
            showDetailFallbackFade();
            return;
          }
          const target = findComicCardTarget(source.identity);
          if (target) {
            if (!reducedMotion)
              flyComicCover(source.cover, source.rect, target);
            return;
          }
          if (attempts++ < 8) {
            comicFlightFrame.current = requestAnimationFrame(findTarget);
          } else {
            showDetailFallbackFade();
          }
        };
        findTarget();
      }
    }
    previousRemoteKind.current = remoteKind;
  }, [
    detailPage,
    detailIdentity,
    detailsCover,
    remoteKind,
    remoteId,
    reducedMotion,
  ]);

  useEffect(
    () => () => {
      clearComicFlight();
      if (comicFlightFrame.current != null)
        cancelAnimationFrame(comicFlightFrame.current);
      if (detailSkeletonExitTimer.current != null)
        window.clearTimeout(detailSkeletonExitTimer.current);
      if (detailFallbackFadeTimer.current != null)
        window.clearTimeout(detailFallbackFadeTimer.current);
    },
    [],
  );

  return {
    cardOrigin,
    detailPreview,
    enteringDetailIdentity,
    skeletonExitIdentity,
    setSkeletonExitIdentity,
    detailFallbackFade,
    finishDetailSkeleton,
    rememberDetailCover,
    captureComicCardOrigin,
  };
}
