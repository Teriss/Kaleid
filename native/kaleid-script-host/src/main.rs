use kaleid_core::runtime::{
    run_isolated_compute, run_modify_image, CompletedEval, OutboundAction, RuntimeConfig,
    RuntimeMode, RuntimeState, ScriptSession,
};
use kaleid_core::value::ScriptValue;
use kaleid_core::wire::{read_frame, write_frame};
use std::collections::{HashMap, VecDeque};
use std::io::{self, BufReader, BufWriter};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

const MAX_HELPER_ACTIVE: usize = 2;
const MAX_HELPER_QUEUE: usize = 8;

enum Event {
    Inbound(ScriptValue),
    StdinClosed,
    StdinError,
    ComputeDone {
        call_id: u64,
        result: Result<ScriptValue, String>,
    },
    ModifyImageDone {
        op_id: u64,
        result: Result<Vec<u8>, String>,
    },
}

enum HelperJob {
    Compute {
        call_id: u64,
        code: String,
        args: Vec<ScriptValue>,
    },
    ModifyImage {
        op_id: u64,
        code: String,
        image_bytes: Vec<u8>,
    },
}

struct HostState {
    session: Option<ScriptSession>,
    init_code: String,
    mode: RuntimeMode,
    timers: Vec<(Instant, u64)>,
    helper_active: usize,
    helper_queue: VecDeque<HelperJob>,
}

impl HostState {
    fn new() -> Self {
        Self {
            session: None,
            init_code: String::new(),
            mode: RuntimeMode::Raw,
            timers: Vec::new(),
            helper_active: 0,
            helper_queue: VecDeque::new(),
        }
    }

    fn state_snapshot(&self) -> ScriptValue {
        match &self.session {
            Some(s) => match self.mode {
                RuntimeMode::Novel => s.state().to_novel_script_value(),
                _ => s.state().to_comic_script_value(),
            },
            None => ScriptValue::Null,
        }
    }

    fn next_deadline(&self) -> Option<Instant> {
        let timer_dl = self.timers.iter().map(|(at, _)| *at).min();
        let eval_dl = self.session.as_ref().and_then(|s| s.next_eval_deadline());
        match (timer_dl, eval_dl) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }
    }

    fn pump_helpers(&mut self, tx: &mpsc::Sender<Event>) {
        while self.helper_active < MAX_HELPER_ACTIVE {
            let Some(job) = self.helper_queue.pop_front() else {
                break;
            };
            self.helper_active += 1;
            let init_code = self.init_code.clone();
            let tx_clone = tx.clone();
            match job {
                HelperJob::Compute {
                    call_id,
                    code,
                    args,
                } => {
                    thread::spawn(move || {
                        let result = run_isolated_compute(&init_code, &code, &args, 0)
                            .map_err(|e| e.to_string());
                        let _ = tx_clone.send(Event::ComputeDone { call_id, result });
                    });
                }
                HelperJob::ModifyImage {
                    op_id,
                    code,
                    image_bytes,
                } => {
                    thread::spawn(move || {
                        let result = run_modify_image(&init_code, &code, &image_bytes)
                            .map_err(|e| e.to_string());
                        let _ = tx_clone.send(Event::ModifyImageDone { op_id, result });
                    });
                }
            }
        }
    }
}

fn send_reply<W: io::Write>(
    writer: &mut W,
    id: u64,
    result: Result<ScriptValue, String>,
    state: ScriptValue,
) -> io::Result<()> {
    let payload = match result {
        Ok(val) => ScriptValue::Object(vec![
            ("type".into(), ScriptValue::String("reply".into())),
            ("id".into(), ScriptValue::Int(id as i64)),
            ("ok".into(), ScriptValue::Bool(true)),
            ("result".into(), val),
            ("state".into(), state),
        ]),
        Err(err) => ScriptValue::Object(vec![
            ("type".into(), ScriptValue::String("reply".into())),
            ("id".into(), ScriptValue::Int(id as i64)),
            ("ok".into(), ScriptValue::Bool(false)),
            ("error".into(), ScriptValue::String(err)),
            ("state".into(), state),
        ]),
    };
    write_frame(writer, &payload).map_err(|e| io::Error::new(io::ErrorKind::Other, e.to_string()))
}

