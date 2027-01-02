use crate::error::{CoreError, CoreResult};
use crate::value::ScriptValue;
use fast_image_resize::images::Image as FirImage;
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::codecs::jpeg::JpegEncoder;
use image::{ImageDecoder, ImageFormat, ImageReader, Limits, RgbaImage};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Cursor;
use std::path::Path;

pub const MAX_IMAGE_PIXELS: u64 = 40_000_000;
pub const MAX_THUMBNAIL_INPUT_PIXELS: u64 = 100_000_000;
pub const MAX_IMAGE_STORE_BYTES: usize = 256 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageInfo {
    pub format: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThumbnailOptions {
    pub max_width: u32,
    pub max_height: u32,
    pub quality: u8,
    pub background_rgb: [u8; 3],
    pub max_input_pixels: u64,
}

impl Default for ThumbnailOptions {
    fn default() -> Self {
        Self {
            max_width: 640,
            max_height: 640,
            quality: 82,
            background_rgb: [0x19, 0x19, 0x1f],
            max_input_pixels: MAX_THUMBNAIL_INPUT_PIXELS,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThumbnailResult {
    pub width: u32,
    pub height: u32,
    pub original_width: u32,
    pub original_height: u32,
    pub bytes_written: usize,
}

struct StoredImage {
    width: usize,
    height: usize,
    rgba: Vec<u8>,
}

/// Per-runtime RGBA pixel buffer store implementing Venera `Image` descrambling APIs.
#[derive(Default)]
pub struct ImageStore {
    images: HashMap<i64, StoredImage>,
    serial: i64,
}

impl ImageStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&mut self) {
        self.images.clear();
    }

    fn total_bytes(&self) -> usize {
        self.images.values().map(|img| img.rgba.len()).sum()
    }

    pub fn store_rgba(&mut self, width: usize, height: usize, rgba: Option<Vec<u8>>) -> CoreResult<i64> {
        if width == 0 || height == 0 {
            return Err(CoreError::msg("图片处理超过内存限制"));
        }
        let pixels = (width as u64)
            .checked_mul(height as u64)
            .ok_or_else(|| CoreError::msg("图片处理超过内存限制"))?;
        if pixels > MAX_IMAGE_PIXELS {
            return Err(CoreError::msg("图片处理超过内存限制"));
        }
        let byte_len = (pixels as usize)
            .checked_mul(4)
            .ok_or_else(|| CoreError::msg("图片处理超过内存限制"))?;
        if self.total_bytes().saturating_add(byte_len) > MAX_IMAGE_STORE_BYTES {
            return Err(CoreError::msg("图片处理超过内存限制"));
        }
        let data = match rgba {
            Some(buf) => {
                if buf.len() != byte_len {
                    return Err(CoreError::msg("图片像素缓冲大小无效"));
                }
                buf
            }
            None => vec![0u8; byte_len],
        };
        self.serial += 1;
        let id = self.serial;
        self.images.insert(
            id,
            StoredImage {
                width,
                height,
                rgba: data,
            },
        );
        Ok(id)
    }

    pub fn decode_and_store(&mut self, encoded: &[u8]) -> CoreResult<i64> {
        let mut reader = ImageReader::new(Cursor::new(encoded))
            .with_guessed_format()
            .map_err(|e| CoreError::msg(format!("无法识别图片格式: {e}")))?;
        let mut limits = Limits::default();
        limits.max_alloc = Some(MAX_IMAGE_STORE_BYTES as u64);
        reader.limits(limits);

        let (w, h) = reader
            .into_dimensions()
            .map_err(|e| CoreError::msg(format!("无法读取图片尺寸: {e}")))?;
        if (w as u64) * (h as u64) > MAX_IMAGE_PIXELS {
            return Err(CoreError::msg("图片像素数超过限制"));
        }

        let mut reader = ImageReader::new(Cursor::new(encoded))
            .with_guessed_format()
            .map_err(|e| CoreError::msg(format!("无法识别图片格式: {e}")))?;
        let mut limits = Limits::default();
        limits.max_alloc = Some(MAX_IMAGE_STORE_BYTES as u64);
        reader.limits(limits);

        let dyn_img = reader
            .decode()
            .map_err(|e| CoreError::msg(format!("图片解码失败: {e}")))?;
        let rgba = dyn_img.to_rgba8();
        let width = rgba.width() as usize;
        let height = rgba.height() as usize;
        self.store_rgba(width, height, Some(rgba.into_raw()))
    }

    pub fn encode_png(&self, id: i64) -> CoreResult<Vec<u8>> {
        let img = self
            .images
            .get(&id)
            .ok_or_else(|| CoreError::msg("图片处理没有返回有效图片"))?;
        let rgba = RgbaImage::from_raw(img.width as u32, img.height as u32, img.rgba.clone())
            .ok_or_else(|| CoreError::msg("图片缓冲无效"))?;
        let mut out = Cursor::new(Vec::new());
        rgba.write_to(&mut out, ImageFormat::Png)
            .map_err(|e| CoreError::msg(format!("PNG 编码失败: {e}")))?;
        Ok(out.into_inner())
    }

    pub fn handle(&mut self, message: &ScriptValue) -> CoreResult<ScriptValue> {
        let func = message
            .get_str("function")
            .ok_or_else(|| CoreError::msg("缺少图片操作类型"))?;

        if func == "emptyImage" {
            let w = to_non_neg_usize(message.get_i64("width"))?;
            let h = to_non_neg_usize(message.get_i64("height"))?;
            let id = self.store_rgba(w, h, None)?;
            return Ok(ScriptValue::Int(id));
        }

        let key = message
            .get_i64("key")
            .ok_or_else(|| CoreError::msg("图片已释放"))?;
        if !self.images.contains_key(&key) {
            return Err(CoreError::msg("图片已释放"));
        }

        match func {
            "getWidth" => Ok(ScriptValue::Int(self.images[&key].width as i64)),
            "getHeight" => Ok(ScriptValue::Int(self.images[&key].height as i64)),
            "copyAndRotate90" => {
                let (src_w, src_h) = {
                    let img = &self.images[&key];
                    (img.width, img.height)
                };
                let dst_w = src_h;
                let dst_h = src_w;
                let new_id = self.store_rgba(dst_w, dst_h, None)?;
                // Copy pixels from src to rotated dst: (x, y) -> (src_h - 1 - y, x)
                let src_data = self.images[&key].rgba.clone();
                let dst_img = self.images.get_mut(&new_id).unwrap();
                for y in 0..src_h {
                    for x in 0..src_w {
                        let src_off = (y * src_w + x) * 4;
                        let dst_off = (x * dst_w + (src_h - y - 1)) * 4;
                        dst_img.rgba[dst_off..dst_off + 4]
                            .copy_from_slice(&src_data[src_off..src_off + 4]);
                    }
                }
                Ok(ScriptValue::Int(new_id))
            }
            "copyRange" => {
                let sx = to_non_neg_usize(message.get_i64("x").or(Some(0)))?;
                let sy = to_non_neg_usize(message.get_i64("y").or(Some(0)))?;
                let (src_w, src_h) = {
                    let img = &self.images[&key];
                    (img.width, img.height)
                };
                let width = to_non_neg_usize(message.get_i64("width").or(Some(src_w as i64)))?;
                let height = to_non_neg_usize(message.get_i64("height").or(Some(src_h as i64)))?;
                if sx.checked_add(width).map_or(true, |e| e > src_w)
                    || sy.checked_add(height).map_or(true, |e| e > src_h)
                {
                    return Err(CoreError::msg("无效图片范围"));
                }
                let new_id = self.store_rgba(width, height, None)?;
                let src_data = self.images[&key].rgba.clone();
                let dst_img = self.images.get_mut(&new_id).unwrap();
                for y in 0..height {
                    let src_off = ((sy + y) * src_w + sx) * 4;
                    let dst_off = (y * width) * 4;
                    let row_bytes = width * 4;
                    dst_img.rgba[dst_off..dst_off + row_bytes]
                        .copy_from_slice(&src_data[src_off..src_off + row_bytes]);
                }
                Ok(ScriptValue::Int(new_id))
            }
            "fillImageAt" | "fillImageRangeAt" => {
                let src_key = message
                    .get_i64("image")
                    .ok_or_else(|| CoreError::msg("源图片已释放"))?;
                let (src_w, src_h, src_data) = {
                    let src = self
                        .images
                        .get(&src_key)
                        .ok_or_else(|| CoreError::msg("源图片已释放"))?;
                    (src.width, src.height, src.rgba.clone())
                };
                let (dst_w, dst_h) = {
                    let dst = &self.images[&key];
                    (dst.width, dst.height)
                };
                let sx = to_non_neg_usize(message.get_i64("srcX").or(Some(0)))?;
                let sy = to_non_neg_usize(message.get_i64("srcY").or(Some(0)))?;
                let dx = to_non_neg_usize(message.get_i64("x").or(Some(0)))?;
                let dy = to_non_neg_usize(message.get_i64("y").or(Some(0)))?;
                let width = to_non_neg_usize(message.get_i64("width").or(Some(src_w as i64)))?;
                let height = to_non_neg_usize(message.get_i64("height").or(Some(src_h as i64)))?;

                if sx.checked_add(width).map_or(true, |e| e > src_w)
                    || sy.checked_add(height).map_or(true, |e| e > src_h)
                    || dx.checked_add(width).map_or(true, |e| e > dst_w)
                    || dy.checked_add(height).map_or(true, |e| e > dst_h)
                {
                    return Err(CoreError::msg("无效图片范围"));
                }
                let dst_img = self.images.get_mut(&key).unwrap();
                let row_bytes = width * 4;
                for y in 0..height {
                    let src_off = ((sy + y) * src_w + sx) * 4;
                    let dst_off = ((dy + y) * dst_w + dx) * 4;
                    dst_img.rgba[dst_off..dst_off + row_bytes]
                        .copy_from_slice(&src_data[src_off..src_off + row_bytes]);
                }
                Ok(ScriptValue::Null)
            }
            other => Err(CoreError::msg(format!("未知图片操作 {other}"))),
        }
    }
}

fn to_non_neg_usize(val: Option<i64>) -> CoreResult<usize> {
    match val {
        Some(v) if v >= 0 => usize::try_from(v).map_err(|_| CoreError::msg("无效图片范围")),
        _ => Err(CoreError::msg("无效图片范围")),
    }
}

/// Validate an encoded image buffer and extract its format and dimensions.
pub fn validate_image(bytes: &[u8]) -> CoreResult<ImageInfo> {
    probe_image_bytes_with_limit(bytes, MAX_IMAGE_PIXELS)
}

fn format_name(format: ImageFormat) -> CoreResult<&'static str> {
    match format {
        ImageFormat::Png => Ok("png"),
        ImageFormat::Jpeg => Ok("jpeg"),
        ImageFormat::WebP => Ok("webp"),
        ImageFormat::Gif => Ok("gif"),
        ImageFormat::Bmp => Ok("bmp"),
        other => Err(CoreError::msg(format!("不支持的图片格式: {other:?}"))),
    }
}

fn probe_image_bytes_with_limit(bytes: &[u8], max_pixels: u64) -> CoreResult<ImageInfo> {
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| CoreError::msg(format!("无法识别图片格式: {e}")))?;
    let format = reader
        .format()
        .ok_or_else(|| CoreError::msg("无法识别图片格式"))?;
    let (width, height) = reader
        .into_dimensions()
        .map_err(|e| CoreError::msg(format!("无法读取图片尺寸: {e}")))?;
    if width == 0 || height == 0 || (width as u64) * (height as u64) > max_pixels {
        return Err(CoreError::msg("图片尺寸超出限制"));
    }
    Ok(ImageInfo {
        format: format_name(format)?.to_string(),
        width,
        height,
    })
}

