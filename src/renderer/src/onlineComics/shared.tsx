import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  BookmarkPlus,
  ChevronDown,
  Clock3,
  Compass,
  FolderDown,
  Heart,
  Home as HomeIcon,
  Search,
  Shapes,
} from "lucide-react";
import type { BrowseMemory, MediaItem } from "../../../shared/types";
import type {
  ComicSearchPage,
  ComicSourceInfo,
  OnlineComic,
  OnlineComicDetails,
  SourceOption,
} from "../../../shared/onlineComics";
import {
  emptyReadingSearchPage,
  type ReadingSearchPage,
} from "../../../shared/readingSearch";
import { Cover } from "../components";
import BravaisWall from "../layouts/BravaisWall";
import { ContentNavigationContext } from "../layouts/ContentNavigation";
import type { LayoutProps } from "../layouts/shared";
import { useExternalMediaSource } from "../layouts/source";
import { ReadingHubCards, ReadingResults } from "../ReadingHub";

export const api = () => window.media.onlineComics;
export const hub = () => window.media.comicHub;

export const COMIC_SEARCH_HISTORY_KEY = "comic:search-history";
export const COMIC_SEARCH_HISTORY_PINNED_KEY = "comic:search-history-pinned";
export const COMIC_SEARCH_HISTORY_COLLAPSED_KEY =
  "comic:search-history-collapsed";
export const MAX_COMIC_SEARCH_HISTORY = 30;
export const EMPTY_COMICS: OnlineComic[] = [];

export const optionValue = (o: any) =>
  typeof o === "string"
    ? o.slice(0, o.lastIndexOf("-") < 0 ? o.length : o.lastIndexOf("-"))
    : String(o.value ?? "");

// Venera passes multi-select selections to source scripts as a JSON string,
// even when the source declares its default as a string array. Keep that
// contract consistent for both interactive and aggregate searches.
export const sourceOptionDefault = (spec: SourceOption) => {
  const value =
    spec.default ??
    (spec.type === "multi-select" ? [] : optionValue(spec.options?.[0] || ""));
  if (spec.type !== "multi-select") return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return JSON.stringify(Array.isArray(parsed) ? parsed : [parsed]);
    } catch {
      return JSON.stringify([value]);
    }
  }
  return JSON.stringify(Array.isArray(value) ? value : []);
};

export const optionText = (o: any) =>
  typeof o === "string"
    ? o.includes("-")
      ? o.slice(o.lastIndexOf("-") + 1)
      : o
    : o.text || o.value;

export const mapEntries = (value: any): [string, any][] =>
  value?.$map || Object.entries(value || {});

export const normalizedComicSearchText = (comic: OnlineComic) => {
  const values: string[] = [];
  const collect = (value: unknown, depth = 0) => {
    if (depth > 4 || value == null) return;
    if (typeof value === "string" || typeof value === "number") {
      values.push(String(value));
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) collect(entry, depth + 1);
      return;
    }
    if (typeof value === "object")
      for (const [key, entry] of Object.entries(value)) {
        values.push(key);
        collect(entry, depth + 1);
      }
  };
  collect(comic.title);
  collect(comic.subtitle);
  collect(comic.description);
  collect((comic as OnlineComicDetails).uploader);
  collect(comic.tags);
  collect(comic.tagDisplay);
  return values.join("\n").normalize("NFKC").toLocaleLowerCase();
};

export type HubCardItem = OnlineComic | MediaItem;

export type AggregateSearchGroup = {
  source: ComicSourceInfo;
  comics: OnlineComic[];
};

export type AggregateSearchFailure = {
  source: ComicSourceInfo;
  error: string;
};

export type ComicTransitionRect = Pick<
  DOMRect,
  "left" | "top" | "width" | "height"
>;

export type ComicCardOrigin = {
  identity: string;
  cover: string;
  rect: ComicTransitionRect;
};

export type ComicDetailPreview = {
  identity: string;
  sourceId: string;
  comicId: string;
  title: string;
  cover: string;
  sourceName: string;
  origin?: ComicTransitionRect;
};

export type ComicDetailRecord = {
  key: string;
  status: "loading" | "ready" | "error";
  details?: OnlineComicDetails;
  error?: string;
};

export type SingleSearchPageState = ReadingSearchPage<
  OnlineComic,
  ComicSearchPage
>;

export let retainedSingleSearchPages: Record<string, SingleSearchPageState> =
  {};

export function setRetainedSingleSearchPages(
  next: Record<string, SingleSearchPageState>,
) {
  retainedSingleSearchPages = next;
}

export const emptySingleSearchPage = (
  defaults: Partial<SingleSearchPageState> = {},
) => emptyReadingSearchPage<OnlineComic, ComicSearchPage>(defaults);

