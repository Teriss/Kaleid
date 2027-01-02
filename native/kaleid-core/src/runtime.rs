use crate::convert;
use crate::error::{CoreError, CoreResult};
use crate::html::HtmlStore;
use crate::image_ops::ImageStore;
use crate::value::{js_to_script_value, script_value_to_js, ComicRefTable, ScriptValue};
use rand::Rng;
use rquickjs::promise::PromiseState;
use rquickjs::{Context, Ctx, Error as JsError, Function, Object, Persistent, Promise, Runtime, Value};
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use url::Url;
use uuid::Uuid;

pub const DEFAULT_COMIC_MEMORY_LIMIT: usize = 192 * 1024 * 1024;
pub const DEFAULT_NOVEL_MEMORY_LIMIT: usize = 128 * 1024 * 1024;
pub const DEFAULT_STACK_SIZE: usize = 1024 * 1024;
pub const DEFAULT_STEP_TIMEOUT_MS: u64 = 5_000;
pub const MAX_DELAY_MS: u64 = 180_000;
pub const MAX_COMPUTE_SCRIPT_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeMode {
    Raw,
    Comic,
    Novel,
}

#[derive(Debug, Clone)]
pub struct RuntimeConfig {
    pub mode: RuntimeMode,
    pub memory_limit_bytes: usize,
    pub max_stack_size_bytes: usize,
    pub step_timeout_ms: u64,
    pub locale: String,
    pub platform: String,
    pub helper_depth: u8,
}

impl RuntimeConfig {
    pub fn comic() -> Self {
        Self {
            mode: RuntimeMode::Comic,
            memory_limit_bytes: DEFAULT_COMIC_MEMORY_LIMIT,
            max_stack_size_bytes: DEFAULT_STACK_SIZE,
            step_timeout_ms: DEFAULT_STEP_TIMEOUT_MS,
            locale: "zh_CN".to_string(),
            platform: default_platform().to_string(),
            helper_depth: 0,
        }
    }

    pub fn novel() -> Self {
        Self {
            mode: RuntimeMode::Novel,
            memory_limit_bytes: DEFAULT_NOVEL_MEMORY_LIMIT,
            max_stack_size_bytes: DEFAULT_STACK_SIZE,
            step_timeout_ms: DEFAULT_STEP_TIMEOUT_MS,
            locale: "zh_CN".to_string(),
            platform: default_platform().to_string(),
            helper_depth: 0,
        }
    }

    pub fn raw() -> Self {
        Self {
            mode: RuntimeMode::Raw,
            memory_limit_bytes: 64 * 1024 * 1024,
            max_stack_size_bytes: DEFAULT_STACK_SIZE,
            step_timeout_ms: DEFAULT_STEP_TIMEOUT_MS,
            locale: "zh_CN".to_string(),
            platform: default_platform().to_string(),
            helper_depth: 0,
        }
    }
}

fn default_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else {
        "linux"
    }
}

/// Persisted per-source state kept in sync with the embedder.
#[derive(Debug, Clone, Default)]
pub struct RuntimeState {
    pub data: Vec<(String, ScriptValue)>,
    pub settings: Vec<(String, ScriptValue)>,
    pub logged: bool,
    pub cookies: Vec<ScriptValue>,
    pub credentials: Vec<(String, ScriptValue)>,
}

impl RuntimeState {
    pub fn from_script_value(value: &ScriptValue) -> Self {
        let data = value
            .get("data")
            .and_then(ScriptValue::as_object)
            .map(|e| e.to_vec())
            .unwrap_or_default();
        let settings = value
            .get("settings")
            .and_then(ScriptValue::as_object)
            .map(|e| e.to_vec())
            .unwrap_or_default();
        let logged = value.get_bool("logged").unwrap_or(false);
        let cookies = value
            .get("cookies")
            .and_then(ScriptValue::as_array)
            .map(|a| a.to_vec())
            .unwrap_or_default();
        let credentials = value
            .get("credentials")
            .and_then(ScriptValue::as_object)
            .map(|e| e.to_vec())
            .unwrap_or_default();
        Self {
            data,
            settings,
            logged,
            cookies,
            credentials,
        }
    }

    pub fn to_comic_script_value(&self) -> ScriptValue {
        ScriptValue::Object(vec![
            ("data".into(), ScriptValue::Object(self.data.clone())),
            ("settings".into(), ScriptValue::Object(self.settings.clone())),
            ("logged".into(), ScriptValue::Bool(self.logged)),
            ("cookies".into(), ScriptValue::Array(self.cookies.clone())),
        ])
    }

    pub fn to_novel_script_value(&self) -> ScriptValue {
        ScriptValue::Object(vec![
            ("data".into(), ScriptValue::Object(self.data.clone())),
            ("settings".into(), ScriptValue::Object(self.settings.clone())),
            (
                "credentials".into(),
                ScriptValue::Object(self.credentials.clone()),
            ),
        ])
    }

    pub fn apply_patch(&mut self, patch: &ScriptValue) {
        if let Some(entries) = patch.get("data").and_then(ScriptValue::as_object) {
            self.data = entries.to_vec();
        }
        if let Some(entries) = patch.get("settings").and_then(ScriptValue::as_object) {
            self.settings = entries.to_vec();
        }
        if let Some(logged) = patch.get_bool("logged") {
            self.logged = logged;
        }
        if let Some(cookies) = patch.get("cookies").and_then(ScriptValue::as_array) {
            self.cookies = cookies.to_vec();
        }
        if let Some(creds) = patch.get("credentials").and_then(ScriptValue::as_object) {
            self.credentials = creds.to_vec();
        }
    }