fn flush_outbound<W: io::Write>(
    writer: &mut W,
    host: &mut HostState,
    tx: &mpsc::Sender<Event>,
) -> io::Result<()> {
    let actions = match host.session.as_mut() {
        Some(session) => session.drain_outbound(),
        None => return Ok(()),
    };
    let mut reject_immediately: Vec<(u64, String)> = Vec::new();
    for action in actions {
        match action {
            OutboundAction::HostCall {
                call_id,
                expect_reply,
                message,
            } => {
                let frame = ScriptValue::Object(vec![
                    ("type".into(), ScriptValue::String("host_call".into())),
                    ("callId".into(), ScriptValue::Int(call_id as i64)),
                    ("expectReply".into(), ScriptValue::Bool(expect_reply)),
                    ("message".into(), message),
                ]);
                write_frame(writer, &frame)
                    .map_err(|e| io::Error::new(io::ErrorKind::Other, e.to_string()))?;
            }
            OutboundAction::Persist { state } => {
                let frame = ScriptValue::Object(vec![
                    ("type".into(), ScriptValue::String("persist".into())),
                    ("state".into(), state),
                ]);
                write_frame(writer, &frame)
                    .map_err(|e| io::Error::new(io::ErrorKind::Other, e.to_string()))?;
            }
            OutboundAction::Delay { call_id, ms } => {
                let at = Instant::now() + Duration::from_millis(ms);
                host.timers.push((at, call_id));
            }
            OutboundAction::Compute {
                call_id,
                code,
                args,
            } => {
                if host.helper_queue.len() >= MAX_HELPER_QUEUE {
                    reject_immediately.push((call_id, "计算任务过多".to_string()));
                } else {
                    host.helper_queue.push_back(HelperJob::Compute {
                        call_id,
                        code,
                        args,
                    });
                }
            }
        }
    }
    host.pump_helpers(tx);

    for (call_id, err) in reject_immediately {
        if let Some(session) = host.session.as_mut() {
            if let Ok(done) = session.reject_host_call(call_id, &err) {
                emit_completed(writer, host, done)?;
            }
        }
    }
    Ok(())
}

fn emit_completed<W: io::Write>(
    writer: &mut W,
    host: &HostState,
    completed: Vec<CompletedEval>,
) -> io::Result<()> {
    for item in completed {
        let state = host.state_snapshot();
        send_reply(writer, item.op_id, item.result, state)?;
    }
    Ok(())
}

fn pump_and_flush<W: io::Write>(
    writer: &mut W,
    host: &mut HostState,
    tx: &mpsc::Sender<Event>,
) -> io::Result<()> {
    loop {
        let completed = match host.session.as_mut() {
            Some(s) => s.pump().unwrap_or_default(),
            None => Vec::new(),
        };
        let had_completed = !completed.is_empty();
        emit_completed(writer, host, completed)?;
        let had_outbound = host
            .session
            .as_mut()
            .map(|s| {
                let out = s.drain_outbound();
                if out.is_empty() {
                    false
                } else {
                    // Put actions back via dedicated helper below.
                    for act in out {
                        match act {
                            OutboundAction::HostCall {
                                call_id,
                                expect_reply,
                                message,
                            } => {
                                let frame = ScriptValue::Object(vec![
                                    ("type".into(), ScriptValue::String("host_call".into())),
                                    ("callId".into(), ScriptValue::Int(call_id as i64)),
                                    ("expectReply".into(), ScriptValue::Bool(expect_reply)),
                                    ("message".into(), message),
                                ]);
                                let _ = write_frame(writer, &frame);
                            }
                            OutboundAction::Persist { state } => {
                                let frame = ScriptValue::Object(vec![
                                    ("type".into(), ScriptValue::String("persist".into())),
                                    ("state".into(), state),
                                ]);
                                let _ = write_frame(writer, &frame);
                            }
                            OutboundAction::Delay { call_id, ms } => {
                                host.timers
                                    .push((Instant::now() + Duration::from_millis(ms), call_id));
                            }
                            OutboundAction::Compute {
                                call_id,
                                code,
                                args,
                            } => {
                                if host.helper_queue.len() >= MAX_HELPER_QUEUE {
                                    let _ = s.reject_host_call(call_id, "计算任务过多");
                                } else {
                                    host.helper_queue.push_back(HelperJob::Compute {
                                        call_id,
                                        code,
                                        args,
                                    });
                                }
                            }
                        }
                    }
                    true
                }
            })
            .unwrap_or(false);
        if had_outbound {
            host.pump_helpers(tx);
        }
        if !had_completed && !had_outbound {
            break;
        }
    }
    Ok(())
}

