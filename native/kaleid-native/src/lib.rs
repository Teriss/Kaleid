use kaleid_core::{
    create_thumbnail_bytes, create_thumbnail_file, create_thumbnail_from_bytes_to_file,
    extract_7z_to_dir, hash_bytes_blake3, hash_file_blake3, hash_files_blake3,
    is_safe_archive_entry, list_archive, parse_audio_metadata, probe_image_bytes, probe_image_file,
    read_archive_entry, scan_directories, validate_comic_entry_name, ArchiveEntry, ArchiveListing,
    AudioMetadata, ImageInfo, KnownFileState, ScanOptions, ScanResult, ScannedEntry,
    ThumbnailOptions, ThumbnailResult, DEFAULT_MAX_ENTRIES, DEFAULT_MAX_ENTRY_BYTES,
    DEFAULT_MAX_TOTAL_BYTES,
};
use napi::bindgen_prelude::{AsyncTask, Buffer, Env, Error, Result, Status, Task};
use napi_derive::napi;
use std::collections::HashMap;
use std::path::PathBuf;

fn core_err(err: kaleid_core::CoreError) -> Error {
    Error::new(Status::GenericFailure, err.to_string())
}

// ---------- Scanner types ----------

#[napi(object)]
pub struct JsKnownFileState {
    pub size: f64,
    pub mtime_ms: f64,
    pub page_stamp: Option<String>,
    pub blake3: Option<String>,
}

#[napi(object)]
pub struct JsScanOptions {
    pub roots: Vec<String>,
    pub extensions: Vec<String>,
    pub comic_mode: Option<bool>,
    pub image_extensions: Option<Vec<String>>,
    pub known: Option<HashMap<String, JsKnownFileState>>,
    pub compute_blake3: Option<bool>,
    pub case_insensitive_paths: Option<bool>,
}

#[napi(object)]
pub struct JsScannedEntry {
    pub path: String,
    pub is_dir: bool,
    pub ext: String,
    pub size: f64,
    pub mtime_ms: f64,
    pub ctime_ms: f64,
    pub page_stamp: Option<String>,
    pub blake3: Option<String>,
    pub status: String,
}

#[napi(object)]
pub struct JsScanResult {
    pub entries: Vec<JsScannedEntry>,
    pub removed: Vec<String>,
    pub complete_roots: Vec<String>,
    pub incomplete_roots: Vec<String>,
    pub errors: u32,
    pub elapsed_ms: f64,
}

impl From<JsScanOptions> for ScanOptions {
    fn from(opts: JsScanOptions) -> Self {
        let known = opts
            .known
            .unwrap_or_default()
            .into_iter()
            .map(|(k, v)| {
                (
                    k,
                    KnownFileState {
                        size: if v.size >= 0.0 { v.size as u64 } else { 0 },
                        mtime_ms: v.mtime_ms as i64,
                        page_stamp: v.page_stamp,
                        blake3: v.blake3,
                    },
                )
            })
            .collect();
        ScanOptions {
            roots: opts.roots,
            extensions: opts.extensions,
            comic_mode: opts.comic_mode.unwrap_or(false),
            image_extensions: opts.image_extensions.unwrap_or_default(),
            known,
            compute_blake3: opts.compute_blake3.unwrap_or(false),
            case_insensitive_paths: opts.case_insensitive_paths.unwrap_or(cfg!(windows)),
        }
    }
}

impl From<ScannedEntry> for JsScannedEntry {
    fn from(e: ScannedEntry) -> Self {
        Self {
            path: e.path,
            is_dir: e.is_dir,
            ext: e.ext,
            size: e.size as f64,
            mtime_ms: e.mtime_ms as f64,
            ctime_ms: e.ctime_ms as f64,
            page_stamp: e.page_stamp,
            blake3: e.blake3,
            status: e.status,
        }
    }
}

impl From<ScanResult> for JsScanResult {
    fn from(r: ScanResult) -> Self {
        Self {
            entries: r.entries.into_iter().map(Into::into).collect(),
            removed: r.removed,
            complete_roots: r.complete_roots,
            incomplete_roots: r.incomplete_roots,
            errors: r.errors,
            elapsed_ms: r.elapsed_ms as f64,
        }
    }
}

pub struct ScanDirectoriesTask {
    options: ScanOptions,
}

impl Task for ScanDirectoriesTask {
    type Output = ScanResult;
    type JsValue = JsScanResult;

    fn compute(&mut self) -> Result<Self::Output> {
        scan_directories(&self.options).map_err(core_err)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.into())
    }
}

#[napi]
pub fn scan_directories_async(options: JsScanOptions) -> AsyncTask<ScanDirectoriesTask> {
    AsyncTask::new(ScanDirectoriesTask {
        options: options.into(),
    })
}

