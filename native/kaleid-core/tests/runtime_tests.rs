use image::{ImageFormat, Rgba, RgbaImage};
use kaleid_core::convert::{gunzip_bytes, sha256_hex};
use kaleid_core::html::query_novel_html;
use kaleid_core::image_ops::validate_image;
use kaleid_core::runtime::{
    run_isolated_compute, run_modify_image, OutboundAction, RuntimeConfig, RuntimeState,
    ScriptSession,
};
use kaleid_core::value::ScriptValue;
use kaleid_core::wire::{read_frame, write_frame};
use std::io::Cursor;
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn load_venera_init_js() -> String {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let init_path = manifest_dir
        .join("..")
        .join("..")
        .join("vendor")
        .join("venera")
        .join("init.js");
    std::fs::read_to_string(&init_path)
        .unwrap_or_else(|e| panic!("Failed to read {}: {e}", init_path.display()))
}

#[test]
fn enforces_strict_memory_limit() {
    let mut cfg = RuntimeConfig::raw();
    cfg.memory_limit_bytes = 2 * 1024 * 1024; // 2 MiB hard cap
    cfg.step_timeout_ms = 5_000;
    let mut session = ScriptSession::new(cfg, RuntimeState::default()).unwrap();

    let err = session
        .eval_sync(
            r#"
            const chunks = [];
            for (let i = 0; i < 1000; i++) {
                chunks.push(new Uint8Array(64 * 1024));
            }
            chunks.length
            "#,
        )
        .expect_err("Expected memory limit failure");

    let msg = err.to_string().to_lowercase();
    assert!(
        msg.contains("memory") || matches!(err, kaleid_core::CoreError::MemoryLimit),
        "Unexpected error: {err}"
    );
}

#[test]
fn interrupts_infinite_loop_within_timeout() {
    let mut cfg = RuntimeConfig::raw();
    cfg.step_timeout_ms = 80;
    let mut session = ScriptSession::new(cfg, RuntimeState::default()).unwrap();

    let start = Instant::now();
    let err = session
        .eval_sync("while (true) {}")
        .expect_err("Expected infinite loop interruption");
    let elapsed = start.elapsed();

    assert!(
        matches!(err, kaleid_core::CoreError::Interrupted),
        "Expected CoreError::Interrupted, got: {err:?}"
    );
    assert!(
        elapsed < Duration::from_secs(2),
        "Interrupt took too long: {elapsed:?}"
    );
}

#[test]
fn binary_buffer_roundtrip_without_base64() {
    let mut session = ScriptSession::new(RuntimeConfig::raw(), RuntimeState::default()).unwrap();

    // Verify JS -> Rust direct ArrayBuffer & TypedArray extraction
    let ab_val = session
        .eval_sync("(() => { const a = new Uint8Array([0, 1, 2, 127, 128, 254, 255]); return a.buffer; })()")
        .unwrap();
    assert_eq!(ab_val, ScriptValue::Bytes(vec![0, 1, 2, 127, 128, 254, 255]));

    // Sub-slice TypedArray honors byteOffset and byteLength
    let slice_val = session
        .eval_sync("(() => { const a = new Uint8Array([10, 20, 30, 40, 50]); return a.subarray(1, 4); })()")
        .unwrap();
    assert_eq!(slice_val, ScriptValue::Bytes(vec![20, 30, 40]));

    // Framed binary wire round-trip must carry raw bytes without Base64 expansion
    let payload_bytes: Vec<u8> = (0u8..=255u8).cycle().take(4096).collect();
    let frame_val = ScriptValue::Object(vec![
        ("kind".into(), ScriptValue::String("binary".into())),
        ("data".into(), ScriptValue::Bytes(payload_bytes.clone())),
        ("empty".into(), ScriptValue::Undefined),
    ]);
    let mut wire_buf = Vec::new();
    write_frame(&mut wire_buf, &frame_val).unwrap();
    // Raw binary frame overhead is tiny (header + small JSON metadata), never 33% Base64 bloat.
    assert!(wire_buf.len() < payload_bytes.len() + 128);
    // Raw sequence appears verbatim in the wire buffer.
    assert!(wire_buf
        .windows(16)
        .any(|w| w == &payload_bytes[..16]));

    let decoded = read_frame(&mut Cursor::new(wire_buf)).unwrap().unwrap();
    assert_eq!(decoded, frame_val);
}

