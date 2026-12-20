//! Liquid Glass (Theme Studio). The window's own material sits behind a transparent webview: on macOS 26 and
//! later an NSGlassEffectView in its Regular style, on older versions the sidebar NSVisualEffectView (Tauri falls back
//! by itself). The page lays the theme's colours over it (src/styles/glass.css). Reduce Transparency and Increase
//! Contrast keep the window opaque; the page asks again whenever the window regains focus, so changing either takes
//! effect on return.
use serde::Serialize;
use std::sync::Mutex;
use tauri::window::{Color, Effect, EffectsBuilder};
use tauri::WebviewWindow;

#[derive(Serialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Material {
    /// Not asked for: the window is opaque, as without the setting.
    Off = 0,
    /// Asked for, but Reduce Transparency or Increase Contrast is on: opaque.
    Reduced = 1,
    /// NSGlassEffectView (macOS 26+).
    Glass = 2,
    /// NSVisualEffectView, sidebar material (older macOS).
    Vibrancy = 3,
}

/// What the window shows now (and whether in the Clear style), so asking again with nothing changed (every focus)
/// touches nothing.
static APPLIED: Mutex<Option<(Material, bool)>> = Mutex::new(None);

/// Regular, untinted: it adapts its own brightness to what is behind the window (a light desktop is dimmed under a dark
/// window, a dark one lifted under a light window) and keeps the desktop's colours, so the page's theme tints read the
/// same over any desktop. The Clear style does not adapt: a dark theme over a light desktop needed the glass tinted
/// nearly opaque to stay readable. A tint on Regular only greys it.
///
/// `clear`: a Theme Studio material is on screen. It sets its own blur, saturation and brightness over the glass (a
/// backdrop filter in the page, which samples this view), so it asks for the Clear style, the one that blurs least and
/// leaves the most to that filter. Not async: Tauri runs it on the main thread, where AppKit has to be called.
#[tauri::command]
pub fn set_glass(window: WebviewWindow, on: bool, clear: Option<bool>) -> Material {
    let clear = clear.unwrap_or(false);
    let state = if !on {
        Material::Off
    } else if wants_opaque() {
        Material::Reduced
    } else if macos_major() >= 26 {
        Material::Glass
    } else {
        Material::Vibrancy
    };
    let mut applied = APPLIED.lock().unwrap();
    if *applied == Some((state, clear)) || (applied.is_none() && state == Material::Off) {
        return state;
    }
    *applied = Some((state, clear));
    let glass = matches!(state, Material::Glass | Material::Vibrancy);
    set_opaque(&window, !glass);
    if glass {
        // Nearly clear, never fully: AppKit treats a window whose background colour has zero alpha as drawing its own
        // shape and stops giving the window server the window's corner radii (they read 0). The window then lost its
        // native corners in everything that asks for them (Vela's border drew square corners around Loupe). 1/255 of
        // black under the glass is invisible and keeps the system shape.
        let _ = window.set_background_color(Some(Color(0, 0, 0, 1)));
        // The first effect the system supports wins.
        let fx = EffectsBuilder::new().effect(if clear { Effect::LiquidGlassClear } else { Effect::LiquidGlassRegular }).effect(Effect::Sidebar);
        let _ = window.set_effects(fx.build());
    } else {
        // The page sets the opaque background colour of its theme again (src/data/settings.ts).
        let _ = window.set_effects(None);
    }
    state
}

#[cfg(target_os = "macos")]
fn set_opaque(window: &WebviewWindow, opaque: bool) {
    use objc2::{msg_send, runtime::AnyObject};
    if let Ok(ns) = window.ns_window() {
        // SAFETY: a live NSWindow, on the main thread.
        unsafe {
            let _: () = msg_send![ns as *mut AnyObject, setOpaque: opaque];
        }
    }
}
#[cfg(not(target_os = "macos"))]
fn set_opaque(_: &WebviewWindow, _: bool) {}

/// The Mac's accessibility display settings that ask for solid surfaces. A development build can be told they are on
/// (LOUPE_QA_OPAQUE), so the opaque path is testable without changing the developer's own settings.
#[cfg(target_os = "macos")]
fn wants_opaque() -> bool {
    if cfg!(debug_assertions) && std::env::var_os("LOUPE_QA_OPAQUE").is_some() {
        return true;
    }
    use objc2::{class, msg_send, runtime::AnyObject};
    // SAFETY: NSWorkspace.sharedWorkspace always exists in an AppKit app.
    unsafe {
        let ws: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
        let reduce: bool = msg_send![ws, accessibilityDisplayShouldReduceTransparency];
        let contrast: bool = msg_send![ws, accessibilityDisplayShouldIncreaseContrast];
        reduce || contrast
    }
}
#[cfg(not(target_os = "macos"))]
fn wants_opaque() -> bool {
    true
}

#[cfg(target_os = "macos")]
fn macos_major() -> u32 {
    let mut buf = [0u8; 32];
    let mut len = buf.len();
    // SAFETY: the buffer and its length describe each other; the kernel writes a NUL-terminated string.
    let ok = unsafe { libc::sysctlbyname(c"kern.osproductversion".as_ptr(), buf.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0) } == 0;
    let s = if ok { std::str::from_utf8(&buf[..len.saturating_sub(1)]).unwrap_or("") } else { "" };
    s.split('.').next().and_then(|m| m.parse().ok()).unwrap_or(0)
}
#[cfg(not(target_os = "macos"))]
fn macos_major() -> u32 {
    0
}