#[napi]
pub fn scan_directories_sync(options: JsScanOptions) -> Result<JsScanResult> {
    scan_directories(&options.into())
        .map(Into::into)
        .map_err(core_err)
}

#[napi]
pub fn hash_bytes_blake3_sync(bytes: Buffer) -> String {
    hash_bytes_blake3(&bytes)
}

pub struct HashFileTask {
    path: PathBuf,
}

impl Task for HashFileTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        hash_file_blake3(&self.path).map_err(core_err)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn hash_file_blake3_async(path: String) -> AsyncTask<HashFileTask> {
    AsyncTask::new(HashFileTask {
        path: PathBuf::from(path),
    })
}

#[napi(object)]
pub struct JsFileHashEntry {
    pub path: String,
    pub hash: Option<String>,
}

pub struct HashFilesTask {
    paths: Vec<String>,
}

impl Task for HashFilesTask {
    type Output = Vec<(String, Option<String>)>;
    type JsValue = Vec<JsFileHashEntry>;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(hash_files_blake3(&self.paths))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output
            .into_iter()
            .map(|(path, hash)| JsFileHashEntry { path, hash })
            .collect())
    }
}

#[napi]
pub fn hash_files_blake3_async(paths: Vec<String>) -> AsyncTask<HashFilesTask> {
    AsyncTask::new(HashFilesTask { paths })
}

// ---------- Audio metadata types ----------

#[napi(object)]
pub struct JsAudioMetadata {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub album_artist: Option<String>,
    pub genre: Option<String>,
    pub track_number: Option<u32>,
    pub year: Option<u32>,
    pub duration_secs: Option<f64>,
    pub bitrate_kbps: Option<u32>,
    pub sample_rate: Option<u32>,
    pub channels: Option<u32>,
    pub replay_gain_db: Option<f64>,
    pub embedded_lyrics: Option<String>,
    pub cover_data: Option<Buffer>,
    pub cover_mime: Option<String>,
}

impl From<AudioMetadata> for JsAudioMetadata {
    fn from(m: AudioMetadata) -> Self {
        Self {
            title: m.title,
            artist: m.artist,
            album: m.album,
            album_artist: m.album_artist,
            genre: m.genre,
            track_number: m.track_number,
            year: m.year,
            duration_secs: m.duration_secs,
            bitrate_kbps: m.bitrate_kbps,
            sample_rate: m.sample_rate,
            channels: m.channels.map(u32::from),
            replay_gain_db: m.replay_gain_db,
            embedded_lyrics: m.embedded_lyrics,
            cover_data: m.cover_data.map(Buffer::from),
            cover_mime: m.cover_mime,
        }
    }
}

pub struct ParseAudioTask {
    path: PathBuf,
    include_cover: bool,
}

impl Task for ParseAudioTask {
    type Output = AudioMetadata;
    type JsValue = JsAudioMetadata;

    fn compute(&mut self) -> Result<Self::Output> {
        parse_audio_metadata(&self.path, self.include_cover).map_err(core_err)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.into())
    }
}

#[napi]
pub fn parse_audio_metadata_async(
    path: String,
    include_cover: Option<bool>,
) -> AsyncTask<ParseAudioTask> {
    AsyncTask::new(ParseAudioTask {
        path: PathBuf::from(path),
        include_cover: include_cover.unwrap_or(true),
    })
}

#[napi]
pub fn parse_audio_metadata_sync(
    path: String,
    include_cover: Option<bool>,
) -> Result<JsAudioMetadata> {
    parse_audio_metadata(&PathBuf::from(path), include_cover.unwrap_or(true))
        .map(Into::into)
        .map_err(core_err)
}

// ---------- Archive types ----------

#[napi(object)]
pub struct JsArchiveEntry {
    pub name: String,
    pub size: f64,
    pub is_dir: bool,
    pub is_encrypted: bool,
    pub is_symlink: bool,
}

#[napi(object)]
pub struct JsArchiveListing {
    pub format: String,
    pub solid: bool,
    pub entries: Vec<JsArchiveEntry>,
}

impl From<ArchiveEntry> for JsArchiveEntry {
    fn from(e: ArchiveEntry) -> Self {
        Self {
            name: e.name,
            size: e.size as f64,
            is_dir: e.is_dir,
            is_encrypted: e.is_encrypted,
            is_symlink: e.is_symlink,
        }
    }
}

impl From<ArchiveListing> for JsArchiveListing {
    fn from(l: ArchiveListing) -> Self {
        Self {
            format: l.format,
            solid: l.solid,
            entries: l.entries.into_iter().map(Into::into).collect(),
        }
    }
}

#[napi(object)]
pub struct JsArchiveListOptions {
    pub max_entry_bytes: Option<f64>,
    pub max_total_bytes: Option<f64>,
    pub max_entries: Option<u32>,
    pub strict_comic_names: Option<bool>,
}

