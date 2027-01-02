use crate::error::{CoreError, CoreResult};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use walkdir::WalkDir;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct KnownFileState {
    pub size: u64,
    pub mtime_ms: i64,
    pub page_stamp: Option<String>,
    pub blake3: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ScanOptions {
    pub roots: Vec<String>,
    pub extensions: Vec<String>,
    pub comic_mode: bool,
    pub image_extensions: Vec<String>,
    pub known: HashMap<String, KnownFileState>,
    pub compute_blake3: bool,
    pub case_insensitive_paths: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScannedEntry {
    pub path: String,
    pub is_dir: bool,
    pub ext: String,
    pub size: u64,
    pub mtime_ms: i64,
    pub ctime_ms: i64,
    pub page_stamp: Option<String>,
    pub blake3: Option<String>,
    /// `"added"`, `"modified"`, or `"unchanged"`
    pub status: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ScanResult {
    pub entries: Vec<ScannedEntry>,
    pub removed: Vec<String>,
    pub complete_roots: Vec<String>,
    pub incomplete_roots: Vec<String>,
    pub errors: u32,
    pub elapsed_ms: u64,
}

fn system_time_to_ms(time: Result<SystemTime, std::io::Error>) -> i64 {
    match time {
        Ok(t) => match t.duration_since(UNIX_EPOCH) {
            Ok(dur) => dur.as_millis() as i64,
            Err(err) => -(err.duration().as_millis() as i64),
        },
        Err(_) => 0,
    }
}

fn normalize_ext(ext: &str) -> String {
    let trimmed = ext.trim().to_ascii_lowercase();
    if trimmed.starts_with('.') {
        trimmed
    } else if trimmed.is_empty() {
        String::new()
    } else {
        format!(".{trimmed}")
    }
}

fn path_ext_dot(path: &Path) -> String {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()))
        .unwrap_or_default()
}

fn path_ext_plain(path: &Path) -> String {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default()
}

fn should_skip_name(name: &str) -> bool {
    name.starts_with('.')
        || name == "node_modules"
        || name.eq_ignore_ascii_case("$RECYCLE.BIN")
}

fn canonical_key(path: &str, case_insensitive: bool) -> String {
    if case_insensitive {
        path.to_lowercase()
    } else {
        path.to_string()
    }
}

fn is_within_normalized(root: &str, candidate: &str, case_insensitive: bool) -> bool {
    let r = canonical_key(root, case_insensitive);
    let c = canonical_key(candidate, case_insensitive);
    if r == c {
        return true;
    }
    let sep = std::path::MAIN_SEPARATOR;
    let r_trimmed = r.trim_end_matches(|ch| ch == '/' || ch == '\\');
    if let Some(rest) = c.strip_prefix(r_trimmed) {
        rest.starts_with(sep) || rest.starts_with('/') || rest.starts_with('\\')
    } else {
        false
    }
}

fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let mut ai = a.chars().peekable();
    let mut bi = b.chars().peekable();
    while let (Some(&ac), Some(&bc)) = (ai.peek(), bi.peek()) {
        if ac.is_ascii_digit() && bc.is_ascii_digit() {
            let mut an = String::new();
            while let Some(&c) = ai.peek() {
                if c.is_ascii_digit() {
                    an.push(c);
                    ai.next();
                } else {
                    break;
                }
            }
            let mut bn = String::new();
            while let Some(&c) = bi.peek() {
                if c.is_ascii_digit() {
                    bn.push(c);
                    bi.next();
                } else {
                    break;
                }
            }
            let a_trim = an.trim_start_matches('0');
            let b_trim = bn.trim_start_matches('0');
            let ord = a_trim
                .len()
                .cmp(&b_trim.len())
                .then_with(|| a_trim.cmp(b_trim))
                .then_with(|| an.len().cmp(&bn.len()));
            if ord != std::cmp::Ordering::Equal {
                return ord;
            }
        } else {
            let al = ac.to_lowercase().next().unwrap_or(ac);
            let bl = bc.to_lowercase().next().unwrap_or(bc);
            if al != bl {
                return al.cmp(&bl);
            }
            ai.next();
            bi.next();
        }
    }
    ai.peek().is_some().cmp(&bi.peek().is_some())
}

/// Compute BLAKE3 hex digest for raw bytes.
pub fn hash_bytes_blake3(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

/// Compute streaming BLAKE3 hex digest for a file on disk.
pub fn hash_file_blake3(path: &Path) -> CoreResult<String> {
    let file = File::open(path)
        .map_err(|e| CoreError::msg(format!("无法读取文件用于哈希 {}: {e}", path.display())))?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut hasher = blake3::Hasher::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| CoreError::msg(format!("读取文件失败 {}: {e}", path.display())))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().to_hex().to_string())
}

/// Compute BLAKE3 hashes for many files in parallel using Rayon.
pub fn hash_files_blake3(paths: &[String]) -> Vec<(String, Option<String>)> {
    paths
        .par_iter()
        .map(|p| {
            let digest = hash_file_blake3(Path::new(p)).ok();
            (p.clone(), digest)
        })
        .collect()
}

