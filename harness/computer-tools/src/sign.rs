//! A mark on the real desktop while an agent works on the screen: a thin
//! coloured frame around the primary display and a small dark pill at the top
//! centre that says, in a few words, what the agent does and which key stops
//! it. Blue while it works, amber while it waits for the person, grey while it
//! can only look.
//!
//! The mark is for the person only. Windows leaves it out of every screen
//! capture (`WDA_EXCLUDEFROMCAPTURE`), so the model never sees it, and it is
//! shown only where Windows accepts that setting. Clicks pass through it to
//! the window below, and it never comes to the front, so it changes neither
//! what a click hits nor which window has the keyboard.
use super::*;
use std::{
    ptr::null_mut,
    sync::{
        atomic::{AtomicU32, AtomicUsize, Ordering},
        Weak,
    },
};
use windows_sys::Win32::{
    Foundation::*,
    Graphics::Gdi::*,
    UI::{HiDpi::*, WindowsAndMessaging::*},
};

/// What the mark looks like now, for the paint routine: a `Sign` as a number.
static LOOK: AtomicU32 = AtomicU32::new(0);
/// The window that carries the text.
static LABEL: AtomicUsize = AtomicUsize::new(0);
/// The words in the pill: what happens, and a quieter hint after it.
static WORDS: Mutex<(String, String)> = Mutex::new((String::new(), String::new()));

/// Colours as 0x00BBGGRR.
const PILL: u32 = 0x002C_2C2C;
const INK: u32 = 0x00EF_EFEF;
const HINT: u32 = 0x00B3_B3B3;
/// How solid the mark is when fully shown, of 255.
const SOLID: u8 = 240;

