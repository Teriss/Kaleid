#[cfg(windows)]
mod windows_e2e {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    use std::ptr;
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, Instant};

    use serde_json::Value;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, GetParent,
        IsWindow, PostMessageW, PostQuitMessage, RegisterClassW, TranslateMessage, MSG, WM_APP,
        WNDCLASSW, WS_OVERLAPPEDWINDOW,
    };

    const WM_APP_SHUTDOWN: u32 = WM_APP + 7;

    unsafe extern "system" fn test_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if msg == WM_APP_SHUTDOWN {
            PostQuitMessage(0);
            return 0;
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
                let hinstance = GetModuleHandleW(ptr::null());
                let class_w = wide_null("KaleidTestParentClass");
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(test_wnd_proc),
                    hInstance: hinstance,
                    lpszClassName: class_w.as_ptr(),
                    ..std::mem::zeroed()
                };
                RegisterClassW(&wc);

                let hwnd_a = CreateWindowExW(
                    0,
                    class_w.as_ptr(),
                    class_w.as_ptr(),
                    WS_OVERLAPPEDWINDOW,
                    0,
                    0,
                    400,
                    300,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    hinstance,
                    ptr::null(),
                );
                let hwnd_b = CreateWindowExW(
                    0,
                    class_w.as_ptr(),
                    class_w.as_ptr(),
                    WS_OVERLAPPEDWINDOW,
                    0,
                    0,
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

    #[test]
    fn video_host_handles_ready_resize_reparent_and_clean_exit() {
        let parents = ParentWindowThread::start();
        let exe = env!("CARGO_BIN_EXE_VideoHost");
        let pid = std::process::id();

        let mut child = Command::new(exe)
            .arg((parents.parent_a as i64).to_string())
            .arg(pid.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn VideoHost.exe");

        let mut stdin = child.stdin.take().expect("stdin pipe");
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

        let read_json = || -> Value {
            let line = line_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("timed out waiting for VideoHost stdout");
            serde_json::from_str(&line).expect("valid JSON event")
        };

        // 1. Ready event with valid child HWND
        let ready = read_json();
        let child_hwnd_val = ready["hwnd"].as_i64().expect("ready hwnd i64");
        assert_ne!(child_hwnd_val, 0);
        let child_hwnd = child_hwnd_val as isize as HWND;
        unsafe {
            assert_ne!(IsWindow(child_hwnd), 0);
            assert_eq!(GetParent(child_hwnd), parents.parent_a as HWND);
        }

        // 2. Resize visible with rectId -> ok: true
        writeln!(
            stdin,
            r#"{{"x":10,"y":20,"width":320,"height":180,"visible":true,"rectId":"rect-1"}}"#
        )
        .unwrap();
        stdin.flush().unwrap();
        let resized1 = read_json();
        assert_eq!(resized1["resized"], "rect-1");
        assert_eq!(resized1["ok"], true);

        // 3. Resize zero dimensions with rectId -> ok: false
        writeln!(
            stdin,
            r#"{{"x":0,"y":0,"width":0,"height":0,"visible":false,"rectId":"rect-2"}}"#
        )
        .unwrap();
        stdin.flush().unwrap();
        let resized2 = read_json();
        assert_eq!(resized2["resized"], "rect-2");
        assert_eq!(resized2["ok"], false);

        // 4. Reparent to parent_b -> ok: true and GetParent matches
        writeln!(
            stdin,
            r#"{{"parent":"{}","moveId":"move-1"}}"#,
            parents.parent_b as i64
        )
        .unwrap();
        stdin.flush().unwrap();
        let moved1 = read_json();
        assert_eq!(moved1["moved"], "move-1");
        assert_eq!(moved1["ok"], true);
        unsafe {
            assert_eq!(GetParent(child_hwnd), parents.parent_b as HWND);
        }

        // 5. Reparent to invalid HWND -> ok: false without crashing
        writeln!(stdin, r#"{{"parent":"999999999","moveId":"move-bad"}}"#).unwrap();
        stdin.flush().unwrap();
        let moved_bad = read_json();
        assert_eq!(moved_bad["moved"], "move-bad");
        assert_eq!(moved_bad["ok"], false);

        // 6. Close stdin -> host exits cleanly
        drop(stdin);
        let deadline = Instant::now() + Duration::from_secs(5);
        let status = loop {
            if let Some(status) = child.try_wait().expect("try_wait") {
                break status;
            }
            assert!(
                Instant::now() < deadline,
                "VideoHost.exe did not exit after stdin closed"
            );
            thread::sleep(Duration::from_millis(20));
        };
        assert!(status.success(), "VideoHost exited with {status:?}");
    }
}
