use crate::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};
use sevenz_rust::{Password, SevenZReader};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Seek};
use std::path::{Path, PathBuf};
use zip::ZipArchive;

pub const DEFAULT_MAX_ENTRY_BYTES: u64 = 128 * 1024 * 1024;
pub const DEFAULT_MAX_TOTAL_BYTES: u64 = 4 * 1024 * 1024 * 1024;
pub const DEFAULT_MAX_ENTRIES: usize = 20_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchiveEntry {
    pub name: String,
    pub size: u64,
    pub is_dir: bool,
    pub is_encrypted: bool,
    pub is_symlink: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchiveListing {
    pub format: String,
    pub solid: bool,
    pub entries: Vec<ArchiveEntry>,
}

fn is_windows_reserved_name(segment: &str) -> bool {
    let base = segment.split('.').next().unwrap_or(segment);
    let upper = base.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Strict comic archive entry name validation (parity with `comicEntryName` in TypeScript).
pub fn validate_comic_entry_name(name: &str) -> CoreResult<String> {
    let normalized = name.replace('\\', "/");
    let trimmed = normalized.trim_end_matches('/');
    if trimmed.is_empty()
        || normalized.starts_with('/')
        || normalized.contains(':')
        || normalized.bytes().any(|b| b < 0x20)
    {
        return Err(CoreError::msg("漫画压缩包包含不安全路径"));
    }
    for part in trimmed.split('/') {
        if part.is_empty()
            || part == "."
            || part == ".."
            || part.ends_with('.')
            || part.ends_with(' ')
            || is_windows_reserved_name(part)
        {
            return Err(CoreError::msg("漫画压缩包包含不安全路径"));
        }
    }
    Ok(normalized)
}

/// General safe archive entry validation (parity with `safeArchiveEntry` for EPUB/ZIP).
pub fn is_safe_archive_entry(name: &str) -> bool {
    if name.contains('\\') || name.starts_with('/') {
        return false;
    }
    let bytes = name.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    !name.split('/').any(|part| part == "..")
}

fn detect_archive_format(path: &Path) -> CoreResult<&'static str> {
    if let Ok(mut f) = File::open(path) {
        let mut magic = [0u8; 6];
        if let Ok(n) = f.read(&mut magic) {
            if n >= 4 && &magic[..2] == b"PK" {
                return Ok("zip");
            }
            if n >= 6 && magic == [0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C] {
                return Ok("7z");
            }
        }
    }
    match path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("zip" | "cbz" | "epub") => Ok("zip"),
        Some("7z" | "cb7") => Ok("7z"),
        _ => Err(CoreError::msg("UNSUPPORTED_ARCHIVE:不支持的压缩包格式")),
    }
}

