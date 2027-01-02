# Kaleid Architecture & `kaleid-core` Reference

This document describes Kaleid's layered architecture across its Rust native workspace, unified SQLite storage engine, Electron main/renderer split, and cross-platform extension boundaries.

## 1. High-Level Architecture

Kaleid keeps Electron as a thin desktop shell while delegating CPU-intensive, security-sensitive, and cross-platform logic to Rust (`native/`) and structuring TypeScript around strict typed IPC contracts and a unified SQLite database.

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Electron Renderer (React 19 + Vite/Rolldown + TanStack Query + Zustand) │
│  src/renderer/src/{app, stores, styles, onlineComics, onlineNovels}     │
│  • Design tokens (styles/tokens.css) + scoped CSS Modules               │
│  • Route/feature React.lazy() for readers, video, online hubs, layouts  │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ Typed IPC Contracts + Zod Validation
                                │ (src/shared/ipc/*, sandboxed preload)
┌───────────────────────────────┴─────────────────────────────────────────┐
│ Electron Main Process (Node 24 + node:sqlite)                           │
│  src/main/{db, library, onlineComics, onlineNovels, video, music}       │
│  • Unified SQLite + FTS5 (kaleid.sqlite)                                │
│  • Native N-API calls (kaleid-native.node)                              │
│  • Isolated script runtime subprocess (kaleid-script-host.exe)          │
│  • Native Win32 video HWND & hit-test host (VideoHost.exe)              │
└──────────┬─────────────────────────────┬────────────────────┬───────────┘
           │ N-API (cdylib)              │ Stdin/Stdout Wire  │ Stdin/Stdout JSON
┌──────────▼──────────┐       ┌──────────▼──────────┐  ┌──────▼───────────┐
│ native/kaleid-native│       │ kaleid-script-host  │  │ native/video-host│
│ (Node N-API glue)   │       │ (sandboxed process) │  │ (Win32 HWND only)│
└──────────┬──────────┘       └──────────┬──────────┘  └──────────────────┘
           └──────────────┬──────────────┘
                 ┌────────▼────────┐
                 │  kaleid-core    │  Pure cross-platform Rust core
                 │ (zero Electron, │  (future Android via UniFFI)
                 │  zero napi,     │
                 │  zero Win32)    │
                 └─────────────────┘
```

## 2. Rust Workspace Layout (`native/`)

Defined in `native/Cargo.toml` (`resolver = "2"`, release profile `opt-level = "z"`, `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip = true`):

| Crate | Artifact | Responsibility | Platform / Host Dependencies |
| :--- | :--- | :--- | :--- |
| `kaleid-core` | Rust library (`rlib`) | Cross-platform domain engine: QuickJS script runtime (`runtime`), HTML CSS querying (`html`), image decoding/probing/resizing & de-scrambling (`image_ops`), multi-threaded directory scanning & BLAKE3 hashing (`scanner`), ZIP/CBZ/7z archive listing & extraction (`archive`), audio tag parsing (`audio`), typed wire values & crypto helpers (`value`, `convert`, `wire`, `error`). | **Zero** Electron, **zero** `napi`, **zero** Win32 crates. Verified via `cargo tree --manifest-path native/Cargo.toml -p kaleid-core --target aarch64-linux-android`. |
| `kaleid-script-host` | `artifacts/script-runtime/kaleid-script-host.exe` | Standalone OS-process sandbox wrapping `kaleid-core::runtime` (`rquickjs` with memory limit, stack limit, and execution timeout interruption) over length-framed binary/JSON IPC for comic (Venera) and novel (Kaleid NovelSource API v1) user scripts. | `kaleid-core`, `serde`, `serde_json` only. |
| `kaleid-native` | `artifacts/native/kaleid-native.node` | Thin `napi-rs` (`AsyncTask` + sync helpers) adapter exposing `kaleid-core` scanner, BLAKE3 hashing, `lofty` audio metadata, ZIP/7z archive access, image probing, and `fast_image_resize` thumbnail generation to Node/Electron. | `kaleid-core`, `napi`, `napi-derive`, `napi-build`. |
| `video-host` | `artifacts/video-runtime/host/VideoHost.exe` | Windows-only native Win32 child `HWND` host for mpv rendering, PerMonitorV2 DPI handling, parent liveness monitoring, and native Win32 subclassing / mouse hit-testing (`WM_NCHITTEST`) for video overlays and mini-windows. | `windows-sys` (`cfg(windows)`), `serde`, `serde_json`. Strictly isolated from `kaleid-core`. |

### Cross-Platform Audit Boundary

- `kaleid-core` never imports `windows-sys`, `napi`, or any Electron/Node runtime API.
- `archive::is_windows_reserved_name` is pure string validation applied cross-platform so archive extraction stays safe regardless of host OS.
- `runtime::default_platform()` already dispatches `"windows"`, `"macos"`, `"android"`, `"ios"`, and `"linux"` via standard Rust `cfg!(target_os = ...)`.
- Building `npm run rust:prepare` compiles `kaleid-script-host.exe` and `kaleid-native.node`; `npm run video:prepare` compiles `VideoHost.exe` and verifies bundled mpv/ffprobe assets.

## 3. Future Extension Boundaries (Android / OCR / pHash / PDF)

`kaleid-core` is structured as pure Rust modules with serializable data structs (`serde` + `CoreResult<T>`), leaving clean trait/module boundaries for upcoming roadmap features without rewriting business logic:

### Android Integration (`UniFFI`)

- Add a sibling crate `native/kaleid-ffi` (paralleling `native/kaleid-native`) that depends on `kaleid-core` and `uniffi` to generate Kotlin/JNI bindings for Android.
- Reuse `kaleid-core::{runtime, html, image_ops, scanner, archive, audio}` directly on Android (`aarch64-linux-android` / `armv7-linux-androideabi`).
- Host-provided capabilities (HTTP networking, cookie jar, credential storage, SQLite file path) remain injected across the host bridge (`OutboundAction` in `kaleid-core::runtime`), matching the existing desktop architecture.

### Comic OCR & Translation Boundary

- `image_ops` owns safe image decoding (`probe_image_*`, `validate_image`, pixel buffers).
- Introduce a backend-agnostic trait in a future `kaleid-core::ocr` module:
  ```rust
  pub struct TextRegion {
      pub bbox: [f32; 4], // normalized [x, y, w, h]
      pub text: String,
      pub confidence: f32,
  }

  pub trait OcrEngine: Send + Sync {
      fn detect_and_recognize(&self, rgba: &[u8], width: u32, height: u32) -> CoreResult<Vec<TextRegion>>;
  }
  ```
- Keeps model runtimes (e.g. ONNX Runtime / platform ML Kit on Android) behind optional feature flags or adapter crates so default `kaleid-core` builds stay small and portable.

### Perceptual Hash (pHash / dHash) Deduplication Boundary

- `scanner` already provides parallel traversal (`walkdir` + `rayon`) and exact content fingerprinting (`hash_file_blake3`, `hash_files_blake3`).
- Extend `image_ops` with a pure-Rust perceptual fingerprint helper (`compute_phash(&[u8]) -> CoreResult<u64>` / `hamming_distance(u64, u64) -> u32`) reusing `fast_image_resize` for fast 32x32 grayscale downsampling, exposed through `kaleid-native` and `kaleid-ffi` for near-duplicate image/cover detection.

### PDF Support Boundary

- `archive` encapsulates multi-page container indexing (`ArchiveEntry` / `ArchiveListing`) for CBZ/ZIP/7z.
- Introduce a paged document abstraction (`DocumentSource` / `PageRenderer` trait returning page count, outline/TOC, and rendered RGBA/PNG bytes at target DPI) so a PDF backend (e.g. `pdfium-render` or platform `PdfRenderer` on Android) plugs into both comic and novel readers without leaking PDF engine types into `kaleid-core`'s core API.

## 4. Unified SQLite + FTS5 Data Layer (`src/main/db/`)

All domain persistence (online comics, online novels, music state/playlists/remote catalog, and full-text search) is consolidated into a single SQLite database (`kaleid.sqlite`) managed by `src/main/db/`:

### Schema Overview (`src/main/db/schema.ts`)

- **Metadata & Migration Tracking**: `schema_migrations`, `legacy_imports`, `app_kv`
- **Online Comics**: `comic_sources`, `comics`, `comic_favorite_ids`, `comic_download_covers`, `comic_progress`, `comic_hub_items`, `comic_follows`, `comic_bookmarks`, `comic_downloads`, `comic_assets`
- **Online Novels**: `novel_sources`, `novels`, `novel_collections`, `novel_progress`, `novel_bookmarks`, `novel_downloads`, `novel_chapter_cache`, `novel_covers`, `novel_export_quotes`
- **Music**: `music_state`, `music_playlists`, `music_playlist_items`, `music_remote_media`
- **Sync-Ready Timestamps & Tombstones**: Every relational table carries `updated_at INTEGER NOT NULL` and nullable `deleted_at INTEGER` soft-delete tombstones, with partial indexes (`WHERE deleted_at IS NULL`) to keep active queries fast while supporting future incremental export and multi-device sync.

### Unified FTS5 Full-Text Index (`src/main/db/fts.ts`)

- `search_documents` stores normalized searchable records (`entity_type`, `entity_id`, `source_id`, `title`, `subtitle`, `author`, `tags`, `description`, `extra_text`).
- `search_fts` is a SQLite `FTS5` virtual table (`tokenize = 'unicode61 remove_diacritics 2'`).
- `tokenizeForFts()` inserts spaces around CJK code points (Han, Kana, Hangul) while preserving Latin/numeric tokens, and `escapeFtsQuery()` quotes and neutralizes reserved FTS5 operators (`AND`/`OR`/`NOT`/`NEAR`) so arbitrary user queries match single-character CJK, CJK phrases, and Latin prefixes without syntax errors.

### Versioned Migrations & Snapshot Backup Strategy (`src/main/db/migrations.ts`, `legacyMigration.ts`)

- Migrations are strictly ordered, checksummed in `schema_migrations`, and mirrored to `PRAGMA user_version`.
- Before applying schema upgrades or importing legacy stores (`comic-online.sqlite`, `online-novels/library.sqlite`, `music/state.json`, `music/music.sqlite`), `createSnapshotBackup()` copies the target files **together with their `-wal` and `-shm` sidecars** into a timestamped backup directory containing a `manifest.json` inventory.
- Legacy imports are recorded in `legacy_imports` and are strictly idempotent: re-opening the database or re-running startup never overwrites newer unified rows.

## 5. Verification & Test Suite

| Command | Scope |
| :--- | :--- |
| `npm run test:rust` | Rust workspace unit & integration tests (`cargo test --manifest-path native/Cargo.toml`) |
| `npm run typecheck` | Strict TypeScript check (`tsc --noEmit`) |
| `npm run test:unit` | All Vitest unit & integration suites under `tests/unit/` |
| `npm run test:navigation` | Navigation stack & reading hub state unit tests |
| `npm run test:novels` | Online novels & reading search unit tests |
| `npm run test:video` | Video playback session & tooling unit tests |
| `npm run test:all` | Full non-GUI verification (`test:rust`, `typecheck`, `test:unit`, `test:video`) |
| `npm run test:e2e:smoke` | Fast Electron smoke suite (`window-chrome`, `music-windows`) via `scripts/run-e2e.mjs` |
| `npm run test:e2e` | Core offline Electron E2E suite via `scripts/run-e2e.mjs` |
| `npm run source:bundle` | Builds AGPL-compliant source archive `artifacts/Kaleid-Source.zip` |
