use image::{ImageFormat, Rgba, RgbaImage};
use kaleid_core::{
    create_thumbnail_bytes, create_thumbnail_file, extract_7z_to_dir, hash_bytes_blake3,
    hash_file_blake3, list_7z_entries, list_archive, list_zip_entries, parse_audio_metadata,
    probe_image_bytes, probe_image_file, read_7z_entry, read_archive_entry, read_zip_entry,
    scan_directories, validate_comic_entry_name, KnownFileState, ScanOptions, ThumbnailOptions,
    DEFAULT_MAX_ENTRIES, DEFAULT_MAX_ENTRY_BYTES, DEFAULT_MAX_TOTAL_BYTES,
};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Cursor, Write};
use std::path::PathBuf;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

fn temp_test_dir(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kaleid-core-test-{}-{}",
        prefix,
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn make_png(width: u32, height: u32, color: [u8; 4]) -> Vec<u8> {
    let img = RgbaImage::from_pixel(width, height, Rgba(color));
    let mut out = Cursor::new(Vec::new());
    img.write_to(&mut out, ImageFormat::Png).unwrap();
    out.into_inner()
}

fn make_wav_with_id3_tags(path: &std::path::Path) {
    // Minimal 1-second 8kHz 8-bit mono PCM WAV with RIFF INFO / ID3v2 tags via lofty!
    let sample_rate: u32 = 8000;
    let num_samples: u32 = 8000;
    let data_size: u32 = num_samples;
    let riff_size: u32 = 36 + data_size;

    let mut wav = Vec::with_capacity((44 + data_size) as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&riff_size.to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes()); // PCM fmt chunk size
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM format
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&sample_rate.to_le_bytes()); // byte rate
    wav.extend_from_slice(&1u16.to_le_bytes()); // block align
    wav.extend_from_slice(&8u16.to_le_bytes()); // bits per sample
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_size.to_le_bytes());
    wav.resize((44 + data_size) as usize, 128);
    fs::write(path, wav).unwrap();

    use lofty::config::WriteOptions;
    use lofty::picture::{MimeType, Picture, PictureType};
    use lofty::prelude::{Accessor, AudioFile, ItemKey, TaggedFileExt};
    use lofty::tag::{ItemValue, Tag, TagItem, TagType};

    let mut tagged = lofty::probe::Probe::open(path).unwrap().read().unwrap();
    let mut tag = Tag::new(TagType::Id3v2);
    tag.set_title("Rust Symphony".to_string());
    tag.set_artist("Kaleid Core".to_string());
    tag.set_album("Phase 4B".to_string());
    tag.insert(TagItem::new(
        ItemKey::ReplayGainTrackGain,
        ItemValue::Text("-4.25 dB".to_string()),
    ));
    tag.insert(TagItem::new(
        ItemKey::UnsyncLyrics,
        ItemValue::Text("[00:01.00]Hello from Rust".to_string()),
    ));
    let cover_png = make_png(32, 32, [20, 120, 220, 255]);
    tag.push_picture(Picture::unchecked(cover_png)
        .pic_type(PictureType::CoverFront)
        .mime_type(MimeType::Png)
        .build());
    tagged.insert_tag(tag);
    tagged
        .save_to_path(path, WriteOptions::default())
        .unwrap();
}

