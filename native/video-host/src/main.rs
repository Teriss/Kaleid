#![cfg_attr(windows, windows_subsystem = "windows")]

mod protocol;

#[cfg(windows)]
mod win32_host {
    use std::collections::VecDeque;
    use std::io::{self, BufRead, Write};
    use std::ptr;
    use std::sync::{Arc, Mutex};
    use std::thread;

    use windows_sys::Win32::Foundation::{
        CloseHandle, HANDLE, HWND, LPARAM, LRESULT, WAIT_TIMEOUT, WPARAM,
    };
    use windows_sys::Win32::Graphics::Gdi::RedrawWindow;
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE,
    };
    use windows_sys::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, GetParent,
        GetWindowLongPtrW, IsWindow, IsWindowVisible, KillTimer, PostMessageW, PostQuitMessage,
        RegisterClassW, SetParent, SetTimer, SetWindowLongPtrW, SetWindowPos, ShowWindow,
        TranslateMessage, GWLP_USERDATA, HWND_MESSAGE, HWND_TOP, MSG, WM_APP, WM_DESTROY,
        WM_NCDESTROY, WM_TIMER, WNDCLASSW,
    };

    use crate::protocol::{
        format_event, is_valid_surface_rect, parse_command, show_window_command, HostCommand,
        HostEvent, LaunchArgs, HOST_WINDOW_CAPTION, HOST_WINDOW_STYLE, LIVENESS_INTERVAL_MS,
        REDRAW_FLAGS, SWP_NOACTIVATE_FLAG, SW_HIDE_CMD, SW_SHOWNA_CMD,
    };

    const WM_APP_DRAIN_COMMANDS: u32 = WM_APP + 1;
    const LIVENESS_TIMER_ID: usize = 1;
    const STILL_ACTIVE: u32 = 259;

    fn wide_null(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    struct ProcessMonitor {
        pid: u32,
        handle: HANDLE,
        can_wait: bool,
    }

    impl ProcessMonitor {
        fn open(pid: u32) -> Self {
            unsafe {
                let handle = OpenProcess(
                    PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                    0,
                    pid,
                );
                if !handle.is_null() {
                    return Self {
                        pid,
                        handle,
                        can_wait: true,
                    };
                }
                let query_only = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                Self {
                    pid,
                    handle: query_only,
                    can_wait: false,
                }
            }
        }

        fn is_alive(&self) -> bool {
            unsafe {
                if !self.handle.is_null() {
                    if self.can_wait {
                        return WaitForSingleObject(self.handle, 0) == WAIT_TIMEOUT;
                    }
                    let mut exit_code: u32 = 0;
                    return GetExitCodeProcess(self.handle, &mut exit_code) != 0
                        && exit_code == STILL_ACTIVE;
                }
                // Fallback if opening initially failed: retry opening once on tick.
                let temp = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, self.pid);
                if temp.is_null() {
                    return false;
                }
                let mut exit_code: u32 = 0;
                let alive = GetExitCodeProcess(temp, &mut exit_code) != 0
                    && exit_code == STILL_ACTIVE;
                CloseHandle(temp);
                alive
            }
        }
    }

    impl Drop for ProcessMonitor {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    CloseHandle(self.handle);
                }
            }
        }
    }

    struct HostState {
        host_hwnd: HWND,
        current_parent: HWND,
        parent_process: ProcessMonitor,
        queue: Arc<Mutex<VecDeque<HostCommand>>>,
        exiting: bool,
    }

    impl HostState {
        fn emit(&self, event: &HostEvent) {
            let line = format_event(event);
            let mut stdout = io::stdout().lock();
            let _ = writeln!(stdout, "{line}");
            let _ = stdout.flush();
        }

        fn request_exit(&mut self, dispatcher_hwnd: HWND) {
            if self.exiting {
                return;
            }
            self.exiting = true;
            unsafe {
                KillTimer(dispatcher_hwnd, LIVENESS_TIMER_ID);
                if !self.host_hwnd.is_null() && IsWindow(self.host_hwnd) != 0 {
                    DestroyWindow(self.host_hwnd);
                }
                self.host_hwnd = ptr::null_mut();
                PostQuitMessage(0);
            }
        }

        fn drain_commands(&mut self, dispatcher_hwnd: HWND) {
            loop {
                let next = match self.queue.lock() {
                    Ok(mut guard) => guard.pop_front(),
                    Err(_) => Some(HostCommand::Exit),
                };

                let Some(command) = next else {
                    break;
                };

                match command {
                    HostCommand::Reparent {
                        parent_hwnd,
                        move_id,
                    } => unsafe {
                        let target = parent_hwnd as HWND;
                        let mut was_visible_before_hide = false;
                        if IsWindow(target) != 0 {
                            was_visible_before_hide = IsWindowVisible(self.host_hwnd) != 0;
                            ShowWindow(self.host_hwnd, SW_HIDE_CMD);
                            SetParent(self.host_hwnd, target);
                        }
                        let ok = GetParent(self.host_hwnd) == target;
                        if ok {
                            self.current_parent = target;
                        } else if was_visible_before_hide && IsWindow(self.host_hwnd) != 0 {
                            ShowWindow(self.host_hwnd, SW_SHOWNA_CMD);
                        }
                        self.emit(&HostEvent::Moved {
                            moved: move_id,
                            ok,
                        });
                    },
                    HostCommand::SetRect {
                        x,
                        y,
                        width,
                        height,
                        visible,
                        rect_id,
                    } => unsafe {
                        // HWND_TOP is required: Chromium owns sibling HWNDs which
                        // otherwise cover this native surface with its black DOM slot.
                        let positioned = SetWindowPos(
                            self.host_hwnd,
                            HWND_TOP,
                            x,
                            y,
                            width,
                            height,
                            SWP_NOACTIVATE_FLAG,
                        ) != 0;
                        // ShowWindow returns the previous visibility state, not a success boolean.
                        ShowWindow(self.host_hwnd, show_window_command(visible, width, height));
                        if visible {
                            RedrawWindow(self.host_hwnd, ptr::null(), ptr::null_mut(), REDRAW_FLAGS);
                        }
                        if let Some(resized) = rect_id {
                            let ok = positioned
                                && is_valid_surface_rect(
                                    IsWindow(self.host_hwnd) != 0,
                                    width,
                                    height,
                                );
                            self.emit(&HostEvent::Resized { resized, ok });
                        }
                    },
                    HostCommand::Exit => {
                        self.request_exit(dispatcher_hwnd);
                        return;
                    }
                }
            }
        }
    }

    unsafe extern "system" fn host_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if msg == WM_NCDESTROY {
            PostQuitMessage(0);
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    unsafe extern "system" fn dispatcher_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut HostState;
        if !state_ptr.is_null() {
            let state = &mut *state_ptr;
            match msg {
                WM_APP_DRAIN_COMMANDS => {
                    state.drain_commands(hwnd);
                    return 0;
                }
                WM_TIMER if wparam == LIVENESS_TIMER_ID => {
                    if IsWindow(state.current_parent) == 0
                        || IsWindow(state.host_hwnd) == 0
                        || !state.parent_process.is_alive()
                    {
                        state.request_exit(hwnd);
                    }
                    return 0;
                }
                WM_DESTROY => {
                    state.request_exit(hwnd);
                    return 0;
                }
                _ => {}
            }
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    pub fn run(args: LaunchArgs) {
        unsafe {
            SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

            let initial_parent = args.parent_hwnd as HWND;
            if IsWindow(initial_parent) == 0 {
                return;
            }

            let hinstance = GetModuleHandleW(ptr::null());

            let host_class_name = wide_null("KaleidVideoSurfaceClass");
            let host_class = WNDCLASSW {
                lpfnWndProc: Some(host_wnd_proc),
                hInstance: hinstance,
                lpszClassName: host_class_name.as_ptr(),
                ..std::mem::zeroed()
            };
            RegisterClassW(&host_class);

            let dispatcher_class_name = wide_null("KaleidVideoHostDispatcherClass");
            let dispatcher_class = WNDCLASSW {
                lpfnWndProc: Some(dispatcher_wnd_proc),
                hInstance: hinstance,
                lpszClassName: dispatcher_class_name.as_ptr(),
                ..std::mem::zeroed()
            };
            RegisterClassW(&dispatcher_class);

            let caption = wide_null(HOST_WINDOW_CAPTION);
            let host_hwnd = CreateWindowExW(
                0,
                host_class_name.as_ptr(),
                caption.as_ptr(),
                HOST_WINDOW_STYLE,
                0,
                0,
                1,
                1,
                initial_parent,
                ptr::null_mut(),
                hinstance,
                ptr::null(),
            );
            if host_hwnd.is_null() {
                return;
            }

            let dispatcher_hwnd = CreateWindowExW(
                0,
                dispatcher_class_name.as_ptr(),
                ptr::null(),
                0,
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                ptr::null_mut(),
                hinstance,
                ptr::null(),
            );
            if dispatcher_hwnd.is_null() {
                DestroyWindow(host_hwnd);
                return;
            }

            let queue = Arc::new(Mutex::new(VecDeque::new()));
            let mut state = Box::new(HostState {
                host_hwnd,
                current_parent: initial_parent,
                parent_process: ProcessMonitor::open(args.parent_pid),
                queue: Arc::clone(&queue),
                exiting: false,
            });
            let state_ptr: *mut HostState = &mut *state;
            SetWindowLongPtrW(dispatcher_hwnd, GWLP_USERDATA, state_ptr as isize);

            SetTimer(dispatcher_hwnd, LIVENESS_TIMER_ID, LIVENESS_INTERVAL_MS, None);

            state.emit(&HostEvent::Ready {
                hwnd: host_hwnd as isize as i64,
            });

            let dispatcher_raw = dispatcher_hwnd as isize;
            let reader_queue = Arc::clone(&queue);
            thread::spawn(move || {
                let push_and_notify = |cmd: HostCommand| {
                    if let Ok(mut guard) = reader_queue.lock() {
                        guard.push_back(cmd);
                    }
                    PostMessageW(dispatcher_raw as HWND, WM_APP_DRAIN_COMMANDS, 0, 0);
                };

                let stdin = io::stdin();
                let mut reader = stdin.lock();
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) => break,
                        Ok(_) => {
                            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                            match parse_command(trimmed) {
                                Ok(cmd) => push_and_notify(cmd),
                                Err(_) => break,
                            }
                        }
                        Err(_) => break,
                    }
                }
                push_and_notify(HostCommand::Exit);
            });

            let mut msg: MSG = std::mem::zeroed();
            while GetMessageW(&mut msg, ptr::null_mut(), 0, 0) > 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }

            KillTimer(dispatcher_hwnd, LIVENESS_TIMER_ID);
            SetWindowLongPtrW(dispatcher_hwnd, GWLP_USERDATA, 0);
            if !state.host_hwnd.is_null() && IsWindow(state.host_hwnd) != 0 {
                DestroyWindow(state.host_hwnd);
            }
            if IsWindow(dispatcher_hwnd) != 0 {
                DestroyWindow(dispatcher_hwnd);
            }
        }
    }
}

fn main() {
    let Some(args) = protocol::parse_cli_args(std::env::args().skip(1)) else {
        return;
    };

    #[cfg(windows)]
    win32_host::run(args);

    #[cfg(not(windows))]
    let _ = args;
}
