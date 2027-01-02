use crate::error::{CoreError, CoreResult};
use rquickjs::{Array, ArrayBuffer, Ctx, Function, Object, Persistent, Type, Value};
use serde_json::{Map as JsonMap, Number as JsonNumber, Value as JsonValue};

/// Sentinel key used inside JSON envelopes to reference raw binary blob slots.
pub const BLOB_SENTINEL_KEY: &str = "$kaleidBlob";
/// Sentinel key used inside JSON envelopes to preserve JavaScript `undefined`.
pub const UNDEF_SENTINEL_KEY: &str = "$kaleidUndef";

/// Platform-agnostic, binary-preserving value tree exchanged between QuickJS,
/// Rust native modules, and external hosts without Base64 encoding.
#[derive(Debug, Clone, PartialEq)]
pub enum ScriptValue {
    Undefined,
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    String(String),
    Bytes(Vec<u8>),
    Array(Vec<ScriptValue>),
    Object(Vec<(String, ScriptValue)>),
}

impl ScriptValue {
    pub fn is_null(&self) -> bool {
        matches!(self, Self::Null | Self::Undefined)
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Self::Int(i) => Some(*i),
            Self::Float(f) if f.is_finite() && f.fract() == 0.0 => Some(*f as i64),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Self::Int(i) => Some(*i as f64),
            Self::Float(f) => Some(*f),
            _ => None,
        }
    }

    pub fn as_bytes(&self) -> Option<&[u8]> {
        match self {
            Self::Bytes(b) => Some(b.as_slice()),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[ScriptValue]> {
        match self {
            Self::Array(items) => Some(items.as_slice()),
            _ => None,
        }
    }

    pub fn as_object(&self) -> Option<&[(String, ScriptValue)]> {
        match self {
            Self::Object(entries) => Some(entries.as_slice()),
            _ => None,
        }
    }

    pub fn get(&self, key: &str) -> Option<&ScriptValue> {
        match self {
            Self::Object(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn get_str(&self, key: &str) -> Option<&str> {
        self.get(key).and_then(Self::as_str)
    }

    pub fn get_i64(&self, key: &str) -> Option<i64> {
        self.get(key).and_then(Self::as_i64)
    }

    pub fn get_f64(&self, key: &str) -> Option<f64> {
        self.get(key).and_then(Self::as_f64)
    }

    pub fn get_bool(&self, key: &str) -> Option<bool> {
        self.get(key).and_then(Self::as_bool)
    }

    pub fn get_bytes(&self, key: &str) -> Option<&[u8]> {
        self.get(key).and_then(Self::as_bytes)
    }

    /// Convert to a JSON value while extracting raw binary payloads into `blobs`.
    pub fn to_json_with_blobs(&self, blobs: &mut Vec<Vec<u8>>) -> JsonValue {
        match self {
            Self::Undefined => {
                let mut map = JsonMap::with_capacity(1);
                map.insert(UNDEF_SENTINEL_KEY.to_string(), JsonValue::Bool(true));
                JsonValue::Object(map)
            }
            Self::Null => JsonValue::Null,
            Self::Bool(b) => JsonValue::Bool(*b),
            Self::Int(i) => JsonValue::Number((*i).into()),
            Self::Float(f) => JsonNumber::from_f64(*f)
                .map(JsonValue::Number)
                .unwrap_or(JsonValue::Null),
            Self::String(s) => JsonValue::String(s.clone()),
            Self::Bytes(bytes) => {
                let index = blobs.len();
                blobs.push(bytes.clone());
                let mut map = JsonMap::with_capacity(1);
                map.insert(BLOB_SENTINEL_KEY.to_string(), JsonValue::Number(index.into()));
                JsonValue::Object(map)
            }
            Self::Array(items) => {
                JsonValue::Array(items.iter().map(|item| item.to_json_with_blobs(blobs)).collect())
            }
            Self::Object(entries) => {
                let mut map = JsonMap::with_capacity(entries.len());
                for (k, v) in entries {
                    map.insert(k.clone(), v.to_json_with_blobs(blobs));
                }
                JsonValue::Object(map)
            }
        }
    }

    /// Reconstruct from JSON + raw binary blobs table.
    pub fn from_json_with_blobs(json: &JsonValue, blobs: &[Vec<u8>]) -> CoreResult<Self> {
        match json {
            JsonValue::Null => Ok(Self::Null),
            JsonValue::Bool(b) => Ok(Self::Bool(*b)),
            JsonValue::Number(n) => {
                if let Some(i) = n.as_i64() {
                    Ok(Self::Int(i))
                } else if let Some(u) = n.as_u64() {
                    if u <= i64::MAX as u64 {
                        Ok(Self::Int(u as i64))
                    } else {
                        Ok(Self::Float(u as f64))
                    }
                } else if let Some(f) = n.as_f64() {
                    Ok(Self::Float(f))
                } else {
                    Ok(Self::Null)
                }
            }
            JsonValue::String(s) => Ok(Self::String(s.clone())),
            JsonValue::Array(items) => {
                let mut out = Vec::with_capacity(items.len());
                for item in items {
                    out.push(Self::from_json_with_blobs(item, blobs)?);
                }
                Ok(Self::Array(out))
            }
            JsonValue::Object(map) => {
                if map.len() == 1 {
                    if map.get(UNDEF_SENTINEL_KEY).is_some() {
                        return Ok(Self::Undefined);
                    }
                    if let Some(idx_val) = map.get(BLOB_SENTINEL_KEY) {
                        if let Some(idx) = idx_val.as_u64() {
                            let blob = blobs.get(idx as usize).ok_or_else(|| {
                                CoreError::Wire(format!("Missing binary blob slot {idx}"))
                            })?;
                            return Ok(Self::Bytes(blob.clone()));
                        }
                    }
                }
                let mut entries = Vec::with_capacity(map.len());
                for (k, v) in map {
                    entries.push((k.clone(), Self::from_json_with_blobs(v, blobs)?));
                }
                Ok(Self::Object(entries))
            }
        }
    }

    pub fn from_json(json: &JsonValue) -> Self {
        Self::from_json_with_blobs(json, &[]).unwrap_or(Self::Null)
    }

    pub fn to_plain_json(&self) -> JsonValue {
        match self {
            Self::Undefined | Self::Null => JsonValue::Null,
            Self::Bool(b) => JsonValue::Bool(*b),
            Self::Int(i) => JsonValue::Number((*i).into()),
            Self::Float(f) => JsonNumber::from_f64(*f)
                .map(JsonValue::Number)
                .unwrap_or(JsonValue::Null),
            Self::String(s) => JsonValue::String(s.clone()),
            Self::Bytes(bytes) => {
                JsonValue::Array(bytes.iter().map(|b| JsonValue::Number((*b).into())).collect())
            }
            Self::Array(items) => {
                JsonValue::Array(items.iter().map(Self::to_plain_json).collect())
            }
            Self::Object(entries) => {
                let mut map = JsonMap::with_capacity(entries.len());
                for (k, v) in entries {
                    map.insert(k.clone(), v.to_plain_json());
                }
                JsonValue::Object(map)
            }
        }
    }
}

/// Optional callback-reference store used in comic mode for `{ $fn: id }` marshaling.
pub trait RefTable {
    fn register_fn<'js>(&mut self, ctx: &Ctx<'js>, func: Function<'js>) -> u64;
    fn lookup_fn<'js>(&self, ctx: &Ctx<'js>, id: u64) -> Option<Function<'js>>;
}

pub struct NoRefs;
impl RefTable for NoRefs {
    fn register_fn<'js>(&mut self, _ctx: &Ctx<'js>, _func: Function<'js>) -> u64 {
        0
    }
    fn lookup_fn<'js>(&self, _ctx: &Ctx<'js>, _id: u64) -> Option<Function<'js>> {
        None
    }
}

