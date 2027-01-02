import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export interface NativeKnownFileState {
  size: number;
  mtimeMs: number;
  pageStamp?: string;
  blake3?: string;
}

export interface NativeScanOptions {
  roots: string[];
  extensions: string[];
  comicMode?: boolean;
  imageExtensions?: string[];
  known?: Record<string, NativeKnownFileState>;
  computeBlake3?: boolean;
  caseInsensitivePaths?: boolean;
}

export interface NativeScannedEntry {
  path: string;
  isDir: boolean;
  ext: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  pageStamp?: string;
  blake3?: string;
  status: "added" | "modified" | "unchanged" | string;
}

export interface NativeScanResult {
  entries: NativeScannedEntry[];
  removed: string[];
  completeRoots: string[];
  incompleteRoots: string[];
  errors: number;
  elapsedMs: number;
}

export interface NativeAudioMetadata {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  genre?: string;
  trackNumber?: number;
  year?: number;
  durationSecs?: number;
  bitrateKbps?: number;
  sampleRate?: number;
  channels?: number;
  replayGainDb?: number;
  embeddedLyrics?: string;
  coverData?: Buffer;
  coverMime?: string;
}

export interface NativeArchiveEntry {
  name: string;
  size: number;
  isDir: boolean;
  isEncrypted: boolean;
  isSymlink: boolean;
}

export interface NativeArchiveListing {
  format: string;
  solid: boolean;
  entries: NativeArchiveEntry[];
}

export interface NativeArchiveListOptions {
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  maxEntries?: number;
  strictComicNames?: boolean;
}

export interface NativeImageInfo {
  format: string;
  width: number;
  height: number;
}

export interface NativeThumbnailOptions {
  maxWidth?: number;
  maxHeight?: number;
  quality?: number;
  backgroundRgb?: [number, number, number];
  maxInputPixels?: number;
}

export interface NativeThumbnailResult {
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  bytesWritten: number;
}

export interface KaleidNativeAddon {
  scanDirectoriesAsync(options: NativeScanOptions): Promise<NativeScanResult>;
  scanDirectoriesSync(options: NativeScanOptions): NativeScanResult;
  hashBytesBlake3Sync(bytes: Buffer): string;
  hashFileBlake3Async(filePath: string): Promise<string>;
  hashFilesBlake3Async(
    paths: string[],
  ): Promise<Array<{ path: string; hash?: string }>>;
  parseAudioMetadataAsync(
    filePath: string,
    includeCover?: boolean,
  ): Promise<NativeAudioMetadata>;
  parseAudioMetadataSync(
    filePath: string,
    includeCover?: boolean,
  ): NativeAudioMetadata;
  listArchiveAsync(
    filePath: string,
    options?: NativeArchiveListOptions,
  ): Promise<NativeArchiveListing>;
  readArchiveEntryAsync(
    filePath: string,
    entryName: string,
    maxBytes?: number,
  ): Promise<Buffer>;
  extract7zToDirAsync(
    filePath: string,
    destDir: string,
    options?: NativeArchiveListOptions,
  ): Promise<number>;
  validateComicEntryNameSync(name: string): string;
  isSafeArchiveEntrySync(name: string): boolean;
  probeImageFileAsync(filePath: string): Promise<NativeImageInfo>;
  probeImageBytesSync(bytes: Buffer): NativeImageInfo;
  createThumbnailFileAsync(
    inputPath: string,
    outputPath: string,
    options?: NativeThumbnailOptions,
  ): Promise<NativeThumbnailResult>;
  createThumbnailFromBytesToFileAsync(
    input: Buffer,
    outputPath: string,
    options?: NativeThumbnailOptions,
  ): Promise<NativeThumbnailResult>;
  createThumbnailBytesAsync(
    input: Buffer,
    options?: NativeThumbnailOptions,
  ): Promise<Buffer>;
}

const nativeRequire = createRequire(import.meta.url);

function findRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, "native", "Cargo.toml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

export function resolveKaleidNativePath(): string {
  const explicit = process.env.KALEID_NATIVE_ADDON?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const candidates: string[] = [];
  if (process.resourcesPath) {
    candidates.push(
      path.join(process.resourcesPath, "native", "kaleid-native.node"),
    );
  }
  const repoRoot = findRepoRoot();
  candidates.push(
    path.join(repoRoot, "artifacts", "native", "kaleid-native.node"),
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  throw new Error(
    `未找到原生扩展 kaleid-native.node；请先运行 npm run rust:prepare。已检查路径: ${candidates.join(", ")}`,
  );
}

let cachedAddon: KaleidNativeAddon | null | undefined;
let cachedError: Error | null = null;

export function loadKaleidNative(): KaleidNativeAddon {
  if (cachedAddon) return cachedAddon;
  if (cachedError) throw cachedError;
  try {
    const addonPath = resolveKaleidNativePath();
    cachedAddon = nativeRequire(addonPath) as KaleidNativeAddon;
    return cachedAddon;
  } catch (error) {
    cachedError = error instanceof Error ? error : new Error(String(error));
    cachedAddon = null;
    throw cachedError;
  }
}

export function tryLoadKaleidNative(): KaleidNativeAddon | null {
  try {
    return loadKaleidNative();
  } catch {
    return null;
  }
}
