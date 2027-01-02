use crate::error::{CoreError, CoreResult};
use crate::value::ScriptValue;
use image::{ImageFormat, ImageReader, Limits, RgbaImage};
use std::collections::HashMap;
use std::io::Cursor;

pub const MAX_IMAGE_PIXELS: u64 = 40_000_000;
pub const MAX_IMAGE_STORE_BYTES: usize = 256 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageInfo {
    pub format: String,
    pub width: u32,
    pub height: u32,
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
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| CoreError::msg(format!("无法识别图片格式: {e}")))?;
    let format = reader
        .format()
        .ok_or_else(|| CoreError::msg("无法识别图片格式"))?;
    let (width, height) = reader
        .into_dimensions()
        .map_err(|e| CoreError::msg(format!("无法读取图片尺寸: {e}")))?;
    if width == 0 || height == 0 || (width as u64) * (height as u64) > MAX_IMAGE_PIXELS {
        return Err(CoreError::msg("图片尺寸超出限制"));
    }
    let format_name = match format {
        ImageFormat::Png => "png",
        ImageFormat::Jpeg => "jpeg",
        ImageFormat::WebP => "webp",
        ImageFormat::Gif => "gif",
        ImageFormat::Bmp => "bmp",
        other => return Err(CoreError::msg(format!("不支持的图片格式: {other:?}"))),
    };
    Ok(ImageInfo {
        format: format_name.to_string(),
        width,
        height,
    })
}