    fn get_data(&self, key: &str) -> Option<&ScriptValue> {
        self.data.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    fn set_data(&mut self, key: String, value: ScriptValue) {
        if let Some((_, slot)) = self.data.iter_mut().find(|(k, _)| k == &key) {
            *slot = value;
        } else {
            self.data.push((key, value));
        }
    }

    fn delete_data(&mut self, key: &str) {
        self.data.retain(|(k, _)| k != key);
    }

    fn get_setting(&self, key: &str) -> Option<&ScriptValue> {
        self.settings.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }
}

/// Asynchronous actions emitted by JS execution for the host loop to fulfill.
#[derive(Debug, Clone)]
pub enum OutboundAction {
    /// Async host RPC awaiting a `resolve_host_call` / `reject_host_call`.
    HostCall {
        call_id: u64,
        expect_reply: bool,
        message: ScriptValue,
    },
    /// Timer delay handled natively by the runner without calling out to Node.
    Delay { call_id: u64, ms: u64 },
    /// Isolated compute job handled natively in a child Rust QuickJS runtime.
    Compute {
        call_id: u64,
        code: String,
        args: Vec<ScriptValue>,
    },
    /// Fire-and-forget state persistence notification (`save_data` / `delete_data`).
    Persist { state: ScriptValue },
}

/// Resolution of a single pending evaluation operation.
#[derive(Debug, Clone)]
pub struct CompletedEval {
    pub op_id: u64,
    pub result: Result<ScriptValue, String>,
}

struct PendingHostPromise {
    resolve: Persistent<Function<'static>>,
    reject: Persistent<Function<'static>>,
    kind: HostPromiseKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HostPromiseKind {
    Generic,
    Http,
    CookieWrite,
}

struct PendingEval {
    promise: Persistent<Promise<'static>>,
    deadline: Instant,
}

struct InterruptControl {
    epoch: Instant,
    deadline_ms: AtomicU64,
    cancelled: AtomicBool,
    interrupted: AtomicBool,
}

impl InterruptControl {
    fn new() -> Self {
        Self {
            epoch: Instant::now(),
            deadline_ms: AtomicU64::new(0),
            cancelled: AtomicBool::new(false),
            interrupted: AtomicBool::new(false),
        }
    }

    fn arm(&self, timeout_ms: u64) {
        self.interrupted.store(false, Ordering::SeqCst);
        let now_ms = self.epoch.elapsed().as_millis() as u64;
        let deadline = now_ms.saturating_add(timeout_ms.max(1));
        self.deadline_ms.store(deadline, Ordering::SeqCst);
    }

    fn disarm(&self) {
        self.deadline_ms.store(0, Ordering::SeqCst);
    }

    fn should_interrupt(&self) -> bool {
        if self.cancelled.load(Ordering::Relaxed) {
            self.interrupted.store(true, Ordering::SeqCst);
            return true;
        }
        let deadline = self.deadline_ms.load(Ordering::Relaxed);
        if deadline > 0 {
            let now_ms = self.epoch.elapsed().as_millis() as u64;
            if now_ms >= deadline {
                self.interrupted.store(true, Ordering::SeqCst);
                return true;
            }
        }
        false
    }
}

struct SessionShared {
    config: RuntimeConfig,
    state: RuntimeState,
    html: HtmlStore,
    images: ImageStore,
    refs: ComicRefTable,
    source_key: String,
    source_instance_id: Option<String>,
    setting_defaults: HashMap<String, ScriptValue>,
    loading_serial: i64,
    next_call_id: u64,
    pending_promises: HashMap<u64, PendingHostPromise>,
    outbound: VecDeque<OutboundAction>,
    closed: bool,
}

impl SessionShared {
    fn clear_js_refs(&mut self) {
        self.pending_promises.clear();
        self.refs.clear();
    }

    fn alloc_call_id(&mut self) -> u64 {
        self.next_call_id += 1;
        self.next_call_id
    }
}

/// Platform-agnostic native QuickJS script sandbox session.
///
/// Field drop order is critical: `pending_evals` and `shared` (which hold
/// `Persistent` handles) are cleared in `Drop` before `context` and `runtime`
/// are destroyed, guaranteeing clean `JS_FreeRuntime` teardown with zero leaks.
pub struct ScriptSession {
    pending_evals: HashMap<u64, PendingEval>,
    shared: Rc<RefCell<SessionShared>>,
    interrupt: Arc<InterruptControl>,
    context: Context,
    runtime: Runtime,
}

impl Drop for ScriptSession {
    fn drop(&mut self) {
        self.dispose();
    }
}

impl ScriptSession {
    pub fn new(config: RuntimeConfig, state: RuntimeState) -> CoreResult<Self> {
        let runtime = Runtime::new().map_err(|e| CoreError::Js(e.to_string()))?;
        runtime.set_memory_limit(config.memory_limit_bytes);
        runtime.set_max_stack_size(config.max_stack_size_bytes);

        let interrupt = Arc::new(InterruptControl::new());
        let interrupt_hook = Arc::clone(&interrupt);
        runtime.set_interrupt_handler(Some(Box::new(move || interrupt_hook.should_interrupt())));

        let context = Context::full(&runtime).map_err(|e| CoreError::Js(e.to_string()))?;

        let shared = Rc::new(RefCell::new(SessionShared {
            config: config.clone(),
            state,
            html: HtmlStore::new(),
            images: ImageStore::new(),
            refs: ComicRefTable::new(),
            source_key: String::new(),
            source_instance_id: None,
            setting_defaults: HashMap::new(),
            loading_serial: 0,
            next_call_id: 0,
            pending_promises: HashMap::new(),
            outbound: VecDeque::new(),
            closed: false,
        }));

        let mut session = Self {
            pending_evals: HashMap::new(),
            shared,
            interrupt,
            context,
            runtime,
        };

        session.install_host_bindings()?;
        Ok(session)
    }

    pub fn config(&self) -> RuntimeConfig {
        self.shared.borrow().config.clone()
    }

    pub fn state(&self) -> RuntimeState {
        self.shared.borrow().state.clone()
    }

    pub fn set_source_identity(&mut self, key: String, instance_id: Option<String>) {
        let mut s = self.shared.borrow_mut();
        s.source_key = key;
        s.source_instance_id = instance_id;
    }

    pub fn set_setting_defaults(&mut self, defaults: HashMap<String, ScriptValue>) {
        self.shared.borrow_mut().setting_defaults = defaults;
    }

    pub fn patch_state(&mut self, patch: &ScriptValue) {
        self.shared.borrow_mut().state.apply_patch(patch);
    }

    pub fn drop_refs(&mut self, ids: &[u64]) {
        let mut s = self.shared.borrow_mut();
        for &id in ids {
            s.refs.remove(id);
        }
    }

    pub fn store_image_rgba(
        &mut self,
        width: usize,
        height: usize,
        rgba: Vec<u8>,
    ) -> CoreResult<i64> {
        self.shared
            .borrow_mut()
            .images
            .store_rgba(width, height, Some(rgba))
    }

    pub fn decode_and_store_image(&mut self, encoded: &[u8]) -> CoreResult<i64> {
        self.shared.borrow_mut().images.decode_and_store(encoded)
    }

    pub fn encode_stored_image_png(&self, id: i64) -> CoreResult<Vec<u8>> {
        self.shared.borrow().images.encode_png(id)
    }

    pub fn drain_outbound(&mut self) -> Vec<OutboundAction> {
        let mut s = self.shared.borrow_mut();
        s.outbound.drain(..).collect()
    }

    pub fn has_pending_evals(&self) -> bool {
        !self.pending_evals.is_empty()
    }

