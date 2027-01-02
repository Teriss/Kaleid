use kaleid_core::value::ScriptValue;
use kaleid_core::wire::{read_frame, write_frame};
use std::process::{Command, Stdio};

#[test]
fn script_host_binary_ipc_handles_async_binary_roundtrip_and_clean_exit() {
    let bin = env!("CARGO_BIN_EXE_kaleid-script-host");
    let mut child = Command::new(bin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("Failed to spawn kaleid-script-host");

    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();

    // 1. Initialize in novel mode
    write_frame(
        &mut stdin,
        &ScriptValue::Object(vec![
            ("id".into(), ScriptValue::Int(1)),
            ("op".into(), ScriptValue::String("init".into())),
            ("mode".into(), ScriptValue::String("novel".into())),
            (
                "state".into(),
                ScriptValue::Object(vec![
                    ("data".into(), ScriptValue::Object(vec![])),
                    ("settings".into(), ScriptValue::Object(vec![])),
                    ("credentials".into(), ScriptValue::Object(vec![])),
                ]),
            ),
        ]),
    )
    .unwrap();
    let init_reply = read_frame(&mut stdout).unwrap().unwrap();
    assert_eq!(init_reply.get_str("type"), Some("reply"));
    assert_eq!(init_reply.get_bool("ok"), Some(true));

    // 2. Define a NovelSourceEntry
    write_frame(
        &mut stdin,
        &ScriptValue::Object(vec![
            ("id".into(), ScriptValue::Int(2)),
            ("op".into(), ScriptValue::String("eval".into())),
            (
                "code".into(),
                ScriptValue::String(
                    r#"
                    class NovelSourceEntry extends NovelSource {
                        constructor() { super({ apiVersion: 1, id: "ipc-test" }); }
                        async echoBinary(input) {
                            const res = await host.request("https://example.org/bin", { body: input, responseType: "bytes" });
                            return res.body;
                        }
                    }
                    globalThis.__source = new NovelSourceEntry();
                    true
                    "#
                    .into(),
                ),
            ),
        ]),
    )
    .unwrap();
    let eval_reply = read_frame(&mut stdout).unwrap().unwrap();
    assert_eq!(eval_reply.get_bool("ok"), Some(true));

    // 3. Call async method with raw binary input and expect host_call + binary reply
    write_frame(
        &mut stdin,
        &ScriptValue::Object(vec![
            ("id".into(), ScriptValue::Int(3)),
            ("op".into(), ScriptValue::String("call".into())),
            ("path".into(), ScriptValue::String("echoBinary".into())),
            (
                "args".into(),
                ScriptValue::Array(vec![ScriptValue::Bytes(vec![9, 8, 7, 6])]),
            ),
        ]),
    )
    .unwrap();

    let host_call = read_frame(&mut stdout).unwrap().unwrap();
    assert_eq!(host_call.get_str("type"), Some("host_call"));
    let call_id = host_call.get_i64("callId").unwrap();
    let msg = host_call.get("message").unwrap();
    assert_eq!(
        msg.get("options").and_then(|o| o.get_bytes("body")),
        Some([9u8, 8, 7, 6].as_slice())
    );

    // Send host_reply with raw binary response
    write_frame(
        &mut stdin,
        &ScriptValue::Object(vec![
            ("op".into(), ScriptValue::String("host_reply".into())),
            ("callId".into(), ScriptValue::Int(call_id)),
            ("ok".into(), ScriptValue::Bool(true)),
            (
                "value".into(),
                ScriptValue::Object(vec![
                    ("status".into(), ScriptValue::Int(200)),
                    ("body".into(), ScriptValue::Bytes(vec![1, 2, 3, 250, 255])),
                ]),
            ),
        ]),
    )
    .unwrap();

    let call_reply = read_frame(&mut stdout).unwrap().unwrap();
    assert_eq!(call_reply.get_str("type"), Some("reply"));
    assert_eq!(call_reply.get_i64("id"), Some(3));
    assert_eq!(call_reply.get_bool("ok"), Some(true));
    assert_eq!(
        call_reply.get_bytes("result"),
        Some([1u8, 2, 3, 250, 255].as_slice())
    );

    // 4. Clean dispose and process exit
    write_frame(
        &mut stdin,
        &ScriptValue::Object(vec![
            ("id".into(), ScriptValue::Int(4)),
            ("op".into(), ScriptValue::String("dispose".into())),
        ]),
    )
    .unwrap();
    let dispose_reply = read_frame(&mut stdout).unwrap().unwrap();
    assert_eq!(dispose_reply.get_bool("ok"), Some(true));

    drop(stdin);
    let status = child.wait().unwrap();
    assert!(status.success(), "Expected clean exit, got {status}");
}
