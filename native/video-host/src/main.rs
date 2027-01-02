#![cfg_attr(windows, windows_subsystem = "windows")]

mod protocol;

#[cfg(windows)]
mod win32_host {
    use std::collections::{HashMap, VecDeque};
    use std::io::{self, BufRead, Write};
    use std::ptr;
    use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;

    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, HANDLE, HWND, LPARAM, LRESULT, POINT, RECT, WAIT_TIMEOUT,
        WPARAM,
    };
    use windows_sys::Win32::Graphics::Gdi::RedrawWindow;
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE,
    };
    use windows_sys::Win32::UI::HiDpi::{
        GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW,
        GetCursorPos, GetMessageW, GetParent, GetWindowLongPtrW, GetWindowRect, IsIconic,
        IsWindow, IsWindowVisible, KillTimer, PostMessageW, PostQuitMessage, RegisterClassW,
        SetParent, SetTimer, SetWindowLongPtrW, SetWindowPos, SetWindowsHookExW, ShowWindow,
        TranslateMessage, UnhookWindowsHookEx, GWLP_USERDATA, HHOOK, HWND_MESSAGE, HWND_TOP, MSG,
        MSLLHOOKSTRUCT, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOZORDER, WH_MOUSE_LL, WM_APP,
        WM_DESTROY, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE, WM_NCDESTROY, WM_NCHITTEST,
        WM_RBUTTONDOWN, WM_RBUTTONUP, WM_TIMER, WNDCLASSW,
    };

    use crate::protocol::{
        evaluate_host_nchittest, evaluate_mini_window_hit_test, evaluate_overlay_hit_test,
        format_event, is_valid_surface_rect, parse_command, resolve_mouse_hook_transition,
        show_window_command, HitRect, HostCommand, HostEvent, LaunchMode, MiniWindowHitOutcome,
        MouseHookAction, OverlayHitConfig, OverlayHitOutcome, FALLBACK_POLL_INTERVAL_MS,
        HOST_WINDOW_CAPTION, HOST_WINDOW_STYLE, LIVENESS_INTERVAL_MS, REDRAW_FLAGS,
        SWP_NOACTIVATE_FLAG, SW_HIDE_CMD, SW_SHOWNA_CMD,
    };

    const WM_APP_DRAIN_COMMANDS: u32 = WM_APP + 1;
    const WM_APP_CURSOR_EVENT: u32 = WM_APP + 2;
    const LIVENESS_TIMER_ID: usize = 1;
    const FALLBACK_POLL_TIMER_ID: usize = 2;
    const STILL_ACTIVE: u32 = 259;

    // Global atomic handoff for WH_MOUSE_LL (zero-lock, microsecond callback).
    static HOOK_DISPATCHER_HWND: AtomicIsize = AtomicIsize::new(0);
    static CURSOR_EVENT_PENDING: AtomicBool = AtomicBool::new(false);

    fn wide_null(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn window_dpi_scale(hwnd: HWND) -> f64 {
        let dpi = GetDpiForWindow(hwnd);
        if dpi > 0 {
            dpi as f64 / 96.0
        } else {
            1.0
        }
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

    struct OverlayWatch {
        overlay_hwnd: HWND,
        parent_hwnd: HWND,
        config: OverlayHitConfig,
        last_outcome: Option<OverlayHitOutcome>,
    }

    struct MiniWindowWatch {
        hwnd: HWND,
        interacting: bool,
        last_outcome: Option<MiniWindowHitOutcome>,
    }

    struct HostHitTestState {
        passthrough: bool,
        regions: Vec<HitRect>,
    }

    struct HostState {
        is_helper_mode: bool,
        host_hwnd: HWND,
        current_parent: HWND,
        parent_process: ProcessMonitor,
        queue: Arc<Mutex<VecDeque<HostCommand>>>,
        host_hit_test: Box<HostHitTestState>,
        overlay_watches: HashMap<String, OverlayWatch>,
        mini_watches: HashMap<String, MiniWindowWatch>,
        mouse_hook: HHOOK,
        fallback_timer_active: bool,
        exiting: bool,
    }

    impl HostState {
        fn emit(&self, event: &HostEvent) {
            let line = format_event(event);
            let mut stdout = io::stdout().lock();
            let _ = writeln!(stdout, "{line}");
            let _ = stdout.flush();
        }

        fn stop_fallback_timer(&mut self, dispatcher_hwnd: HWND) {
            if self.fallback_timer_active {
                unsafe {
                    KillTimer(dispatcher_hwnd, FALLBACK_POLL_TIMER_ID);
                }
                self.fallback_timer_active = false;
            }
        }

        fn ensure_mouse_hook(&mut self, dispatcher_hwnd: HWND) {
            let need_hook = !self.overlay_watches.is_empty() || !self.mini_watches.is_empty();
            let hook_installed = !self.mouse_hook.is_null();
            let mut install_error: Option<u32> = None;

            let install_succeeded = if need_hook && !hook_installed {
                unsafe {
                    HOOK_DISPATCHER_HWND.store(dispatcher_hwnd as isize, Ordering::Release);
                    let hinstance = GetModuleHandleW(ptr::null());
                    let hook =
                        SetWindowsHookExW(WH_MOUSE_LL, Some(low_level_mouse_proc), hinstance, 0);
                    if !hook.is_null() {
                        self.mouse_hook = hook;
                        Some(true)
                    } else {
                        install_error = Some(GetLastError());
                        HOOK_DISPATCHER_HWND.store(0, Ordering::Release);
                        CURSOR_EVENT_PENDING.store(false, Ordering::Release);
                        Some(false)
                    }
                }
            } else {
                None
            };

            match resolve_mouse_hook_transition(
                need_hook,
                hook_installed,
                self.fallback_timer_active,
                install_succeeded,
            ) {
                MouseHookAction::HookActive {
                    stop_fallback_timer,
                    emit_recovered,
                } => {
                    if stop_fallback_timer {
                        self.stop_fallback_timer(dispatcher_hwnd);
                    }
                    if emit_recovered {
                        self.emit(&HostEvent::HookStatus {
                            hook_status: "active",
                            fallback_polling: false,
                            win32_error: None,
                        });
                    }
                }
                MouseHookAction::FallbackPolling {
                    start_fallback_timer,
                    emit_failed,
                } => {
                    if start_fallback_timer {
                        unsafe {
                            SetTimer(
                                dispatcher_hwnd,
                                FALLBACK_POLL_TIMER_ID,
                                FALLBACK_POLL_INTERVAL_MS,
                                None,
                            );
                        }
                        self.fallback_timer_active = true;
                    }
                    if emit_failed {
                        let code = install_error.unwrap_or(0);
                        let _ = writeln!(
                            io::stderr(),
                            "SetWindowsHookExW(WH_MOUSE_LL) failed (err={code}); enabling {FALLBACK_POLL_INTERVAL_MS}ms fallback timer"
                        );
                        self.emit(&HostEvent::HookStatus {
                            hook_status: "fallback",
                            fallback_polling: true,
                            win32_error: Some(code),
                        });
                    }
                }
                MouseHookAction::Idle {
                    unhook,
                    stop_fallback_timer,
                } => {
                    if unhook && !self.mouse_hook.is_null() {
                        unsafe {
                            UnhookWindowsHookEx(self.mouse_hook);
                        }
                        self.mouse_hook = ptr::null_mut();
                        HOOK_DISPATCHER_HWND.store(0, Ordering::Release);
                        CURSOR_EVENT_PENDING.store(false, Ordering::Release);
                    }
                    if stop_fallback_timer {
                        self.stop_fallback_timer(dispatcher_hwnd);
                    }
                }
            }
        }

        fn evaluate_watches(&mut self) {
            if self.overlay_watches.is_empty() && self.mini_watches.is_empty() {
                return;
            }
            let mut pt = POINT { x: 0, y: 0 };
            unsafe {
                if GetCursorPos(&mut pt) == 0 {
                    return;
                }
            }

            let mut stale_overlays = Vec::new();
            let mut events: Vec<HostEvent> = Vec::new();

            for (id, watch) in &mut self.overlay_watches {
                unsafe {
                    if IsWindow(watch.overlay_hwnd) == 0 || IsWindow(watch.parent_hwnd) == 0 {
                        stale_overlays.push(id.clone());
                        continue;
                    }
                    let mut overlay_rect: RECT = std::mem::zeroed();
                    let mut parent_rect: RECT = std::mem::zeroed();
                    if GetWindowRect(watch.overlay_hwnd, &mut overlay_rect) == 0
                        || GetWindowRect(watch.parent_hwnd, &mut parent_rect) == 0
                    {
                        continue;
                    }
                    let overlay_scale = window_dpi_scale(watch.overlay_hwnd);
                    let parent_scale = window_dpi_scale(watch.parent_hwnd);
                    let overlay_local_x = (pt.x - overlay_rect.left) as f64 / overlay_scale;
                    let overlay_local_y = (pt.y - overlay_rect.top) as f64 / overlay_scale;
                    let parent_local_x = (pt.x - parent_rect.left) as f64 / parent_scale;
                    let parent_local_y = (pt.y - parent_rect.top) as f64 / parent_scale;
                    let parent_w = (parent_rect.right - parent_rect.left) as f64 / parent_scale;
                    let parent_h = (parent_rect.bottom - parent_rect.top) as f64 / parent_scale;
                    let parent_visible = IsWindowVisible(watch.parent_hwnd) != 0;
                    let parent_minimized = IsIconic(watch.parent_hwnd) != 0;

                    let outcome = evaluate_overlay_hit_test(
                        overlay_local_x,
                        overlay_local_y,
                        parent_local_x,
                        parent_local_y,
                        parent_w,
                        parent_h,
                        parent_visible,
                        parent_minimized,
                        &watch.config,
                    );
                    if watch.last_outcome != Some(outcome) {
                        watch.last_outcome = Some(outcome);
                        events.push(HostEvent::OverlayHitTest {
                            hit_test: id.clone(),
                            ignore: outcome.ignore,
                            edge_active: outcome.edge_active,
                        });
                    }
                }
            }
            for id in stale_overlays {
                self.overlay_watches.remove(&id);
            }

            let mut stale_minis = Vec::new();
            for (id, watch) in &mut self.mini_watches {
                unsafe {
                    if IsWindow(watch.hwnd) == 0 {
                        stale_minis.push(id.clone());
                        continue;
                    }
                    let mut rect: RECT = std::mem::zeroed();
                    if GetWindowRect(watch.hwnd, &mut rect) == 0 {
                        continue;
                    }
                    let scale = window_dpi_scale(watch.hwnd);
                    let local_x = (pt.x - rect.left) as f64 / scale;
                    let local_y = (pt.y - rect.top) as f64 / scale;
                    let width = (rect.right - rect.left) as f64 / scale;
                    let height = (rect.bottom - rect.top) as f64 / scale;
                    let visible = IsWindowVisible(watch.hwnd) != 0;
                    let minimized = IsIconic(watch.hwnd) != 0;

                    let outcome = evaluate_mini_window_hit_test(
                        local_x,
                        local_y,
                        width,
                        height,
                        visible,
                        minimized,
                        watch.interacting,
                    );
                    if watch.last_outcome != Some(outcome) {
                        watch.last_outcome = Some(outcome);
                        events.push(HostEvent::MiniWindowHitTest {
                            hit_test: id.clone(),
                            inside: outcome.inside,
                            ignore: outcome.ignore,
                        });
                    }
                }
            }
            for id in stale_minis {
                self.mini_watches.remove(&id);
            }

            for ev in &events {
                self.emit(ev);
            }
        }

        fn request_exit(&mut self, dispatcher_hwnd: HWND) {
            if self.exiting {
                return;
            }
            self.exiting = true;
            unsafe {
                if !self.mouse_hook.is_null() {
                    UnhookWindowsHookEx(self.mouse_hook);
                    self.mouse_hook = ptr::null_mut();
                }
                HOOK_DISPATCHER_HWND.store(0, Ordering::Release);
                CURSOR_EVENT_PENDING.store(false, Ordering::Release);
                self.stop_fallback_timer(dispatcher_hwnd);
                KillTimer(dispatcher_hwnd, LIVENESS_TIMER_ID);
                if !self.host_hwnd.is_null() && IsWindow(self.host_hwnd) != 0 {
                    SetWindowLongPtrW(self.host_hwnd, GWLP_USERDATA, 0);
                    DestroyWindow(self.host_hwnd);
                }
                self.host_hwnd = ptr::null_mut();
                PostQuitMessage(0);
            }
        }

        fn drain_commands(&mut self, dispatcher_hwnd: HWND) {
            let mut need_eval = false;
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
                        if self.host_hwnd.is_null() {
                            self.emit(&HostEvent::Moved {
                                moved: move_id,
                                ok: false,
                            });
                            continue;
                        }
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
                        if self.host_hwnd.is_null() {
                            if let Some(resized) = rect_id {
                                self.emit(&HostEvent::Resized { resized, ok: false });
                            }
                            continue;
                        }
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
                    HostCommand::SetHostHitTest {
                        passthrough,
                        regions,
                    } => {
                        self.host_hit_test.passthrough = passthrough;
                        self.host_hit_test.regions = regions;
                    }
                    HostCommand::WatchOverlay {
                        id,
                        overlay_hwnd,
                        parent_hwnd,
                        visible,
                        suspended,
                        edge_size,
                        regions,
                    } => {
                        let prev = self.overlay_watches.get(&id).and_then(|w| w.last_outcome);
                        self.overlay_watches.insert(
                            id,
                            OverlayWatch {
                                overlay_hwnd: overlay_hwnd as HWND,
                                parent_hwnd: parent_hwnd as HWND,
                                config: OverlayHitConfig {
                                    visible,
                                    suspended,
                                    edge_size,
                                    regions,
                                },
                                last_outcome: prev,
                            },
                        );
                        self.ensure_mouse_hook(dispatcher_hwnd);
                        need_eval = true;
                    }
                    HostCommand::WatchMiniWindow {
                        id,
                        hwnd,
                        interacting,
                    } => {
                        let prev = self.mini_watches.get(&id).and_then(|w| w.last_outcome);
                        self.mini_watches.insert(
                            id,
                            MiniWindowWatch {
                                hwnd: hwnd as HWND,
                                interacting,
                                last_outcome: prev,
                            },
                        );
                        self.ensure_mouse_hook(dispatcher_hwnd);
                        need_eval = true;
                    }
                    HostCommand::Unwatch { id } => {
                        self.overlay_watches.remove(&id);
                        self.mini_watches.remove(&id);
                        self.ensure_mouse_hook(dispatcher_hwnd);
                    }
                    HostCommand::SetWindowBounds {
                        hwnd,
                        x,
                        y,
                        width,
                        height,
                        physical,
                        req_id,
                    } => unsafe {
                        let target = hwnd as HWND;
                        let mut ok = false;
                        let mut out_x = x;
                        let mut out_y = y;
                        let mut out_w = width;
                        let mut out_h = height;
                        if IsWindow(target) != 0 && width > 0 && height > 0 {
                            let (px, py, pw, ph) = if physical {
                                (x, y, width, height)
                            } else {
                                let scale = window_dpi_scale(target);
                                (
                                    (x as f64 * scale).round() as i32,
                                    (y as f64 * scale).round() as i32,
                                    (width as f64 * scale).round() as i32,
                                    (height as f64 * scale).round() as i32,
                                )
                            };
                            ok = SetWindowPos(
                                target,
                                ptr::null_mut(),
                                px,
                                py,
                                pw,
                                ph,
                                SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                            ) != 0;
                            let mut actual: RECT = std::mem::zeroed();
                            if ok && GetWindowRect(target, &mut actual) != 0 {
                                out_x = actual.left;
                                out_y = actual.top;
                                out_w = actual.right - actual.left;
                                out_h = actual.bottom - actual.top;
                            }
                        }
                        if let Some(bounds_set) = req_id {
                            self.emit(&HostEvent::BoundsSet {
                                bounds_set,
                                ok,
                                x: out_x,
                                y: out_y,
                                width: out_w,
                                height: out_h,
                            });
                        }
                    },
                    HostCommand::Exit => {
                        self.request_exit(dispatcher_hwnd);
                        return;
                    }
                }
            }
            if need_eval {
                self.evaluate_watches();
                self.ensure_mouse_hook(dispatcher_hwnd);
            }
        }
    }

    unsafe extern "system" fn low_level_mouse_proc(
        code: i32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if code >= 0 {
            let msg = wparam as u32;
            if matches!(
                msg,
                WM_MOUSEMOVE | WM_LBUTTONDOWN | WM_LBUTTONUP | WM_RBUTTONDOWN | WM_RBUTTONUP
            ) {
                let _info = lparam as *const MSLLHOOKSTRUCT;
                let dispatcher = HOOK_DISPATCHER_HWND.load(Ordering::Acquire);
                if dispatcher != 0
                    && !CURSOR_EVENT_PENDING.swap(true, Ordering::AcqRel)
                {
                    PostMessageW(dispatcher as HWND, WM_APP_CURSOR_EVENT, 0, 0);
                }
            }
        }
        CallNextHookEx(ptr::null_mut(), code, wparam, lparam)
    }

    unsafe extern "system" fn host_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_NCHITTEST => {
                let hit_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const HostHitTestState;
                if !hit_ptr.is_null() {
                    let hit = &*hit_ptr;
                    if hit.passthrough {
                        let screen_x = (lparam as i32 & 0xFFFF) as i16 as i32;
                        let screen_y = ((lparam as i32 >> 16) & 0xFFFF) as i16 as i32;
                        let mut rect: RECT = std::mem::zeroed();
                        if GetWindowRect(hwnd, &mut rect) != 0 {
                            let scale = window_dpi_scale(hwnd);
                            let local_x = (screen_x - rect.left) as f64 / scale;
                            let local_y = (screen_y - rect.top) as f64 / scale;
                            return evaluate_host_nchittest(
                                local_x,
                                local_y,
                                hit.passthrough,
                                &hit.regions,
                            );
                        }
                    }
                }
            }
            WM_NCDESTROY => {
                PostQuitMessage(0);
            }
            _ => {}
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
                WM_APP_CURSOR_EVENT => {
                    CURSOR_EVENT_PENDING.store(false, Ordering::Release);
                    state.evaluate_watches();
                    state.ensure_mouse_hook(hwnd);
                    return 0;
                }
                WM_TIMER if wparam == FALLBACK_POLL_TIMER_ID => {
                    if !state.mouse_hook.is_null()
                        || (state.overlay_watches.is_empty() && state.mini_watches.is_empty())
                    {
                        state.stop_fallback_timer(hwnd);
                        return 0;
                    }
                    state.evaluate_watches();
                    if state.overlay_watches.is_empty() && state.mini_watches.is_empty() {
                        state.stop_fallback_timer(hwnd);
                    }
                    return 0;
                }
                WM_TIMER if wparam == LIVENESS_TIMER_ID => {
                    let parent_dead = !state.parent_process.is_alive();
                    let surface_dead = !state.is_helper_mode
                        && (IsWindow(state.current_parent) == 0 || IsWindow(state.host_hwnd) == 0);
                    if parent_dead || surface_dead {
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

    pub fn run(mode: LaunchMode) {
        unsafe {
            SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

            let (is_helper_mode, initial_parent, parent_pid) = match mode {
                LaunchMode::VideoHost {
                    parent_hwnd,
                    parent_pid,
                } => (false, parent_hwnd as HWND, parent_pid),
                LaunchMode::WindowHelper { parent_pid } => (true, ptr::null_mut(), parent_pid),
            };

            if !is_helper_mode && IsWindow(initial_parent) == 0 {
                return;
            }

            let hinstance = GetModuleHandleW(ptr::null());

            let mut host_hwnd: HWND = ptr::null_mut();
            if !is_helper_mode {
                let host_class_name = wide_null("KaleidVideoSurfaceClass");
                let host_class = WNDCLASSW {
                    lpfnWndProc: Some(host_wnd_proc),
                    hInstance: hinstance,
                    lpszClassName: host_class_name.as_ptr(),
                    ..std::mem::zeroed()
                };
                RegisterClassW(&host_class);

                let caption = wide_null(HOST_WINDOW_CAPTION);
                host_hwnd = CreateWindowExW(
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
            }

            let dispatcher_class_name = wide_null("KaleidVideoHostDispatcherClass");
            let dispatcher_class = WNDCLASSW {
                lpfnWndProc: Some(dispatcher_wnd_proc),
                hInstance: hinstance,
                lpszClassName: dispatcher_class_name.as_ptr(),
                ..std::mem::zeroed()
            };
            RegisterClassW(&dispatcher_class);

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
                if !host_hwnd.is_null() {
                    DestroyWindow(host_hwnd);
                }
                return;
            }

            let queue = Arc::new(Mutex::new(VecDeque::new()));
            let host_hit_test = Box::new(HostHitTestState {
                passthrough: false,
                regions: Vec::new(),
            });
            let hit_ptr: *const HostHitTestState = &*host_hit_test;
            if !host_hwnd.is_null() {
                SetWindowLongPtrW(host_hwnd, GWLP_USERDATA, hit_ptr as isize);
            }

            let mut state = Box::new(HostState {
                is_helper_mode,
                host_hwnd,
                current_parent: initial_parent,
                parent_process: ProcessMonitor::open(parent_pid),
                queue: Arc::clone(&queue),
                host_hit_test,
                overlay_watches: HashMap::new(),
                mini_watches: HashMap::new(),
                mouse_hook: ptr::null_mut(),
                fallback_timer_active: false,
                exiting: false,
            });
            let state_ptr: *mut HostState = &mut *state;
            SetWindowLongPtrW(dispatcher_hwnd, GWLP_USERDATA, state_ptr as isize);

            SetTimer(dispatcher_hwnd, LIVENESS_TIMER_ID, LIVENESS_INTERVAL_MS, None);

            if is_helper_mode {
                state.emit(&HostEvent::HelperReady {
                    ready: true,
                    mode: "helper",
                });
            } else {
                state.emit(&HostEvent::Ready {
                    hwnd: host_hwnd as isize as i64,
                });
            }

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
                            if trimmed.is_empty() {
                                continue;
                            }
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

            if !state.mouse_hook.is_null() {
                UnhookWindowsHookEx(state.mouse_hook);
                state.mouse_hook = ptr::null_mut();
            }
            HOOK_DISPATCHER_HWND.store(0, Ordering::Release);
            state.stop_fallback_timer(dispatcher_hwnd);
            KillTimer(dispatcher_hwnd, LIVENESS_TIMER_ID);
            SetWindowLongPtrW(dispatcher_hwnd, GWLP_USERDATA, 0);
            if !state.host_hwnd.is_null() && IsWindow(state.host_hwnd) != 0 {
                SetWindowLongPtrW(state.host_hwnd, GWLP_USERDATA, 0);
                DestroyWindow(state.host_hwnd);
            }
            if IsWindow(dispatcher_hwnd) != 0 {
                DestroyWindow(dispatcher_hwnd);
            }
        }
    }
}

fn main() {
    let Some(mode) = protocol::parse_cli_args(std::env::args().skip(1)) else {
        return;
    };

    #[cfg(windows)]
    win32_host::run(mode);

    #[cfg(not(windows))]
    let _ = mode;
}