    pub fn next_eval_deadline(&self) -> Option<Instant> {
        self.pending_evals.values().map(|op| op.deadline).min()
    }

    /// Cleanly release all JS persistent handles, DOM/image buffers, and run GC.
    pub fn dispose(&mut self) {
        self.interrupt.cancelled.store(true, Ordering::SeqCst);
        {
            let mut s = self.shared.borrow_mut();
            if s.closed {
                return;
            }
            s.closed = true;
            s.clear_js_refs();
            s.html.clear();
            s.images.clear();
            s.outbound.clear();
        }
        self.pending_evals.clear();
        self.runtime.set_interrupt_handler(None);
        self.runtime.run_gc();
    }

    fn install_host_bindings(&mut self) -> CoreResult<()> {
        let mode = self.shared.borrow().config.mode;
        if mode == RuntimeMode::Raw {
            return Ok(());
        }

        let shared_ref = Rc::clone(&self.shared);
        let step_timeout = self.shared.borrow().config.step_timeout_ms;
        self.interrupt.arm(step_timeout);
        let res = self.context.with(|ctx| -> CoreResult<()> {
            let host_fn = make_host_function(&ctx, Rc::clone(&shared_ref))
                .map_err(|e| CoreError::Js(e.to_string()))?;
            ctx.globals()
                .set("__kaleid_host", host_fn)
                .map_err(|e| CoreError::Js(e.to_string()))?;

            match mode {
                RuntimeMode::Comic => {
                    eval_checked(
                        &ctx,
                        r#"
                        var appVersion = '1.18.0';
                        var __initializationRequests = null;
                        function sendMessage(v) {
                            const result = __kaleid_host(v);
                            if (__initializationRequests && v && v.method === 'http' && result && typeof result.then === 'function') {
                                const requests = __initializationRequests;
                                requests.add(result);
                                result.then(() => requests.delete(result), () => requests.delete(result));
                            }
                            return result;
                        }
                        "#,
                    )?;
                }
                RuntimeMode::Novel => {
                    let initial_state = self.shared.borrow().state.to_novel_script_value();
                    let state_js = script_value_to_js(&ctx, &initial_state, None, false)?;
                    ctx.globals()
                        .set("__novelState", state_js)
                        .map_err(|e| CoreError::Js(e.to_string()))?;
                    eval_checked(
                        &ctx,
                        r#"
                        globalThis.__novelCall = (message) => __kaleid_host(message);
                        globalThis.NovelSource = class {
                            constructor(meta) { this.meta = meta; }
                            setting(key) { return Object.prototype.hasOwnProperty.call(__novelState.settings, key) ? __novelState.settings[key] : this.meta.settings?.[key]?.default; }
                            get credentials() { return __novelState.credentials; }
                            saveCredentials(value) { __novelState.credentials = value; return __novelCall({ op: 'credentials', value }); }
                            get data() { return __novelState.data; }
                            saveData() { return __novelCall({ op: 'data', value: this.data }); }
                            async isLogged() { return Boolean(this.credentials.logged || this.data.logged); }
                            async cookieStatus(url, pattern = '') { return __novelCall({ op: 'cookieStatus', url, pattern }); }
                            async metadata() { return this.meta; }
                        };
                        globalThis.__hostApi = {
                            request: (url, options = {}) => __novelCall({ op: 'request', url, options }),
                            query: (html, selectors, remove = []) => __novelCall({ op: 'query', html, selectors, remove }),
                            browser: (options) => __novelCall({ op: 'browser', options }),
                            signalr: (options) => __novelCall({ op: 'signalr', options }),
                            cookieStatus: (url, pattern = '') => __novelCall({ op: 'cookieStatus', url, pattern }),
                            digest: (value) => __novelCall({ op: 'digest', value }),
                            gunzip: (value) => __novelCall({ op: 'gunzip', value }),
                            gunzipJson: (value) => __novelCall({ op: 'gunzipJson', value }),
                            visitor: () => __novelCall({ op: 'visitor' }),
                            delay: (ms) => __novelCall({ op: 'delay', ms }),
                        };
                        globalThis.host = globalThis.__hostApi;
                        globalThis.URLSearchParams = globalThis.URLSearchParams || class {
                            constructor(values = {}) {
                                this.values = [];
                                if (values instanceof URLSearchParams) this.values = values.values.slice();
                                else for (const [k, v] of Object.entries(values)) this.append(k, v);
                            }
                            append(k, v) { this.values.push([String(k), String(v)]); }
                            set(k, v) { this.values = this.values.filter(x => x[0] !== String(k)); this.append(k, v); }
                            get(k) { return this.values.find(x => x[0] === String(k))?.[1] ?? null; }
                            toString() { return this.values.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&'); }
                        };
                        globalThis.__sourceState = __novelState;
                        "#,
                    )?;
                }
                RuntimeMode::Raw => {}
            }
            Ok(())
        });
        self.interrupt.disarm();
        self.classify_error(res)
    }

    /// Evaluate synchronous JavaScript code and convert the result to `ScriptValue`.
    pub fn eval_sync(&mut self, code: &str) -> CoreResult<ScriptValue> {
        let timeout = self.shared.borrow().config.step_timeout_ms;
        self.eval_sync_with_timeout(code, timeout)
    }

    pub fn eval_sync_with_timeout(&mut self, code: &str, timeout_ms: u64) -> CoreResult<ScriptValue> {
        if self.shared.borrow().closed {
            return Err(CoreError::msg("脚本运行环境已释放"));
        }
        let mode = self.shared.borrow().config.mode;
        let support_maps = mode == RuntimeMode::Comic;

        self.interrupt.arm(timeout_ms);
        let res = self.context.with(|ctx| -> CoreResult<ScriptValue> {
            let val = eval_checked(&ctx, code)?;
            let mut s = self.shared.borrow_mut();
            let refs_opt = if support_maps {
                Some(&mut s.refs)
            } else {
                None
            };
            js_to_script_value(&ctx, val, refs_opt, support_maps)
        });
        self.interrupt.disarm();
        self.classify_error(res)
    }

    /// Evaluate a script expression that may return a value or a Promise.
    /// If it resolves synchronously (or after pumping immediately-ready jobs),
    /// returns `Ok(Some(value))`. If it is still awaiting async host calls,
    /// tracks it under `op_id` and returns `Ok(None)`.
    pub fn start_eval(
        &mut self,
        op_id: u64,
        code: &str,
        deadline: Instant,
    ) -> CoreResult<Option<ScriptValue>> {
        if self.shared.borrow().closed {
            return Err(CoreError::msg("脚本运行环境已释放"));
        }
        let step_timeout = self.shared.borrow().config.step_timeout_ms;
        let mode = self.shared.borrow().config.mode;
        let support_maps = mode == RuntimeMode::Comic;

        self.interrupt.arm(step_timeout);
        let outcome = self.context.with(|ctx| -> CoreResult<Option<ScriptValue>> {
            let val = eval_checked(&ctx, code)?;
            // Wrap in Promise.resolve(...) or inspect directly if it's a Promise / thenable.
            let is_thenable = is_js_thenable(&ctx, &val);
            if !is_thenable {
                let mut s = self.shared.borrow_mut();
                let refs_opt = if support_maps {
                    Some(&mut s.refs)
                } else {
                    None
                };
                return js_to_script_value(&ctx, val, refs_opt, support_maps).map(Some);
            }
            let promise = coerce_to_promise(&ctx, val)?;
            let saved = Persistent::save(&ctx, promise);
            self.pending_evals.insert(
                op_id,
                PendingEval {
                    promise: saved,
                    deadline,
                },
            );
            Ok(None)
        });
        self.interrupt.disarm();

        let immediate = self.classify_error(outcome)?;
        Ok(immediate)
    }

    /// Invoke a method path on `globalThis.__source` with raw `ScriptValue` arguments
    /// (preserving binary `ArrayBuffer` arguments with zero Base64!).
    pub fn start_call_method(
        &mut self,
        op_id: u64,
        method_path: &str,
        args: &[ScriptValue],
        deadline: Instant,
    ) -> CoreResult<Option<ScriptValue>> {
        if self.shared.borrow().closed {
            return Err(CoreError::msg("脚本运行环境已释放"));
        }
        let step_timeout = self.shared.borrow().config.step_timeout_ms;
        let mode = self.shared.borrow().config.mode;
        let support_maps = mode == RuntimeMode::Comic;

        self.interrupt.arm(step_timeout);
        let outcome = self.context.with(|ctx| -> CoreResult<Option<ScriptValue>> {
            let js_args = {
                let s = self.shared.borrow();
                let refs_opt = if support_maps {
                    Some(&s.refs)
                } else {
                    None
                };
                script_value_to_js(&ctx, &ScriptValue::Array(args.to_vec()), refs_opt, support_maps)?
            };
            let invoker: Function = eval_checked(
                &ctx,
                r#"
                (async function(path, args) {
                    const parts = String(path).split('.');
                    let owner = globalThis.__source;
                    for (const key of parts.slice(0, -1)) owner = owner?.[key];
                    const fn = owner?.[parts[parts.length - 1]];
                    if (typeof fn !== 'function') throw new Error('源不支持 ' + path);
                    return await fn.apply(owner, args);
                })
                "#,
            )?
            .into_function()
            .ok_or_else(|| CoreError::Js("Failed to build method invoker".into()))?;

            let call_res: Result<Value, JsError> = invoker.call((method_path, js_args));
            let val = unwrap_js_result(&ctx, call_res)?;
            let promise = coerce_to_promise(&ctx, val)?;
            let saved = Persistent::save(&ctx, promise);
            self.pending_evals.insert(
                op_id,
                PendingEval {
                    promise: saved,
                    deadline,
                },
            );
            Ok(None)
        });
        self.interrupt.disarm();

        let _ = self.classify_error(outcome)?;
        Ok(None)
    }

    /// Invoke a stored comic callback reference (`{ $fn: id }`) with raw `ScriptValue` arguments.
    pub fn start_callback(
        &mut self,
        op_id: u64,
        ref_id: u64,
        args: &[ScriptValue],
        deadline: Instant,
    ) -> CoreResult<Option<ScriptValue>> {
        if self.shared.borrow().closed {
            return Err(CoreError::msg("脚本运行环境已释放"));
        }
        let step_timeout = self.shared.borrow().config.step_timeout_ms;
        let support_maps = self.shared.borrow().config.mode == RuntimeMode::Comic;

        self.interrupt.arm(step_timeout);
        let outcome = self.context.with(|ctx| -> CoreResult<Option<ScriptValue>> {
            let (func, js_args) = {
                let s = self.shared.borrow();
                let func = crate::value::RefTable::lookup_fn(&s.refs, &ctx, ref_id)
                    .ok_or_else(|| CoreError::msg("源回调已失效"))?;
                let js_args = script_value_to_js(
                    &ctx,
                    &ScriptValue::Array(args.to_vec()),
                    Some(&s.refs),
                    support_maps,
                )?;
                (func, js_args)
            };
            let invoker: Function = eval_checked(
                &ctx,
                "(async function(fn, args) { return await fn(...args); })",
            )?
            .into_function()
            .ok_or_else(|| CoreError::Js("Failed to build callback invoker".into()))?;

            let call_res: Result<Value, JsError> = invoker.call((func, js_args));
            let val = unwrap_js_result(&ctx, call_res)?;
            let promise = coerce_to_promise(&ctx, val)?;
            let saved = Persistent::save(&ctx, promise);
            self.pending_evals.insert(
                op_id,
                PendingEval {
                    promise: saved,
                    deadline,
                },
            );
            Ok(None)
        });
        self.interrupt.disarm();

        let _ = self.classify_error(outcome)?;
        Ok(None)
    }

    /// Resolve a pending async host call inside QuickJS with a `ScriptValue` (supporting raw binary buffers).
    pub fn resolve_host_call(&mut self, call_id: u64, value: ScriptValue) -> CoreResult<Vec<CompletedEval>> {
        let pending = {
            let mut s = self.shared.borrow_mut();
            if s.closed {
                return Ok(Vec::new());
            }
            let entry = s.pending_promises.remove(&call_id);
            if let Some(ref p) = entry {
                match p.kind {
                    HostPromiseKind::Http => {
                        if let Some(cookies) = value.get("cookies").and_then(ScriptValue::as_array)
                        {
                            s.state.cookies = cookies.to_vec();
                        }
                    }
                    HostPromiseKind::CookieWrite => {
                        if let Some(cookies) = value.as_array() {
                            s.state.cookies = cookies.to_vec();
                        } else if let Some(cookies) =
                            value.get("cookies").and_then(ScriptValue::as_array)
                        {
                            s.state.cookies = cookies.to_vec();
                        }
                    }
                    HostPromiseKind::Generic => {}
                }
            }
            entry
        };

        let Some(pending) = pending else {
            return Ok(Vec::new());
        };

        let step_timeout = self.shared.borrow().config.step_timeout_ms;
        let support_maps = self.shared.borrow().config.mode == RuntimeMode::Comic;
        self.interrupt.arm(step_timeout);
        let res = self.context.with(|ctx| -> CoreResult<()> {
            let js_val = {
                let s = self.shared.borrow();
                let refs_opt = if support_maps {
                    Some(&s.refs)
                } else {
                    None
                };
                script_value_to_js(&ctx, &value, refs_opt, support_maps)?
            };
            let resolve = pending
                .resolve
                .restore(&ctx)
                .map_err(|e| CoreError::Js(e.to_string()))?;
            let _: Value = unwrap_js_result(&ctx, resolve.call((js_val,)))?;
            Ok(())
        });
        self.interrupt.disarm();
        self.classify_error(res)?;
        self.pump()
    }

    /// Reject a pending async host call inside QuickJS with an Error message.
    pub fn reject_host_call(&mut self, call_id: u64, error_message: &str) -> CoreResult<Vec<CompletedEval>> {
        let pending = {
            let mut s = self.shared.borrow_mut();
            if s.closed {
                return Ok(Vec::new());
            }
            s.pending_promises.remove(&call_id)
        };
        let Some(pending) = pending else {
            return Ok(Vec::new());
        };

        let step_timeout = self.shared.borrow().config.step_timeout_ms;
        self.interrupt.arm(step_timeout);
        let res = self.context.with(|ctx| -> CoreResult<()> {
            let make_err: Function = eval_checked(&ctx, "(msg) => new Error(msg)")?
                .into_function()
                .ok_or_else(|| CoreError::Js("Failed to create Error".into()))?;
            let err_obj: Value = unwrap_js_result(&ctx, make_err.call((error_message,)))?;
            let reject = pending
                .reject
                .restore(&ctx)
                .map_err(|e| CoreError::Js(e.to_string()))?;
            let _: Value = unwrap_js_result(&ctx, reject.call((err_obj,)))?;
            Ok(())
        });
        self.interrupt.disarm();
        self.classify_error(res)?;
        self.pump()
    }

    /// Execute all pending QuickJS microtasks and collect any settled or expired evals.
    pub fn pump(&mut self) -> CoreResult<Vec<CompletedEval>> {
        if self.shared.borrow().closed {
            return Ok(Vec::new());
        }

        let step_timeout = self.shared.borrow().config.step_timeout_ms;
        let support_maps = self.shared.borrow().config.mode == RuntimeMode::Comic;
        let mut job_error: Option<String> = None;

        self.interrupt.arm(step_timeout);
        let _ = self.context.with(|ctx| {
            if let Err(err) = ctx.drain_jobs() {
                let msg = if self.interrupt.interrupted.load(Ordering::SeqCst) {
                    "JavaScript execution timed out or interrupted".to_string()
                } else {
                    match err.into_value(&ctx) {
                        Ok(val) => format_js_value_as_error(&ctx, val),
                        Err(e) => e.to_string(),
                    }
                };
                job_error = Some(msg);
            }
        });
        self.interrupt.disarm();

        let now = Instant::now();
        let mut finished = Vec::new();
        let op_ids: Vec<u64> = self.pending_evals.keys().copied().collect();

        for op_id in op_ids {
            let expired = self
                .pending_evals
                .get(&op_id)
                .map(|op| now >= op.deadline)
                .unwrap_or(false);

            if let Some(ref err_msg) = job_error {
                // Check if the promise itself settled first; if still pending and a job failed, fail it.
                let settled = self.try_extract_settled(op_id, support_maps);
                if let Some(done) = settled {
                    finished.push(done);
                } else {
                    self.pending_evals.remove(&op_id);
                    finished.push(CompletedEval {
                        op_id,
                        result: Err(err_msg.clone()),
                    });
                }
                continue;
            }

            if let Some(done) = self.try_extract_settled(op_id, support_maps) {
                finished.push(done);
            } else if expired {
                self.pending_evals.remove(&op_id);
                let timeout_msg = match self.shared.borrow().config.mode {
                    RuntimeMode::Novel => "小说源操作超过 30 秒".to_string(),
                    _ => "漫画源操作超时".to_string(),
                };
                finished.push(CompletedEval {
                    op_id,
                    result: Err(timeout_msg),
                });
            }
        }

        Ok(finished)
    }

    fn try_extract_settled(&mut self, op_id: u64, support_maps: bool) -> Option<CompletedEval> {
        let state = {
            let op = self.pending_evals.get(&op_id)?;
            self.context.with(|ctx| {
                op.promise
                    .clone()
                    .restore(&ctx)
                    .map(|p| p.state())
                    .unwrap_or(PromiseState::Rejected)
            })
        };

        if state == PromiseState::Pending {
            return None;
        }

        let op = self.pending_evals.remove(&op_id)?;
        let step_timeout = self.shared.borrow().config.step_timeout_ms;
        self.interrupt.arm(step_timeout);
        let result = self.context.with(|ctx| -> Result<ScriptValue, String> {
            let promise = op
                .promise
                .restore(&ctx)
                .map_err(|e| e.to_string())?;
            match promise.result::<Value>() {
                Some(Ok(val)) => {
                    let mut s = self.shared.borrow_mut();
                    let refs_opt = if support_maps {
                        Some(&mut s.refs)
                    } else {
                        None
                    };
                    js_to_script_value(&ctx, val, refs_opt, support_maps)
                        .map_err(|e| e.to_string())
                }
                Some(Err(err)) => Err(extract_caught_message(&ctx, err)),
                None => Err("Promise unexpectedly pending".to_string()),
            }
        });
        self.interrupt.disarm();
        Some(CompletedEval { op_id, result })
    }

    fn classify_error<T>(&self, res: CoreResult<T>) -> CoreResult<T> {
        match res {
            Ok(v) => Ok(v),
            Err(err) => {
                if self.interrupt.interrupted.load(Ordering::SeqCst) {
                    return Err(CoreError::Interrupted);
                }
                let text = err.to_string();
                if text.to_ascii_lowercase().contains("out of memory") {
                    return Err(CoreError::MemoryLimit);
                }
                Err(err)
            }
        }
    }
}

/// Execute a synchronous-only `compute` helper script in an isolated child `ScriptSession`.
pub fn run_isolated_compute(
    init_code: &str,
    func_code: &str,
    args: &[ScriptValue],
    helper_depth: u8,
) -> CoreResult<ScriptValue> {
    if helper_depth > 0 {
        return Err(CoreError::msg("计算脚本不支持嵌套任务"));
    }
    if func_code.len() > MAX_COMPUTE_SCRIPT_BYTES {
        return Err(CoreError::msg("无效计算脚本"));
    }
    let mut cfg = RuntimeConfig::comic();
    cfg.helper_depth = helper_depth + 1;
    let mut child = ScriptSession::new(cfg, RuntimeState::default())?;
    child.eval_sync(init_code)?;
    child.eval_sync(
        "class ComputeSource extends ComicSource { name='compute'; key='compute'; version='1.0.0'; } globalThis.__source = new ComputeSource();",
    )?;

    let deadline = Instant::now() + Duration::from_secs(30);
    let step_timeout = child.shared.borrow().config.step_timeout_ms;
    child.interrupt.arm(step_timeout);
    let start_res = child.context.with(|ctx| -> CoreResult<Option<ScriptValue>> {
        let js_args = script_value_to_js(&ctx, &ScriptValue::Array(args.to_vec()), None, true)?;
        let runner: Function = eval_checked(
            &ctx,
            &format!("(function(args) {{ return ({func_code})(...args); }})"),
        )?
        .into_function()
        .ok_or_else(|| CoreError::Js("Invalid compute function".into()))?;
        let val = unwrap_js_result(&ctx, runner.call((js_args,)))?;
        if !is_js_thenable(&ctx, &val) {
            return js_to_script_value(&ctx, val, None, true).map(Some);
        }
        let promise = coerce_to_promise(&ctx, val)?;
        child.pending_evals.insert(
            1,
            PendingEval {
                promise: Persistent::save(&ctx, promise),
                deadline,
            },
        );
        Ok(None)
    });
    child.interrupt.disarm();
    if let Some(val) = child.classify_error(start_res)? {
        return Ok(val);
    }

    drive_local_session(&mut child, 1, deadline, "计算脚本不提供网络或界面")
}

/// Execute a Venera `modifyImage(image)` descrambling script natively using `image` + `rquickjs`.
pub fn run_modify_image(
    init_code: &str,
    modify_code: &str,
    encoded_image_bytes: &[u8],
) -> CoreResult<Vec<u8>> {
    let mut cfg = RuntimeConfig::comic();
    cfg.helper_depth = 1;
    let mut child = ScriptSession::new(cfg, RuntimeState::default())?;
    child.eval_sync(init_code)?;
    child.eval_sync(
        "class ImageSource extends ComicSource { name='image'; key='image'; version='1.0.0'; } globalThis.__source = new ImageSource();",
    )?;

    let img_id = child.decode_and_store_image(encoded_image_bytes)?;
    let deadline = Instant::now() + Duration::from_secs(60);
    let expr = format!("(() => {{ {modify_code}\nreturn modifyImage(new Image({img_id})); }})()");
    let result_val = match child.start_eval(1, &expr, deadline)? {
        Some(v) => v,
        None => drive_local_session(&mut child, 1, deadline, "图片处理脚本不提供网络或界面")?,
    };
    let out_key = result_val
        .get_i64("key")
        .ok_or_else(|| CoreError::msg("图片处理没有返回有效图片"))?;
    child.encode_stored_image_png(out_key)
}

fn drive_local_session(
    session: &mut ScriptSession,
    op_id: u64,
    deadline: Instant,
    no_network_err: &str,
) -> CoreResult<ScriptValue> {
    loop {
        for action in session.drain_outbound() {
            match action {
                OutboundAction::Delay { call_id, ms } => {
                    let bounded = ms.min(MAX_DELAY_MS);
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if Duration::from_millis(bounded) > remaining {
                        return Err(CoreError::msg("操作超时"));
                    }
                    std::thread::sleep(Duration::from_millis(bounded));
                    let done = session.resolve_host_call(call_id, ScriptValue::Null)?;
                    if let Some(res) = done.into_iter().find(|d| d.op_id == op_id) {
                        return res.result.map_err(CoreError::Js);
                    }
                }
                OutboundAction::HostCall {
                    call_id,
                    expect_reply: true,
                    ..
                } => {
                    let done = session.reject_host_call(call_id, no_network_err)?;
                    if let Some(res) = done.into_iter().find(|d| d.op_id == op_id) {
                        return res.result.map_err(CoreError::Js);
                    }
                }
                OutboundAction::Compute { call_id, .. } => {
                    let done =
                        session.reject_host_call(call_id, "计算脚本不支持嵌套任务")?;
                    if let Some(res) = done.into_iter().find(|d| d.op_id == op_id) {
                        return res.result.map_err(CoreError::Js);
                    }
                }
                OutboundAction::HostCall {
                    expect_reply: false,
                    ..
                }
                | OutboundAction::Persist { .. } => {}
            }
        }
        let done = session.pump()?;
        if let Some(res) = done.into_iter().find(|d| d.op_id == op_id) {
            return res.result.map_err(CoreError::Js);
        }
        if Instant::now() >= deadline {
            return Err(CoreError::msg("操作超时"));
        }
        if !session.has_pending_evals() {
            return Err(CoreError::msg("异步操作未返回结果"));
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Core dispatch for JS `__kaleid_host(message)`.
fn handle_js_host_call<'js>(
    ctx: &Ctx<'js>,
    shared: &Rc<RefCell<SessionShared>>,
    arg: Value<'js>,
) -> rquickjs::Result<Value<'js>> {
    let mode = shared.borrow().config.mode;
    let support_maps = mode == RuntimeMode::Comic;

    let message = {
        let mut s = shared.borrow_mut();
        if s.closed {
            return throw_js_error(ctx, "源已失效");
        }
        let refs_opt = if support_maps {
            Some(&mut s.refs)
        } else {
            None
        };
        match js_to_script_value(ctx, arg, refs_opt, support_maps) {
            Ok(v) => v,
            Err(e) => return throw_js_error(ctx, &e.to_string()),
        }
    };

    if mode == RuntimeMode::Novel {
        return create_async_host_promise(ctx, shared, message, HostPromiseKind::Generic);
    }

    // Comic mode dispatch (matching vendor/venera/init.js & runtime.ts).
    let method = match message.get_str("method") {
        Some(m) => m.to_string(),
        None => return throw_js_error(ctx, "缺少漫画源宿主方法"),
    };

    if matches!(
        method.as_str(),
        "load_data" | "save_data" | "delete_data" | "load_setting" | "isLogged"
    ) {
        let s = shared.borrow();
        if let Some(source_id) = message.get_str("source_id") {
            if s.source_instance_id.as_deref() != Some(source_id) {
                return throw_js_error(ctx, "源实例已被替换或移除");
            }
        }
        if !s.source_key.is_empty() && message.get_str("key") != Some(s.source_key.as_str()) {
            return throw_js_error(ctx, "不可访问其他源的数据");
        }
    }

    match method.as_str() {
        "load_data" => {
            let key = message.get_str("data_key").unwrap_or("");
            let val = shared
                .borrow()
                .state
                .get_data(key)
                .cloned()
                .unwrap_or(ScriptValue::Null);
            to_js_or_throw(ctx, shared, &val)
        }
        "save_data" => {
            let key = message.get_str("data_key").unwrap_or("");
            if matches!(
                key,
                "setting" | "settings" | "__proto__" | "constructor" | "prototype"
            ) {
                return throw_js_error(ctx, "保留数据键");
            }
            let data = message.get("data").cloned().unwrap_or(ScriptValue::Null);
            let mut s = shared.borrow_mut();
            s.state.set_data(key.to_string(), data);
            let snapshot = s.state.to_comic_script_value();
            s.outbound.push_back(OutboundAction::Persist { state: snapshot });
            Ok(Value::new_null(ctx.clone()))
        }
        "delete_data" => {
            let key = message.get_str("data_key").unwrap_or("");
            let mut s = shared.borrow_mut();
            s.state.delete_data(key);
            let snapshot = s.state.to_comic_script_value();
            s.outbound.push_back(OutboundAction::Persist { state: snapshot });
            Ok(Value::new_null(ctx.clone()))
        }
        "load_setting" => {
            let key = message.get_str("setting_key").unwrap_or("");
            let override_val = shared.borrow().state.get_setting(key).cloned();
            if let Some(val) = override_val {
                return to_js_or_throw(ctx, shared, &val);
            }
            // Fall back to live `__source.settings[key].default` (or direct value), then initial defaults.
            if let Ok(source_obj) = ctx.globals().get::<_, Object>("__source") {
                if let Ok(settings_obj) = source_obj.get::<_, Object>("settings") {
                    if let Ok(val) = settings_obj.get::<_, Value>(key) {
                        if !val.is_undefined() && !val.is_null() {
                            if let Some(spec) = val.as_object() {
                                let has_default: bool = ctx
                                    .globals()
                                    .get::<_, Object>("Object")
                                    .and_then(|o| o.get::<_, Function>("hasOwn"))
                                    .and_then(|f| f.call((spec.clone(), "default")))
                                    .unwrap_or(false);
                                if has_default {
                                    if let Ok(def) = spec.get::<_, Value>("default") {
                                        return Ok(def);
                                    }
                                }
                            }
                            return Ok(val);
                        }
                    }
                }
            }
            let fallback = shared
                .borrow()
                .setting_defaults
                .get(key)
                .cloned()
                .unwrap_or(ScriptValue::Null);
            to_js_or_throw(ctx, shared, &fallback)
        }
        "isLogged" => Ok(Value::new_bool(ctx.clone(), shared.borrow().state.logged)),
        "getLocale" => {
            let locale = shared.borrow().config.locale.clone();
            to_js_or_throw(ctx, shared, &ScriptValue::String(locale))
        }
        "getPlatform" => {
            let platform = shared.borrow().config.platform.clone();
            to_js_or_throw(ctx, shared, &ScriptValue::String(platform))
        }
        "uuid" => {
            let id = Uuid::new_v4().to_string();
            to_js_or_throw(ctx, shared, &ScriptValue::String(id))
        }
        "random" => {
            let min = message.get_f64("min").unwrap_or(0.0);
            let max = message.get_f64("max").unwrap_or(1.0);
            let mut rng = rand::thread_rng();
            if message.get_str("type") == Some("int") {
                let lo = min.floor() as i64;
                let hi = max.floor() as i64;
                let val = if hi >= lo {
                    rng.gen_range(lo..=hi)
                } else {
                    lo
                };
                to_js_or_throw(ctx, shared, &ScriptValue::Int(val))
            } else {
                let val = if max > min {
                    rng.gen_range(min..max)
                } else {
                    min
                };
                to_js_or_throw(ctx, shared, &ScriptValue::Float(val))
            }
        }
        "log" => Ok(Value::new_null(ctx.clone())),
        "convert" => match convert::handle_convert(&message) {
            Ok(val) => to_js_or_throw(ctx, shared, &val),
            Err(e) => throw_js_error(ctx, &e.to_string()),
        },
        "html" => {
            let res = shared.borrow_mut().html.handle(&message);
            match res {
                Ok(val) => to_js_or_throw(ctx, shared, &val),
                Err(e) => throw_js_error(ctx, &e.to_string()),
            }
        }
        "image" => {
            let res = shared.borrow_mut().images.handle(&message);
            match res {
                Ok(val) => to_js_or_throw(ctx, shared, &val),
                Err(e) => throw_js_error(ctx, &e.to_string()),
            }
        }
        "delay" => {
            let ms = message
                .get_f64("time")
                .map(|v| v.clamp(0.0, MAX_DELAY_MS as f64) as u64)
                .unwrap_or(0);
            let (promise, resolve, reject) = Promise::new(ctx)?;
            let mut s = shared.borrow_mut();
            let call_id = s.alloc_call_id();
            s.pending_promises.insert(
                call_id,
                PendingHostPromise {
                    resolve: Persistent::save(ctx, resolve),
                    reject: Persistent::save(ctx, reject),
                    kind: HostPromiseKind::Generic,
                },
            );
            s.outbound.push_back(OutboundAction::Delay { call_id, ms });
            Ok(promise.into_value())
        }
        "cookie" => {
            if message.get_str("function") == Some("get") {
                let raw_url = message.get_str("url").unwrap_or("");
                let parsed = match Url::parse(raw_url) {
                    Ok(u) => u,
                    Err(e) => return throw_js_error(ctx, &format!("无效 URL: {e}")),
                };
                let host = parsed.host_str().unwrap_or("");
                let path = parsed.path();
                let is_https = parsed.scheme() == "https";
                let matched: Vec<ScriptValue> = shared
                    .borrow()
                    .state
                    .cookies
                    .iter()
                    .filter(|c| {
                        let domain = c.get_str("domain").unwrap_or("");
                        let domain_trimmed = domain.trim_start_matches('.');
                        let domain_match = host == domain_trimmed
                            || (domain.starts_with('.') && host.ends_with(domain));
                        let cookie_path = c.get_str("path").unwrap_or("/");
                        let path_match = path.starts_with(cookie_path);
                        let secure_match = !c.get_bool("secure").unwrap_or(false) || is_https;
                        domain_match && path_match && secure_match
                    })
                    .cloned()
                    .collect();
                to_js_or_throw(ctx, shared, &ScriptValue::Array(matched))
            } else {
                create_async_host_promise(ctx, shared, message, HostPromiseKind::CookieWrite)
            }
        }
        "http" => create_async_host_promise(ctx, shared, message, HostPromiseKind::Http),
        "compute" => {
            let code = match message.get_str("function") {
                Some(c) if c.len() <= MAX_COMPUTE_SCRIPT_BYTES => c.to_string(),
                _ => return throw_js_error(ctx, "无效计算脚本"),
            };
            let args = message
                .get("args")
                .and_then(ScriptValue::as_array)
                .map(|a| a.to_vec())
                .unwrap_or_default();
            let (promise, resolve, reject) = Promise::new(ctx)?;
            let mut s = shared.borrow_mut();
            let call_id = s.alloc_call_id();
            s.pending_promises.insert(
                call_id,
                PendingHostPromise {
                    resolve: Persistent::save(ctx, resolve),
                    reject: Persistent::save(ctx, reject),
                    kind: HostPromiseKind::Generic,
                },
            );
            s.outbound
                .push_back(OutboundAction::Compute { call_id, code, args });
            Ok(promise.into_value())
        }
        "UI" => {
            let func = message.get_str("function").unwrap_or("");
            if func == "showLoading" {
                let mut s = shared.borrow_mut();
                s.loading_serial += 1;
                let id = s.loading_serial;
                let call_id = s.alloc_call_id();
                let mut entries = match message {
                    ScriptValue::Object(e) => e,
                    _ => Vec::new(),
                };
                entries.push(("id".to_string(), ScriptValue::Int(id)));
                s.outbound.push_back(OutboundAction::HostCall {
                    call_id,
                    expect_reply: false,
                    message: ScriptValue::Object(entries),
                });
                return Ok(Value::new_int(ctx.clone(), id as i32));
            }
            if func == "cancelLoading" {
                let mut s = shared.borrow_mut();
                let call_id = s.alloc_call_id();
                s.outbound.push_back(OutboundAction::HostCall {
                    call_id,
                    expect_reply: false,
                    message,
                });
                return Ok(Value::new_null(ctx.clone()));
            }
            create_async_host_promise(ctx, shared, message, HostPromiseKind::Generic)
        }
        "getClipboard" | "setClipboard" => {
            create_async_host_promise(ctx, shared, message, HostPromiseKind::Generic)
        }
        other => throw_js_error(ctx, &format!("未实现的漫画源宿主接口：{other}")),
    }
}

fn create_async_host_promise<'js>(
    ctx: &Ctx<'js>,
    shared: &Rc<RefCell<SessionShared>>,
    message: ScriptValue,
    kind: HostPromiseKind,
) -> rquickjs::Result<Value<'js>> {
    let (promise, resolve, reject) = Promise::new(ctx)?;
    let mut s = shared.borrow_mut();
    let call_id = s.alloc_call_id();
    s.pending_promises.insert(
        call_id,
        PendingHostPromise {
            resolve: Persistent::save(ctx, resolve),
            reject: Persistent::save(ctx, reject),
            kind,
        },
    );
    s.outbound.push_back(OutboundAction::HostCall {
        call_id,
        expect_reply: true,
        message,
    });
    Ok(promise.into_value())
}

fn make_host_function<'js>(
    ctx: &Ctx<'js>,
    shared: Rc<RefCell<SessionShared>>,
) -> rquickjs::Result<Function<'js>> {
    Function::new(ctx.clone(), move |ctx: Ctx<'js>, arg: Value<'js>| {
        handle_js_host_call(&ctx, &shared, arg)
    })
}