export function loadStoredComicResultPreference(): {
  resultLayout: SingleSearchPageState["resultLayout"];
  resultMode: SingleSearchPageState["resultMode"];
} {
  let resultLayout: SingleSearchPageState["resultLayout"] = "grid";
  let resultMode: SingleSearchPageState["resultMode"] = "pagination";
  try {
    let raw = localStorage.getItem("comic:single-result");
    if (!raw) {
      const legacyKeys = Object.keys(localStorage).filter((key) =>
        key.startsWith("comic:single-result:"),
      );
      raw = legacyKeys.length ? localStorage.getItem(legacyKeys[0]) : null;
      if (raw) localStorage.setItem("comic:single-result", raw);
    }
    const stored = JSON.parse(raw || "{}");
    if (["grid", "archiveShelf", "carousel"].includes(stored.layout))
      resultLayout = stored.layout;
    if (stored.mode === "waterfall") resultMode = "waterfall";
  } catch {}
  return { resultLayout, resultMode };
}

export function singleSearchPageDefaults(
  _sourceId: string | undefined,
  query: string,
  options: unknown[] = [],
) {
  const { resultLayout, resultMode } = loadStoredComicResultPreference();
  return emptySingleSearchPage({ query, options, resultLayout, resultMode });
}

export function makeSingleSearchRequestKey(
  pageId: string,
  sourceId: string,
  query: string,
) {
  return JSON.stringify([pageId, sourceId, query]);
}

export function newComicSearchId() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function comicId(item: HubCardItem) {
  return "sourceId" in item
    ? `online:${item.sourceId}:${item.comicId}`
    : `local:${item.id}`;
}

export function isOnlineComic(item: HubCardItem): item is OnlineComic {
  return "sourceId" in item;
}

export const refOf = (c: OnlineComic) => ({
  sourceId: c.sourceId,
  comicId: c.comicId,
});

export function onlineComicMediaItem(comic: OnlineComic): MediaItem {
  return {
    id: `comic-online-card:${comic.sourceId}:${comic.comicId}`,
    type: "comic",
    title: comic.title,
    artist: comic.subtitle,
    path: "",
    folder: "",
    ext: "online",
    size: 0,
    modifiedAt: 0,
    addedAt: 0,
    favorite: false,
    missing: false,
    cover: comic.cover,
    remoteCover: comic.cover,
    libraryIds: [],
    remoteData: { comicRef: refOf(comic), comic },
  };
}

export const COMIC_MENU_ITEMS = [
  { section: "home", label: "首页", Icon: HomeIcon },
  { section: "favorites", label: "本地收藏", Icon: Heart },
  { section: "discover", label: "发现", Icon: Compass },
  { section: "categories", label: "分类", Icon: Shapes },
  { section: "search", label: "搜索", Icon: Search },
  { section: "readLater", label: "稍后阅读", Icon: Clock3 },
  { section: "following", label: "追更", Icon: BookmarkPlus },
  { section: "downloads", label: "已下载", Icon: FolderDown },
];

export function categoryDisplayLabel(value: unknown): string {
  if (typeof value === "string" || typeof value === "number")
    return String(value);
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  for (const key of ["label", "name", "title", "text", "value"]) {
    const label = categoryDisplayLabel(record[key]);
    if (label) return label;
  }
  return "";
}

export function ComicCards({
  items,
  open,
  toggleLater,
  laterIds,
  remove,
  contextMenu,
  large = false,
  rich = false,
  richWrap = false,
}: {
  items: HubCardItem[];
  open(item: HubCardItem): void;
  toggleLater?: (item: HubCardItem, value: boolean) => void;
  laterIds?: Set<string>;
  remove?: (item: HubCardItem) => void;
  contextMenu?: (item: HubCardItem, event: ReactMouseEvent) => void;
  large?: boolean;
  rich?: boolean;
  richWrap?: boolean;
}) {
  const richItems = useMemo(
    () =>
      new Map<HubCardItem, MediaItem>(
        items.map((item) => [
          item,
          isOnlineComic(item) ? onlineComicMediaItem(item) : item,
        ]),
      ),
    [items],
  );
  return (
    <ReadingHubCards
      items={items}
      identity={comicId}
      title={(item) => item.title}
      cover={(item) =>
        isOnlineComic(item) ? (
          item.cover ? (
            <img src={item.cover} alt="" />
          ) : (
            <span />
          )
        ) : (
          <Cover item={item} />
        )
      }
      open={open}
      toggleLater={toggleLater}
      isLater={(item) => !!laterIds?.has(comicId(item))}
      remove={remove}
      contextMenu={contextMenu}
      transitionId={(item) =>
        isOnlineComic(item)
          ? `comic-online-card:${item.sourceId}:${item.comicId}`
          : undefined
      }
      richItem={rich ? (item) => richItems.get(item) : undefined}
      richWrap={richWrap}
      empty="暂无漫画"
      large={large}
    />
  );
}