/// Fast header-only image dimension & format probe from raw bytes (up to 100M pixels).
pub fn probe_image_bytes(bytes: &[u8]) -> CoreResult<ImageInfo> {
    probe_image_bytes_with_limit(bytes, MAX_THUMBNAIL_INPUT_PIXELS)
}

/// Fast header-only image dimension & format probe from a file path (no full decode).
pub fn probe_image_file(path: &Path) -> CoreResult<ImageInfo> {
    let reader = ImageReader::open(path)
        .map_err(|e| CoreError::msg(format!("无法打开图片 {}: {e}", path.display())))?
        .with_guessed_format()
        .map_err(|e| CoreError::msg(format!("无法识别图片格式 {}: {e}", path.display())))?;
    let format = reader
        .format()
        .ok_or_else(|| CoreError::msg("无法识别图片格式"))?;
    let (width, height) = reader
        .into_dimensions()
        .map_err(|e| CoreError::msg(format!("无法读取图片尺寸: {e}")))?;
    if width == 0 || height == 0 || (width as u64) * (height as u64) > MAX_THUMBNAIL_INPUT_PIXELS {
        return Err(CoreError::msg("图片尺寸超出限制"));
    }
    Ok(ImageInfo {
        format: format_name(format)?.to_string(),
        width,
        height,
    })
}

