use crate::error::{CoreError, CoreResult};
use lofty::config::ParseOptions;
use lofty::picture::PictureType;
use lofty::prelude::{Accessor, AudioFile, ItemKey, TaggedFileExt};
use lofty::probe::Probe;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::path::Path;

const MAX_LYRICS_BYTES: usize = 2 * 1024 * 1024;
const MAX_COVER_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AudioMetadata {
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
    pub channels: Option<u8>,
    pub replay_gain_db: Option<f64>,
    pub embedded_lyrics: Option<String>,
    pub cover_data: Option<Vec<u8>>,
    pub cover_mime: Option<String>,
}

fn clean_opt(value: Option<std::borrow::Cow<'_, str>>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn parse_replay_gain_str(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let token = trimmed
        .split_whitespace()
        .next()
        .unwrap_or(trimmed)
        .trim_end_matches(|c: char| !c.is_ascii_digit() && c != '.' && c != '-' && c != '+');
    let parsed = token.parse::<f64>().ok()?;
    if parsed.is_finite() {
        Some(parsed)
    } else {
        None
    }
}

fn extract_replay_gain(tags: &[lofty::tag::Tag]) -> Option<f64> {
    let mut album_gain: Option<f64> = None;
    for tag in tags {
        for item in tag.items() {
            let text = match item.value().text() {
                Some(t) => t,
                None => continue,
            };
            match item.key() {
                ItemKey::ReplayGainTrackGain => {
                    if let Some(db) = parse_replay_gain_str(text) {
                        return Some(db);
                    }
                }
                ItemKey::ReplayGainAlbumGain => {
                    if album_gain.is_none() {
                        album_gain = parse_replay_gain_str(text);
                    }
                }
                _ => {}
            }
        }
    }
    album_gain
}

fn extract_lyrics(tags: &[lofty::tag::Tag]) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    for tag in tags {
        for key in [ItemKey::Lyrics, ItemKey::UnsyncLyrics] {
            for item in tag.get_strings(key) {
                let trimmed = item.trim();
                if !trimmed.is_empty() && !parts.iter().any(|existing| existing == trimmed) {
                    parts.push(trimmed.to_string());
                }
            }
        }
    }
    if parts.is_empty() {
        return None;
    }
    let joined = parts.join("\n");
    if joined.len() <= MAX_LYRICS_BYTES {
        Some(joined)
    } else {
        let mut end = MAX_LYRICS_BYTES;
        while end > 0 && !joined.is_char_boundary(end) {
            end -= 1;
        }
        Some(joined[..end].to_string())
    }
}

fn extract_cover(tags: &[lofty::tag::Tag]) -> (Option<Vec<u8>>, Option<String>) {
    let mut fallback: Option<(&[u8], Option<String>)> = None;
    for tag in tags {
        for pic in tag.pictures() {
            let data = pic.data();
            if data.is_empty() || data.len() > MAX_COVER_BYTES {
                continue;
            }
            let mime = pic.mime_type().map(|m| m.as_str().to_string());
            if pic.pic_type() == PictureType::CoverFront {
                return (Some(data.to_vec()), mime);
            }
            if fallback.is_none() {
                fallback = Some((data, mime));
            }
        }
    }
    match fallback {
        Some((bytes, mime)) => (Some(bytes.to_vec()), mime),
        None => (None, None),
    }
}

/// Parse audio tags, duration, replay gain, embedded lyrics, and optional cover art using Lofty.
pub fn parse_audio_metadata(path: &Path, include_cover: bool) -> CoreResult<AudioMetadata> {
    let probe = Probe::open(path)
        .map_err(|e| CoreError::msg(format!("无法打开音频文件 {}: {e}", path.display())))?
        .options(ParseOptions::new().read_cover_art(include_cover));

    let tagged_file = probe
        .read()
        .map_err(|e| CoreError::msg(format!("无法解析音频标签 {}: {e}", path.display())))?;

    let properties = tagged_file.properties();
    let duration_secs = {
        let secs = properties.duration().as_secs_f64();
        if secs.is_finite() && secs > 0.0 {
            Some(secs)
        } else {
            None
        }
    };

    let primary = tagged_file.primary_tag().or_else(|| tagged_file.first_tag());
    let all_tags = tagged_file.tags();

    let title = primary.and_then(|t| clean_opt(t.title()));
    let artist = primary.and_then(|t| clean_opt(t.artist()));
    let album = primary.and_then(|t| clean_opt(t.album()));
    let album_artist = primary
        .and_then(|t| t.get_string(ItemKey::AlbumArtist))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let genre = primary.and_then(|t| clean_opt(t.genre()));
    let track_number = primary.and_then(|t| t.track());
    let year = primary.and_then(|t| t.date().map(|d| u32::from(d.year)));

    let replay_gain_db = extract_replay_gain(all_tags);
    let embedded_lyrics = extract_lyrics(all_tags);
    let (cover_data, cover_mime) = if include_cover {
        extract_cover(all_tags)
    } else {
        (None, None)
    };

    Ok(AudioMetadata {
        title,
        artist,
        album,
        album_artist,
        genre,
        track_number,
        year,
        duration_secs,
        bitrate_kbps: properties.audio_bitrate(),
        sample_rate: properties.sample_rate(),
        channels: properties.channels(),
        replay_gain_db,
        embedded_lyrics,
        cover_data,
        cover_mime,
    })
}

/// Parse audio metadata for a batch of files in parallel using Rayon.
pub fn parse_audio_metadata_batch(
    paths: &[String],
    include_cover: bool,
) -> Vec<Result<AudioMetadata, String>> {
    paths
        .par_iter()
        .map(|p| parse_audio_metadata(Path::new(p), include_cover).map_err(|e| e.to_string()))
        .collect()
}
