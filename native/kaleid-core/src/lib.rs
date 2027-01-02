pub mod archive;
pub mod audio;
pub mod convert;
pub mod error;
pub mod html;
pub mod image_ops;
pub mod runtime;
pub mod scanner;
pub mod value;
pub mod wire;

pub use archive::{
    extract_7z_to_dir, is_safe_archive_entry, list_7z_entries, list_archive, list_zip_entries,
    read_7z_entry, read_archive_entry, read_zip_entry, validate_comic_entry_name, ArchiveEntry,
    ArchiveListing, DEFAULT_MAX_ENTRIES, DEFAULT_MAX_ENTRY_BYTES, DEFAULT_MAX_TOTAL_BYTES,
};
pub use audio::{parse_audio_metadata, parse_audio_metadata_batch, AudioMetadata};
pub use error::{CoreError, CoreResult};
pub use html::{query_novel_html, HtmlStore, NovelQueryElement};
pub use image_ops::{
    create_thumbnail_bytes, create_thumbnail_file, create_thumbnail_from_bytes_to_file,
    probe_image_bytes, probe_image_file, validate_image, ImageInfo, ImageStore, ThumbnailOptions,
    ThumbnailResult,
};
pub use runtime::{
    run_isolated_compute, run_modify_image, CompletedEval, OutboundAction, RuntimeConfig,
    RuntimeMode, RuntimeState, ScriptSession,
};
pub use scanner::{
    hash_bytes_blake3, hash_file_blake3, hash_files_blake3, scan_directories, KnownFileState,
    ScanOptions, ScanResult, ScannedEntry,
};
pub use value::ScriptValue;