fn fit_inside_without_enlargement(
    src_w: u32,
    src_h: u32,
    max_w: u32,
    max_h: u32,
) -> (u32, u32) {
    let max_w = max_w.max(1);
    let max_h = max_h.max(1);
    if src_w <= max_w && src_h <= max_h {
        return (src_w, src_h);
    }
    let scale = (max_w as f64 / src_w as f64).min(max_h as f64 / src_h as f64);
    let dst_w = ((src_w as f64 * scale).round() as u32).clamp(1, max_w);
    let dst_h = ((src_h as f64 * scale).round() as u32).clamp(1, max_h);
    (dst_w, dst_h)
}

fn flatten_rgba_to_rgb(rgba: &[u8], bg: [u8; 3]) -> Vec<u8> {
    let pixel_count = rgba.len() / 4;
    let mut rgb = Vec::with_capacity(pixel_count * 3);
    let bg_r = bg[0] as u32;
    let bg_g = bg[1] as u32;
    let bg_b = bg[2] as u32;
    for px in rgba.chunks_exact(4) {
        let a = px[3] as u32;
        if a == 255 {
            rgb.push(px[0]);
            rgb.push(px[1]);
            rgb.push(px[2]);
        } else if a == 0 {
            rgb.push(bg[0]);
            rgb.push(bg[1]);
            rgb.push(bg[2]);
        } else {
            let inv = 255 - a;
            rgb.push(((px[0] as u32 * a + bg_r * inv + 127) / 255) as u8);
            rgb.push(((px[1] as u32 * a + bg_g * inv + 127) / 255) as u8);
            rgb.push(((px[2] as u32 * a + bg_b * inv + 127) / 255) as u8);
        }
    }
    rgb
}