#[test]
fn parses_html_css_selectors_for_venera_and_novels() {
    let init_js = load_venera_init_js();
    let mut session = ScriptSession::new(RuntimeConfig::comic(), RuntimeState::default()).unwrap();
    session.eval_sync(&init_js).unwrap();

    let result = session
        .eval_sync(
            r##"
            const doc = new HtmlDocument(`
                <div id="main" class="box primary">
                    <!-- note -->
                    <ul class="list">
                        <li data-id="1" class="item active"><span>Alpha</span></li>
                        <li data-id="2" class="item">Beta</li>
                    </ul>
                    <p class="tail">End</p>
                </div>
            `);
            const main = doc.getElementById("main");
            const items = main.querySelectorAll("li.item");
            const first = items[0];
            const second = first.nextElementSibling;
            const prev = second.previousElementSibling;
            const list = first.parent;
            const nodes = main.nodes.map(n => ({ type: n.type, isEl: n.toElement() !== null }));
            const selfCheck = main.querySelector("#main");
            const summary = {
                mainId: main.id,
                mainTag: main.localName,
                mainClasses: main.classNames,
                itemCount: items.length,
                firstText: first.text,
                firstDataId: first.attributes["data-id"],
                firstInner: first.innerHTML,
                secondText: second.text,
                prevText: prev.text,
                listTag: list.localName,
                listChildrenCount: list.children.length,
                hasCommentNode: nodes.some(n => n.type === "comment" && !n.isEl),
                hasElementNode: nodes.some(n => n.type === "element" && n.isEl),
                selfExcludedFromDomQuery: selfCheck === null,
            };
            doc.dispose();
            summary;
            "##,
        )
        .unwrap();

    assert_eq!(result.get_str("mainId"), Some("main"));
    assert_eq!(result.get_str("mainTag"), Some("div"));
    assert_eq!(result.get_i64("itemCount"), Some(2));
    assert_eq!(result.get_str("firstText"), Some("Alpha"));
    assert_eq!(result.get_str("firstDataId"), Some("1"));
    assert_eq!(result.get_str("firstInner"), Some("<span>Alpha</span>"));
    assert_eq!(result.get_str("secondText"), Some("Beta"));
    assert_eq!(result.get_str("prevText"), Some("Alpha"));
    assert_eq!(result.get_str("listTag"), Some("ul"));
    assert_eq!(result.get_i64("listChildrenCount"), Some(2));
    assert_eq!(result.get_bool("hasCommentNode"), Some(true));
    assert_eq!(result.get_bool("hasElementNode"), Some(true));
    assert_eq!(result.get_bool("selfExcludedFromDomQuery"), Some(true));

    // Also test NovelSource API v1 query_novel_html with remove selectors
    let novel_html = r#"
        <article class="chapter">
            <h1>Chapter 1</h1>
            <div class="ad">BUY NOW</div>
            <p class="body">Hello <span class="noise">spam</span>World</p>
        </article>
    "#;
    let queried = query_novel_html(
        novel_html,
        &["h1".into(), "p.body".into()],
        &[".ad".into(), ".noise".into()],
    )
    .unwrap();
    assert_eq!(queried.len(), 2);
    assert_eq!(queried[0].1[0].text, "Chapter 1");
    assert_eq!(queried[1].1[0].text, "Hello World");
    assert!(!queried[1].1[0].html.contains("spam"));
}

#[test]
fn descrambles_and_validates_comic_image() {
    let init_js = load_venera_init_js();

    // Create a 4x2 RGBA PNG with distinct top (red) and bottom (blue) rows
    let mut img = RgbaImage::new(4, 2);
    for x in 0..4 {
        img.put_pixel(x, 0, Rgba([255, 0, 0, 255]));
        img.put_pixel(x, 1, Rgba([0, 0, 255, 255]));
    }
    let mut png_bytes = Cursor::new(Vec::new());
    img.write_to(&mut png_bytes, ImageFormat::Png).unwrap();
    let input_png = png_bytes.into_inner();

    let info = validate_image(&input_png).unwrap();
    assert_eq!(info.format, "png");
    assert_eq!(info.width, 4);
    assert_eq!(info.height, 2);

    // Swap top and bottom rows, then rotate 90 degrees clockwise (4x2 -> 2x4)
    let modify_script = r#"
        function modifyImage(img) {
            const out = Image.empty(img.width, img.height);
            out.fillImageRangeAt(0, 0, img, 0, 1, 4, 1);
            out.fillImageRangeAt(0, 1, img, 0, 0, 4, 1);
            return out.copyAndRotate90();
        }
    "#;
    let out_png = run_modify_image(&init_js, modify_script, &input_png).unwrap();
    let out_info = validate_image(&out_png).unwrap();
    assert_eq!(out_info.format, "png");
    assert_eq!(out_info.width, 2);
    assert_eq!(out_info.height, 4);

    let decoded = image::load_from_memory(&out_png).unwrap().to_rgba8();
    // Row 0 of `out` was blue (0,0,255); after 90° CW rotation (x, y) -> (h - 1 - y, x):
    // y=0 (blue) lands at dst_x = 1; y=1 (red) lands at dst_x = 0.
    assert_eq!(*decoded.get_pixel(0, 0), Rgba([255, 0, 0, 255]));
    assert_eq!(*decoded.get_pixel(1, 0), Rgba([0, 0, 255, 255]));
}

