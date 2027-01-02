use serde::Serialize;
use serde_json::Value;

pub const HOST_WINDOW_CAPTION: &str = "Kaleid Video Surface";
pub const HOST_WINDOW_STYLE: u32 = 0x4000_0000 | 0x0200_0000 | 0x0400_0000; // WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS
pub const SW_HIDE_CMD: i32 = 0;
pub const SW_SHOWNA_CMD: i32 = 8;
pub const SWP_NOACTIVATE_FLAG: u32 = 0x0010;
pub const REDRAW_FLAGS: u32 = 0x0001 | 0x0080 | 0x0100; // RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW
pub const LIVENESS_INTERVAL_MS: u32 = 1000;
pub const FALLBACK_POLL_INTERVAL_MS: u32 = 50;

pub const HTTRANSPARENT_VAL: isize = -1;
pub const HTCLIENT_VAL: isize = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseHookAction {
    HookActive {
        stop_fallback_timer: bool,
        emit_recovered: bool,
    },
    FallbackPolling {
        start_fallback_timer: bool,
        emit_failed: bool,
    },
    Idle {
        unhook: bool,
        stop_fallback_timer: bool,
    },
}

/// Pure transition logic for `WH_MOUSE_LL` hook installation and fallback polling timer.
pub fn resolve_mouse_hook_transition(
    need_hook: bool,
    hook_installed: bool,
    fallback_timer_active: bool,
    install_succeeded: Option<bool>,
) -> MouseHookAction {
    if !need_hook {
        return MouseHookAction::Idle {
            unhook: hook_installed,
            stop_fallback_timer: fallback_timer_active,
        };
    }
    if hook_installed {
        return MouseHookAction::HookActive {
            stop_fallback_timer: fallback_timer_active,
            emit_recovered: false,
        };
    }
    match install_succeeded {
        Some(true) => MouseHookAction::HookActive {
            stop_fallback_timer: fallback_timer_active,
            emit_recovered: fallback_timer_active,
        },
        Some(false) | None => MouseHookAction::FallbackPolling {
            start_fallback_timer: !fallback_timer_active,
            emit_failed: !fallback_timer_active,
        },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchMode {
    VideoHost { parent_hwnd: isize, parent_pid: u32 },
    WindowHelper { parent_pid: u32 },
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HitRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OverlayHitConfig {
    pub visible: bool,
    pub suspended: bool,
    pub edge_size: f64,
    pub regions: Vec<HitRect>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OverlayHitOutcome {
    pub ignore: bool,
    pub edge_active: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MiniWindowHitOutcome {
    pub inside: bool,
    pub ignore: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum HostCommand {
    Reparent {
        parent_hwnd: isize,
        move_id: Option<String>,
    },
    SetRect {
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        visible: bool,
        rect_id: Option<String>,
    },
    SetHostHitTest {
        passthrough: bool,
        regions: Vec<HitRect>,
    },
    WatchOverlay {
        id: String,
        overlay_hwnd: isize,
        parent_hwnd: isize,
        visible: bool,
        suspended: bool,
        edge_size: f64,
        regions: Vec<HitRect>,
    },
    WatchMiniWindow {
        id: String,
        hwnd: isize,
        interacting: bool,
    },
    Unwatch {
        id: String,
    },
    SetWindowBounds {
        hwnd: isize,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        physical: bool,
        req_id: Option<String>,
    },
    Exit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum HostEvent {
    Ready {
        hwnd: i64,
    },
    HelperReady {
        ready: bool,
        mode: &'static str,
    },
    Moved {
        moved: Option<String>,
        ok: bool,
    },
    Resized {
        resized: String,
        ok: bool,
    },
    OverlayHitTest {
        #[serde(rename = "hitTest")]
        hit_test: String,
        ignore: bool,
        #[serde(rename = "edgeActive")]
        edge_active: bool,
    },
    MiniWindowHitTest {
        #[serde(rename = "hitTest")]
        hit_test: String,
        inside: bool,
        ignore: bool,
    },
    BoundsSet {
        #[serde(rename = "boundsSet")]
        bounds_set: String,
        ok: bool,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
    },
    HookStatus {
        #[serde(rename = "hookStatus")]
        hook_status: &'static str,
        #[serde(rename = "fallbackPolling")]
        fallback_polling: bool,
        #[serde(rename = "win32Error", skip_serializing_if = "Option::is_none")]
        win32_error: Option<u32>,
    },
}

pub fn parse_hwnd_str(raw: &str) -> Option<isize> {
    if let Ok(signed) = raw.parse::<i64>() {
        return Some(signed as isize);
    }
    raw.parse::<u64>().ok().map(|unsigned| unsigned as isize)
}

fn parse_hwnd_value(value: &Value) -> Result<isize, String> {
    match value {
        Value::String(text) => {
            parse_hwnd_str(text).ok_or_else(|| format!("invalid handle string: {text}"))
        }
        Value::Number(num) => {
            if let Some(signed) = num.as_i64() {
                Ok(signed as isize)
            } else if let Some(unsigned) = num.as_u64() {
                Ok(unsigned as isize)
            } else {
                Err("invalid numeric handle".to_string())
            }
        }
        _ => Err("handle must be a string or integer".to_string()),
    }
}

pub fn parse_cli_args<I, S>(args: I) -> Option<LaunchMode>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut iter = args.into_iter();
    let first = iter.next()?;
    let second = iter.next()?;
    if iter.next().is_some() {
        return None;
    }
    if first.as_ref() == "--helper" {
        let parent_pid = second.as_ref().parse::<i32>().ok()?;
        if parent_pid < 0 {
            return None;
        }
        return Some(LaunchMode::WindowHelper {
            parent_pid: parent_pid as u32,
        });
    }
    let parent_hwnd = parse_hwnd_str(first.as_ref())?;
    let parent_pid = second.as_ref().parse::<i32>().ok()?;
    if parent_pid < 0 {
        return None;
    }
    Some(LaunchMode::VideoHost {
        parent_hwnd,
        parent_pid: parent_pid as u32,
    })
}

fn parse_i32_field(root: &serde_json::Map<String, Value>, key: &str) -> Option<i32> {
    let value = root.get(key)?.as_i64()?;
    i32::try_from(value).ok()
}

fn parse_regions(value: Option<&Value>) -> Result<Vec<HitRect>, String> {
    let Some(val) = value else {
        return Ok(Vec::new());
    };
    let arr = val
        .as_array()
        .ok_or_else(|| "regions must be an array".to_string())?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item
            .as_object()
            .ok_or_else(|| "region item must be an object".to_string())?;
        let x = obj
            .get("x")
            .and_then(Value::as_f64)
            .ok_or_else(|| "invalid region x".to_string())?;
        let y = obj
            .get("y")
            .and_then(Value::as_f64)
            .ok_or_else(|| "invalid region y".to_string())?;
        let width = obj
            .get("width")
            .and_then(Value::as_f64)
            .ok_or_else(|| "invalid region width".to_string())?;
        let height = obj
            .get("height")
            .and_then(Value::as_f64)
            .ok_or_else(|| "invalid region height".to_string())?;
        if x.is_finite() && y.is_finite() && width.is_finite() && height.is_finite() {
            out.push(HitRect {
                x,
                y,
                width,
                height,
            });
        }
    }
    Ok(out)
}

pub fn parse_command(line: &str) -> Result<HostCommand, String> {
    let value: Value = serde_json::from_str(line).map_err(|err| format!("invalid json: {err}"))?;
    let root = value
        .as_object()
        .ok_or_else(|| "command must be a JSON object".to_string())?;

    if let Some(op) = root.get("op").and_then(Value::as_str) {
        return match op {
            "setHostHitTest" => {
                let passthrough = root
                    .get("passthrough")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let regions = parse_regions(root.get("regions"))?;
                Ok(HostCommand::SetHostHitTest {
                    passthrough,
                    regions,
                })
            }
            "watchOverlay" => {
                let id = root
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing id".to_string())?
                    .to_string();
                let overlay_hwnd = root
                    .get("overlayHwnd")
                    .ok_or_else(|| "missing overlayHwnd".to_string())
                    .and_then(parse_hwnd_value)?;
                let parent_hwnd = root
                    .get("parentHwnd")
                    .ok_or_else(|| "missing parentHwnd".to_string())
                    .and_then(parse_hwnd_value)?;
                let visible = root
                    .get("visible")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let suspended = root
                    .get("suspended")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let edge_size = root
                    .get("edgeSize")
                    .and_then(Value::as_f64)
                    .filter(|v| v.is_finite() && *v >= 0.0)
                    .unwrap_or(24.0);
                let regions = parse_regions(root.get("regions"))?;
                Ok(HostCommand::WatchOverlay {
                    id,
                    overlay_hwnd,
                    parent_hwnd,
                    visible,
                    suspended,
                    edge_size,
                    regions,
                })
            }
            "watchMiniWindow" => {
                let id = root
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing id".to_string())?
                    .to_string();
                let hwnd = root
                    .get("hwnd")
                    .ok_or_else(|| "missing hwnd".to_string())
                    .and_then(parse_hwnd_value)?;
                let interacting = root
                    .get("interacting")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                Ok(HostCommand::WatchMiniWindow {
                    id,
                    hwnd,
                    interacting,
                })
            }
            "unwatch" => {
                let id = root
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing id".to_string())?
                    .to_string();
                Ok(HostCommand::Unwatch { id })
            }
            "setWindowBounds" => {
                let hwnd = root
                    .get("hwnd")
                    .ok_or_else(|| "missing hwnd".to_string())
                    .and_then(parse_hwnd_value)?;
                let x = parse_i32_field(root, "x").ok_or_else(|| "invalid x".to_string())?;
                let y = parse_i32_field(root, "y").ok_or_else(|| "invalid y".to_string())?;
                let width =
                    parse_i32_field(root, "width").ok_or_else(|| "invalid width".to_string())?;
                let height =
                    parse_i32_field(root, "height").ok_or_else(|| "invalid height".to_string())?;
                let physical = root
                    .get("physical")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let req_id = match root.get("reqId") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(s)) => Some(s.clone()),
                    Some(_) => return Err("reqId must be a string or null".to_string()),
                };
                Ok(HostCommand::SetWindowBounds {
                    hwnd,
                    x,
                    y,
                    width,
                    height,
                    physical,
                    req_id,
                })
            }
            "exit" => Ok(HostCommand::Exit),
            other => Err(format!("unknown op: {other}")),
        };
    }

    if let Some(new_parent) = root.get("parent") {
        let parent_hwnd = parse_hwnd_value(new_parent)?;

        let move_id_val = root
            .get("moveId")
            .ok_or_else(|| "missing moveId property".to_string())?;
        let move_id = match move_id_val {
            Value::String(text) => Some(text.clone()),
            Value::Null => None,
            _ => return Err("moveId must be a string or null".to_string()),
        };

        return Ok(HostCommand::Reparent {
            parent_hwnd,
            move_id,
        });
    }

    let x = parse_i32_field(root, "x").ok_or_else(|| "missing or invalid x".to_string())?;
    let y = parse_i32_field(root, "y").ok_or_else(|| "missing or invalid y".to_string())?;
    let width =
        parse_i32_field(root, "width").ok_or_else(|| "missing or invalid width".to_string())?;
    let height =
        parse_i32_field(root, "height").ok_or_else(|| "missing or invalid height".to_string())?;
    let visible = root
        .get("visible")
        .and_then(Value::as_bool)
        .ok_or_else(|| "missing or invalid visible".to_string())?;
    let rect_id = match root.get("rectId") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(_) => return Err("rectId must be a string or null".to_string()),
    };

    Ok(HostCommand::SetRect {
        x,
        y,
        width,
        height,
        visible,
        rect_id,
    })
}

pub fn should_show_surface(visible: bool, width: i32, height: i32) -> bool {
    visible && width > 0 && height > 0
}

pub fn show_window_command(visible: bool, width: i32, height: i32) -> i32 {
    if should_show_surface(visible, width, height) {
        SW_SHOWNA_CMD
    } else {
        SW_HIDE_CMD
    }
}

pub fn is_valid_surface_rect(is_window: bool, width: i32, height: i32) -> bool {
    is_window && width > 0 && height > 0
}

pub fn point_in_rect(x: f64, y: f64, r: &HitRect) -> bool {
    x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height
}

/// Pure hit-test computation for `videoOverlay.ts` (in DIP coordinates relative to each window).
pub fn evaluate_overlay_hit_test(
    overlay_local_x: f64,
    overlay_local_y: f64,
    parent_local_x: f64,
    parent_local_y: f64,
    parent_width: f64,
    parent_height: f64,
    parent_visible: bool,
    parent_minimized: bool,
    config: &OverlayHitConfig,
) -> OverlayHitOutcome {
    let in_window = parent_local_x >= 0.0
        && parent_local_x < parent_width
        && parent_local_y >= 0.0
        && parent_local_y < parent_height;
    let near_edge = parent_local_y < config.edge_size
        || parent_local_y >= parent_height - config.edge_size;
    let edge_active = config.visible
        && !config.suspended
        && parent_visible
        && !parent_minimized
        && in_window
        && near_edge;

    let hit_region = config
        .regions
        .iter()
        .any(|r| point_in_rect(overlay_local_x, overlay_local_y, r));
    let ignore = !config.visible || config.suspended || !hit_region;

    OverlayHitOutcome {
        ignore,
        edge_active,
    }
}

/// Pure hit-test computation for `musicMiniWindow.ts` (in DIP coordinates relative to window).
pub fn evaluate_mini_window_hit_test(
    local_x: f64,
    local_y: f64,
    width: f64,
    height: f64,
    visible: bool,
    minimized: bool,
    interacting: bool,
) -> MiniWindowHitOutcome {
    let inside = visible
        && !minimized
        && local_x >= 0.0
        && local_y >= 0.0
        && local_x < width
        && local_y < height;

    let scale = (width / 602.0).min(height / 184.0);
    let left = (width - 602.0 * scale) / 2.0;
    let top = (height - 184.0 * scale) / 2.0;
    let edge = local_x < 8.0 || local_y < 8.0 || local_x >= width - 8.0 || local_y >= height - 8.0;
    let empty = local_x < left + 178.0 * scale
        || local_x > left + 598.0 * scale
        || local_y < top + 4.0 * scale
        || local_y > top + 180.0 * scale;
    let ignore = inside && !edge && !interacting && empty;

    MiniWindowHitOutcome { inside, ignore }
}

/// Pure `WM_NCHITTEST` decision for the native child `host_hwnd`.
pub fn evaluate_host_nchittest(
    local_x: f64,
    local_y: f64,
    passthrough: bool,
    regions: &[HitRect],
) -> isize {
    if !passthrough {
        return HTCLIENT_VAL;
    }
    if regions.iter().any(|r| point_in_rect(local_x, local_y, r)) {
        HTCLIENT_VAL
    } else {
        HTTRANSPARENT_VAL
    }
}

pub fn format_event(event: &HostEvent) -> String {
    serde_json::to_string(event).expect("HostEvent serialization cannot fail")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_cli_args() {
        assert_eq!(
            parse_cli_args(["12345678", "4242"]),
            Some(LaunchMode::VideoHost {
                parent_hwnd: 12_345_678,
                parent_pid: 4242,
            })
        );
        assert_eq!(
            parse_cli_args(["--helper", "4242"]),
            Some(LaunchMode::WindowHelper { parent_pid: 4242 })
        );
    }

    #[test]
    fn rejects_invalid_cli_args() {
        assert_eq!(parse_cli_args::<[&str; 0], &str>([]), None);
        assert_eq!(parse_cli_args(["123"]), None);
        assert_eq!(parse_cli_args(["123", "456", "789"]), None);
        assert_eq!(parse_cli_args(["not-a-handle", "456"]), None);
        assert_eq!(parse_cli_args(["123", "not-a-pid"]), None);
        assert_eq!(parse_cli_args(["123", "-5"]), None);
        assert_eq!(parse_cli_args(["--helper", "-1"]), None);
    }

    #[test]
    fn parses_reparent_command_with_string_parent() {
        let cmd = parse_command(r#"{"parent":"197082","moveId":"move-123"}"#).unwrap();
        assert_eq!(
            cmd,
            HostCommand::Reparent {
                parent_hwnd: 197_082,
                move_id: Some("move-123".to_string()),
            }
        );
    }

    #[test]
    fn parses_reparent_command_with_numeric_parent() {
        let cmd = parse_command(r#"{"parent":197082,"moveId":"move-456"}"#).unwrap();
        assert_eq!(
            cmd,
            HostCommand::Reparent {
                parent_hwnd: 197_082,
                move_id: Some("move-456".to_string()),
            }
        );
    }

    #[test]
    fn parses_set_rect_with_and_without_rect_id() {
        let with_id = parse_command(
            r#"{"x":10,"y":20,"width":1280,"height":720,"visible":true,"rectId":"rect-1"}"#,
        )
        .unwrap();
        assert_eq!(
            with_id,
            HostCommand::SetRect {
                x: 10,
                y: 20,
                width: 1280,
                height: 720,
                visible: true,
                rect_id: Some("rect-1".to_string()),
            }
        );

        let without_id =
            parse_command(r#"{"x":-4,"y":0,"width":0,"height":0,"visible":false}"#).unwrap();
        assert_eq!(
            without_id,
            HostCommand::SetRect {
                x: -4,
                y: 0,
                width: 0,
                height: 0,
                visible: false,
                rect_id: None,
            }
        );

        let null_id = parse_command(
            r#"{"x":0,"y":0,"width":640,"height":360,"visible":true,"rectId":null}"#,
        )
        .unwrap();
        assert_eq!(
            null_id,
            HostCommand::SetRect {
                x: 0,
                y: 0,
                width: 640,
                height: 360,
                visible: true,
                rect_id: None,
            }
        );
    }

    #[test]
    fn parses_new_win32_helper_commands() {
        let overlay = parse_command(
            r#"{"op":"watchOverlay","id":"ov1","overlayHwnd":"100","parentHwnd":200,"visible":true,"suspended":false,"edgeSize":24,"regions":[{"x":0,"y":0,"width":1280,"height":40}]}"#,
        )
        .unwrap();
        assert_eq!(
            overlay,
            HostCommand::WatchOverlay {
                id: "ov1".to_string(),
                overlay_hwnd: 100,
                parent_hwnd: 200,
                visible: true,
                suspended: false,
                edge_size: 24.0,
                regions: vec![HitRect {
                    x: 0.0,
                    y: 0.0,
                    width: 1280.0,
                    height: 40.0,
                }],
            }
        );

        let mini = parse_command(
            r#"{"op":"watchMiniWindow","id":"mini1","hwnd":"300","interacting":true}"#,
        )
        .unwrap();
        assert_eq!(
            mini,
            HostCommand::WatchMiniWindow {
                id: "mini1".to_string(),
                hwnd: 300,
                interacting: true,
            }
        );

        let bounds = parse_command(
            r#"{"op":"setWindowBounds","hwnd":"400","x":50,"y":60,"width":480,"height":310,"physical":true,"reqId":"b1"}"#,
        )
        .unwrap();
        assert_eq!(
            bounds,
            HostCommand::SetWindowBounds {
                hwnd: 400,
                x: 50,
                y: 60,
                width: 480,
                height: 310,
                physical: true,
                req_id: Some("b1".to_string()),
            }
        );

        let ht = parse_command(
            r#"{"op":"setHostHitTest","passthrough":true,"regions":[{"x":10,"y":10,"width":50,"height":20}]}"#,
        )
        .unwrap();
        assert_eq!(
            ht,
            HostCommand::SetHostHitTest {
                passthrough: true,
                regions: vec![HitRect {
                    x: 10.0,
                    y: 10.0,
                    width: 50.0,
                    height: 20.0,
                }],
            }
        );

        assert_eq!(
            parse_command(r#"{"op":"unwatch","id":"mini1"}"#).unwrap(),
            HostCommand::Unwatch {
                id: "mini1".to_string(),
            }
        );
    }

    #[test]
    fn evaluates_overlay_and_mini_window_and_host_nchittest() {
        let cfg = OverlayHitConfig {
            visible: true,
            suspended: false,
            edge_size: 24.0,
            regions: vec![HitRect {
                x: 0.0,
                y: 0.0,
                width: 1280.0,
                height: 44.0,
            }],
        };
        // Top titlebar hit + near top edge
        let top = evaluate_overlay_hit_test(400.0, 10.0, 400.0, 10.0, 1280.0, 720.0, true, false, &cfg);
        assert_eq!(top, OverlayHitOutcome { ignore: false, edge_active: true });

        // Middle of video: ignore mouse events & not near edge
        let mid = evaluate_overlay_hit_test(400.0, 300.0, 400.0, 300.0, 1280.0, 720.0, true, false, &cfg);
        assert_eq!(mid, OverlayHitOutcome { ignore: true, edge_active: false });

        // Bottom edge outside regions: ignore mouse events, but edge_active is true
        let bottom = evaluate_overlay_hit_test(400.0, 710.0, 400.0, 710.0, 1280.0, 720.0, true, false, &cfg);
        assert_eq!(bottom, OverlayHitOutcome { ignore: true, edge_active: true });

        // Music mini window: transparent sleeve area (x=50, y=80) -> inside=true, ignore=true
        let sleeve = evaluate_mini_window_hit_test(50.0, 80.0, 602.0, 184.0, true, false, false);
        assert_eq!(sleeve, MiniWindowHitOutcome { inside: true, ignore: true });

        // Music mini window: 8px resize border (x=4, y=80) -> inside=true, ignore=false
        let border = evaluate_mini_window_hit_test(4.0, 80.0, 602.0, 184.0, true, false, false);
        assert_eq!(border, MiniWindowHitOutcome { inside: true, ignore: false });

        // Music mini window: interactive card body (x=300, y=80) -> inside=true, ignore=false
        let card = evaluate_mini_window_hit_test(300.0, 80.0, 602.0, 184.0, true, false, false);
        assert_eq!(card, MiniWindowHitOutcome { inside: true, ignore: false });

        // Music mini window: interacting override -> ignore=false even over sleeve
        let dragging = evaluate_mini_window_hit_test(50.0, 80.0, 602.0, 184.0, true, false, true);
        assert_eq!(dragging, MiniWindowHitOutcome { inside: true, ignore: false });

        // Host WM_NCHITTEST
        assert_eq!(evaluate_host_nchittest(50.0, 50.0, false, &[]), HTCLIENT_VAL);
        assert_eq!(evaluate_host_nchittest(50.0, 50.0, true, &[]), HTTRANSPARENT_VAL);
        assert_eq!(
            evaluate_host_nchittest(
                20.0,
                15.0,
                true,
                &[HitRect {
                    x: 10.0,
                    y: 10.0,
                    width: 50.0,
                    height: 20.0,
                }]
            ),
            HTCLIENT_VAL
        );
    }

    #[test]
    fn rejects_malformed_commands() {
        assert!(parse_command("").is_err());
        assert!(parse_command("[]").is_err());
        assert!(parse_command(r#"{"parent":"123"}"#).is_err());
        assert!(parse_command(r#"{"parent":"abc","moveId":"1"}"#).is_err());
        assert!(parse_command(r#"{"x":0,"y":0,"width":100,"height":100}"#).is_err());
        assert!(parse_command(r#"{"x":0,"y":0,"width":100,"height":100,"visible":"yes"}"#).is_err());
        assert!(parse_command(
            r#"{"x":0,"y":0,"width":100,"height":100,"visible":true,"rectId":123}"#
        )
        .is_err());
        assert!(parse_command(r#"{"op":"unknown"}"#).is_err());
    }

    #[test]
    fn formats_events_matching_protocol() {
        assert_eq!(
            format_event(&HostEvent::Ready { hwnd: 987_654 }),
            r#"{"hwnd":987654}"#
        );
        assert_eq!(
            format_event(&HostEvent::HelperReady {
                ready: true,
                mode: "helper",
            }),
            r#"{"ready":true,"mode":"helper"}"#
        );
        assert_eq!(
            format_event(&HostEvent::Moved {
                moved: Some("move-1".to_string()),
                ok: true,
            }),
            r#"{"moved":"move-1","ok":true}"#
        );
        assert_eq!(
            format_event(&HostEvent::Resized {
                resized: "rect-9".to_string(),
                ok: false,
            }),
            r#"{"resized":"rect-9","ok":false}"#
        );
        assert_eq!(
            format_event(&HostEvent::OverlayHitTest {
                hit_test: "video-overlay".to_string(),
                ignore: true,
                edge_active: false,
            }),
            r#"{"hitTest":"video-overlay","ignore":true,"edgeActive":false}"#
        );
        assert_eq!(
            format_event(&HostEvent::MiniWindowHitTest {
                hit_test: "music-mini".to_string(),
                inside: true,
                ignore: false,
            }),
            r#"{"hitTest":"music-mini","inside":true,"ignore":false}"#
        );
        assert_eq!(
            format_event(&HostEvent::BoundsSet {
                bounds_set: "b1".to_string(),
                ok: true,
                x: 10,
                y: 20,
                width: 480,
                height: 310,
            }),
            r#"{"boundsSet":"b1","ok":true,"x":10,"y":20,"width":480,"height":310}"#
        );
        assert_eq!(
            format_event(&HostEvent::HookStatus {
                hook_status: "fallback",
                fallback_polling: true,
                win32_error: Some(5),
            }),
            r#"{"hookStatus":"fallback","fallbackPolling":true,"win32Error":5}"#
        );
        assert_eq!(
            format_event(&HostEvent::HookStatus {
                hook_status: "active",
                fallback_polling: false,
                win32_error: None,
            }),
            r#"{"hookStatus":"active","fallbackPolling":false}"#
        );
    }

    #[test]
    fn resolves_mouse_hook_install_and_fallback_transitions() {
        // Normal path: watches added, hook succeeds -> no fallback timer, no extra status event
        assert_eq!(
            resolve_mouse_hook_transition(true, false, false, Some(true)),
            MouseHookAction::HookActive {
                stop_fallback_timer: false,
                emit_recovered: false,
            }
        );

        // Failure path: watches added, hook returns NULL -> start fallback timer and emit status once
        assert_eq!(
            resolve_mouse_hook_transition(true, false, false, Some(false)),
            MouseHookAction::FallbackPolling {
                start_fallback_timer: true,
                emit_failed: true,
            }
        );

        // Repeated failure while fallback already running -> keep timer running without log spam
        assert_eq!(
            resolve_mouse_hook_transition(true, false, true, Some(false)),
            MouseHookAction::FallbackPolling {
                start_fallback_timer: false,
                emit_failed: false,
            }
        );

        // Recovery path: subsequent hook install succeeds -> stop fallback timer and emit active
        assert_eq!(
            resolve_mouse_hook_transition(true, false, true, Some(true)),
            MouseHookAction::HookActive {
                stop_fallback_timer: true,
                emit_recovered: true,
            }
        );

        // Watches cleared while in fallback -> stop fallback timer immediately
        assert_eq!(
            resolve_mouse_hook_transition(false, false, true, None),
            MouseHookAction::Idle {
                unhook: false,
                stop_fallback_timer: true,
            }
        );

        // Watches cleared while hook active -> unhook cleanly, no fallback timer touched
        assert_eq!(
            resolve_mouse_hook_transition(false, true, false, None),
            MouseHookAction::Idle {
                unhook: true,
                stop_fallback_timer: false,
            }
        );
    }

    #[test]
    fn computes_visibility_and_win32_flags() {
        assert_eq!(show_window_command(true, 100, 100), SW_SHOWNA_CMD);
        assert_eq!(show_window_command(true, 0, 100), SW_HIDE_CMD);
        assert_eq!(show_window_command(true, 100, 0), SW_HIDE_CMD);
        assert_eq!(show_window_command(false, 100, 100), SW_HIDE_CMD);

        assert!(is_valid_surface_rect(true, 1, 1));
        assert!(!is_valid_surface_rect(true, 0, 1));
        assert!(!is_valid_surface_rect(false, 100, 100));

        assert_eq!(REDRAW_FLAGS, 0x181);
        assert_eq!(SWP_NOACTIVATE_FLAG, 0x0010);
        assert_eq!(HOST_WINDOW_STYLE, 0x4600_0000);
    }
}
