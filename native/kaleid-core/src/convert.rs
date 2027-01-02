use crate::error::{CoreError, CoreResult};
use crate::value::ScriptValue;
use aes::{Aes128, Aes192, Aes256};
use base64::Engine as _;
use cipher::block_padding::NoPadding;
use cipher::{AsyncStreamCipher, BlockDecryptMut, BlockEncryptMut, KeyInit, KeyIvInit, StreamCipher};
use flate2::read::GzDecoder;
use hmac::{Hmac, Mac};
use md5::{Digest as _, Md5};
use rsa::pkcs8::DecodePrivateKey;
use rsa::{Pkcs1v15Encrypt, RsaPrivateKey};
use sha1::Sha1;
use sha2::{Sha256, Sha512};
use std::io::Read;

type HmacMd5 = Hmac<Md5>;
type HmacSha1 = Hmac<Sha1>;
type HmacSha256 = Hmac<Sha256>;
type HmacSha512 = Hmac<Sha512>;

fn extract_bytes(value: Option<&ScriptValue>) -> Vec<u8> {
    match value {
        Some(ScriptValue::Bytes(b)) => b.clone(),
        Some(ScriptValue::String(s)) => s.as_bytes().to_vec(),
        Some(ScriptValue::Array(items)) => items
            .iter()
            .filter_map(|v| v.as_i64().map(|n| (n & 0xff) as u8))
            .collect(),
        _ => Vec::new(),
    }
}