pub struct ComicRefTable {
    next_id: u64,
    refs: std::collections::HashMap<u64, Persistent<Function<'static>>>,
}

impl Default for ComicRefTable {
    fn default() -> Self {
        Self::new()
    }
}

impl ComicRefTable {
    pub fn new() -> Self {
        Self {
            next_id: 0,
            refs: std::collections::HashMap::new(),
        }
    }

    pub fn remove(&mut self, id: u64) {
        self.refs.remove(&id);
    }

    pub fn clear(&mut self) {
        self.refs.clear();
    }

    pub fn len(&self) -> usize {
        self.refs.len()
    }

    pub fn is_empty(&self) -> bool {
        self.refs.is_empty()
    }
}

impl RefTable for ComicRefTable {
    fn register_fn<'js>(&mut self, ctx: &Ctx<'js>, func: Function<'js>) -> u64 {
        self.next_id += 1;
        let id = self.next_id;
        self.refs.insert(id, Persistent::save(ctx, func));
        id
    }

    fn lookup_fn<'js>(&self, ctx: &Ctx<'js>, id: u64) -> Option<Function<'js>> {
        self.refs
            .get(&id)
            .and_then(|saved| saved.clone().restore(ctx).ok())
    }
}

/// Convert a QuickJS `Value` into a `ScriptValue` without Base64 encoding binary buffers.
pub fn js_to_script_value<'js>(
    ctx: &Ctx<'js>,
    value: Value<'js>,
    refs: Option<&mut ComicRefTable>,
    support_maps: bool,
) -> CoreResult<ScriptValue> {
    js_to_script_value_inner(ctx, value, refs, support_maps, 0)
}