/// The colour of the frame and of the dot in the pill.
fn colour(sign: Sign) -> u32 {
    match sign {
        Sign::None => 0,
        Sign::View => 0x0087_8787,
        Sign::Control => 0x00DD_8A37,
        Sign::Paused => 0x0027_9FEF,
    }
}
/// The words for a state. `agent` is what the person calls the agent, and
/// `asks` the program the person is asked about.
pub(crate) fn words(sign: Sign, agent: Option<&str>, asks: Option<&str>) -> (String, String) {
    let who = agent.unwrap_or("An AI agent");
    let (main, hint) = match (sign, asks) {
        (Sign::None, _) => ("".into(), ""),
        (Sign::View, _) => (
            format!("{who} can see your screen now"),
            "Ctrl+Alt+Esc stops",
        ),
        (Sign::Control, _) => (
            format!("{who} is using your computer now"),
            "Ctrl+Alt+Esc stops",
        ),
        (Sign::Paused, Some(program)) => (
            format!(
                "Paused: {} asks to use {program}",
                agent.unwrap_or("the agent")
            ),
            "answer to continue",
        ),
        (Sign::Paused, None) => (
            format!("{} is paused", agent.unwrap_or("The agent")),
            "you can use the computer",
        ),
    };
    (main, hint.into())
}
fn sign_of(number: u32) -> Sign {
    match number {
        1 => Sign::View,
        2 => Sign::Control,
        3 => Sign::Paused,
        _ => Sign::None,
    }
}
fn number_of(sign: Sign) -> u32 {
    match sign {
        Sign::None => 0,
        Sign::View => 1,
        Sign::Control => 2,
        Sign::Paused => 3,
    }
}
fn scale(pixels: i32, dpi: i32) -> i32 {
    pixels * dpi.max(96) / 96
}
/// The pill for words `text_w` pixels wide, as (x, y, width, height): centred,
/// a little below the top edge, never wider than the display.
pub(crate) fn pill(w: i32, dpi: i32, text_w: i32) -> (i32, i32, i32, i32) {
    let height = scale(30, dpi);
    let width = (text_w + 2 * inset(height))
        .min(w - scale(40, dpi))
        .max(height);
    ((w - width) / 2, scale(10, dpi), width, height)
}
/// Space between the pill's end and its content.
fn inset(height: i32) -> i32 {
    height / 2
}
/// The four edges and the pill, as (x, y, width, height) in pixels of a
/// display `w` by `h` at `dpi` dots per inch. The pill is last.
pub(crate) fn layout(w: i32, h: i32, dpi: i32) -> [(i32, i32, i32, i32); 5] {
    let edge = scale(2, dpi);
    [
        (0, 0, w, edge),
        (0, h - edge, w, edge),
        (0, edge, edge, h - 2 * edge),
        (w - edge, edge, edge, h - 2 * edge),
        pill(w, dpi, scale(260, dpi)),
    ]
}
/// The pill's font for a pill `height` pixels high. The caller deletes it.
unsafe fn font(height: i32) -> HFONT {
    let face: Vec<u16> = "Segoe UI\0".encode_utf16().collect();
    // Regular weight, any character set, ClearType.
    CreateFontW(
        -(height * 13 / 30),
        0,
        0,
        0,
        400,
        0,
        0,
        0,
        1,
        0,
        0,
        5,
        0,
        face.as_ptr(),
    )
}
unsafe fn width_of(dc: HDC, text: &str) -> i32 {
    let text: Vec<u16> = text.encode_utf16().collect();
    let mut size: SIZE = std::mem::zeroed();
    GetTextExtentPoint32W(dc, text.as_ptr(), text.len() as i32, &mut size);
    size.cx
}
/// Widths of the dot, the gap after it, the main words and the hint.
unsafe fn parts(dc: HDC, height: i32, main: &str, hint: &str) -> (i32, i32, i32, i32) {
    let (dot, gap) = (height * 8 / 30, height * 8 / 30);
    let hint_w = if hint.is_empty() {
        0
    } else {
        gap + width_of(dc, hint)
    };
    (dot, gap, width_of(dc, main), hint_w)
}
/// How wide the pill's content is, for a pill `height` pixels high.
fn content_width(height: i32, main: &str, hint: &str) -> i32 {
    unsafe {
        let dc = GetDC(null_mut());
        let font = font(height);
        let before = SelectObject(dc, font);
        let (dot, gap, main_w, hint_w) = parts(dc, height, main, hint);
        SelectObject(dc, before);
        DeleteObject(font);
        ReleaseDC(null_mut(), dc);
        dot + gap + main_w + hint_w
    }
}
unsafe extern "system" fn paint(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        // A click is never for this window.
        WM_NCHITTEST => HTTRANSPARENT as LRESULT,
        WM_ERASEBKGND => 1,
        WM_PAINT => {
            let colour = colour(sign_of(LOOK.load(Ordering::Relaxed)));
            let mut painting: PAINTSTRUCT = std::mem::zeroed();
            let dc = BeginPaint(window, &mut painting);
            let mut area: RECT = std::mem::zeroed();
            GetClientRect(window, &mut area);
            let pill = window as usize == LABEL.load(Ordering::Relaxed);
            let brush = CreateSolidBrush(if pill { PILL } else { colour });
            FillRect(dc, &area, brush);
            DeleteObject(brush);
            if pill {
                let (main, hint) = WORDS.lock().unwrap().clone();
                let height = area.bottom;
                let font = font(height);
                let before = SelectObject(dc, font);
                let (dot, gap, main_w, _) = parts(dc, height, &main, &hint);
                // The dot carries the state's colour.
                let (left, top) = (inset(height), (height - dot) / 2);
                let fill = CreateSolidBrush(colour);
                let (brush, pen) = (
                    SelectObject(dc, fill),
                    SelectObject(dc, GetStockObject(NULL_PEN)),
                );
                Ellipse(dc, left, top, left + dot + 1, top + dot + 1);
                SelectObject(dc, brush);
                SelectObject(dc, pen);
                DeleteObject(fill);
                SetBkMode(dc, TRANSPARENT as _);
                let mut x = left + dot + gap;
                for (text, ink, width) in [(&main, INK, main_w), (&hint, HINT, i32::MAX)] {
                    let text: Vec<u16> = text.encode_utf16().collect();
                    let mut line = RECT {
                        left: x,
                        top: 0,
                        right: (area.right - inset(height)).max(x),
                        bottom: height,
                    };
                    SetTextColor(dc, ink);
                    DrawTextW(
                        dc,
                        text.as_ptr(),
                        text.len() as i32,
                        &mut line,
                        DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX | DT_END_ELLIPSIS,
                    );
                    x = x.saturating_add(width.saturating_add(gap));
                }
                SelectObject(dc, before);
                DeleteObject(font);
            }
            EndPaint(window, &painting);
            0
        }
        _ => DefWindowProcW(window, message, wparam, lparam),
    }
}
fn close(windows: &mut Vec<HWND>) {
    LABEL.store(0, Ordering::Relaxed);
    for window in windows.drain(..) {
        unsafe { DestroyWindow(window) };
    }
}
fn solid(windows: &[HWND], alpha: u8) {
    for window in windows {
        unsafe { SetLayeredWindowAttributes(*window, 0, alpha, LWA_ALPHA) };
    }
}
/// Brings the mark in, or takes it out, over a fifth of a second.
fn fade(windows: &[HWND], shown: bool) {
    for step in 1..=5u32 {
        let part = if shown { step } else { 5 - step };
        solid(windows, (SOLID as u32 * part / 5) as u8);
        std::thread::sleep(Duration::from_millis(40));
    }
}
/// Opens the five windows, hidden from capture and not yet visible. None when
/// Windows refuses any part: a mark the model could see is worse than no mark.
fn open(w: i32, h: i32) -> Option<Vec<HWND>> {
    static CLASS: std::sync::Once = std::sync::Once::new();
    let name: Vec<u16> = "OpenWorkerScreenSign\0".encode_utf16().collect();
    CLASS.call_once(|| unsafe {
        let mut class: WNDCLASSW = std::mem::zeroed();
        class.lpfnWndProc = Some(paint);
        class.lpszClassName = name.as_ptr();
        RegisterClassW(&class);
    });
    let dpi = unsafe { GetDpiForSystem() } as i32;
    let mut windows = vec![];
    for (x, y, width, height) in layout(w, h, dpi) {
        let window = unsafe {
            CreateWindowExW(
                WS_EX_LAYERED
                    | WS_EX_TRANSPARENT
                    | WS_EX_TOPMOST
                    | WS_EX_NOACTIVATE
                    | WS_EX_TOOLWINDOW,
                name.as_ptr(),
                null_mut(),
                WS_POPUP,
                x,
                y,
                width,
                height,
                null_mut(),
                null_mut(),
                null_mut(),
                null_mut(),
            )
        };
        if window.is_null() {
            close(&mut windows);
            return None;
        }
        windows.push(window);
        let hidden = unsafe {
            SetLayeredWindowAttributes(window, 0, 0, LWA_ALPHA) != 0
                && SetWindowDisplayAffinity(window, WDA_EXCLUDEFROMCAPTURE) != 0
        };
        if !hidden {
            close(&mut windows);
            return None;
        }
    }
    LABEL.store(windows[4] as usize, Ordering::Relaxed);
    Some(windows)
}
/// Sizes the pill to its words and rounds its ends.
fn fit(label: HWND, w: i32, main: &str, hint: &str) {
    let dpi = unsafe { GetDpiForSystem() } as i32;
    let height = scale(30, dpi);
    let (x, y, width, height) = pill(w, dpi, content_width(height, main, hint));
    unsafe {
        SetWindowPos(
            label,
            null_mut(),
            x,
            y,
            width,
            height,
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
        // Windows owns the region from here on.
        SetWindowRgn(
            label,
            CreateRoundRectRgn(0, 0, width + 1, height + 1, height, height),
            1,
        );
    }
}
fn raise(windows: &[HWND]) {
    for window in windows {
        unsafe {
            ShowWindow(*window, SW_SHOWNOACTIVATE);
            SetWindowPos(
                *window,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }
}
/// Shows the mark for as long as `state` says an agent works on the screen.
pub fn show(state: Weak<Mutex<State>>) {
    std::thread::spawn(move || {
        // Positions are physical pixels, as for the screenshots and the clicks.
        unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let mut windows: Vec<HWND> = vec![];
        let (mut size, mut refused, mut looks) = ((0, 0), false, 0u32);
        let mut shown = (Sign::None, (String::new(), String::new()));
        loop {
            std::thread::sleep(Duration::from_millis(100));
            let Some(state) = state.upgrade() else { break };
            let (sign, text) = {
                let state = state.lock().unwrap();
                let sign = state.sign();
                let lease = state.shown();
                let agent = lease.and_then(|lease| lease.agent.as_deref());
                let asks = lease.and_then(|lease| lease.request.as_ref());
                (
                    sign,
                    words(sign, agent, asks.map(|(_, name)| name.as_str())),
                )
            };
            drop(state);
            looks = looks.wrapping_add(1);
            let now = unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) };
            if sign == Sign::None || refused {
                if !windows.is_empty() && !refused {
                    fade(&windows, false);
                }
                close(&mut windows);
            } else {
                // A display that changed size gets a new frame.
                if !windows.is_empty() && now != size {
                    close(&mut windows);
                }
                let mut fresh = false;
                if windows.is_empty() {
                    match open(now.0, now.1) {
                        Some(opened) => (windows, size, fresh) = (opened, now, true),
                        None => refused = true,
                    }
                }
                if !windows.is_empty() && (fresh || (sign, &text) != (shown.0, &shown.1)) {
                    LOOK.store(number_of(sign), Ordering::Relaxed);
                    *WORDS.lock().unwrap() = text.clone();
                    fit(windows[4], now.0, &text.0, &text.1);
                    for window in &windows {
                        unsafe { InvalidateRect(*window, std::ptr::null(), 1) };
                    }
                    raise(&windows);
                    if fresh {
                        pump();
                        fade(&windows, true);
                    }
                } else if looks % 10 == 0 {
                    // Another topmost window may have been put above it.
                    raise(&windows);
                }
            }
            shown = if windows.is_empty() {
                (Sign::None, Default::default())
            } else {
                (sign, text)
            };
            pump();
        }
        close(&mut windows);
    });
}
/// Lets the windows paint.
fn pump() {
    let mut message: MSG = unsafe { std::mem::zeroed() };
    while unsafe { PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) } != 0 {
        unsafe { DispatchMessageW(&message) };
    }
}
#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    #[test]
    fn the_frame_is_thin_and_the_pill_sits_inside_the_display() {
        for (w, h, dpi) in [(1920, 1080, 96), (2560, 1600, 144), (800, 600, 96)] {
            let [top, bottom, left, right, label] = layout(w, h, dpi);
            let edge = top.3;
            assert_eq!(edge, 2 * dpi / 96);
            assert_eq!(top, (0, 0, w, edge));
            assert_eq!(bottom, (0, h - edge, w, edge));
            assert_eq!((left.0, left.2, right.0 + right.2), (0, edge, w));
            assert_eq!(left.1 + left.3, h - edge);
            assert!(label.1 > edge, "below the frame");
            // Short words give a short pill; long words never leave the display.
            for text_w in [40, 300, 5000] {
                let (x, _, width, height) = pill(w, dpi, text_w);
                assert!(x >= 0 && x + width <= w && width >= height, "{w} {text_w}");
                assert_eq!(x, (w - width) / 2);
            }
            assert!(pill(w, dpi, 40).2 < pill(w, dpi, 300).2);
        }
    }
    #[test]
    fn each_state_has_its_own_colour_and_few_words() {
        let all = [Sign::View, Sign::Control, Sign::Paused];
        for sign in all {
            assert_eq!(sign_of(number_of(sign)), sign);
            let (main, hint) = words(sign, None, None);
            assert!(!main.is_empty() && !hint.is_empty());
            assert!(main.len() + hint.len() < 60, "{main} {hint}");
            for other in all {
                assert!(other == sign || colour(other) != colour(sign));
            }
        }
        // The key that stops it is named while the agent can act or look.
        assert_eq!(words(Sign::Control, None, None).1, "Ctrl+Alt+Esc stops");
        assert_eq!(words(Sign::View, None, None).1, "Ctrl+Alt+Esc stops");
        // The agent is named as the person knows it, when the app said its name.
        let named = |sign, asks| words(sign, Some("implementer-1"), asks).0;
        assert_eq!(
            named(Sign::Control, None),
            "implementer-1 is using your computer now"
        );
        assert_eq!(
            named(Sign::View, None),
            "implementer-1 can see your screen now"
        );
        assert_eq!(named(Sign::Paused, None), "implementer-1 is paused");
        assert_eq!(
            named(Sign::Paused, Some("Notepad.exe")),
            "Paused: implementer-1 asks to use Notepad.exe"
        );
        assert_eq!(
            words(Sign::Control, None, None).0,
            "An AI agent is using your computer now"
        );
        // A question names the program, so the person knows why it stopped.
        assert_eq!(
            words(Sign::Paused, None, Some("Notepad.exe")).0,
            "Paused: the agent asks to use Notepad.exe"
        );
        assert_eq!(words(Sign::Paused, None, None).0, "The agent is paused");
        assert_eq!(
            words(Sign::None, None, None),
            (String::new(), String::new())
        );
        assert_eq!(sign_of(number_of(Sign::None)), Sign::None);
    }
    /// The model must never see the mark, and a click must never hit it.
    #[test]
    #[ignore = "draws the mark on the real desktop for a few seconds"]
    fn the_mark_is_on_the_screen_but_not_in_a_capture_and_takes_no_click() {
        let state = Arc::new(Mutex::new(State::default()));
        show(Arc::downgrade(&state));
        state.lock().unwrap().user = Some("s".into());
        state.lock().unwrap().leases.push(Lease {
            session: "s".into(),
            agent: Some("implementer-1".into()),
            control: true,
            expires: Instant::now() + Duration::from_secs(60),
            generation: "g".into(),
            observation: None,
            used: false,
            keep: false,
            apps: vec![],
            denied: vec![],
            request: None,
            calls: 1,
            last_call: None,
        });
        std::thread::sleep(Duration::from_millis(1500));
        let label = LABEL.load(Ordering::Relaxed);
        assert_ne!(label, 0, "the mark was opened");
        unsafe {
            assert_ne!(IsWindowVisible(label as HWND), 0);
            SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let (w, h) = (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
            // Clicks go to whatever is below: the mark is never what a point hits.
            let mut place: RECT = std::mem::zeroed();
            GetWindowRect(label as HWND, &mut place);
            let middle = (
                (place.left + place.right) / 2,
                (place.top + place.bottom) / 2,
            );
            // The pill is as wide as its words, not a bar across the display.
            assert!(place.right - place.left < w / 2);
            for point in [(1, 1), middle, (w - 1, h / 2), (w / 2, h - 1)] {
                let hit = WindowFromPoint(POINT {
                    x: point.0,
                    y: point.1,
                });
                assert_ne!(crate::windows::class_of(hit), "OpenWorkerScreenSign");
            }
            assert_ne!(GetForegroundWindow() as usize, label);
            // A capture of the top edge holds none of the frame's blue.
            let screen = GetDC(null_mut());
            let memory = CreateCompatibleDC(screen);
            let bitmap = CreateCompatibleBitmap(screen, w, 4);
            let before = SelectObject(memory, bitmap);
            assert_ne!(
                BitBlt(memory, 0, 0, w, 4, screen, 0, 0, SRCCOPY | CAPTUREBLT),
                0
            );
            let mut blue = 0;
            for x in (0..w).step_by(7) {
                let pixel = GetPixel(memory, x, 1);
                let (r, g, b) = (pixel & 255, pixel >> 8 & 255, pixel >> 16 & 255);
                if b > 200 && r < 90 && (110..170).contains(&g) {
                    blue += 1;
                }
            }
            SelectObject(memory, before);
            DeleteObject(bitmap);
            DeleteDC(memory);
            ReleaseDC(null_mut(), screen);
            assert!(
                blue < w / 7 / 4,
                "{blue} blue pixels of {} in the capture",
                w / 7
            );
        }
        // Paused while it works, then ended: the mark changes and goes away.
        state.lock().unwrap().holds.push("s".into());
        std::thread::sleep(Duration::from_millis(1200));
        assert_eq!(LOOK.load(Ordering::Relaxed), number_of(Sign::Paused));
        assert_eq!(WORDS.lock().unwrap().0, "implementer-1 is paused");
        state.lock().unwrap().end("stopped");
        std::thread::sleep(Duration::from_millis(900));
        assert_eq!(LABEL.load(Ordering::Relaxed), 0, "the mark is gone");
    }
}