fn handle_command<W: io::Write>(
    writer: &mut W,
    host: &mut HostState,
    tx: &mpsc::Sender<Event>,
    msg: ScriptValue,
) -> io::Result<bool> {
    let op = msg.get_str("op").unwrap_or("").to_string();
    let id = msg.get_i64("id").unwrap_or(0) as u64;

    match op.as_str() {
        "init" => {
            let mode = match msg.get_str("mode").unwrap_or("raw") {
                "comic" => RuntimeMode::Comic,
                "novel" => RuntimeMode::Novel,
                _ => RuntimeMode::Raw,
            };
            let mut config = match mode {
                RuntimeMode::Comic => RuntimeConfig::comic(),
                RuntimeMode::Novel => RuntimeConfig::novel(),
                RuntimeMode::Raw => RuntimeConfig::raw(),
            };
            if let Some(limit) = msg.get_i64("memoryLimit") {
                if limit > 0 {
                    config.memory_limit_bytes = limit as usize;
                }
            }
            if let Some(stack) = msg.get_i64("maxStackSize") {
                if stack > 0 {
                    config.max_stack_size_bytes = stack as usize;
                }
            }
            if let Some(step) = msg.get_i64("stepTimeoutMs") {
                if step > 0 {
                    config.step_timeout_ms = step as u64;
                }
            }
            if let Some(locale) = msg.get_str("locale") {
                config.locale = locale.to_string();
            }
            if let Some(platform) = msg.get_str("platform") {
                config.platform = platform.to_string();
            }
            let state = msg
                .get("state")
                .map(RuntimeState::from_script_value)
                .unwrap_or_default();
            let init_code = msg.get_str("initCode").unwrap_or("").to_string();

            if let Some(mut prev) = host.session.take() {
                prev.dispose();
            }
            host.timers.clear();
            host.mode = mode;
            host.init_code = init_code.clone();

            match ScriptSession::new(config, state) {
                Ok(mut session) => {
                    if !init_code.is_empty() {
                        if let Err(err) = session.eval_sync(&init_code) {
                            session.dispose();
                            send_reply(writer, id, Err(err.to_string()), ScriptValue::Null)?;
                            return Ok(true);
                        }
                    }
                    host.session = Some(session);
                    let snap = host.state_snapshot();
                    send_reply(writer, id, Ok(ScriptValue::Null), snap)?;
                }
                Err(err) => {
                    send_reply(writer, id, Err(err.to_string()), ScriptValue::Null)?;
                }
            }
        }
        "eval" => {
            let code = msg.get_str("code").unwrap_or("");
            let default_ms = if host.mode == RuntimeMode::Novel {
                30_000
            } else {
                180_000
            };
            let timeout_ms = msg.get_i64("timeoutMs").unwrap_or(default_ms).max(1) as u64;
            let deadline = Instant::now() + Duration::from_millis(timeout_ms);
            let res = match host.session.as_mut() {
                Some(s) => s.start_eval(id, code, deadline),
                None => {
                    send_reply(writer, id, Err("脚本运行环境未初始化".into()), ScriptValue::Null)?;
                    return Ok(true);
                }
            };
            match res {
                Ok(Some(val)) => {
                    flush_outbound(writer, host, tx)?;
                    let snap = host.state_snapshot();
                    send_reply(writer, id, Ok(val), snap)?;
                }
                Ok(None) => {
                    pump_and_flush(writer, host, tx)?;
                }
                Err(err) => {
                    flush_outbound(writer, host, tx)?;
                    let snap = host.state_snapshot();
                    send_reply(writer, id, Err(err.to_string()), snap)?;
                }
            }
        }
        "call" => {
            let path = msg.get_str("path").unwrap_or("");
            let args = msg
                .get("args")
                .and_then(ScriptValue::as_array)
                .map(|a| a.to_vec())
                .unwrap_or_default();
            let default_ms = if host.mode == RuntimeMode::Novel {
                30_000
            } else {
                180_000
            };
            let timeout_ms = msg.get_i64("timeoutMs").unwrap_or(default_ms).max(1) as u64;
            let deadline = Instant::now() + Duration::from_millis(timeout_ms);
            let res = match host.session.as_mut() {
                Some(s) => s.start_call_method(id, path, &args, deadline),
                None => {
                    send_reply(writer, id, Err("脚本运行环境未初始化".into()), ScriptValue::Null)?;
                    return Ok(true);
                }
            };
            match res {
                Ok(Some(val)) => {
                    flush_outbound(writer, host, tx)?;
                    let snap = host.state_snapshot();
                    send_reply(writer, id, Ok(val), snap)?;
                }
                Ok(None) => {
                    pump_and_flush(writer, host, tx)?;
                }
                Err(err) => {
                    flush_outbound(writer, host, tx)?;
                    let snap = host.state_snapshot();
                    send_reply(writer, id, Err(err.to_string()), snap)?;
                }
            }
        }
        "callback" => {
            let ref_id = msg.get_i64("refId").unwrap_or(0) as u64;
            let args = msg
                .get("args")
                .and_then(ScriptValue::as_array)
                .map(|a| a.to_vec())
                .unwrap_or_default();
            let timeout_ms = msg.get_i64("timeoutMs").unwrap_or(180_000).max(1) as u64;
            let deadline = Instant::now() + Duration::from_millis(timeout_ms);
            let res = match host.session.as_mut() {
                Some(s) => s.start_callback(id, ref_id, &args, deadline),
                None => {
                    send_reply(writer, id, Err("脚本运行环境未初始化".into()), ScriptValue::Null)?;
                    return Ok(true);
                }
            };
            match res {
                Ok(Some(val)) => {
                    flush_outbound(writer, host, tx)?;
                    let snap = host.state_snapshot();
                    send_reply(writer, id, Ok(val), snap)?;
                }
                Ok(None) => {
                    pump_and_flush(writer, host, tx)?;
                }
                Err(err) => {
                    flush_outbound(writer, host, tx)?;
                    let snap = host.state_snapshot();
                    send_reply(writer, id, Err(err.to_string()), snap)?;
                }
            }
        }
        "drop_refs" => {
            let ids: Vec<u64> = msg
                .get("ids")
                .and_then(ScriptValue::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(ScriptValue::as_i64)
                        .filter(|&v| v > 0)
                        .map(|v| v as u64)
                        .collect()
                })
                .unwrap_or_default();
            if let Some(s) = host.session.as_mut() {
                s.drop_refs(&ids);
            }
            if id > 0 {
                let snap = host.state_snapshot();
                send_reply(writer, id, Ok(ScriptValue::Null), snap)?;
            }
        }
        "set_identity" => {
            let key = msg.get_str("key").unwrap_or("").to_string();
            let instance_id = msg.get_str("instanceId").map(str::to_string);
            let mut defaults = HashMap::new();
            if let Some(entries) = msg
                .get("settingDefaults")
                .and_then(ScriptValue::as_object)
            {
                for (k, v) in entries {
                    defaults.insert(k.clone(), v.clone());
                }
            }
            if let Some(s) = host.session.as_mut() {
                s.set_source_identity(key, instance_id);
                s.set_setting_defaults(defaults);
            }
            let snap = host.state_snapshot();
            send_reply(writer, id, Ok(ScriptValue::Null), snap)?;
        }
        "patch_state" => {
            if let (Some(s), Some(patch)) = (host.session.as_mut(), msg.get("state")) {
                s.patch_state(patch);
            }
            let snap = host.state_snapshot();
            send_reply(writer, id, Ok(ScriptValue::Null), snap)?;
        }
        "modify_image" => {
            let code = msg.get_str("code").unwrap_or("").to_string();
            let image_bytes = msg
                .get_bytes("image")
                .map(|b| b.to_vec())
                .unwrap_or_default();
            if host.helper_queue.len() >= MAX_HELPER_QUEUE {
                let snap = host.state_snapshot();
                send_reply(writer, id, Err("计算任务过多".into()), snap)?;
            } else {
                host.helper_queue.push_back(HelperJob::ModifyImage {
                    op_id: id,
                    code,
                    image_bytes,
                });
                host.pump_helpers(tx);
            }
        }
        "host_reply" => {
            let call_id = msg.get_i64("callId").unwrap_or(0) as u64;
            let ok = msg.get_bool("ok").unwrap_or(false);
            if let Some(session) = host.session.as_mut() {
                let completed = if ok {
                    let value = msg.get("value").cloned().unwrap_or(ScriptValue::Null);
                    session.resolve_host_call(call_id, value).unwrap_or_default()
                } else {
                    let err = msg.get_str("error").unwrap_or("宿主调用失败");
                    session.reject_host_call(call_id, err).unwrap_or_default()
                };
                emit_completed(writer, host, completed)?;
                pump_and_flush(writer, host, tx)?;
            }
        }
        "dispose" => {
            if let Some(mut s) = host.session.take() {
                s.dispose();
            }
            host.timers.clear();
            if id > 0 {
                send_reply(writer, id, Ok(ScriptValue::Null), ScriptValue::Null)?;
            }
            return Ok(false);
        }
        other => {
            if id > 0 {
                let snap = host.state_snapshot();
                send_reply(
                    writer,
                    id,
                    Err(format!("未知脚本宿主命令: {other}")),
                    snap,
                )?;
            }
        }
    }
    Ok(true)
}