/// List entries in a ZIP/CBZ/EPUB archive with full security and size validation.
pub fn list_zip_entries(
    path: &Path,
    max_entry: u64,
    max_total: u64,
    max_entries: usize,
    strict_comic_names: bool,
) -> CoreResult<ArchiveListing> {
    let file = File::open(path)
        .map_err(|_| CoreError::msg("漫画压缩包损坏，无法读取 ZIP 目录"))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|_| CoreError::msg("漫画压缩包损坏，无法读取 ZIP 目录"))?;

    let count = archive.len();
    if count > max_entries {
        return Err(CoreError::msg("漫画压缩包内容超过限制"));
    }

    let mut entries = Vec::with_capacity(count);
    let mut seen_names = HashSet::new();
    let mut total: u64 = 0;

    for i in 0..count {
        let entry = archive
            .by_index_raw(i)
            .map_err(|_| CoreError::msg("漫画压缩包损坏，无法读取 ZIP 目录"))?;
        let raw_name = entry
            .name()
            .map(|s| s.into_owned())
            .unwrap_or_else(|_| String::from_utf8_lossy(entry.name_raw()).into_owned());
        let is_dir = entry.is_dir();
        let is_encrypted = entry.encrypted();
        let is_symlink = entry
            .unix_mode()
            .map(|mode| (mode & 0o170000) == 0o120000)
            .unwrap_or(false);
        let size = entry.size();

        if strict_comic_names {
            if is_encrypted {
                return Err(CoreError::msg("暂不支持加密漫画压缩包"));
            }
            if is_symlink {
                return Err(CoreError::msg("漫画压缩包包含链接"));
            }
            let normalized = validate_comic_entry_name(&raw_name)?;
            let dedup_key = normalized.to_lowercase();
            if !seen_names.insert(dedup_key) {
                return Err(CoreError::msg("漫画压缩包含重名条目"));
            }
        } else if !is_safe_archive_entry(&raw_name) {
            return Err(CoreError::msg("压缩包含不安全路径或内容超过限制"));
        }

        if size > max_entry {
            return Err(CoreError::msg("漫画压缩包内容超过限制"));
        }
        total = total
            .checked_add(size)
            .ok_or_else(|| CoreError::msg("漫画压缩包内容超过限制"))?;
        if total > max_total {
            return Err(CoreError::msg("漫画压缩包内容超过限制"));
        }

        entries.push(ArchiveEntry {
            name: raw_name,
            size,
            is_dir,
            is_encrypted,
            is_symlink,
        });
    }

    Ok(ArchiveListing {
        format: "zip".to_string(),
        solid: false,
        entries,
    })
}

/// Read a single entry from a ZIP/CBZ/EPUB archive with strict decompression byte cap.
pub fn read_zip_entry(path: &Path, entry_name: &str, max_bytes: u64) -> CoreResult<Vec<u8>> {
    if !is_safe_archive_entry(entry_name) && validate_comic_entry_name(entry_name).is_err() {
        return Err(CoreError::msg("不安全的压缩包路径"));
    }
    let file = File::open(path).map_err(|_| CoreError::msg("无法打开压缩包"))?;
    let mut archive = ZipArchive::new(file).map_err(|_| CoreError::msg("无法打开压缩包"))?;

    let mut entry = archive.by_name(entry_name).map_err(|e| match e {
        zip::result::ZipError::UnsupportedArchive(msg)
            if msg.to_ascii_lowercase().contains("encrypt")
                || msg.to_ascii_lowercase().contains("password") =>
        {
            CoreError::msg("暂不支持加密漫画压缩包")
        }
        zip::result::ZipError::FileNotFound => CoreError::msg("找不到压缩包条目"),
        _ => CoreError::msg("无法读取条目"),
    })?;

    if entry.encrypted() {
        return Err(CoreError::msg("暂不支持加密漫画压缩包"));
    }
    if entry.size() > max_bytes {
        return Err(CoreError::msg("解压内容过大"));
    }

    let mut out = Vec::with_capacity((entry.size().min(4 * 1024 * 1024)) as usize);
    let mut limited = (&mut entry).take(max_bytes.saturating_add(1));
    limited
        .read_to_end(&mut out)
        .map_err(|e| CoreError::msg(format!("读取压缩包条目失败: {e}")))?;
    if out.len() as u64 > max_bytes {
        return Err(CoreError::msg("解压内容过大"));
    }
    Ok(out)
}

fn is_7z_symlink(entry: &sevenz_rust::SevenZArchiveEntry) -> bool {
    if !entry.has_windows_attributes {
        return false;
    }
    // FILE_ATTRIBUTE_REPARSE_POINT (0x0400) or POSIX symlink bits stored in upper 16 bits.
    let attrs = entry.windows_attributes;
    (attrs & 0x0400) != 0 || (((attrs >> 16) & 0o170000) == 0o120000)
}

fn classify_7z_error(err: sevenz_rust::Error) -> CoreError {
    let text = err.to_string();
    let lower = text.to_ascii_lowercase();
    if lower.contains("password") || lower.contains("encrypt") || lower.contains("aes") {
        CoreError::msg("暂不支持加密漫画压缩包")
    } else {
        CoreError::msg(format!("UNSUPPORTED_7Z:{text}"))
    }
}