#[test]
fn supports_venera_comic_source_host_contract_and_clean_teardown() {
    let init_js = load_venera_init_js();
    let mut state = RuntimeState::default();
    state.settings.push((
        "apiBase".into(),
        ScriptValue::String("https://comics.example".into()),
    ));
    state.logged = true;
    state.cookies.push(ScriptValue::Object(vec![
        ("name".into(), ScriptValue::String("sid".into())),
        ("value".into(), ScriptValue::String("abc".into())),
        ("domain".into(), ScriptValue::String(".comics.example".into())),
        ("path".into(), ScriptValue::String("/".into())),
        ("secure".into(), ScriptValue::Bool(true)),
    ]));

    // Run multiple create/use/dispose cycles to ensure zero JS_FreeRuntime teardown issues.
    for _ in 0..5 {
        let mut session = ScriptSession::new(RuntimeConfig::comic(), state.clone()).unwrap();
        session.eval_sync(&init_js).unwrap();
        session
            .eval_sync(
                r#"
                class TestComic extends ComicSource {
                    name = "Test Comic";
                    key = "test_comic";
                    version = "1.0.0";
                    settings = {
                        apiBase: { type: "input", default: "https://fallback.example" },
                        mirror: { type: "input", default: "default-mirror" },
                    };
                    comic = {
                        loadInfo: async (id) => {
                            this.saveData("lastId", id);
                            const res = await Network.fetchBytes("GET", this.loadSetting("apiBase") + "/bin", {});
                            const hash = Convert.hexEncode(Convert.sha256(res.body));
                            const gbk = Convert.decodeGbk(Convert.encodeGbk("漫画测试"));
                            const key16 = Convert.encodeUtf8("0123456789abcdef");
                            const iv16 = Convert.encodeUtf8("abcdef0123456789");
                            const plain16 = Convert.encodeUtf8("hello world 1234");
                            const enc = Convert.encryptAesCbc(plain16, key16, iv16);
                            const dec = Convert.decodeUtf8(Convert.decryptAesCbc(enc, key16, iv16));
                            const cookies = Network.getCookies("https://sub.comics.example/path");
                            return {
                                id,
                                saved: this.loadData("lastId"),
                                mirror: this.loadSetting("mirror"),
                                logged: this.isLogged,
                                hash,
                                gbk,
                                aesRoundTrip: dec,
                                cookieCount: cookies.length,
                                rawBody: res.body,
                                onResponse: (buf) => buf,
                            };
                        }
                    };
                }
                globalThis.__source = new TestComic();
                ComicSource.sources[__source.key] = __source;
                "#,
            )
            .unwrap();
        let instance_id = session
            .eval_sync("__sourceRuntime.identity(__source)")
            .unwrap()
            .as_str()
            .unwrap()
            .to_string();
        session.set_source_identity("test_comic".into(), Some(instance_id));

        let deadline = Instant::now() + Duration::from_secs(10);
        let immediate = session
            .start_call_method(
                1,
                "comic.loadInfo",
                &[ScriptValue::String("book-99".into())],
                deadline,
            )
            .unwrap();
        assert!(immediate.is_none());
        let _ = session.pump().unwrap();

        let actions = session.drain_outbound();
        let mut saw_persist = false;
        let mut http_call_id = None;
        for act in actions {
            match act {
                OutboundAction::Persist { .. } => saw_persist = true,
                OutboundAction::HostCall {
                    call_id, message, ..
                } => {
                    assert_eq!(message.get_str("method"), Some("http"));
                    assert_eq!(
                        message.get_str("url"),
                        Some("https://comics.example/bin")
                    );
                    http_call_id = Some(call_id);
                }
                _ => {}
            }
        }
        assert!(saw_persist);
        let call_id = http_call_id.expect("Expected HTTP host call");

        let reply = ScriptValue::Object(vec![
            ("status".into(), ScriptValue::Int(200)),
            ("headers".into(), ScriptValue::Object(vec![])),
            ("body".into(), ScriptValue::Bytes(b"binary-comic-data".to_vec())),
        ]);
        let completed = session.resolve_host_call(call_id, reply).unwrap();
        assert_eq!(completed.len(), 1);
        let info = completed[0].result.as_ref().unwrap();
        assert_eq!(info.get_str("saved"), Some("book-99"));
        assert_eq!(info.get_str("mirror"), Some("default-mirror"));
        assert_eq!(info.get_bool("logged"), Some(true));
        assert_eq!(info.get_str("hash"), Some(sha256_hex("binary-comic-data").as_str()));
        assert_eq!(info.get_str("gbk"), Some("漫画测试"));
        assert_eq!(info.get_str("aesRoundTrip"), Some("hello world 1234"));
        assert_eq!(info.get_i64("cookieCount"), Some(1));
        assert_eq!(info.get_bytes("rawBody"), Some(b"binary-comic-data".as_slice()));
        assert!(info.get("onResponse").and_then(|v| v.get_i64("$fn")).is_some());

        // Test isolated compute helper
        let computed = run_isolated_compute(
            &init_js,
            "(a, b) => a + b",
            &[ScriptValue::Int(19), ScriptValue::Int(23)],
            0,
        )
        .unwrap();
        assert_eq!(computed, ScriptValue::Int(42));

        session.dispose();
    }
}