#[derive(Debug)]
struct Candidate {
    path: PathBuf,
    is_comic_dir: bool,
}

fn compute_comic_page_stamp(dir: &Path, image_exts: &HashSet<String>) -> CoreResult<Option<String>> {
    let read_dir = fs::read_dir(dir)
        .map_err(|e| CoreError::msg(format!("无法读取漫画目录 {}: {e}", dir.display())))?;
    let mut image_names: Vec<(String, PathBuf)> = Vec::new();
    for entry in read_dir {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let ft = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        if !ft.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if should_skip_name(&name) {
            continue;
        }
        let path = entry.path();
        if image_exts.contains(&path_ext_dot(&path)) {
            image_names.push((name, path));
        }
    }
    if image_names.is_empty() {
        return Ok(None);
    }
    image_names.sort_by(|a, b| natural_cmp(&a.0, &b.0));

    let mut hasher = blake3::Hasher::new();
    for (name, path) in &image_names {
        let meta = match fs::metadata(path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let line = format!(
            "{}:{}:{}\n",
            name,
            meta.len(),
            system_time_to_ms(meta.modified())
        );
        hasher.update(line.as_bytes());
    }
    Ok(Some(format!(
        "v2:{}:{}",
        image_names.len(),
        hasher.finalize().to_hex()
    )))
}

fn collect_subtree_candidates(
    root: &Path,
    extensions: &HashSet<String>,
    comic_mode: bool,
    errors: &AtomicU32,
) -> (Vec<Candidate>, bool) {
    let mut out = Vec::new();
    let mut had_error = false;

    let walker = WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return !entry.path_is_symlink();
            }
            if entry.path_is_symlink() {
                return false;
            }
            let name = entry.file_name().to_string_lossy();
            !should_skip_name(&name)
        });

    for item in walker {
        match item {
            Ok(entry) => {
                if entry.path_is_symlink() {
                    continue;
                }
                let ft = entry.file_type();
                if ft.is_dir() {
                    if comic_mode {
                        out.push(Candidate {
                            path: entry.into_path(),
                            is_comic_dir: true,
                        });
                    }
                } else if ft.is_file() {
                    let ext = path_ext_dot(entry.path());
                    if extensions.contains(&ext) {
                        out.push(Candidate {
                            path: entry.into_path(),
                            is_comic_dir: false,
                        });
                    }
                }
            }
            Err(_) => {
                errors.fetch_add(1, Ordering::Relaxed);
                had_error = true;
            }
        }
    }

    (out, had_error)
}

