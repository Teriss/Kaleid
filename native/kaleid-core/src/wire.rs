use crate::error::{CoreError, CoreResult};
use crate::value::ScriptValue;
use std::io::{Read, Write};

/// Hard cap for a single IPC frame (128 MiB) to guard against malformed streams.
pub const MAX_FRAME_BYTES: usize = 128 * 1024 * 1024;
pub const MAX_BLOBS_PER_FRAME: usize = 16_384;

/// Write a `ScriptValue` as a binary-framed message:
/// `[u32 meta_len LE][u32 blob_count LE][meta_json_utf8][u32 blob0_len LE][blob0]...`
/// Binary buffers travel as raw bytes without Base64 encoding.
pub fn write_frame<W: Write>(writer: &mut W, value: &ScriptValue) -> CoreResult<()> {
    let mut blobs = Vec::new();
    let json = value.to_json_with_blobs(&mut blobs);
    let meta_bytes = serde_json::to_vec(&json)?;

    let total_bytes = meta_bytes.len()
        + blobs
            .iter()
            .map(|b| 4usize.saturating_add(b.len()))
            .sum::<usize>();
    if total_bytes > MAX_FRAME_BYTES {
        return Err(CoreError::Wire(format!(
            "Outbound frame exceeds limit ({total_bytes} > {MAX_FRAME_BYTES})"
        )));
    }
    if blobs.len() > MAX_BLOBS_PER_FRAME {
        return Err(CoreError::Wire(format!(
            "Outbound frame has too many blobs ({})",
            blobs.len()
        )));
    }

    writer.write_all(&(meta_bytes.len() as u32).to_le_bytes())?;
    writer.write_all(&(blobs.len() as u32).to_le_bytes())?;
    writer.write_all(&meta_bytes)?;
    for blob in &blobs {
        writer.write_all(&(blob.len() as u32).to_le_bytes())?;
        writer.write_all(blob)?;
    }
    writer.flush()?;
    Ok(())
}

/// Read a binary-framed `ScriptValue`. Returns `Ok(None)` on clean EOF.
pub fn read_frame<R: Read>(reader: &mut R) -> CoreResult<Option<ScriptValue>> {
    let mut header = [0u8; 8];
    let mut read = 0usize;
    while read < 8 {
        match reader.read(&mut header[read..])? {
            0 if read == 0 => return Ok(None),
            0 => return Err(CoreError::Wire("Unexpected EOF in frame header".into())),
            n => read += n,
        }
    }

    let meta_len = u32::from_le_bytes([header[0], header[1], header[2], header[3]]) as usize;
    let blob_count = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;

    if meta_len > MAX_FRAME_BYTES {
        return Err(CoreError::Wire(format!(
            "Inbound frame metadata exceeds limit ({meta_len})"
        )));
    }
    if blob_count > MAX_BLOBS_PER_FRAME {
        return Err(CoreError::Wire(format!(
            "Inbound frame blob count exceeds limit ({blob_count})"
        )));
    }

    let mut meta_bytes = vec![0u8; meta_len];
    reader.read_exact(&mut meta_bytes)?;

    let mut total_size = meta_len;
    let mut blobs = Vec::with_capacity(blob_count);
    for _ in 0..blob_count {
        let mut len_buf = [0u8; 4];
        reader.read_exact(&mut len_buf)?;
        let blob_len = u32::from_le_bytes(len_buf) as usize;
        total_size = total_size
            .checked_add(blob_len)
            .ok_or_else(|| CoreError::Wire("Frame size overflow".into()))?;
        if total_size > MAX_FRAME_BYTES {
            return Err(CoreError::Wire(format!(
                "Inbound frame exceeds limit ({total_size})"
            )));
        }
        let mut blob = vec![0u8; blob_len];
        reader.read_exact(&mut blob)?;
        blobs.push(blob);
    }

    let json: serde_json::Value = serde_json::from_slice(&meta_bytes)?;
    let value = ScriptValue::from_json_with_blobs(&json, &blobs)?;
    Ok(Some(value))
}