#[test]
fn supports_novel_source_v1_host_contract() {
    let mut state = RuntimeState::default();
    state
        .settings
        .push(("node".into(), ScriptValue::String("https://novel.example".into())));

    let mut session = ScriptSession::new(RuntimeConfig::novel(), state).unwrap();
    session
        .eval_sync(
            r#"
            class NovelSourceEntry extends NovelSource {
                constructor() {
                    super({
                        apiVersion: 1,
                        id: "rust-novel-fixture",
                        name: "Rust Fixture",
                        version: "1.0.0",
                        url: "https://novel.example/",
                        capabilities: { search: true, latest: false, popular: false, login: ["password"], exportEpub: false },
                        settings: { node: { title: "Node", type: "input", default: "https://fallback.example" } },
                    });
                }
                async search(keyword, page) {
                    const params = new URLSearchParams({ q: keyword, page: String(page) });
                    return {
                        query: this.setting("node") + "?" + params.toString(),
                        novels: [{ sourceId: this.meta.id, novelId: keyword, title: "作品" }],
                        page,
                        hasMore: false,
                    };
                }
                async login() {
                    await this.saveCredentials({ token: "secret" });
                }
                async fetchBytes() {
                    const res = await host.request("https://novel.example/file", { responseType: "bytes" });
                    return res.body;
                }
            }
            globalThis.__source = new NovelSourceEntry();
            "#,
        )
        .unwrap();

    let deadline = Instant::now() + Duration::from_secs(10);
    session
        .start_call_method(
            1,
            "search",
            &[ScriptValue::String("测试".into()), ScriptValue::Int(2)],
            deadline,
        )
        .unwrap();
    let done = session.pump().unwrap();
    assert_eq!(done.len(), 1);
    let search_res = done[0].result.as_ref().unwrap();
    assert_eq!(
        search_res.get_str("query"),
        Some("https://novel.example?q=%E6%B5%8B%E8%AF%95&page=2")
    );

    // Binary response round-trip via host.request
    session
        .start_call_method(2, "fetchBytes", &[], deadline)
        .unwrap();
    let _ = session.pump().unwrap();
    let actions = session.drain_outbound();
    assert_eq!(actions.len(), 1);
    let call_id = match &actions[0] {
        OutboundAction::HostCall {
            call_id, message, ..
        } => {
            assert_eq!(message.get_str("op"), Some("request"));
            *call_id
        }
        other => panic!("Unexpected outbound action: {other:?}"),
    };
    let done = session
        .resolve_host_call(
            call_id,
            ScriptValue::Object(vec![
                ("status".into(), ScriptValue::Int(200)),
                ("body".into(), ScriptValue::Bytes(vec![0, 1, 2, 255])),
            ]),
        )
        .unwrap();
    assert_eq!(done.len(), 1);
    assert_eq!(
        done[0].result.as_ref().unwrap(),
        &ScriptValue::Bytes(vec![0, 1, 2, 255])
    );

    // Login returns undefined cleanly
    session.start_call_method(3, "login", &[], deadline).unwrap();
    let _ = session.pump().unwrap();
    let actions = session.drain_outbound();
    let cred_call_id = match &actions[0] {
        OutboundAction::HostCall {
            call_id, message, ..
        } => {
            assert_eq!(message.get_str("op"), Some("credentials"));
            *call_id
        }
        other => panic!("Unexpected action: {other:?}"),
    };
    let done = session
        .resolve_host_call(cred_call_id, ScriptValue::Bool(true))
        .unwrap();
    assert_eq!(done.len(), 1);
    assert_eq!(done[0].result.as_ref().unwrap(), &ScriptValue::Undefined);

    // Also test gunzip helper
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    use std::io::Write;
    encoder.write_all(b"kaleid-core-gzip").unwrap();
    let gz = encoder.finish().unwrap();
    assert_eq!(gunzip_bytes(&gz).unwrap(), b"kaleid-core-gzip");
}