fn js_to_script_value_inner<'js>(
    ctx: &Ctx<'js>,
    value: Value<'js>,
    mut refs: Option<&mut ComicRefTable>,
    support_maps: bool,
    depth: usize,
) -> CoreResult<ScriptValue> {
    if depth > 128 {
        return Err(CoreError::Js("Value nesting depth exceeded".into()));
    }
    match value.type_of() {
        Type::Uninitialized | Type::Undefined | Type::Symbol => Ok(ScriptValue::Undefined),
        Type::Null => Ok(ScriptValue::Null),
        Type::Bool => Ok(ScriptValue::Bool(value.as_bool().unwrap_or(false))),
        Type::Int => Ok(ScriptValue::Int(value.as_int().unwrap_or(0) as i64)),
        Type::Float => {
            let f = value.as_float().unwrap_or(0.0);
            if f.is_finite() && f.fract() == 0.0 && f >= (i64::MIN as f64) && f <= (i64::MAX as f64)
            {
                // Preserve exact integers where representable without loss.
                if (f as i64 as f64) == f && f.abs() <= 9_007_199_254_740_991.0 {
                    return Ok(ScriptValue::Int(f as i64));
                }
            }
            Ok(ScriptValue::Float(f))
        }
        Type::BigInt => {
            let s = value
                .into_big_int()
                .and_then(|b| b.to_i64().ok())
                .map(ScriptValue::Int)
                .unwrap_or(ScriptValue::Null);
            Ok(s)
        }
        Type::String => {
            let s = value
                .into_string()
                .ok_or_else(|| CoreError::Js("Expected string".into()))?
                .to_string()
                .map_err(|e| CoreError::Js(e.to_string()))?;
            Ok(ScriptValue::String(s))
        }
        Type::Function | Type::Constructor => {
            if let Some(table) = refs.as_deref_mut() {
                let func = value
                    .into_function()
                    .ok_or_else(|| CoreError::Js("Expected function".into()))?;
                let id = table.register_fn(ctx, func);
                Ok(ScriptValue::Object(vec![(
                    "$fn".to_string(),
                    ScriptValue::Int(id as i64),
                )]))
            } else {
                Ok(ScriptValue::Null)
            }
        }
        Type::Array => {
            let arr = value
                .into_array()
                .ok_or_else(|| CoreError::Js("Expected array".into()))?;
            let len = arr.len();
            let mut out = Vec::with_capacity(len);
            for i in 0..len {
                let item: Value = arr.get(i).map_err(|e| CoreError::Js(e.to_string()))?;
                out.push(js_to_script_value_inner(
                    ctx,
                    item,
                    refs.as_deref_mut(),
                    support_maps,
                    depth + 1,
                )?);
            }
            Ok(ScriptValue::Array(out))
        }
        Type::Object | Type::Exception | Type::Promise | Type::Proxy | Type::Module => {
            // Check raw ArrayBuffer first (zero-Base64 direct copy).
            if let Some(ab) = ArrayBuffer::from_value(value.clone()) {
                let bytes = unsafe { ab.as_bytes() }
                    .map(|slice| slice.to_vec())
                    .unwrap_or_default();
                return Ok(ScriptValue::Bytes(bytes));
            }

            // Check ArrayBuffer.isView(value) for TypedArrays and DataView.
            let is_view: bool = ctx
                .globals()
                .get::<_, Object>("ArrayBuffer")
                .and_then(|ab_ctor| ab_ctor.get::<_, Function>("isView"))
                .and_then(|is_view_fn| is_view_fn.call((value.clone(),)))
                .unwrap_or(false);
            if is_view {
                if let Some(obj) = value.as_object() {
                    let buffer: ArrayBuffer = obj
                        .get("buffer")
                        .map_err(|e| CoreError::Js(e.to_string()))?;
                    let byte_offset: usize = obj.get("byteOffset").unwrap_or(0);
                    let byte_length: usize = obj.get("byteLength").unwrap_or(0);
                    let bytes = unsafe { buffer.as_bytes() }
                        .and_then(|slice| {
                            let end = byte_offset.checked_add(byte_length)?;
                            slice.get(byte_offset..end).map(|sub| sub.to_vec())
                        })
                        .unwrap_or_default();
                    return Ok(ScriptValue::Bytes(bytes));
                }
            }

            // Check Map if comic mode map marshaling is enabled.
            if support_maps {
                let is_map: bool = ctx
                    .globals()
                    .get::<_, Value>("Map")
                    .ok()
                    .and_then(|map_ctor| {
                        let check: Function = ctx.eval("(v, C) => v instanceof C").ok()?;
                        check.call::<_, bool>((value.clone(), map_ctor)).ok()
                    })
                    .unwrap_or(false);
                if is_map {
                    let array_from: Function = ctx
                        .eval("m => Array.from(m.entries())")
                        .map_err(|e| CoreError::Js(e.to_string()))?;
                    let entries_val: Value = array_from
                        .call((value,))
                        .map_err(|e| CoreError::Js(e.to_string()))?;
                    let converted = js_to_script_value_inner(
                        ctx,
                        entries_val,
                        refs.as_deref_mut(),
                        support_maps,
                        depth + 1,
                    )?;
                    return Ok(ScriptValue::Object(vec![("$map".to_string(), converted)]));
                }
            }

            let obj = value
                .into_object()
                .ok_or_else(|| CoreError::Js("Expected object".into()))?;
            let keys_fn: Function = ctx
                .globals()
                .get::<_, Object>("Object")
                .and_then(|o| o.get("keys"))
                .map_err(|e| CoreError::Js(e.to_string()))?;
            let keys_arr: Array = keys_fn
                .call((obj.clone(),))
                .map_err(|e| CoreError::Js(e.to_string()))?;
            let mut entries = Vec::with_capacity(keys_arr.len());
            for i in 0..keys_arr.len() {
                let key: String = keys_arr.get(i).map_err(|e| CoreError::Js(e.to_string()))?;
                if matches!(key.as_str(), "__proto__" | "prototype" | "constructor") {
                    continue;
                }
                let prop: Value = obj
                    .get(key.as_str())
                    .map_err(|e| CoreError::Js(e.to_string()))?;
                if prop.is_undefined() {
                    continue;
                }
                let converted = js_to_script_value_inner(
                    ctx,
                    prop,
                    refs.as_deref_mut(),
                    support_maps,
                    depth + 1,
                )?;
                entries.push((key, converted));
            }
            Ok(ScriptValue::Object(entries))
        }
        Type::Unknown => Ok(ScriptValue::Null),
    }
}

