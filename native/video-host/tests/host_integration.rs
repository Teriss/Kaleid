#[cfg(windows)]
mod windows_e2e {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Child, ChildStdin, Command, Stdio};
    use std::ptr;
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, Instant};

    use serde_json::Value;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, GetParent,
        IsWindow, IsWindowVisible, PostMessageW, PostQuitMessage, RegisterClassW, TranslateMessage,
        MSG, WM_APP, WNDCLASSW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP, WS_VISIBLE,
    };

    const WM_APP_SHUTDOWN: u32 = WM_APP + 7;
    const WM_APP_DESTROY_TARGET: u32 = WM_APP + 8;

    unsafe extern "system" fn test_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_APP_SHUTDOWN => {
                PostQuitMessage(0);
                return 0;
            }
            WM_APP_DESTROY_TARGET => {
                let target = lparam as HWND;
                if !target.is_null() && IsWindow(target) != 0 {
                    DestroyWindow(target);
                }
                return 0;
            }
            _ => {}
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    fn wide_null(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    struct ParentWindowThread {
        parent_a: isize,
        parent_b: isize,
        join: Option<thread::JoinHandle<()>>,
    }

    impl ParentWindowThread {
        fn start() -> Self {
            let (tx, rx) = mpsc::channel::<(isize, isize)>();
            let join = thread::spawn(move || unsafe {
                SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
                let hinstance = GetModuleHandleW(ptr::null());
                let class_w = wide_null("KaleidTestParentClass");
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(test_wnd_proc),
                    hInstance: hinstance,
                    lpszClassName: class_w.as_ptr(),
                    ..std::mem::zeroed()
                };
                RegisterClassW(&wc);

                // Off-screen visible tool windows let IsWindowVisible(child) accurately
                // reflect the child's own visibility without flashing or stealing focus.
                let ex_style = WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
                let style = WS_POPUP | WS_VISIBLE;

                let hwnd_a = CreateWindowExW(
                    ex_style,
                    class_w.as_ptr(),
                    class_w.as_ptr(),
                    style,
                    -32000,
                    -32000,
                    400,
                    300,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    hinstance,
                    ptr::null(),
                );
                let hwnd_b = CreateWindowExW(
                    ex_style,
                    class_w.as_ptr(),
                    class_w.as_ptr(),
                    style,
                    -32000,
                    -32000,
                    400,
                    300,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    hinstance,
                    ptr::null(),
                );
                assert!(!hwnd_a.is_null() && !hwnd_b.is_null());
                tx.send((hwnd_a as isize, hwnd_b as isize)).unwrap();

                let mut msg: MSG = std::mem::zeroed();
                while GetMessageW(&mut msg, ptr::null_mut(), 0, 0) > 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }

                if IsWindow(hwnd_a) != 0 {
                    DestroyWindow(hwnd_a);
                }
                if IsWindow(hwnd_b) != 0 {
                    DestroyWindow(hwnd_b);
                }
            });

            let (parent_a, parent_b) = rx
                .recv_timeout(Duration::from_secs(5))
                .expect("create test parent windows");
            Self {
                parent_a,
                parent_b,
                join: Some(join),
            }
        }

        fn destroy_parent_b(&self) {
            unsafe {
                PostMessageW(
                    self.parent_a as HWND,
                    WM_APP_DESTROY_TARGET,
                    0,
                    self.parent_b,
                );
            }
        }
    }

    impl Drop for ParentWindowThread {
        fn drop(&mut self) {
            unsafe {
                PostMessageW(self.parent_a as HWND, WM_APP_SHUTDOWN, 0, 0);
            }
            if let Some(join) = self.join.take() {
                let _ = join.join();
            }
        }
    }

    struct RunningHost {
        child: Child,
        stdin: Option<ChildStdin>,
        line_rx: mpsc::Receiver<String>,
    }

    impl RunningHost {
        fn spawn(parent_hwnd: isize) -> Self {
            let exe = env!("CARGO_BIN_EXE_VideoHost");
            let pid = std::process::id();

            let mut child = Command::new(exe)
                .arg((parent_hwnd as i64).to_string())
                .arg(pid.to_string())
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("spawn VideoHost.exe");

            let stdin = child.stdin.take().expect("stdin pipe");
            let stdout = child.stdout.take().expect("stdout pipe");
            let (line_tx, line_rx) = mpsc::channel::<String>();
            thread::spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut line = String::new();
                while let Ok(n) = reader.read_line(&mut line) {
                    if n == 0 {
                        break;
                    }
                    if line_tx.send(line.trim().to_string()).is_err() {
                        break;
                    }
                    line.clear();
                }
            });

            Self {
                child,
                stdin: Some(stdin),
                line_rx,
            }
        }

        fn send_line(&mut self, line: &str) {
            let stdin = self.stdin.as_mut().expect("stdin open");
            writeln!(stdin, "{line}").unwrap();
            stdin.flush().unwrap();
        }

        fn read_json(&self) -> Value {
            let line = self
                .line_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("timed out waiting for VideoHost stdout");
            serde_json::from_str(&line).expect("valid JSON event")
        }

        fn wait_exit(&mut self, timeout: Duration) -> std::process::ExitStatus {
            let deadline = Instant::now() + timeout;
            loop {
                if let Some(status) = self.child.try_wait().expect("try_wait") {
                    return status;
                }
                assert!(
                    Instant::now() < deadline,
                    "VideoHost.exe did not exit within {timeout:?}"
                );
                thread::sleep(Duration::from_millis(20));
            }
        }
    }

    impl Drop for RunningHost {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    #[test]
    fn video_host_handles_ready_visibility_reparent_and_clean_exit() {
        let parents = ParentWindowThread::start();
        let mut host = RunningHost::spawn(parents.parent_a);

        // 1. Ready event with valid child HWND (initially hidden)
        let ready = host.read_json();
        let child_hwnd_val = ready["hwnd"].as_i64().expect("ready hwnd i64");
        assert_ne!(child_hwnd_val, 0);
        let child_hwnd = child_hwnd_val as isize as HWND;
        unsafe {
            assert_ne!(IsWindow(child_hwnd), 0);
            assert_eq!(GetParent(child_hwnd), parents.parent_a as HWND);
            assert_eq!(IsWindowVisible(child_hwnd), 0);
        }

        // 2. Resize visible with rectId -> ok: true and IsWindowVisible becomes true
        host.send_line(
            r#"{"x":10,"y":20,"width":320,"height":180,"visible":true,"rectId":"rect-1"}"#,
        );
        let resized1 = host.read_json();
        assert_eq!(resized1["resized"], "rect-1");
        assert_eq!(resized1["ok"], true);
        unsafe {
            assert_ne!(IsWindowVisible(child_hwnd), 0);
        }

        // 3. Resize hidden with non-zero dimensions -> ok: true and IsWindowVisible becomes false
        host.send_line(
            r#"{"x":10,"y":20,"width":320,"height":180,"visible":false,"rectId":"rect-hide"}"#,
        );
        let resized_hide = host.read_json();
        assert_eq!(resized_hide["resized"], "rect-hide");
        assert_eq!(resized_hide["ok"], true);
        unsafe {
            assert_eq!(IsWindowVisible(child_hwnd), 0);
        }

        // 4. Re-show, then resize zero dimensions -> ok: false and IsWindowVisible becomes false
        host.send_line(
            r#"{"x":10,"y":20,"width":320,"height":180,"visible":true,"rectId":"rect-show"}"#,
        );
        assert_eq!(host.read_json()["ok"], true);
        unsafe {
            assert_ne!(IsWindowVisible(child_hwnd), 0);
        }

        host.send_line(r#"{"x":0,"y":0,"width":0,"height":0,"visible":true,"rectId":"rect-zero"}"#);
        let resized_zero = host.read_json();
        assert_eq!(resized_zero["resized"], "rect-zero");
        assert_eq!(resized_zero["ok"], false);
        unsafe {
            assert_eq!(IsWindowVisible(child_hwnd), 0);
        }

        // 5. Reparent to parent_b -> ok: true and GetParent matches
        host.send_line(&format!(
            r#"{{"parent":"{}","moveId":"move-1"}}"#,
            parents.parent_b as i64
        ));
        let moved1 = host.read_json();
        assert_eq!(moved1["moved"], "move-1");
        assert_eq!(moved1["ok"], true);
        unsafe {
            assert_eq!(GetParent(child_hwnd), parents.parent_b as HWND);
        }

        // 6. Reparent to invalid HWND -> ok: false without crashing
        host.send_line(r#"{"parent":"999999999","moveId":"move-bad"}"#);
        let moved_bad = host.read_json();
        assert_eq!(moved_bad["moved"], "move-bad");
        assert_eq!(moved_bad["ok"], false);

        // 7. Close stdin -> host exits cleanly
        host.stdin.take();
        let status = host.wait_exit(Duration::from_secs(5));
        assert!(status.success(), "VideoHost exited with {status:?}");
    }

    #[test]
    fn video_host_exits_when_reparented_parent_is_destroyed() {
        let parents = ParentWindowThread::start();
        let mut host = RunningHost::spawn(parents.parent_a);

        let ready = host.read_json();
        let child_hwnd = ready["hwnd"].as_i64().expect("ready hwnd i64") as isize as HWND;
        unsafe {
            assert_eq!(GetParent(child_hwnd), parents.parent_a as HWND);
        }

        // Reparent to parent_b while parent_a remains alive
        host.send_line(&format!(
            r#"{{"parent":"{}","moveId":"move-to-b"}}"#,
            parents.parent_b as i64
        ));
        let moved = host.read_json();
        assert_eq!(moved["moved"], "move-to-b");
        assert_eq!(moved["ok"], true);
        unsafe {
            assert_eq!(GetParent(child_hwnd), parents.parent_b as HWND);
        }

        // Keep stdin open and parent_a alive, destroy only parent_b
        parents.destroy_parent_b();

        // VideoHost must exit cleanly instead of remaining alive as a zombie
        let status = host.wait_exit(Duration::from_secs(5));
        assert!(status.success(), "VideoHost exited with {status:?}");
    }

    #[test]
    fn video_host_helper_mode_handles_hit_tests_and_bounds_sync() {
        let parents = ParentWindowThread::start();
        let exe = env!("CARGO_BIN_EXE_VideoHost");
        let pid = std::process::id();

        let mut child = Command::new(exe)
            .arg("--helper")
            .arg(pid.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn VideoHost.exe --helper");

        let mut stdin = child.stdin.take().expect("stdin");
        let stdout = child.stdout.take().expect("stdout");
        let (line_tx, line_rx) = mpsc::channel::<String>();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            while let Ok(n) = reader.read_line(&mut line) {
                if n == 0 {
                    break;
                }
                if line_tx.send(line.trim().to_string()).is_err() {
                    break;
                }
                line.clear();
            }
        });

        let read_json = || -> Value {
            let line = line_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("timed out waiting for helper stdout");
            serde_json::from_str(&line).expect("valid JSON event")
        };

        // 1. Helper ready event
        let ready = read_json();
        assert_eq!(ready["ready"], true);
        assert_eq!(ready["mode"], "helper");

        // 2. Native PerMonitorV2 SetWindowBounds on parent_a (offscreen tool window)
        writeln!(
            stdin,
            r#"{{"op":"setWindowBounds","hwnd":"{}","x":-31900,"y":-31900,"width":520,"height":310,"physical":true,"reqId":"bounds-1"}}"#,
            parents.parent_a as i64
        )
        .unwrap();
        stdin.flush().unwrap();
        let bounds_reply = read_json();
        assert_eq!(bounds_reply["boundsSet"], "bounds-1");
        assert_eq!(bounds_reply["ok"], true);
        assert_eq!(bounds_reply["width"], 520);
        assert_eq!(bounds_reply["height"], 310);

        // 3. Watch overlay and verify immediate hit-test state emission
        writeln!(
            stdin,
            r#"{{"op":"watchOverlay","id":"ov-test","overlayHwnd":"{}","parentHwnd":"{}","visible":true,"suspended":false,"edgeSize":24,"regions":[{{"x":0,"y":0,"width":520,"height":40}}]}}"#,
            parents.parent_a as i64, parents.parent_b as i64
        )
        .unwrap();
        stdin.flush().unwrap();
        let ov_event = read_json();
        assert_eq!(ov_event["hitTest"], "ov-test");
        assert!(ov_event["ignore"].is_boolean());
        assert!(ov_event["edgeActive"].is_boolean());

        // 4. Watch mini window and verify immediate hit-test state emission
        writeln!(
            stdin,
            r#"{{"op":"watchMiniWindow","id":"mini-test","hwnd":"{}","interacting":false}}"#,
            parents.parent_b as i64
        )
        .unwrap();
        stdin.flush().unwrap();
        let mini_event = read_json();
        assert_eq!(mini_event["hitTest"], "mini-test");
        assert!(mini_event["inside"].is_boolean());
        assert!(mini_event["ignore"].is_boolean());

        // 5. Unwatch and clean exit
        writeln!(stdin, r#"{{"op":"unwatch","id":"ov-test"}}"#).unwrap();
        writeln!(stdin, r#"{{"op":"unwatch","id":"mini-test"}}"#).unwrap();
        writeln!(stdin, r#"{{"op":"exit"}}"#).unwrap();
        stdin.flush().unwrap();
        drop(stdin);

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(status) = child.try_wait().unwrap() {
                assert!(status.success(), "helper exited with {status:?}");
                break;
            }
            assert!(Instant::now() < deadline, "helper did not exit cleanly");
            thread::sleep(Duration::from_millis(20));
        }
    }
}