#[test]
fn scanner_walks_parallel_detects_incremental_and_comic_dirs() {
    let root = temp_test_dir("scanner");
    let sub_a = root.join("sub_a");
    let sub_b = root.join("sub_b");
    let hidden = root.join(".hidden");
    let nm = root.join("node_modules");
    fs::create_dir_all(&sub_a).unwrap();
    fs::create_dir_all(&sub_b).unwrap();
    fs::create_dir_all(&hidden).unwrap();
    fs::create_dir_all(&nm).unwrap();

    let img_a = sub_a.join("001.png");
    let img_b = sub_b.join("002.jpg");
    let hidden_img = hidden.join("skip.png");
    let nm_img = nm.join("skip.png");
    let txt_file = sub_a.join("readme.txt");

    fs::write(&img_a, make_png(16, 16, [255, 0, 0, 255])).unwrap();
    fs::write(&img_b, make_png(16, 16, [0, 255, 0, 255])).unwrap();
    fs::write(&hidden_img, b"ignore").unwrap();
    fs::write(&nm_img, b"ignore").unwrap();
    fs::write(&txt_file, b"text").unwrap();

    // First scan: image mode with BLAKE3 hashing
    let res1 = scan_directories(&ScanOptions {
        roots: vec![root.to_string_lossy().into_owned()],
        extensions: vec![".png".to_string(), ".jpg".to_string()],
        comic_mode: false,
        image_extensions: vec![],
        known: HashMap::new(),
        compute_blake3: true,
        case_insensitive_paths: true,
    })
    .unwrap();

    assert_eq!(res1.errors, 0);
    assert_eq!(res1.entries.len(), 2);
    assert!(res1.entries.iter().all(|e| e.status == "added"));
    assert!(res1.entries.iter().all(|e| e.blake3.as_ref().map(|h| h.len()) == Some(64)));

    // Build known map + a phantom removed entry
    let mut known = HashMap::new();
    for entry in &res1.entries {
        known.insert(
            entry.path.clone(),
            KnownFileState {
                size: entry.size,
                mtime_ms: entry.mtime_ms,
                page_stamp: entry.page_stamp.clone(),
                blake3: entry.blake3.clone(),
            },
        );
    }
    let removed_path = sub_b.join("deleted.png").to_string_lossy().into_owned();
    known.insert(
        removed_path.clone(),
        KnownFileState {
            size: 10,
            mtime_ms: 1000,
            page_stamp: None,
            blake3: None,
        },
    );

    // Modify img_b content & size
    fs::write(&img_b, make_png(32, 32, [0, 0, 255, 255])).unwrap();

    let res2 = scan_directories(&ScanOptions {
        roots: vec![root.to_string_lossy().into_owned()],
        extensions: vec![".png".to_string(), ".jpg".to_string()],
        comic_mode: false,
        image_extensions: vec![],
        known,
        compute_blake3: true,
        case_insensitive_paths: true,
    })
    .unwrap();

    let img_a_entry = res2
        .entries
        .iter()
        .find(|e| e.path.ends_with("001.png"))
        .unwrap();
    let img_b_entry = res2
        .entries
        .iter()
        .find(|e| e.path.ends_with("002.jpg"))
        .unwrap();
    assert_eq!(img_a_entry.status, "unchanged");
    assert_eq!(img_b_entry.status, "modified");
    assert_eq!(res2.removed, vec![removed_path]);

    // Comic mode discovers both image folders with page_stamp
    let comic_res = scan_directories(&ScanOptions {
        roots: vec![root.to_string_lossy().into_owned()],
        extensions: vec![".cbz".to_string(), ".zip".to_string()],
        comic_mode: true,
        image_extensions: vec![".png".to_string(), ".jpg".to_string()],
        known: HashMap::new(),
        compute_blake3: false,
        case_insensitive_paths: true,
    })
    .unwrap();
    assert_eq!(comic_res.entries.len(), 2);
    assert!(comic_res.entries.iter().all(|e| e.is_dir && e.ext == "folder" && e.page_stamp.is_some()));

    // BLAKE3 helpers
    let h_file = hash_file_blake3(&img_a).unwrap();
    let h_bytes = hash_bytes_blake3(&fs::read(&img_a).unwrap());
    assert_eq!(h_file, h_bytes);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn audio_metadata_extracts_tags_duration_replaygain_lyrics_and_cover() {
    let dir = temp_test_dir("audio");
    let wav_path = dir.join("sample.wav");
    make_wav_with_id3_tags(&wav_path);

    let meta = parse_audio_metadata(&wav_path, true).unwrap();
    assert_eq!(meta.title.as_deref(), Some("Rust Symphony"));
    assert_eq!(meta.artist.as_deref(), Some("Kaleid Core"));
    assert_eq!(meta.album.as_deref(), Some("Phase 4B"));
    assert!(meta.duration_secs.unwrap_or(0.0) >= 0.9);
    assert!((meta.replay_gain_db.unwrap_or(0.0) - (-4.25)).abs() < 0.01);
    assert_eq!(meta.embedded_lyrics.as_deref(), Some("[00:01.00]Hello from Rust"));
    assert!(meta.cover_data.as_ref().map(|b| !b.is_empty()).unwrap_or(false));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn archive_zip_and_7z_list_read_extract_and_security_guards() {
    let dir = temp_test_dir("archive");

    // 1. Build a valid CBZ (ZIP) archive
    let cbz_path = dir.join("comic.cbz");
    let page_bytes = make_png(64, 48, [120, 80, 200, 255]);
    {
        let file = File::create(&cbz_path).unwrap();
        let mut writer = ZipWriter::new(file);
        let opts = SimpleFileOptions::default();
        writer.start_file("001.png", opts).unwrap();
        writer.write_all(&page_bytes).unwrap();
        writer.start_file("ComicInfo.xml", opts).unwrap();
        writer
            .write_all(b"<ComicInfo><Title>Test</Title></ComicInfo>")
            .unwrap();
        writer.finish().unwrap();
    }

    let listing = list_zip_entries(
        &cbz_path,
        DEFAULT_MAX_ENTRY_BYTES,
        DEFAULT_MAX_TOTAL_BYTES,
        DEFAULT_MAX_ENTRIES,
        true,
    )
    .unwrap();
    assert_eq!(listing.format, "zip");
    assert_eq!(listing.entries.len(), 2);

    let extracted = read_zip_entry(&cbz_path, "001.png", DEFAULT_MAX_ENTRY_BYTES).unwrap();
    assert_eq!(extracted, page_bytes);

    // Unified dispatch
    let via_unified = read_archive_entry(&cbz_path, "ComicInfo.xml", 1024).unwrap();
    assert!(String::from_utf8_lossy(&via_unified).contains("<Title>Test</Title>"));

    // Bomb / size cap test
    assert!(read_zip_entry(&cbz_path, "001.png", 16).is_err());

    // Security validation checks
    assert!(validate_comic_entry_name("../evil.png").is_err());
    assert!(validate_comic_entry_name("CON.png").is_err());
    assert!(validate_comic_entry_name("folder/page 1.png").is_ok());

    // 2. Build a real 7z archive using sevenz-rust compress
    let src_7z_dir = dir.join("src7z");
    fs::create_dir_all(&src_7z_dir).unwrap();
    fs::write(src_7z_dir.join("page1.png"), &page_bytes).unwrap();
    fs::write(src_7z_dir.join("note.txt"), b"hello 7z").unwrap();

    let sz_path = dir.join("comic.cb7");
    sevenz_rust::compress_to_path(&src_7z_dir, &sz_path).unwrap();

    let sz_list = list_7z_entries(
        &sz_path,
        DEFAULT_MAX_ENTRY_BYTES,
        DEFAULT_MAX_TOTAL_BYTES,
        DEFAULT_MAX_ENTRIES,
        true,
    )
    .unwrap();
    assert_eq!(sz_list.format, "7z");
    assert_eq!(sz_list.entries.len(), 2);

    let sz_page = read_7z_entry(&sz_path, "page1.png", DEFAULT_MAX_ENTRY_BYTES).unwrap();
    assert_eq!(sz_page, page_bytes);

    let sz_unified = list_archive(
        &sz_path,
        DEFAULT_MAX_ENTRY_BYTES,
        DEFAULT_MAX_TOTAL_BYTES,
        DEFAULT_MAX_ENTRIES,
        true,
    )
    .unwrap();
    assert_eq!(sz_unified.entries.len(), 2);

    let extract_dir = dir.join("extracted7z");
    let count = extract_7z_to_dir(
        &sz_path,
        &extract_dir,
        DEFAULT_MAX_ENTRY_BYTES,
        DEFAULT_MAX_TOTAL_BYTES,
        DEFAULT_MAX_ENTRIES,
    )
    .unwrap();
    assert_eq!(count, 2);
    assert_eq!(fs::read(extract_dir.join("note.txt")).unwrap(), b"hello 7z");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn image_probe_and_fast_thumbnail_resize() {
    let dir = temp_test_dir("thumb");
    let src_path = dir.join("large.png");
    let out_path = dir.join("thumb.jpg");

    // Transparent 1280x640 PNG -> fit inside 640x640 => 640x320 JPEG flattened on #19191f
    let png_bytes = make_png(1280, 640, [200, 100, 50, 128]);
    fs::write(&src_path, &png_bytes).unwrap();

    let info_bytes = probe_image_bytes(&png_bytes).unwrap();
    assert_eq!(info_bytes.width, 1280);
    assert_eq!(info_bytes.height, 640);
    assert_eq!(info_bytes.format, "png");

    let info_file = probe_image_file(&src_path).unwrap();
    assert_eq!(info_file, info_bytes);

    let opts = ThumbnailOptions::default();
    let (jpeg_bytes, res_mem) = create_thumbnail_bytes(&png_bytes, &opts).unwrap();
    assert_eq!(res_mem.width, 640);
    assert_eq!(res_mem.height, 320);
    assert_eq!(res_mem.original_width, 1280);
    assert_eq!(res_mem.original_height, 640);
    let thumb_info = probe_image_bytes(&jpeg_bytes).unwrap();
    assert_eq!(thumb_info.format, "jpeg");
    assert_eq!(thumb_info.width, 640);
    assert_eq!(thumb_info.height, 320);

    let res_file = create_thumbnail_file(&src_path, &out_path, &opts).unwrap();
    assert_eq!(res_file.width, 640);
    assert_eq!(res_file.height, 320);
    assert!(out_path.exists());

    // Without enlargement: small 100x80 image stays 100x80
    let small_png = make_png(100, 80, [10, 20, 30, 255]);
    let (_, small_res) = create_thumbnail_bytes(&small_png, &opts).unwrap();
    assert_eq!(small_res.width, 100);
    assert_eq!(small_res.height, 80);

    let _ = fs::remove_dir_all(&dir);
}
