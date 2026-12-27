/** Search state shared by comic and novel adapters; cursors remain source-owned. */
export type ReadingResultLayout = "grid" | "archiveShelf" | "carousel";
export type ReadingResultMode = "pagination" | "waterfall";
export type ReadingLoadOperation = "replace" | "jump" | "prepend" | "append";
export const MAX_CURSOR_JUMP_STEPS = 10;
export function normalizeReadingSearchTerms(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((term): term is string => typeof term === "string")
    .map((term) => term.trim())
    .filter((term, index, terms) => term.length > 0 && terms.indexOf(term) === index);
}
export function orderReadingSearchHistory(
  terms: readonly string[],
  pinned: readonly string[],
) {
  const available = new Set(terms);
  const pinnedTerms = [...new Set(pinned)].filter((term) => available.has(term));
  const pinnedSet = new Set(pinnedTerms);
  return [...pinnedTerms, ...terms.filter((term) => !pinnedSet.has(term))];
}
export function limitReadingSearchHistory(
  terms: readonly string[],
  pinned: readonly string[],
  maxEntries: number,
) {
  const ordered = orderReadingSearchHistory(terms, pinned);
  const pinnedSet = new Set(pinned);
  const pinnedTerms = ordered.filter((term) => pinnedSet.has(term));
  const recentTerms = ordered.filter((term) => !pinnedSet.has(term));
  return [
    ...pinnedTerms,
    ...recentTerms.slice(0, Math.max(0, maxEntries - pinnedTerms.length)),
  ];
}
/** New searches/pages must not inherit the last result's scroll or selection. */
export function readingResultStart() {
  return {
    focusId: undefined,
    focusIndex: 0,
    scrollTop: 0,
    carouselPosition: 0,
    spatialCamera: { x: 0, y: 0 },
    revealFocus: false,
    focusRequest: Date.now(),
  };
}
export interface ReadingSearchPage<T, I> {
  query: string;
  options: unknown[];
  submittedOptions: unknown[];
  resultLayout: ReadingResultLayout;
  resultMode: ReadingResultMode;
  cards: T[];
  pageInfo?: I;
  page: number;
  cursors: (string | null | undefined)[];
  maxPage?: number;
  jumpPage: string;
  busy: boolean;
  error: string;
  autoLoadPaused: boolean;
  pages: Record<number, { items: T[]; info: I }>;
  startPage: number;
  endPage: number;
  visiblePage: number;
  itemPages: Record<string, number>;
  beforeError: string;
  afterError: string;
  beforePaused: boolean;
  afterPaused: boolean;
  jumpError: string;
  failedPage?: number;
  loadingOperation?: ReadingLoadOperation;
  locatingProgress?: { current: number; target: number };
  activeSeek?: string;
  change?: { serial: number; kind: ReadingLoadOperation; targetId?: string };
}
export function emptyReadingSearchPage<T, I>(
  patch: Partial<ReadingSearchPage<T, I>> = {},
): ReadingSearchPage<T, I> {
  return {
    query: "",
    options: [],
    submittedOptions: patch.options || [],
    resultLayout: "grid",
    resultMode: "pagination",
    cards: [],
    page: 1,
    cursors: [null],
    jumpPage: "1",
    busy: false,
    error: "",
    autoLoadPaused: false,
    pages: {},
    startPage: 1,
    endPage: 1,
    visiblePage: 1,
    itemPages: {},
    beforeError: "",
    afterError: "",
    beforePaused: false,
    afterPaused: false,
    jumpError: "",
    ...patch,
  };
}
export function newReadingSearchId() {
  return crypto.randomUUID();
}
export async function searchSourcePool<T>(
  sources: T[],
  search: (source: T) => Promise<void>,
  current: () => boolean = () => true,
) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(6, sources.length) }, async () => {
      while (current() && next < sources.length) await search(sources[next++]);
    }),
  );
}
export async function loadReadingSearchPage<T, I>({
  previous,
  number,
  append = false,
  operation = append ? "append" : "replace",
  cursorBased = true,
  maxCursorSteps = MAX_CURSOR_JUMP_STEPS,
  seekable = false,
  fetchPage,
  fetchCursor,
  unpack,
  identity,
  current,
  update,
  formatError = String,
}: {
  previous: ReadingSearchPage<T, I>;
  number: number;
  append?: boolean;
  operation?: ReadingLoadOperation;
  cursorBased?: boolean;
  maxCursorSteps?: number;
  seekable?: boolean;
  fetchPage(page: number, cursor?: string | null): Promise<I>;
  fetchCursor?(
    page: number,
    cursor?: string | null,
  ): Promise<{ next?: string | null; maxPage?: number }>;
  unpack(info: I): { items: T[]; next?: string | null; maxPage?: number };
  identity(item: T): string;
  current(): boolean;
  update(patch: Partial<ReadingSearchPage<T, I>>): void;
  formatError?(error: unknown): string;
}) {
  const fresh = number === 1 && operation === "replace";
  const adjoining = operation === "append" || operation === "prepend";
  const before = operation === "prepend";
  const pages = fresh ? {} : { ...previous.pages };
  const pageItems = (items: T[]) => {
    const seen = new Set<string>();
    return items.filter((item) => {
      const id = identity(item);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  };
  const cursors = fresh ? [null] : [...previous.cursors];
  let maxPage = fresh ? undefined : previous.maxPage;
  update({
    ...(fresh
      ? {
          cards: [],
          pageInfo: undefined,
          page: 1,
          cursors: [null],
          maxPage: undefined,
          jumpPage: "1",
        }
      : {}),
    busy: true,
    error: "",
    loadingOperation: operation,
    locatingProgress: undefined,
    ...(operation === "jump"
      ? { jumpError: "" }
      : before
        ? { beforeError: "", beforePaused: false }
        : { afterError: "", afterPaused: false }),
  });
  try {
    if (number < 1 || (maxPage != null && number > maxPage))
      throw new Error(`页码应在 1–${maxPage ?? "末页"} 之间`);
    if (
      !pages[number] &&
      cursorBased &&
      number > 1 &&
      cursors[number - 1] === undefined &&
      maxPage == null
    ) {
      const furthestKnown = Math.max(0, cursors.length - 1);
      const stepsNeeded = number - furthestKnown;
      if (maxCursorSteps > 0 && stepsNeeded > maxCursorSteps) {
        const limitPage = furthestKnown + maxCursorSteps;
        throw new Error(
          seekable
            ? `该源采用游标分页，不支持按页码直接跳转过远（单次最多向后定位 ${maxCursorSteps} 页，当前最远可跳至第 ${limitPage} 页）；可使用日期/时间偏移（如 2024-06 或 3m）直接定位更早结果`
            : `该源采用游标分页，不支持按页码直接跳转过远（单次最多向后定位 ${maxCursorSteps} 页，当前最远可跳至第 ${limitPage} 页）`,
        );
      }
      for (let page = Math.max(1, cursors.length); page < number; page++) {
        if (!current()) return;
        if (page > 1 && cursors[page - 1] == null)
          throw new Error(`该源最多只能访问第 ${page - 1} 页`);
        update({
          locatingProgress: { current: page, target: number },
          cursors: [...cursors],
          pages: { ...pages },
          maxPage,
        });
        let intermediateNext: string | null | undefined;
        let intermediateMaxPage: number | undefined;
        if (pages[page]) {
          const cached = unpack(pages[page].info);
          intermediateNext = cached.next;
          intermediateMaxPage = cached.maxPage;
        } else if (fetchCursor && page > 1 && cursors[page - 1]) {
          const step = await fetchCursor(page, cursors[page - 1]);
          if (!current()) return;
          intermediateNext = step.next;
          intermediateMaxPage = step.maxPage;
        } else {
          const info = await fetchPage(page, cursors[page - 1]);
          if (!current()) return;
          const intermediate = unpack(info);
          pages[page] = { items: pageItems(intermediate.items), info };
          intermediateNext = intermediate.next;
          intermediateMaxPage = intermediate.maxPage;
        }
        maxPage = intermediateMaxPage ?? maxPage;
        if (maxPage != null && number > maxPage)
          throw new Error(`该源最多只能访问第 ${maxPage} 页`);
        cursors[page] = intermediateNext ?? null;
        if (
          page < number - 1 &&
          intermediateNext == null &&
          intermediateMaxPage == null
        ) {
          maxPage = page;
          throw new Error(`该源最多只能访问第 ${page} 页`);
        }
      }
      if (!current()) return;
      update({ locatingProgress: { current: number, target: number } });
    }
    if (
      !pages[number] &&
      cursorBased &&
      number > 1 &&
      cursors[number - 1] == null &&
      maxPage == null
    )
      throw new Error(`该源最多只能访问第 ${number - 1} 页`);
    const info =
      operation !== "replace" && pages[number]
        ? pages[number].info
        : await fetchPage(number, cursors[number - 1]);
    if (!current()) return;
    const result = unpack(info);
    cursors[number] = result.next;
    pages[number] = { items: pageItems(result.items), info };
    const inside =
      operation === "jump" &&
      number >= previous.startPage &&
      number <= previous.endPage;
    const startPage =
      adjoining || inside ? Math.min(previous.startPage, number) : number;
    const endPage =
      adjoining || inside ? Math.max(previous.endPage, number) : number;
    const seen = new Set<string>(),
      cards: T[] = [],
      itemPages: Record<string, number> = {};
    for (let page = startPage; page <= endPage; page++) {
      for (const item of pages[page]?.items ?? []) {
        const id = identity(item);
        if (seen.has(id)) continue;
        seen.add(id);
        cards.push(item);
        itemPages[id] = page;
      }
    }
    const oldIds = new Set(previous.cards.map(identity));
    const noNewItems =
      adjoining && cards.every((item) => oldIds.has(identity(item)));
    const targetId = cards.find((item) => itemPages[identity(item)] === number);
    update({
      cards,
      pages,
      startPage,
      endPage,
      itemPages,
      visiblePage: adjoining ? previous.visiblePage : number,
      pageInfo: pages[endPage]?.info,
      page: endPage,
      cursors,
      maxPage:
        result.maxPage ??
        maxPage ??
        (result.next === null ? number : undefined),
      jumpPage: String(number),
      busy: false,
      error: "",
      jumpError: "",
      failedPage: undefined,
      loadingOperation: undefined,
      locatingProgress: undefined,
      autoLoadPaused: before ? previous.afterPaused : noNewItems,
      ...(!adjoining
        ? {
            beforeError: "",
            beforePaused: false,
            afterError: "",
            afterPaused: false,
          }
        : before
          ? { beforeError: "", beforePaused: noNewItems }
          : { afterError: "", afterPaused: noNewItems }),
      change: {
        serial: (previous.change?.serial ?? 0) + 1,
        kind: operation,
        targetId: targetId && identity(targetId),
      },
    });
  } catch (error) {
    if (current())
      update({
        ...(fresh
          ? {
              cards: [],
              pageInfo: undefined,
              page: 1,
              cursors: [null],
              maxPage: undefined,
            }
          : {}),
        busy: false,
        error: formatError(error),
        loadingOperation: undefined,
        locatingProgress: undefined,
        autoLoadPaused: before ? previous.afterPaused : true,
        ...(operation === "jump"
          ? { jumpError: formatError(error), failedPage: number }
          : before
            ? { beforeError: formatError(error), beforePaused: true }
            : { afterError: formatError(error), afterPaused: true }),
        pages,
        cursors,
        maxPage,
      });
  }
}

/** Returning from a waterfall to pagination shows only the current source page. */
export function readingResultModePatch<T, I>(
  state: ReadingSearchPage<T, I>,
  mode: ReadingResultMode,
  pageItems: T[],
) {
  return {
    resultMode: mode,
    ...(mode === "pagination"
      ? {
          cards: state.pages[state.visiblePage]?.items ?? pageItems,
          pageInfo: state.pages[state.visiblePage]?.info ?? state.pageInfo,
          page: state.visiblePage,
          startPage: state.visiblePage,
          endPage: state.visiblePage,
          jumpPage: String(state.visiblePage),
        }
      : {}),
  };
}