fn main() {
    let (tx, rx) = mpsc::channel::<Event>();
    let reader_tx = tx.clone();

    thread::spawn(move || {
        let stdin = io::stdin();
        let mut reader = BufReader::new(stdin.lock());
        loop {
            match read_frame(&mut reader) {
                Ok(Some(msg)) => {
                    if reader_tx.send(Event::Inbound(msg)).is_err() {
                        break;
                    }
                }
                Ok(None) => {
                    let _ = reader_tx.send(Event::StdinClosed);
                    break;
                }
                Err(_) => {
                    let _ = reader_tx.send(Event::StdinError);
                    break;
                }
            }
        }
    });

    let stdout = io::stdout();
    let mut writer = BufWriter::new(stdout.lock());
    let mut host = HostState::new();

    loop {
        // Fire any expired timers first.
        let now = Instant::now();
        let mut fired_timers = Vec::new();
        host.timers.retain(|(at, call_id)| {
            if *at <= now {
                fired_timers.push(*call_id);
                false
            } else {
                true
            }
        });
        if !fired_timers.is_empty() {
            for call_id in fired_timers {
                if let Some(session) = host.session.as_mut() {
                    if let Ok(done) = session.resolve_host_call(call_id, ScriptValue::Null) {
                        if emit_completed(&mut writer, &host, done).is_err() {
                            return;
                        }
                    }
                }
            }
            if pump_and_flush(&mut writer, &mut host, &tx).is_err() {
                return;
            }
        }

        let event = match host.next_deadline() {
            Some(dl) => {
                let wait = dl.saturating_duration_since(Instant::now());
                match rx.recv_timeout(wait) {
                    Ok(ev) => Some(ev),
                    Err(RecvTimeoutError::Timeout) => None,
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            }
            None => match rx.recv() {
                Ok(ev) => Some(ev),
                Err(_) => break,
            },
        };

        let Some(ev) = event else {
            // Deadline hit: pump session to fire eval timeouts and loop around for timers.
            if pump_and_flush(&mut writer, &mut host, &tx).is_err() {
                break;
            }
            continue;
        };

        match ev {
            Event::Inbound(msg) => match handle_command(&mut writer, &mut host, &tx, msg) {
                Ok(true) => {}
                Ok(false) | Err(_) => break,
            },
            Event::ComputeDone { call_id, result } => {
                host.helper_active = host.helper_active.saturating_sub(1);
                host.pump_helpers(&tx);
                if let Some(session) = host.session.as_mut() {
                    let completed = match result {
                        Ok(val) => session.resolve_host_call(call_id, val).unwrap_or_default(),
                        Err(err) => session.reject_host_call(call_id, &err).unwrap_or_default(),
                    };
                    if emit_completed(&mut writer, &host, completed).is_err() {
                        break;
                    }
                    if pump_and_flush(&mut writer, &mut host, &tx).is_err() {
                        break;
                    }
                }
            }
            Event::ModifyImageDone { op_id, result } => {
                host.helper_active = host.helper_active.saturating_sub(1);
                host.pump_helpers(&tx);
                let snap = host.state_snapshot();
                let mapped = result.map(ScriptValue::Bytes);
                if send_reply(&mut writer, op_id, mapped, snap).is_err() {
                    break;
                }
            }
            Event::StdinClosed | Event::StdinError => {
                break;
            }
        }
    }

    if let Some(mut session) = host.session.take() {
        session.dispose();
    }
}
