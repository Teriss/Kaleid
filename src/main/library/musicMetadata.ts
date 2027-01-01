import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import ffmpegStatic from "ffmpeg-static";
import type { MusicMetadataCandidate } from "../../shared/types";
import type { LibraryDbContext } from "./db";
import type { FolderService } from "./folders";

export function cleanMusicText(value: unknown, max = 300) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function ffmpegBinaryPath() {
  if (!ffmpegStatic) throw new Error("随包 FFmpeg 不支持当前系统架构");
  return ffmpegStatic.replace(/app\.asar([\\/])/i, "app.asar.unpacked$1");
}

async function measureLoudness(file: string) {
  return await new Promise<number>((resolve, reject) => {
    const child = spawn(
      ffmpegBinaryPath(),
      [
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "info",
        "-i",
        file,
        "-vn",
        "-sn",
        "-dn",
        "-af",
        "loudnorm=I=-18:TP=-1.5:LRA=11:print_format=json",
        "-f",
        "null",
        "-",
      ],
      { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (part: string) => {
      stderr = (stderr + part).slice(-128 * 1024);
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("响度分析超时"));
    }, 15 * 60_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error("FFmpeg 无法分析该音频文件"));
        return;
      }
      const json = stderr.match(/\{\s*"input_i"[\s\S]*?\}/)?.[0];
      if (!json) {
        reject(new Error("FFmpeg 没有返回响度分析结果"));
        return;
      }
      try {
        const result = JSON.parse(json) as {
          input_i?: string;
          input_tp?: string;
        };
        const integrated = Number(result.input_i);
        const peak = Number(result.input_tp);
        if (!Number.isFinite(integrated)) throw new Error("无有效响度值");
        const targetGain = -18 - integrated;
        const peakLimitedGain = Number.isFinite(peak)
          ? Math.min(targetGain, -1.5 - peak)
          : targetGain;
        resolve(Math.max(-12, Math.min(12, peakLimitedGain)));
      } catch {
        reject(new Error("无法读取 FFmpeg 响度分析结果"));
      }
    });
  });
}

function resultScore(queryText: string, title: string, artist = "") {
  const normalize = (value: string) =>
    value.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
  const queryValue = normalize(queryText);
  const titleValue = normalize(title);
  if (!queryValue || !titleValue) return 0;
  if (titleValue === queryValue) return 1;
  if (titleValue.includes(queryValue) || queryValue.includes(titleValue))
    return 0.85;
  const artistValue = normalize(artist);
  return artistValue && queryValue.includes(artistValue) ? 0.45 : 0.2;
}