fn open_7z_reader(path: &Path) -> CoreResult<SevenZReader<File>> {
    let mut file = File::open(path).map_err(|e| CoreError::msg(format!("无法打开 7z 文件: {e}")))?;
    let len = file
        .seek(std::io::SeekFrom::End(0))
        .map_err(|e| CoreError::msg(format!("无法读取 7z 文件大小: {e}")))?;
    file.seek(std::io::SeekFrom::Start(0))
        .map_err(|e| CoreError::msg(format!("无法定位 7z 文件: {e}")))?;
    SevenZReader::new(file, len, Password::empty()).map_err(classify_7z_error)
}

/// List entries in a 7z/CB7 archive using pure-Rust `sevenz-rust`.
pub fn list_7z_entries(
    path: &Path,
    max_entry: u64,
    max_total: u64,
    max_entries: usize,
    strict_comic_names: bool,
) -> CoreResult<ArchiveListing> {
    let reader = open_7z_reader(path)?;
    let archive = reader.archive();

    // Detect solid blocks: multiple non-empty file streams packed into fewer 7z folders/blocks.
    let stream_files = archive
        .files
        .iter()
        .filter(|f| !f.is_directory() && f.has_stream)
        .count();
    let solid = !archive.folders.is_empty() && stream_files > archive.folders.len();

    let mut entries = Vec::new();
    let mut seen_names = HashSet::new();
    let mut total: u64 = 0;

    for raw in &archive.files {
        let is_symlink = is_7z_symlink(raw);
        let is_dir = raw.is_directory();
        let size = raw.size();
        let name = raw.name().to_string();

        if raw.is_anti_item {
            continue;
        }
        if is_symlink {
            return Err(CoreError::msg("漫画压缩包包含链接"));
        }
        if is_dir {
            continue;
        }

        if strict_comic_names {
            let normalized = validate_comic_entry_name(&name)?;
            if !seen_names.insert(normalized.to_lowercase()) {
                return Err(CoreError::msg("漫画压缩包含重名条目"));
            }
        } else if !is_safe_archive_entry(&name) {
            return Err(CoreError::msg("压缩包含不安全路径或内容超过限制"));
        }

        if size > max_entry {
            return Err(CoreError::msg("漫画压缩包内容超过限制"));
        }
        total = total
            .checked_add(size)
            .ok_or_else(|| CoreError::msg("漫画压缩包内容超过限制"))?;
        if total > max_total || entries.len() >= max_entries {
            return Err(CoreError::msg("漫画压缩包内容超过限制"));
        }

        entries.push(ArchiveEntry {
            name,
            size,
            is_dir: false,
            is_encrypted: false,
            is_symlink: false,
        });
    }

    Ok(ArchiveListing {
        format: "7z".to_string(),
        solid,
        entries,
    })
}

/// Read a single entry from a 7z/CB7 archive with strict decompression byte cap.
pub fn read_7z_entry(path: &Path, entry_name: &str, max_bytes: u64) -> CoreResult<Vec<u8>> {
    let target_norm = entry_name.replace('\\', "/");
    let mut reader = open_7z_reader(path)?;
    let mut found: Option<Vec<u8>> = None;
    let mut size_exceeded = false;

    reader
        .for_each_entries(|entry, data_reader| {
            if found.is_some() {
                return Ok(false);
            }
            let current_norm = entry.name().replace('\\', "/");
            if current_norm == target_norm || entry.name() == entry_name {
                if entry.size() > max_bytes {
                    size_exceeded = true;
                    return Ok(false);
                }
                let mut buf = Vec::with_capacity((entry.size().min(4 * 1024 * 1024)) as usize);
                let mut limited = data_reader.take(max_bytes.saturating_add(1));
                limited.read_to_end(&mut buf)?;
                if buf.len() as u64 > max_bytes {
                    size_exceeded = true;
                    return Ok(false);
                }
                found = Some(buf);
                return Ok(false);
            }
            // Drain stream if required for solid block progression.
            let mut sink = std::io::sink();
            let _ = std::io::copy(data_reader, &mut sink);
            Ok(true)
        })
        .map_err(classify_7z_error)?;

    if size_exceeded {
        return Err(CoreError::msg("解压内容过大"));
    }
    found.ok_or_else(|| CoreError::msg("找不到压缩包条目"))
}