pub struct ListArchiveTask {
    path: PathBuf,
    max_entry: u64,
    max_total: u64,
    max_entries: usize,
    strict_comic_names: bool,
}

impl Task for ListArchiveTask {
    type Output = ArchiveListing;
    type JsValue = JsArchiveListing;

    fn compute(&mut self) -> Result<Self::Output> {
        list_archive(
            &self.path,
            self.max_entry,
            self.max_total,
            self.max_entries,
            self.strict_comic_names,
        )
        .map_err(core_err)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.into())
    }
}

#[napi]
pub fn list_archive_async(
    path: String,
    options: Option<JsArchiveListOptions>,
) -> AsyncTask<ListArchiveTask> {
    let opts = options.unwrap_or(JsArchiveListOptions {
        max_entry_bytes: None,
        max_total_bytes: None,
        max_entries: None,
        strict_comic_names: None,
    });
    AsyncTask::new(ListArchiveTask {
        path: PathBuf::from(path),
        max_entry: opts
            .max_entry_bytes
            .map(|v| v.max(0.0) as u64)
            .unwrap_or(DEFAULT_MAX_ENTRY_BYTES),
        max_total: opts
            .max_total_bytes
            .map(|v| v.max(0.0) as u64)
            .unwrap_or(DEFAULT_MAX_TOTAL_BYTES),
        max_entries: opts
            .max_entries
            .map(|v| v as usize)
            .unwrap_or(DEFAULT_MAX_ENTRIES),
        strict_comic_names: opts.strict_comic_names.unwrap_or(true),
    })
}

pub struct ReadArchiveEntryTask {
    path: PathBuf,
    entry_name: String,
    max_bytes: u64,
}

impl Task for ReadArchiveEntryTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        read_archive_entry(&self.path, &self.entry_name, self.max_bytes).map_err(core_err)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(Buffer::from(output))
    }
}

#[napi]
pub fn read_archive_entry_async(
    path: String,
    entry_name: String,
    max_bytes: Option<f64>,
) -> AsyncTask<ReadArchiveEntryTask> {
    AsyncTask::new(ReadArchiveEntryTask {
        path: PathBuf::from(path),
        entry_name,
        max_bytes: max_bytes
            .map(|v| v.max(0.0) as u64)
            .unwrap_or(DEFAULT_MAX_ENTRY_BYTES),
    })
}

pub struct Extract7zTask {
    path: PathBuf,
    dest_dir: PathBuf,
    max_entry: u64,
    max_total: u64,
    max_entries: usize,
}

impl Task for Extract7zTask {
    type Output = usize;
    type JsValue = u32;

    fn compute(&mut self) -> Result<Self::Output> {
        extract_7z_to_dir(
            &self.path,
            &self.dest_dir,
            self.max_entry,
            self.max_total,
            self.max_entries,
        )
        .map_err(core_err)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output as u32)
    }
}

#[napi]
pub fn extract_7z_to_dir_async(
    path: String,
    dest_dir: String,
    options: Option<JsArchiveListOptions>,
) -> AsyncTask<Extract7zTask> {
    let opts = options.unwrap_or(JsArchiveListOptions {
        max_entry_bytes: None,
        max_total_bytes: None,
        max_entries: None,
        strict_comic_names: None,
    });
    AsyncTask::new(Extract7zTask {
        path: PathBuf::from(path),
        dest_dir: PathBuf::from(dest_dir),
        max_entry: opts
            .max_entry_bytes
            .map(|v| v.max(0.0) as u64)
            .unwrap_or(DEFAULT_MAX_ENTRY_BYTES),
        max_total: opts
            .max_total_bytes
            .map(|v| v.max(0.0) as u64)
            .unwrap_or(DEFAULT_MAX_TOTAL_BYTES),
        max_entries: opts
            .max_entries
            .map(|v| v as usize)
            .unwrap_or(DEFAULT_MAX_ENTRIES),
    })
}

#[napi]
pub fn validate_comic_entry_name_sync(name: String) -> Result<String> {
    validate_comic_entry_name(&name).map_err(core_err)
}

#[napi]
pub fn is_safe_archive_entry_sync(name: String) -> bool {
    is_safe_archive_entry(&name)
}

// ---------- Image probing & thumbnail resizing ----------

#[napi(object)]
pub struct JsImageInfo {
    pub format: String,
    pub width: u32,
    pub height: u32,
}

impl From<ImageInfo> for JsImageInfo {
    fn from(i: ImageInfo) -> Self {
        Self {
            format: i.format,
            width: i.width,
            height: i.height,
        }
    }
}