export function createMusicMetadataService(
  ctx: LibraryDbContext,
  folders: FolderService,
) {
  const loudnessJobs = new Map<string, Promise<number | null>>();

  async function analyzeLoudness(id: string): Promise<number | null> {
    const existingJob = loudnessJobs.get(id);
    if (existingJob) return existingJob;
    const job = (async () => {
      const media = ctx.item(id);
      if (media.type !== "music" || media.missing)
        throw new Error("不是可用的音乐文件");
      if (Number.isFinite(media.replayGainDb)) return media.replayGainDb!;
      const file = await ctx.authorizedFile(media);
      const row = ctx.db
        .prepare("SELECT fileIdentity FROM media WHERE id=?")
        .get(id) as { fileIdentity?: string };
      const before = await fs.stat(file);
      const changeTimeMs = Math.trunc(before.ctimeMs);
      const cached = ctx.db
        .prepare(
          "SELECT fileIdentity,changeTimeMs,gainDb FROM audio_analysis WHERE mediaId=?",
        )
        .get(id) as
        | { fileIdentity?: string; changeTimeMs: number; gainDb: number }
        | undefined;
      if (
        cached &&
        cached.changeTimeMs === changeTimeMs &&
        (cached.fileIdentity ?? null) === (row.fileIdentity ?? null)
      )
        return cached.gainDb;
      const gainDb = await measureLoudness(file);
      const after = await fs.stat(file);
      if (
        Math.trunc(after.ctimeMs) !== changeTimeMs ||
        (row.fileIdentity && `${after.dev}:${after.ino}` !== row.fileIdentity)
      )
        throw new Error("分析期间音频文件发生变化，请重新扫描后再试");
      ctx.db
        .prepare(
          `INSERT INTO audio_analysis(mediaId,fileIdentity,changeTimeMs,gainDb,analyzedAt)
       VALUES(?,?,?,?,?) ON CONFLICT(mediaId) DO UPDATE SET
       fileIdentity=excluded.fileIdentity,changeTimeMs=excluded.changeTimeMs,
       gainDb=excluded.gainDb,analyzedAt=excluded.analyzedAt`,
        )
        .run(id, row.fileIdentity ?? null, changeTimeMs, gainDb, Date.now());
      return gainDb;
    })();
    loudnessJobs.set(id, job);
    try {
      return await job;
    } finally {
      if (loudnessJobs.get(id) === job) loudnessJobs.delete(id);
    }
  }

  async function fetchMusicJson(url: string) {
    const response = await ctx.networkFetch(url, {
      signal: AbortSignal.timeout(9000),
      headers: { "user-agent": "Mozilla/5.0 MediaBrowser/0.3" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const length = Number(response.headers.get("content-length") ?? 0);
    if (length > 5 * 1024 * 1024) throw new Error("在线结果过大");
    return response.json();
  }

  async function searchMusicMetadata(
    id: string,
  ): Promise<MusicMetadataCandidate[]> {
    const media = ctx.item(id);
    if (media.type !== "music") throw new Error("只能为音乐搜索匹配信息");
    const queryText = [media.title, media.artist].filter(Boolean).join(" ");
    const encoded = encodeURIComponent(queryText);
    const attempts = await Promise.allSettled([
      (async () => {
        const result: any = await fetchMusicJson(
          `https://music.163.com/api/search/get/web?s=${encoded}&type=1&offset=0&total=true&limit=8`,
        );
        return (result?.result?.songs ?? []).map((song: any) => ({
          source: "netease" as const,
          remoteId: String(song.id),
          title: cleanMusicText(song.name),
          artist: cleanMusicText(
            song.artists?.map((entry: any) => entry.name).join(" / "),
          ),
          album: cleanMusicText(song.album?.name),
          coverUrl: cleanMusicText(song.album?.picUrl, 1000),
        }));
      })(),
      (async () => {
        const result: any = await fetchMusicJson(
          `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&p=1&n=8&w=${encoded}`,
        );
        return (result?.data?.song?.list ?? []).map((song: any) => ({
          source: "qq" as const,
          remoteId: cleanMusicText(song.songmid, 80),
          title: cleanMusicText(song.songname),
          artist: cleanMusicText(
            song.singer?.map((entry: any) => entry.name).join(" / "),
          ),
          album: cleanMusicText(song.albumname),
          coverUrl: song.albummid
            ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${encodeURIComponent(song.albummid)}.jpg`
            : "",
        }));
      })(),
      (async () => {
        const title = cleanMusicText(media.title, 160);
        const artist = cleanMusicText(media.artist ?? "", 160);
        const params = new URLSearchParams({ musicName: title, pageSize: "8" });
        if (artist) params.set("artistName", artist);
        const result: any = await fetchMusicJson(
          `https://api.amll.dev/v1/lyrics/search?${params.toString()}`,
        );
        const songs: any[] = result?.data?.items ?? [];
        return songs.flatMap((song) => {
          const songTitle = cleanMusicText(song.musicNames?.[0], 300);
          const songArtist = cleanMusicText(song.artistNames?.join(" / "), 300);
          const album = cleanMusicText(song.albumNames?.[0], 300);
          const candidates: MusicMetadataCandidate[] = [];
          for (const remoteId of song.ncmMusicIds ?? [])
            if (remoteId)
              candidates.push({
                source: "amll",
                platform: "ncm",
                remoteId: String(remoteId),
                title: songTitle,
                artist: songArtist,
                album,
              });
          for (const remoteId of song.qqMusicIds ?? [])
            if (remoteId)
              candidates.push({
                source: "amll",
                platform: "qq",
                remoteId: String(remoteId),
                title: songTitle,
                artist: songArtist,
                album,
              });
          return candidates;
        });
      })(),
    ]);
    const candidates = attempts.flatMap((attempt) =>
      attempt.status === "fulfilled" ? attempt.value : [],
    ) as MusicMetadataCandidate[];
    return candidates
      .filter((candidate) => candidate.remoteId && candidate.title)
      .map((candidate) => ({
        ...candidate,
        score: resultScore(queryText, candidate.title, candidate.artist),
      }))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, 18);
  }

  async function matchedLyrics(candidate: MusicMetadataCandidate) {
    if (candidate.source === "amll") {
      if (candidate.platform !== "ncm" && candidate.platform !== "qq")
        return "";
      const query = new URLSearchParams({
        [candidate.platform === "ncm" ? "ncmMusicId" : "qqMusicId"]:
          candidate.remoteId,
      });
      const result: any = await fetchMusicJson(
        `https://api.amll.dev/v1/lyrics/get?${query.toString()}`,
      );
      const lyric = result?.data?.lyrics;
      return typeof lyric === "string" && /<tt(?:\s|>)/i.test(lyric)
        ? lyric.slice(0, 2 * 1024 * 1024)
        : "";
    }
    if (candidate.source === "netease") {
      const result: any = await fetchMusicJson(
        `https://music.163.com/api/song/lyric?id=${encodeURIComponent(candidate.remoteId)}&lv=1&tv=1`,
      );
      return [result?.lrc?.lyric, result?.tlyric?.lyric]
        .filter((text) => typeof text === "string" && text)
        .join("\n");
    }
    if (candidate.source === "qq") {
      const result: any = await fetchMusicJson(
        `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(candidate.remoteId)}&format=json&nobase64=1&songtype=0`,
      );
      return cleanMusicText(result?.lyric, 2 * 1024 * 1024);
    }
    return "";
  }

  async function applyMusicCandidate(
    id: string,
    candidate: MusicMetadataCandidate,
    selectedFields: string[],
  ) {
    const media = ctx.item(id);
    if (media.type !== "music") throw new Error("只能更新音乐信息");
    if (
      !candidate ||
      !["netease", "qq", "kugou", "amll"].includes(candidate.source)
    )
      throw new Error("无效的匹配结果");
    const fields = new Set(selectedFields);
    if (
      [...fields].some(
        (field) =>
          !["title", "artist", "album", "cover", "lyric"].includes(field),
      )
    )
      throw new Error("无效的匹配字段");
    if (
      candidate.source === "amll" &&
      [...fields].some((field) => field !== "lyric")
    )
      throw new Error("AMLL 匹配仅提供逐字歌词");
    const current: any = ctx.db
      .prepare("SELECT title,metadata,cover FROM media WHERE id=?")
      .get(id);
    if (!current) throw new Error("找不到音乐条目");
    const lyric = fields.has("lyric")
      ? (candidate.lyric || (await matchedLyrics(candidate))).slice(
          0,
          2 * 1024 * 1024,
        )
      : undefined;
    ctx.db
      .prepare(
        "INSERT OR IGNORE INTO music_overrides(mediaId,originalMetadata,originalCover,fields) VALUES(?,?,?,'{}')",
      )
      .run(
        id,
        JSON.stringify({ title: current.title, metadata: current.metadata }),
        current.cover,
      );
    const changes: Record<string, unknown> = {};
    if (fields.has("artist") && candidate.artist)
      changes.artist = cleanMusicText(candidate.artist);
    if (fields.has("album") && candidate.album)
      changes.album = cleanMusicText(candidate.album);
    if (fields.has("cover") && candidate.coverUrl) {
      let url: URL;
      try {
        url = new URL(candidate.coverUrl);
      } catch {
        throw new Error("封面地址无效");
      }
      const allowedHosts = [
        "music.126.net",
        "music.163.com",
        "y.qq.com",
        "gtimg.cn",
        "kugou.com",
        "kugou.net",
      ];
      if (
        url.protocol !== "https:" ||
        !allowedHosts.some(
          (host) => url.hostname === host || url.hostname.endsWith(`.${host}`),
        )
      )
        throw new Error("封面来源不受支持");
      const response = await ctx.networkFetch(url.href, {
        signal: AbortSignal.timeout(10000),
      });
      const contentType = response.headers.get("content-type") ?? "";
      const length = Number(response.headers.get("content-length") ?? 0);
      if (
        !response.ok ||
        !contentType.startsWith("image/") ||
        length > 8 * 1024 * 1024
      )
        throw new Error("无法下载该封面");
      const data = Buffer.from(await response.arrayBuffer());
      if (data.length > 8 * 1024 * 1024) throw new Error("封面文件过大");
      const cover = await ctx.thumbnail(data, id);
      ctx.db.prepare("UPDATE media SET cover=? WHERE id=?").run(cover, id);
    }
    if (fields.has("title") && candidate.title)
      ctx.db
        .prepare("UPDATE media SET title=? WHERE id=?")
        .run(cleanMusicText(candidate.title), id);
    const oldFields = ctx.db
      .prepare("SELECT fields FROM music_overrides WHERE mediaId=?")
      .get(id) as { fields: string };
    const merged = { ...JSON.parse(oldFields.fields), ...changes };
    ctx.db
      .prepare(
        "UPDATE music_overrides SET fields=?,lyric=COALESCE(?,lyric),source=? WHERE mediaId=?",
      )
      .run(JSON.stringify(merged), lyric ?? null, candidate.source, id);
    folders.clearAllFolderCaches();
  }

  function restoreMusicMetadata(id: string) {
    const row = ctx.db
      .prepare(
        "SELECT originalMetadata,originalCover FROM music_overrides WHERE mediaId=?",
      )
      .get(id) as any;
    if (!row) return;
    const original = JSON.parse(row.originalMetadata);
    ctx.db
      .prepare("UPDATE media SET title=?,metadata=?,cover=? WHERE id=?")
      .run(original.title, original.metadata, row.originalCover, id);
    ctx.db.prepare("DELETE FROM music_overrides WHERE mediaId=?").run(id);
    folders.clearAllFolderCaches();
  }

  return {
    analyzeLoudness,
    searchMusicMetadata,
    applyMusicCandidate,
    restoreMusicMetadata,
  };
}