/// Multi-threaded directory scanner with incremental change detection using WalkDir + Rayon + BLAKE3.
pub fn scan_directories(options: &ScanOptions) -> CoreResult<ScanResult> {
    let started = Instant::now();
    let extensions: HashSet<String> = options
        .extensions
        .iter()
        .map(|s| normalize_ext(s))
        .filter(|s| !s.is_empty())
        .collect();
    let image_extensions: HashSet<String> = options
        .image_extensions
        .iter()
        .map(|s| normalize_ext(s))
        .filter(|s| !s.is_empty())
        .collect();

    let errors = AtomicU32::new(0);
    let mut all_candidates: Vec<Candidate> = Vec::new();
    let mut complete_roots: Vec<String> = Vec::new();
    let mut incomplete_roots: Vec<String> = Vec::new();

    for root_str in &options.roots {
        let root_path = PathBuf::from(root_str);
        let sym_meta = match fs::symlink_metadata(&root_path) {
            Ok(m) => m,
            Err(_) => {
                errors.fetch_add(1, Ordering::Relaxed);
                incomplete_roots.push(root_str.clone());
                continue;
            }
        };
        if sym_meta.file_type().is_symlink() {
            continue;
        }
        if sym_meta.is_file() {
            if extensions.contains(&path_ext_dot(&root_path)) {
                all_candidates.push(Candidate {
                    path: root_path,
                    is_comic_dir: false,
                });
            }
            complete_roots.push(root_str.clone());
            continue;
        }

        // Split top-level children so even a single huge root fans out across Rayon threads.
        let top_entries = match fs::read_dir(&root_path) {
            Ok(rd) => rd,
            Err(_) => {
                errors.fetch_add(1, Ordering::Relaxed);
                incomplete_roots.push(root_str.clone());
                continue;
            }
        };

        let mut root_had_error = false;
        let mut subdirs: Vec<PathBuf> = Vec::new();
        if options.comic_mode {
            all_candidates.push(Candidate {
                path: root_path.clone(),
                is_comic_dir: true,
            });
        }

        for entry_res in top_entries {
            match entry_res {
                Ok(entry) => {
                    let ft = match entry.file_type() {
                        Ok(ft) => ft,
                        Err(_) => {
                            errors.fetch_add(1, Ordering::Relaxed);
                            root_had_error = true;
                            continue;
                        }
                    };
                    if ft.is_symlink() {
                        continue;
                    }
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if should_skip_name(&name) {
                        continue;
                    }
                    let path = entry.path();
                    if ft.is_dir() {
                        subdirs.push(path);
                    } else if ft.is_file() && extensions.contains(&path_ext_dot(&path)) {
                        all_candidates.push(Candidate {
                            path,
                            is_comic_dir: false,
                        });
                    }
                }
                Err(_) => {
                    errors.fetch_add(1, Ordering::Relaxed);
                    root_had_error = true;
                }
            }
        }

        let sub_results: Vec<(Vec<Candidate>, bool)> = subdirs
            .par_iter()
            .map(|sub| {
                collect_subtree_candidates(sub, &extensions, options.comic_mode, &errors)
            })
            .collect();

        for (mut cands, sub_err) in sub_results {
            if sub_err {
                root_had_error = true;
            }
            all_candidates.append(&mut cands);
        }

        if root_had_error {
            incomplete_roots.push(root_str.clone());
        } else {
            complete_roots.push(root_str.clone());
        }
    }

    // Build normalized known map if case-insensitive
    let known_lookup: HashMap<String, &KnownFileState> = options
        .known
        .iter()
        .map(|(k, v)| (canonical_key(k, options.case_insensitive_paths), v))
        .collect();

    // Process metadata, comic page stamps, and optional BLAKE3 hashes in parallel.
    let scanned_raw: Vec<Option<ScannedEntry>> = all_candidates
        .into_par_iter()
        .map(|cand| {
            let meta = match fs::metadata(&cand.path) {
                Ok(m) => m,
                Err(_) => {
                    errors.fetch_add(1, Ordering::Relaxed);
                    return None;
                }
            };
            let page_stamp = if cand.is_comic_dir {
                match compute_comic_page_stamp(&cand.path, &image_extensions) {
                    Ok(Some(stamp)) => Some(stamp),
                    Ok(None) => return None, // Directory without direct image files is not a comic
                    Err(_) => {
                        errors.fetch_add(1, Ordering::Relaxed);
                        return None;
                    }
                }
            } else {
                None
            };

            let path_str = cand.path.to_string_lossy().into_owned();
            let size = meta.len();
            let mtime_ms = system_time_to_ms(meta.modified());
            let ctime_ms = system_time_to_ms(meta.created());
            let ext = if cand.is_comic_dir {
                "folder".to_string()
            } else {
                path_ext_plain(&cand.path)
            };

            let key = canonical_key(&path_str, options.case_insensitive_paths);
            let known_entry = known_lookup.get(&key).copied();

            let mut blake3_hash: Option<String> = None;
            let status = match known_entry {
                None => {
                    if options.compute_blake3 && !cand.is_comic_dir {
                        blake3_hash = hash_file_blake3(&cand.path).ok();
                    }
                    "added".to_string()
                }
                Some(prev) => {
                    let meta_same = prev.size == size
                        && prev.mtime_ms == mtime_ms
                        && (!cand.is_comic_dir || prev.page_stamp == page_stamp);
                    if meta_same {
                        blake3_hash = prev.blake3.clone();
                        "unchanged".to_string()
                    } else if options.compute_blake3 && !cand.is_comic_dir {
                        let current_hash = hash_file_blake3(&cand.path).ok();
                        let hash_same = current_hash.is_some() && current_hash == prev.blake3;
                        blake3_hash = current_hash;
                        if hash_same {
                            "unchanged".to_string()
                        } else {
                            "modified".to_string()
                        }
                    } else {
                        "modified".to_string()
                    }
                }
            };

            Some(ScannedEntry {
                path: path_str,
                is_dir: cand.is_comic_dir,
                ext,
                size,
                mtime_ms,
                ctime_ms,
                page_stamp,
                blake3: blake3_hash,
                status,
            })
        })
        .collect();

    // Deduplicate by canonical path key while preserving deterministic order.
    let mut seen_keys = HashSet::new();
    let mut entries: Vec<ScannedEntry> = Vec::with_capacity(scanned_raw.len());
    for entry in scanned_raw.into_iter().flatten() {
        let key = canonical_key(&entry.path, options.case_insensitive_paths);
        if seen_keys.insert(key) {
            entries.push(entry);
        }
    }

    // Identify removed known paths under completed roots.
    let mut removed = Vec::new();
    if !options.known.is_empty() && !complete_roots.is_empty() {
        for known_path in options.known.keys() {
            let key = canonical_key(known_path, options.case_insensitive_paths);
            if !seen_keys.contains(&key)
                && complete_roots
                    .iter()
                    .any(|root| is_within_normalized(root, known_path, options.case_insensitive_paths))
            {
                removed.push(known_path.clone());
            }
        }
    }

    Ok(ScanResult {
        entries,
        removed,
        complete_roots,
        incomplete_roots,
        errors: errors.load(Ordering::Relaxed),
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}