/// Decode, EXIF-orient, resize with SIMD `fast_image_resize`, flatten alpha, and encode as JPEG.
pub fn create_thumbnail_bytes(
    input: &[u8],
    opts: &ThumbnailOptions,
) -> CoreResult<(Vec<u8>, ThumbnailResult)> {
    let mut reader = ImageReader::new(Cursor::new(input))
        .with_guessed_format()
        .map_err(|e| CoreError::msg(format!("无法识别图片格式: {e}")))?;
    let mut limits = Limits::default();
    limits.max_alloc = Some(512 * 1024 * 1024);
    reader.limits(limits);

    let mut decoder = reader
        .into_decoder()
        .map_err(|e| CoreError::msg(format!("图片解码初始化失败: {e}")))?;
    let (raw_w, raw_h) = decoder.dimensions();
    if raw_w == 0
        || raw_h == 0
        || (raw_w as u64).saturating_mul(raw_h as u64) > opts.max_input_pixels
    {
        return Err(CoreError::msg("图片像素数超过缩略图限制"));
    }
    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);

    let mut dyn_img = image::DynamicImage::from_decoder(decoder)
        .map_err(|e| CoreError::msg(format!("图片解码失败: {e}")))?;
    dyn_img.apply_orientation(orientation);

    let src_rgba = dyn_img.to_rgba8();
    let src_w = src_rgba.width();
    let src_h = src_rgba.height();
    let (dst_w, dst_h) =
        fit_inside_without_enlargement(src_w, src_h, opts.max_width, opts.max_height);

    let resized_rgba = if dst_w == src_w && dst_h == src_h {
        src_rgba.into_raw()
    } else {
        let src_image = FirImage::from_vec_u8(src_w, src_h, src_rgba.into_raw(), PixelType::U8x4)
            .map_err(|e| CoreError::msg(format!("缩略图源缓冲构建失败: {e}")))?;
        let mut dst_image = FirImage::new(dst_w, dst_h, PixelType::U8x4);
        let mut resizer = Resizer::new();
        let resize_opts = ResizeOptions::new()
            .resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3));
        resizer
            .resize(&src_image, &mut dst_image, Some(&resize_opts))
            .map_err(|e| CoreError::msg(format!("缩略图缩放失败: {e}")))?;
        dst_image.into_vec()
    };

    let rgb = flatten_rgba_to_rgb(&resized_rgba, opts.background_rgb);
    let mut jpeg_out = Vec::with_capacity((dst_w * dst_h / 4).max(4096) as usize);
    let quality = opts.quality.clamp(1, 100);
    let mut encoder = JpegEncoder::new_with_quality(&mut jpeg_out, quality);
    encoder
        .encode(&rgb, dst_w, dst_h, image::ExtendedColorType::Rgb8)
        .map_err(|e| CoreError::msg(format!("缩略图 JPEG 编码失败: {e}")))?;

    let bytes_written = jpeg_out.len();
    Ok((
        jpeg_out,
        ThumbnailResult {
            width: dst_w,
            height: dst_h,
            original_width: src_w,
            original_height: src_h,
            bytes_written,
        },
    ))
}