fn to_js_or_throw<'js>(
    ctx: &Ctx<'js>,
    shared: &Rc<RefCell<SessionShared>>,
    val: &ScriptValue,
) -> rquickjs::Result<Value<'js>> {
    let s = shared.borrow();
    let support_maps = s.config.mode == RuntimeMode::Comic;
    let refs_opt = if support_maps {
        Some(&s.refs)
    } else {
        None
    };
    match script_value_to_js(ctx, val, refs_opt, support_maps) {
        Ok(v) => Ok(v),
        Err(e) => throw_js_error(ctx, &e.to_string()),
    }
}

fn throw_js_error<'js>(ctx: &Ctx<'js>, message: &str) -> rquickjs::Result<Value<'js>> {
    let exc = rquickjs::Exception::from_message(ctx.clone(), message)?;
    Err(ctx.throw(exc.into_value()))
}

fn eval_checked<'js>(ctx: &Ctx<'js>, code: &str) -> CoreResult<Value<'js>> {
    let res: Result<Value<'js>, JsError> = ctx.eval(code);
    unwrap_js_result(ctx, res)
}

fn unwrap_js_result<'js, T>(ctx: &Ctx<'js>, res: Result<T, JsError>) -> CoreResult<T> {
    match res {
        Ok(v) => Ok(v),
        Err(err) => Err(CoreError::Js(extract_caught_message(ctx, err))),
    }
}