fn extract_string(value: Option<&ScriptValue>) -> String {
    match value {
        Some(ScriptValue::String(s)) => s.clone(),
        Some(ScriptValue::Bytes(b)) => String::from_utf8_lossy(b).into_owned(),
        Some(ScriptValue::Int(i)) => i.to_string(),
        Some(ScriptValue::Float(f)) => f.to_string(),
        Some(ScriptValue::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

/// Dispatch Venera `Convert.*` message (`method: "convert"`).
pub fn handle_convert(message: &ScriptValue) -> CoreResult<ScriptValue> {
    let kind = message
        .get_str("type")
        .ok_or_else(|| CoreError::msg("缺少转换类型"))?;
    let is_encode = message.get_bool("isEncode").unwrap_or(false);
    let raw_value = message.get("value");

    match kind {
        "utf8" => {
            if is_encode {
                Ok(ScriptValue::Bytes(extract_string(raw_value).into_bytes()))
            } else {
                let bytes = extract_bytes(raw_value);
                Ok(ScriptValue::String(
                    String::from_utf8_lossy(&bytes).into_owned(),
                ))
            }
        }
        "gbk" => {
            if is_encode {
                let text = extract_string(raw_value);
                let (encoded, _, _) = encoding_rs::GBK.encode(&text);
                Ok(ScriptValue::Bytes(encoded.into_owned()))
            } else {
                let bytes = extract_bytes(raw_value);
                let (decoded, _, _) = encoding_rs::GBK.decode(&bytes);
                Ok(ScriptValue::String(decoded.into_owned()))
            }
        }
        "base64" => {
            if is_encode {
                let bytes = extract_bytes(raw_value);
                Ok(ScriptValue::String(
                    base64::engine::general_purpose::STANDARD.encode(bytes),
                ))
            } else {
                let text = extract_string(raw_value);
                let cleaned: String = text.chars().filter(|c| !c.is_ascii_whitespace()).collect();
                let decoded = decode_base64_lenient(&cleaned)?;
                Ok(ScriptValue::Bytes(decoded))
            }
        }
        "hex" => {
            let bytes = extract_bytes(raw_value);
            Ok(ScriptValue::String(hex::encode(bytes)))
        }
        "md5" => {
            let bytes = extract_bytes(raw_value);
            Ok(ScriptValue::Bytes(Md5::digest(&bytes).to_vec()))
        }
        "sha1" => {
            let bytes = extract_bytes(raw_value);
            Ok(ScriptValue::Bytes(Sha1::digest(&bytes).to_vec()))
        }
        "sha256" => {
            let bytes = extract_bytes(raw_value);
            Ok(ScriptValue::Bytes(Sha256::digest(&bytes).to_vec()))
        }
        "sha512" => {
            let bytes = extract_bytes(raw_value);
            Ok(ScriptValue::Bytes(Sha512::digest(&bytes).to_vec()))
        }
        "hmac" => {
            let hash = message
                .get_str("hash")
                .ok_or_else(|| CoreError::msg("缺少 HMAC 哈希算法"))?;
            let key = extract_bytes(message.get("key"));
            let data = extract_bytes(raw_value);
            let is_string = message.get_bool("isString").unwrap_or(false);
            let digest = compute_hmac(hash, &key, &data)?;
            if is_string {
                Ok(ScriptValue::String(hex::encode(digest)))
            } else {
                Ok(ScriptValue::Bytes(digest))
            }
        }
        "aes-ecb" | "aes-cbc" | "aes-cfb" | "aes-ofb" => {
            let key = extract_bytes(message.get("key"));
            let iv = extract_bytes(message.get("iv"));
            let data = extract_bytes(raw_value);
            let out = run_aes(kind, is_encode, &key, &iv, &data)?;
            Ok(ScriptValue::Bytes(out))
        }
        "rsa" => {
            let key_b64 = extract_string(message.get("key"));
            let cleaned: String = key_b64.chars().filter(|c| !c.is_ascii_whitespace()).collect();
            let der = decode_base64_lenient(&cleaned)?;
            let private_key = RsaPrivateKey::from_pkcs8_der(&der)
                .map_err(|e| CoreError::msg(format!("无效 RSA 私钥: {e}")))?;
            let data = extract_bytes(raw_value);
            let plain = private_key
                .decrypt(Pkcs1v15Encrypt, &data)
                .map_err(|e| CoreError::msg(format!("RSA 解密失败: {e}")))?;
            Ok(ScriptValue::Bytes(plain))
        }
        other => Err(CoreError::msg(format!("未知转换 {other}"))),
    }
}

fn decode_base64_lenient(input: &str) -> CoreResult<Vec<u8>> {
    base64::engine::general_purpose::STANDARD
        .decode(input)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(input))
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(input))
        .or_else(|_| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(input))
        .map_err(|e| CoreError::msg(format!("Base64 解码失败: {e}")))
}

fn compute_hmac(hash: &str, key: &[u8], data: &[u8]) -> CoreResult<Vec<u8>> {
    match hash.to_ascii_lowercase().as_str() {
        "md5" => {
            let mut mac = <HmacMd5 as Mac>::new_from_slice(key)
                .map_err(|e| CoreError::msg(format!("HMAC 密钥无效: {e}")))?;
            mac.update(data);
            Ok(mac.finalize().into_bytes().to_vec())
        }
        "sha1" => {
            let mut mac = <HmacSha1 as Mac>::new_from_slice(key)
                .map_err(|e| CoreError::msg(format!("HMAC 密钥无效: {e}")))?;
            mac.update(data);
            Ok(mac.finalize().into_bytes().to_vec())
        }
        "sha256" => {
            let mut mac = <HmacSha256 as Mac>::new_from_slice(key)
                .map_err(|e| CoreError::msg(format!("HMAC 密钥无效: {e}")))?;
            mac.update(data);
            Ok(mac.finalize().into_bytes().to_vec())
        }
        "sha512" => {
            let mut mac = <HmacSha512 as Mac>::new_from_slice(key)
                .map_err(|e| CoreError::msg(format!("HMAC 密钥无效: {e}")))?;
            mac.update(data);
            Ok(mac.finalize().into_bytes().to_vec())
        }
        other => Err(CoreError::msg(format!("不支持的 HMAC 算法: {other}"))),
    }
}

fn run_aes(mode: &str, is_encode: bool, key: &[u8], iv: &[u8], data: &[u8]) -> CoreResult<Vec<u8>> {
    let mut buf = data.to_vec();
    match (mode, key.len()) {
        ("aes-ecb", 16) => ecb_nopad::<Aes128>(is_encode, key, &mut buf),
        ("aes-ecb", 24) => ecb_nopad::<Aes192>(is_encode, key, &mut buf),
        ("aes-ecb", 32) => ecb_nopad::<Aes256>(is_encode, key, &mut buf),
        ("aes-cbc", 16) => cbc_nopad::<Aes128>(is_encode, key, iv, &mut buf),
        ("aes-cbc", 24) => cbc_nopad::<Aes192>(is_encode, key, iv, &mut buf),
        ("aes-cbc", 32) => cbc_nopad::<Aes256>(is_encode, key, iv, &mut buf),
        ("aes-cfb", 16) => cfb_run::<Aes128>(is_encode, key, iv, &mut buf),
        ("aes-cfb", 24) => cfb_run::<Aes192>(is_encode, key, iv, &mut buf),
        ("aes-cfb", 32) => cfb_run::<Aes256>(is_encode, key, iv, &mut buf),
        ("aes-ofb", 16) => {
            let mut c = ofb::Ofb::<Aes128>::new_from_slices(key, iv)
                .map_err(|e| CoreError::msg(format!("AES-OFB 初始化失败: {e}")))?;
            c.apply_keystream(&mut buf);
            Ok(buf)
        }
        ("aes-ofb", 24) => {
            let mut c = ofb::Ofb::<Aes192>::new_from_slices(key, iv)
                .map_err(|e| CoreError::msg(format!("AES-OFB 初始化失败: {e}")))?;
            c.apply_keystream(&mut buf);
            Ok(buf)
        }
        ("aes-ofb", 32) => {
            let mut c = ofb::Ofb::<Aes256>::new_from_slices(key, iv)
                .map_err(|e| CoreError::msg(format!("AES-OFB 初始化失败: {e}")))?;
            c.apply_keystream(&mut buf);
            Ok(buf)
        }
        (_, len) => Err(CoreError::msg(format!("无效 AES 密钥长度: {len}"))),
    }
}

fn ecb_nopad<C>(is_encode: bool, key: &[u8], buf: &mut Vec<u8>) -> CoreResult<Vec<u8>>
where
    C: cipher::BlockEncrypt + cipher::BlockDecrypt + cipher::BlockCipher + KeyInit,
{
    let len = buf.len();
    if is_encode {
        let enc = ecb::Encryptor::<C>::new_from_slice(key)
            .map_err(|e| CoreError::msg(format!("AES-ECB 初始化失败: {e}")))?;
        let out = enc
            .encrypt_padded_mut::<NoPadding>(buf, len)
            .map_err(|e| CoreError::msg(format!("AES-ECB 加密失败: {e}")))?;
        Ok(out.to_vec())
    } else {
        let dec = ecb::Decryptor::<C>::new_from_slice(key)
            .map_err(|e| CoreError::msg(format!("AES-ECB 初始化失败: {e}")))?;
        let out = dec
            .decrypt_padded_mut::<NoPadding>(buf)
            .map_err(|e| CoreError::msg(format!("AES-ECB 解密失败: {e}")))?;
        Ok(out.to_vec())
    }
}

fn cbc_nopad<C>(
    is_encode: bool,
    key: &[u8],
    iv: &[u8],
    buf: &mut Vec<u8>,
) -> CoreResult<Vec<u8>>
where
    C: cipher::BlockEncrypt + cipher::BlockDecrypt + cipher::BlockCipher + KeyInit,
{
    let len = buf.len();
    if is_encode {
        let enc = cbc::Encryptor::<C>::new_from_slices(key, iv)
            .map_err(|e| CoreError::msg(format!("AES-CBC 初始化失败: {e}")))?;
        let out = enc
            .encrypt_padded_mut::<NoPadding>(buf, len)
            .map_err(|e| CoreError::msg(format!("AES-CBC 加密失败: {e}")))?;
        Ok(out.to_vec())
    } else {
        let dec = cbc::Decryptor::<C>::new_from_slices(key, iv)
            .map_err(|e| CoreError::msg(format!("AES-CBC 初始化失败: {e}")))?;
        let out = dec
            .decrypt_padded_mut::<NoPadding>(buf)
            .map_err(|e| CoreError::msg(format!("AES-CBC 解密失败: {e}")))?;
        Ok(out.to_vec())
    }
}

fn cfb_run<C>(is_encode: bool, key: &[u8], iv: &[u8], buf: &mut Vec<u8>) -> CoreResult<Vec<u8>>
where
    C: cipher::BlockEncrypt + cipher::BlockCipher + KeyInit,
{
    if is_encode {
        let enc = cfb_mode::Encryptor::<C>::new_from_slices(key, iv)
            .map_err(|e| CoreError::msg(format!("AES-CFB 初始化失败: {e}")))?;
        enc.encrypt(buf);
    } else {
        let dec = cfb_mode::Decryptor::<C>::new_from_slices(key, iv)
            .map_err(|e| CoreError::msg(format!("AES-CFB 初始化失败: {e}")))?;
        dec.decrypt(buf);
    }
    Ok(buf.clone())
}

/// SHA-256 hex digest helper (matches NovelSource `host.digest`).
pub fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

/// Gzip decompression helper (matches NovelSource `host.gunzip`).
pub fn gunzip_bytes(input: &[u8]) -> CoreResult<Vec<u8>> {
    let mut decoder = GzDecoder::new(input);
    let mut out = Vec::new();
    decoder.read_to_end(&mut out)?;
    Ok(out)
}
