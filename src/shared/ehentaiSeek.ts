import type { ComicPageSeek } from "./onlineComics";

export type EhentaiSeekParseResult =
  | { ok: true; seek: ComicPageSeek; label: string }
  | { ok: false; error: string };

const YEAR_REGEX = /^(\d{4})$/;
const DATE_REGEX = /^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?$/;
const SHORT_DATE_REGEX = /^(\d{2})[-/](\d{1,2})(?:[-/](\d{1,2}))?$/;
const JUMP_UNIT_REGEX = /^(-)?(\d+)([dwmy])(-)?$/i;
const JUMP_DAYS_REGEX = /^(-)?(\d{1,3})(-)?$/;

function isValidCalendarDate(year: number, month: number, day?: number): boolean {
  if (year < 2007 || year > 2099) return false;
  if (month < 1 || month > 12) return false;
  if (day === undefined) return true;
  if (day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

const pad2 = (value: number) => String(value).padStart(2, "0");

/**
 * Parses ExHentai / E-Hentai Jump/Seek input into either:
 * - `seek` (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`, accepting `-` or `/`)
 * - `jump` (`7d`, `2w`, `3m`, `1y`, plain days like `30`, optional `-` for newer direction)
 */
export function parseEhentaiSeekInput(raw: string): EhentaiSeekParseResult {
  const input = raw.trim();
  if (!input) {
    return {
      ok: false,
      error: "请输入日期（如 2024-06 或 2024-06-15）或时间偏移（如 7d、3m、1y）",
    };
  }

  const yearMatch = YEAR_REGEX.exec(input);
  if (yearMatch) {
    const year = Number(yearMatch[1]);
    if (year >= 2007 && year <= 2099) {
      return {
        ok: true,
        seek: { kind: "seek", value: String(year) },
        label: `${year} 年`,
      };
    }
    return {
      ok: false,
      error: "年份需在 2007–2099 之间；若想按天数偏移请输入如 30d",
    };
  }

  const fullDateMatch = DATE_REGEX.exec(input);
  const shortDateMatch = !fullDateMatch ? SHORT_DATE_REGEX.exec(input) : null;
  const dateMatch = fullDateMatch || shortDateMatch;
  if (dateMatch) {
    const rawYear = Number(dateMatch[1]);
    const year = shortDateMatch ? 2000 + rawYear : rawYear;
    const month = Number(dateMatch[2]);
    const day = dateMatch[3] !== undefined ? Number(dateMatch[3]) : undefined;
    if (!isValidCalendarDate(year, month, day)) {
      return {
        ok: false,
        error: "日期无效，请输入有效日期（如 2024-06 或 2024-06-15，年份需在 2007 年后）",
      };
    }
    const formatted =
      day !== undefined
        ? `${year}-${pad2(month)}-${pad2(day)}`
        : `${year}-${pad2(month)}`;
    return {
      ok: true,
      seek: { kind: "seek", value: formatted },
      label: formatted,
    };
  }

  const unitMatch = JUMP_UNIT_REGEX.exec(input);
  if (unitMatch) {
    const [, leadMinus, digits, rawUnit, trailMinus] = unitMatch;
    if (leadMinus && trailMinus) {
      return { ok: false, error: "时间偏移格式无效，例如 3m 或 3m-" };
    }
    const amount = Number(digits);
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > 9999) {
      return { ok: false, error: "时间偏移数值需在 1–9999 之间" };
    }
    const unit = rawUnit.toLowerCase();
    const backward = Boolean(leadMinus || trailMinus);
    const value = `${amount}${unit}${backward ? "-" : ""}`;
    const unitLabel: Record<string, string> = {
      d: "天",
      w: "周",
      m: "个月",
      y: "年",
    };
    return {
      ok: true,
      seek: { kind: "jump", value },
      label: `${amount}${unitLabel[unit]}${backward ? "后" : "前"}`,
    };
  }

  const daysMatch = JUMP_DAYS_REGEX.exec(input);
  if (daysMatch) {
    const [, leadMinus, digits, trailMinus] = daysMatch;
    if (leadMinus && trailMinus) {
      return { ok: false, error: "天数偏移格式无效，例如 30d 或 30d-" };
    }
    const amount = Number(digits);
    if (!Number.isSafeInteger(amount) || amount < 1) {
      return { ok: false, error: "偏移天数需大于 0" };
    }
    const backward = Boolean(leadMinus || trailMinus);
    const value = `${amount}d${backward ? "-" : ""}`;
    return {
      ok: true,
      seek: { kind: "jump", value },
      label: `${amount}天${backward ? "后" : "前"}`,
    };
  }

  return {
    ok: false,
    error: "格式不支持，请输入日期（如 2024-06-15、2024-06）或时间偏移（如 7d、2w、3m、1y）",
  };
}

/**
 * Applies a validated `seek` or `jump` query parameter to an E-Hentai / ExHentai list URL.
 */
export function applyEhentaiSeekUrl(
  url: string,
  seek: ComicPageSeek,
  inlineSet: "dm_e" | "dm_m" = "dm_e",
): string {
  const hashIndex = url.indexOf("#");
  const fragment = hashIndex < 0 ? "" : url.slice(hashIndex);
  const request = hashIndex < 0 ? url : url.slice(0, hashIndex);
  const queryIndex = request.indexOf("?");
  const path = queryIndex < 0 ? request : request.slice(0, queryIndex);
  const query = queryIndex < 0 ? "" : request.slice(queryIndex + 1);
  const dropKeys =
    seek.kind === "seek"
      ? new Set(["next", "prev", "jump", "seek", "inline_set"])
      : new Set(["jump", "seek", "inline_set"]);
  const params = query
    .split("&")
    .filter(Boolean)
    .filter((param) => !dropKeys.has(param.split("=", 1)[0].toLowerCase()));
  params.push(`${seek.kind}=${encodeURIComponent(seek.value)}`);
  params.push(`inline_set=${inlineSet}`);
  return `${path}?${params.join("&")}${fragment}`;
}

/**
 * Lightweight regex extraction of `<a id="dnext" href="...">` from E-Hentai / ExHentai HTML
 * without invoking a full DOM parser.
 */
export function extractEhentaiNextHref(html: string): string | null {
  const anchorMatch = /<a\b[^>]*\bid=["']dnext["'][^>]*>/i.exec(html);
  if (!anchorMatch) return null;
  const hrefMatch = /\bhref=["']([^"']+)["']/i.exec(anchorMatch[0]);
  if (!hrefMatch) return null;
  return hrefMatch[1].replace(/&amp;/gi, "&").trim() || null;
}