/// Extract a 7z/CB7 archive safely into `dest_dir` with path traversal and bomb limits.
pub fn extract_7z_to_dir(
    path: &Path,
    dest_dir: &Path,
    max_entry: u64,
    max_total: u64,
    max_entries: usize,
) -> CoreResult<usize> {
    // Validate listing first before writing anything to disk.
    let _listing = list_7z_entries(path, max_entry, max_total, max_entries, true)?;
    fs::create_dir_all(dest_dir)
        .map_err(|e| CoreError::msg(format!("无法创建解压目录: {e}")))?;

    let mut reader = open_7z_reader(path)?;
    let mut extracted_count: usize = 0;
    let mut extracted_total: u64 = 0;
    let mut validation_error: Option<String> = None;

    reader
        .for_each_entries(|entry, data_reader| {
            if entry.is_directory() || entry.is_anti_item {
                return Ok(true);
            }
            if is_7z_symlink(entry) {
                validation_error = Some("漫画压缩包包含链接".to_string());
                return Ok(false);
            }
            let safe_rel = match validate_comic_entry_name(entry.name()) {
                Ok(n) => n,
                Err(e) => {
                    validation_error = Some(e.to_string());
                    return Ok(false);
                }
            };
            extracted_count += 1;
            if extracted_count > max_entries {
                validation_error = Some("漫画压缩包内容超过限制".to_string());
                return Ok(false);
            }
            let mut out_path = PathBuf::from(dest_dir);
            for part in safe_rel.split('/') {
                out_path.push(part);
            }
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut out_file = File::create(&out_path)?;
            let mut limited = data_reader.take(max_entry.saturating_add(1));
            let written = std::io::copy(&mut limited, &mut out_file)?;
            if written > max_entry {
                let _ = fs::remove_file(&out_path);
                validation_error = Some("漫画页面过大".to_string());
                return Ok(false);
            }
            extracted_total = extracted_total.saturating_add(written);
            if extracted_total > max_total {
                let _ = fs::remove_file(&out_path);
                validation_error = Some("漫画压缩包内容超过限制".to_string());
                return Ok(false);
            }
            Ok(true)
        })
        .map_err(classify_7z_error)?;

    if let Some(err) = validation_error {
        return Err(CoreError::msg(err));
    }
    Ok(extracted_count)
}

/// List archive entries (ZIP/CBZ/EPUB or 7z/CB7).
pub fn list_archive(
    path: &Path,
    max_entry: u64,
    max_total: u64,
    max_entries: usize,
    strict_comic_names: bool,
) -> CoreResult<ArchiveListing> {
    match detect_archive_format(path)? {
        "zip" => list_zip_entries(path, max_entry, max_total, max_entries, strict_comic_names),
        "7z" => list_7z_entries(path, max_entry, max_total, max_entries, strict_comic_names),
        _ => Err(CoreError::msg("UNSUPPORTED_ARCHIVE:不支持的压缩包格式")),
    }
}

/// Read a single archive entry (ZIP/CBZ/EPUB or 7z/CB7).
pub fn read_archive_entry(path: &Path, entry_name: &str, max_bytes: u64) -> CoreResult<Vec<u8>> {
    match detect_archive_format(path)? {
        "zip" => read_zip_entry(path, entry_name, max_bytes),
        "7z" => read_7z_entry(path, entry_name, max_bytes),
        _ => Err(CoreError::msg("UNSUPPORTED_ARCHIVE:不支持的压缩包格式")),
    }
}