#[napi(object)]
pub struct JsThumbnailOptions {
    pub max_width: Option<u32>,
    pub max_height: Option<u32>,
    pub quality: Option<u32>,
    pub background_rgb: Option<Vec<u32>>,
    pub max_input_pixels: Option<f64>,
}

fn to_thumbnail_options(input: Option<JsThumbnailOptions>) -> ThumbnailOptions {
    let mut opts = ThumbnailOptions::default();
    if let Some(js) = input {
        if let Some(w) = js.max_width {
            opts.max_width = w;
        }
        if let Some(h) = js.max_height {
            opts.max_height = h;
        }
        if let Some(q) = js.quality {
            opts.quality = q.clamp(1, 100) as u8;
        }
        if let Some(bg) = js.background_rgb {
            if bg.len() == 3 {
                opts.background_rgb = [
                    bg[0].min(255) as u8,
                    bg[1].min(255) as u8,
                    bg[2].min(255) as u8,
                ];
            }
        }
        if let Some(px) = js.max_input_pixels {
            if px > 0.0 {
                opts.max_input_pixels = px as u64;
            }
        }
    }
    opts
}

#[napi(object)]
pub struct JsThumbnailResult {
    pub width: u32,
    pub height: u32,
    pub original_width: u32,
    pub original_height: u32,
    pub bytes_written: u32,
}

impl From<ThumbnailResult> for JsThumbnailResult {
    fn from(r: ThumbnailResult) -> Self {
        Self {
            width: r.width,
            height: r.height,
            original_width: r.original_width,
            original_height: r.original_height,
            bytes_written: r.bytes_written as u32,
        }
    }
}

pub struct ProbeImageFileTask {
    path: PathBuf,
}

impl Task for ProbeImageFileTask {
    type Output = ImageInfo;
    type JsValue = JsImageInfo;

    fn compute(&mut self) -> Result<Self::Output> {
        probe_image_file(&self.path).map_err(core_err)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.into())
    }
}

#[napi]
pub fn probe_image_file_async(path: String) -> AsyncTask<ProbeImageFileTask> {
    AsyncTask::new(ProbeImageFileTask {
        path: PathBuf::from(path),
    })
}

#[napi]
pub fn probe_image_bytes_sync(bytes: Buffer) -> Result<JsImageInfo> {
    probe_image_bytes(&bytes).map(Into::into).map_err(core_err)
}

pub struct CreateThumbnailFileTask {
    input_path: PathBuf,
    output_path: PathBuf,
    opts: ThumbnailOptions,
}

impl Task for CreateThumbnailFileTask {
    type Output = ThumbnailResult;
    type JsValue = JsThumbnailResult;

    fn compute(&mut self) -> Result<Self::Output> {
        create_thumbnail_file(&self.input_path, &self.output_path, &self.opts).map_err(core_err)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.into())
    }
}

#[napi]
pub fn create_thumbnail_file_async(
    input_path: String,
    output_path: String,
    options: Option<JsThumbnailOptions>,
) -> AsyncTask<CreateThumbnailFileTask> {
    AsyncTask::new(CreateThumbnailFileTask {
        input_path: PathBuf::from(input_path),
        output_path: PathBuf::from(output_path),
        opts: to_thumbnail_options(options),
    })
}

pub struct CreateThumbnailFromBytesToFileTask {
    input: Vec<u8>,
    output_path: PathBuf,
    opts: ThumbnailOptions,
}

impl Task for CreateThumbnailFromBytesToFileTask {
    type Output = ThumbnailResult;
    type JsValue = JsThumbnailResult;

    fn compute(&mut self) -> Result<Self::Output> {
        create_thumbnail_from_bytes_to_file(&self.input, &self.output_path, &self.opts)
            .map_err(core_err)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.into())
    }
}

#[napi]
pub fn create_thumbnail_from_bytes_to_file_async(
    input: Buffer,
    output_path: String,
    options: Option<JsThumbnailOptions>,
) -> AsyncTask<CreateThumbnailFromBytesToFileTask> {
    AsyncTask::new(CreateThumbnailFromBytesToFileTask {
        input: input.to_vec(),
        output_path: PathBuf::from(output_path),
        opts: to_thumbnail_options(options),
    })
}

pub struct CreateThumbnailBytesTask {
    input: Vec<u8>,
    opts: ThumbnailOptions,
}

impl Task for CreateThumbnailBytesTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        create_thumbnail_bytes(&self.input, &self.opts)
            .map(|(buf, _)| buf)
            .map_err(core_err)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(Buffer::from(output))
    }
}

#[napi]
pub fn create_thumbnail_bytes_async(
    input: Buffer,
    options: Option<JsThumbnailOptions>,
) -> AsyncTask<CreateThumbnailBytesTask> {
    AsyncTask::new(CreateThumbnailBytesTask {
        input: input.to_vec(),
        opts: to_thumbnail_options(options),
    })
}