fn extract_caught_message<'js>(ctx: &Ctx<'js>, err: JsError) -> String {
    if matches!(err, JsError::Exception) {
        let caught = ctx.catch();
        return format_js_value_as_error(ctx, caught);
    }
    err.to_string()
}

fn format_js_value_as_error<'js>(_ctx: &Ctx<'js>, val: Value<'js>) -> String {
    if let Some(obj) = val.as_object() {
        if let Ok(msg) = obj.get::<_, String>("message") {
            if !msg.is_empty() {
                return msg;
            }
        }
    }
    if let Some(s) = val.as_string() {
        if let Ok(text) = s.to_string() {
            return text;
        }
    }
    if let Ok(to_str) = val
        .ctx()
        .eval::<Function, _>("v => String(v)")
        .and_then(|f| f.call::<_, String>((val.clone(),)))
    {
        return to_str;
    }
    format!("{val:?}")
}

fn is_js_thenable<'js>(ctx: &Ctx<'js>, val: &Value<'js>) -> bool {
    if !val.is_object() && !val.is_promise() {
        return false;
    }
    if val.is_promise() {
        return true;
    }
    ctx.eval::<Function, _>("v => Boolean(v && typeof v.then === 'function')")
        .and_then(|f| f.call::<_, bool>((val.clone(),)))
        .unwrap_or(false)
}

fn coerce_to_promise<'js>(ctx: &Ctx<'js>, val: Value<'js>) -> CoreResult<Promise<'js>> {
    if let Some(p) = val.as_promise() {
        return Ok(p.clone());
    }
    let resolve_fn: Function = eval_checked(ctx, "v => Promise.resolve(v)")?
        .into_function()
        .ok_or_else(|| CoreError::Js("Failed to resolve promise".into()))?;
    let p_val: Value = unwrap_js_result(ctx, resolve_fn.call((val,)))?;
    p_val
        .into_promise()
        .ok_or_else(|| CoreError::Js("Expected Promise".into()))
}