/// Convert a `ScriptValue` into a QuickJS `Value` with raw `ArrayBuffer` for binary payloads.
pub fn script_value_to_js<'js>(
    ctx: &Ctx<'js>,
    value: &ScriptValue,
    refs: Option<&ComicRefTable>,
    support_maps: bool,
) -> CoreResult<Value<'js>> {
    script_value_to_js_inner(ctx, value, refs, support_maps, 0)
}

fn script_value_to_js_inner<'js>(
    ctx: &Ctx<'js>,
    value: &ScriptValue,
    refs: Option<&ComicRefTable>,
    support_maps: bool,
    depth: usize,
) -> CoreResult<Value<'js>> {
    if depth > 128 {
        return Err(CoreError::Js("Value nesting depth exceeded".into()));
    }
    match value {
        ScriptValue::Undefined => Ok(Value::new_undefined(ctx.clone())),
        ScriptValue::Null => Ok(Value::new_null(ctx.clone())),
        ScriptValue::Bool(b) => Ok(Value::new_bool(ctx.clone(), *b)),
        ScriptValue::Int(i) => {
            if let Ok(small) = i32::try_from(*i) {
                Ok(Value::new_int(ctx.clone(), small))
            } else {
                Ok(Value::new_float(ctx.clone(), *i as f64))
            }
        }
        ScriptValue::Float(f) => Ok(Value::new_float(ctx.clone(), *f)),
        ScriptValue::String(s) => {
            let js_str = rquickjs::String::from_str(ctx.clone(), s)
                .map_err(|e| CoreError::Js(e.to_string()))?;
            Ok(js_str.into_value())
        }
        ScriptValue::Bytes(bytes) => {
            let ab = ArrayBuffer::new_copy(ctx.clone(), bytes)
                .map_err(|e| CoreError::Js(e.to_string()))?;
            Ok(ab.into_value())
        }
        ScriptValue::Array(items) => {
            let arr = Array::new(ctx.clone()).map_err(|e| CoreError::Js(e.to_string()))?;
            for (idx, item) in items.iter().enumerate() {
                let js_item =
                    script_value_to_js_inner(ctx, item, refs, support_maps, depth + 1)?;
                arr.set(idx, js_item)
                    .map_err(|e| CoreError::Js(e.to_string()))?;
            }
            Ok(arr.into_value())
        }
        ScriptValue::Object(entries) => {
            if entries.len() == 1 {
                let (k, v) = &entries[0];
                if k == "$fn" {
                    if let (Some(table), Some(id)) = (refs, v.as_i64()) {
                        if let Some(func) = table.lookup_fn(ctx, id as u64) {
                            return Ok(func.into_value());
                        }
                        return Ok(Value::new_undefined(ctx.clone()));
                    }
                }
                if support_maps && k == "$map" {
                    let pairs =
                        script_value_to_js_inner(ctx, v, refs, support_maps, depth + 1)?;
                    let make_map: Function = ctx
                        .eval("entries => new Map(entries)")
                        .map_err(|e| CoreError::Js(e.to_string()))?;
                    return make_map
                        .call((pairs,))
                        .map_err(|e| CoreError::Js(e.to_string()));
                }
            }
            let obj = Object::new(ctx.clone()).map_err(|e| CoreError::Js(e.to_string()))?;
            for (k, v) in entries {
                let js_val = script_value_to_js_inner(ctx, v, refs, support_maps, depth + 1)?;
                if k == "__proto__" {
                    let define: Function = ctx
                        .eval("(o, k, v) => Object.defineProperty(o, k, { value: v, configurable: true, enumerable: true, writable: true })")
                        .map_err(|e| CoreError::Js(e.to_string()))?;
                    let _: Value = define
                        .call((obj.clone(), k.as_str(), js_val))
                        .map_err(|e| CoreError::Js(e.to_string()))?;
                } else {
                    obj.set(k.as_str(), js_val)
                        .map_err(|e| CoreError::Js(e.to_string()))?;
                }
            }
            Ok(obj.into_value())
        }
    }
}
