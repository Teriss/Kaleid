use serde::Serialize;
use serde_json::Value;

pub const HOST_WINDOW_CAPTION: &str = "Kaleid Video Surface";
pub const HOST_WINDOW_STYLE: u32 = 0x4000_0000 | 0x0200_0000 | 0x0400_0000; // WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS
pub const SW_HIDE_CMD: i32 = 0;
pub const SW_SHOWNA_CMD: i32 = 8;
pub const SWP_NOACTIVATE_FLAG: u32 = 0x0010;
pub const REDRAW_FLAGS: u32 = 0x0001 | 0x0080 | 0x0100; // RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW
pub const LIVENESS_INTERVAL_MS: u32 = 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LaunchArgs {
    pub parent_hwnd: isize,
    pub parent_pid: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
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
    Exit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum HostEvent {
    Ready {
        hwnd: i64,
    },
    Moved {
        moved: Option<String>,
        ok: bool,
    },
    Resized {
        resized: String,
        ok: bool,
    },
}

pub fn parse_hwnd_str(raw: &str) -> Option<isize> {
    if let Ok(signed) = raw.parse::<i64>() {
        return Some(signed as isize);
    }
    raw.parse::<u64>().ok().map(|unsigned| unsigned as isize)
}

pub fn parse_cli_args<I, S>(args: I) -> Option<LaunchArgs>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut iter = args.into_iter();
    let parent_raw = iter.next()?;
    let pid_raw = iter.next()?;
    if iter.next().is_some() {
        return None;
    }
    let parent_hwnd = parse_hwnd_str(parent_raw.as_ref())?;
    let parent_pid = pid_raw.as_ref().parse::<i32>().ok()?;
    if parent_pid < 0 {
        return None;
    }
    Some(LaunchArgs {
        parent_hwnd,
        parent_pid: parent_pid as u32,
    })
}

fn parse_i32_field(root: &serde_json::Map<String, Value>, key: &str) -> Option<i32> {
    let value = root.get(key)?.as_i64()?;
    i32::try_from(value).ok()
}

pub fn parse_command(line: &str) -> Result<HostCommand, String> {
    let value: Value = serde_json::from_str(line).map_err(|err| format!("invalid json: {err}"))?;
    let root = value
        .as_object()
        .ok_or_else(|| "command must be a JSON object".to_string())?;

    if let Some(new_parent) = root.get("parent") {
        let parent_hwnd = match new_parent {
            Value::String(text) => parse_hwnd_str(text)
                .ok_or_else(|| format!("invalid parent handle string: {text}"))?,
            Value::Number(num) => {
                if let Some(signed) = num.as_i64() {
                    signed as isize
                } else if let Some(unsigned) = num.as_u64() {
                    unsigned as isize
                } else {
                    return Err("invalid numeric parent handle".to_string());
                }
            }
            _ => return Err("parent must be a string or integer".to_string()),
        };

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
            Some(LaunchArgs {
                parent_hwnd: 12_345_678,
                parent_pid: 4242,
            })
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
    }

    #[test]
    fn formats_events_matching_protocol() {
        assert_eq!(
            format_event(&HostEvent::Ready { hwnd: 987_654 }),
            r#"{"hwnd":987654}"#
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