export function ComicCollectionResults({
  collection,
  items,
  memory,
  remember,
  open,
  favorite,
  removeRecent,
  contextMenu,
  reducedMotion,
}: {
  collection: string;
  items: HubCardItem[];
  memory: BrowseMemory;
  remember(patch: Partial<BrowseMemory>): void;
  open(item: HubCardItem): void;
  favorite(item: HubCardItem): void;
  removeRecent?(item: HubCardItem): void;
  contextMenu?(item: HubCardItem, event: ReactMouseEvent): void;
  reducedMotion: boolean;
}) {
  const mediaItems = useMemo<MediaItem[]>(
    () =>
      items.map((item) => {
        if (!isOnlineComic(item)) return item;
        return {
          id: `comic-online-card:${item.sourceId}:${item.comicId}`,
          type: "comic",
          title: item.title,
          artist: item.subtitle,
          path: "",
          folder: "",
          ext: "online",
          size: 0,
          modifiedAt: 0,
          addedAt: 0,
          favorite: collection === "favorites",
          missing: false,
          cover: item.cover,
          remoteCover: item.cover,
          libraryIds: [],
          remoteData: { comicRef: refOf(item), comic: item },
        };
      }),
    [items, collection],
  );
  const source = useExternalMediaSource(
    `comic-collection:${collection}`,
    "comic",
    mediaItems,
    memory,
  );
  const props: LayoutProps = {
    source,
    memory,
    remember,
    interactive: true,
    reducedMotion,
    open: (item) => open(item.remoteData?.comic || item),
    favorite: (item) => favorite(item.remoteData?.comic || item),
    removeRecent: removeRecent
      ? (item) => removeRecent(item.remoteData?.comic || item)
      : undefined,
    contextMenu: contextMenu
      ? (item, _index, event) =>
          contextMenu(item.remoteData?.comic || item, event)
      : undefined,
    select: (item, index) => remember({ focusId: item.id, focusIndex: index }),
    selected: (item) => memory.focusId === item.id,
  };
  const title =
    collection === "history"
      ? "最近阅读"
      : collection === "favorites"
        ? "本地收藏"
        : "稍后阅读";
  const alternate =
    memory.layout === "bravais" ? (
      <ContentNavigationContext.Provider
        value={{
          content: (
            <div className="comic-wall-navigation">
              <strong>{title}</strong>
            </div>
          ),
          title,
          sourceKind: "online",
          empty: { message: "暂无漫画" },
        }}
      >
        <BravaisWall {...props} />
      </ContentNavigationContext.Provider>
    ) : undefined;
  if (!mediaItems.length) return null;
  return (
    <div className="online-layout">
      <ReadingResults
        props={props}
        layout={memory.layout}
        single
        alternate={alternate}
      />
    </div>
  );
}

function MultiSelectSourceOption({
  spec,
  selected,
  onChange,
}: {
  spec: SourceOption;
  selected: string[];
  onChange(values: string[]): void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  const options = spec.options || [];
  const selectedLabels = options
    .filter((option) => selected.includes(optionValue(option)))
    .map(optionText);
  const summary =
    selectedLabels.length === 0
      ? "<none>"
      : selectedLabels.length <= 2
        ? selectedLabels.join(", ")
        : `${selectedLabels.slice(0, 2).join(", ")} +${selectedLabels.length - 2}`;

  return (
    <div className="online-option">
      <span>{spec.label || "筛选"}</span>
      <div
        className={`online-option-dropdown${open ? " is-open" : ""}`}
        ref={root}
      >
        <button
          type="button"
          className="online-option-dropdown-trigger"
          aria-label={spec.label || "筛选"}
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <span>{summary}</span>
          <ChevronDown size={16} />
        </button>
        {open && (
          <div
            className="online-option-dropdown-menu"
            role="listbox"
            aria-label={spec.label || "筛选"}
            aria-multiselectable="true"
          >
            {options.map((option, index) => {
              const value = optionValue(option);
              const checked = selected.includes(value);
              return (
                <label
                  className="online-option-dropdown-item"
                  key={`${value}:${index}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() =>
                      onChange(
                        checked
                          ? selected.filter((item) => item !== value)
                          : [...selected, value],
                      )
                    }
                  />
                  <span>{optionText(option)}</span>
                </label>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function SourceOptions({
  specs,
  values,
  change,
}: {
  specs: SourceOption[];
  values: unknown[];
  change(values: unknown[]): void;
}) {
  return (
    <>
      {specs.map((spec, index) => {
        if (spec.type === "multi-select") {
          let selected: string[] = [];
          try {
            const parsed = JSON.parse(String(values[index] || "[]"));
            selected = Array.isArray(parsed) ? parsed.map(String) : [];
          } catch {}
          return (
            <MultiSelectSourceOption
              key={index}
              spec={spec}
              selected={selected}
              onChange={(nextValues) => {
                const next = [...values];
                next[index] = JSON.stringify(nextValues);
                change(next);
              }}
            />
          );
        }
        return (
          <label className="online-option" key={index}>
            <span>{spec.label || "筛选"}</span>
            <select
              aria-label={spec.label || "筛选"}
              value={String(
                values[index] ??
                  spec.default ??
                  optionValue(spec.options?.[0] || ""),
              )}
              onChange={(e) => {
                const next = [...values];
                next[index] = e.target.value;
                change(next);
              }}
            >
              {(spec.options || []).map((o, i) => (
                <option key={i} value={optionValue(o)}>
                  {optionText(o)}
                </option>
              ))}
            </select>
          </label>
        );
      })}
    </>
  );
}