fn write_file_atomic(output_path: &Path, bytes: &[u8]) -> CoreResult<()> {
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| CoreError::msg(format!("无法创建缩略图目录: {e}")))?;
    }
    let tmp_name = format!(
        ".{}.{}.tmp",
        output_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("thumb"),
        uuid::Uuid::new_v4()
    );
    let tmp_path = output_path.with_file_name(tmp_name);
    fs::write(&tmp_path, bytes).map_err(|e| CoreError::msg(format!("写入缩略图失败: {e}")))?;
    if let Err(err) = fs::rename(&tmp_path, output_path) {
        let _ = fs::remove_file(&tmp_path);
        // Fallback direct write if rename across replace fails on Windows under contention
        fs::write(output_path, bytes)
            .map_err(|e| CoreError::msg(format!("保存缩略图失败: {err} / {e}")))?;
    }
    Ok(())
}

/// Generate a JPEG thumbnail from raw encoded image bytes and write it to `output_path`.
pub fn create_thumbnail_from_bytes_to_file(
    input: &[u8],
    output_path: &Path,
    opts: &ThumbnailOptions,
) -> CoreResult<ThumbnailResult> {
    let (jpeg, result) = create_thumbnail_bytes(input, opts)?;
    write_file_atomic(output_path, &jpeg)?;
    Ok(result)
}

/// Generate a JPEG thumbnail from an image file and write it to `output_path`.
pub fn create_thumbnail_file(
    input_path: &Path,
    output_path: &Path,
    opts: &ThumbnailOptions,
) -> CoreResult<ThumbnailResult> {
    let bytes = fs::read(input_path)
        .map_err(|e| CoreError::msg(format!("无法读取源图片 {}: {e}", input_path.display())))?;
    create_thumbnail_from_bytes_to_file(&bytes, output_path, opts)
}
