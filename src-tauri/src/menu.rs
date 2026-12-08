// macOS app chrome: the menu bar, and the system text assistance Loupe switches off.
use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// The menu bar. Settings, Query History and Close Page only tell the UI (event "menu", payload "settings",
/// "history" or "close-page"); everything else is a predefined native item, so Copy, Paste and Select All keep
/// working inside inputs and the SQL editor. Edit has no Spelling or Substitutions submenu on purpose.
/// ⌘W closes the page in front, as in a browser; ⇧⌘W closes the window.
pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let settings = MenuItem::with_id(app, "settings", "Settings\u{2026}", true, Some("CmdOrCtrl+,"))?;
    let history = MenuItem::with_id(app, "history", "Query History", true, Some("CmdOrCtrl+Y"))?;
    let close_page = MenuItem::with_id(app, "close-page", "Close Page", true, Some("CmdOrCtrl+W"))?;
    let close_window = MenuItem::with_id(app, "close-window", "Close Window", true, Some("CmdOrCtrl+Shift+W"))?;
    // Not the predefined Quit: that one terminates at once, and quitting with transactions open asks first (lib.rs run).
    let quit = MenuItem::with_id(app, "quit", "Quit Loupe", true, Some("CmdOrCtrl+Q"))?;
    Menu::with_items(
        app,
        &[
            &Submenu::with_items(
                app,
                "Loupe",
                true,
                &[
                    &PredefinedMenuItem::about(app, Some("About Loupe"), None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &settings,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::services(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::hide(app, None)?,
                    &PredefinedMenuItem::hide_others(app, None)?,
                    &PredefinedMenuItem::show_all(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &quit,
                ],
            )?,
            &Submenu::with_items(
                app,
                "Edit",
                true,
                &[
                    &PredefinedMenuItem::undo(app, None)?,
                    &PredefinedMenuItem::redo(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::cut(app, None)?,
                    &PredefinedMenuItem::copy(app, None)?,
                    &PredefinedMenuItem::paste(app, None)?,
                    &PredefinedMenuItem::select_all(app, None)?,
                ],
            )?,
            &Submenu::with_items(app, "View", true, &[&history, &PredefinedMenuItem::separator(app)?, &PredefinedMenuItem::fullscreen(app, Some("Enter Full Screen"))?])?,
            &Submenu::with_items(app, "Window", true, &[&close_page, &close_window, &PredefinedMenuItem::separator(app)?, &PredefinedMenuItem::minimize(app, None)?, &PredefinedMenuItem::maximize(app, Some("Zoom"))?])?,
        ],
    )
}

pub fn on_event<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    let id: &str = event.id().as_ref();
    if id == "settings" || id == "history" || id == "close-page" {
        let _ = app.emit("menu", id);
    } else if id == "close-window" {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.close();
        }
    }
}

/// Smart quotes and dashes, spelling and grammar checks, autocorrect, text replacement, automatic
/// capitalization, period substitution and completion: all off, so the SQL editor and every field keep
/// exactly what was typed.
#[cfg(target_os = "macos")]
const TEXT_ASSIST: [&str; 13] = [
    "NSAutomaticQuoteSubstitutionEnabled",
    "NSAutomaticDashSubstitutionEnabled",
    "NSAutomaticSpellingCorrectionEnabled",
    "NSAutomaticTextReplacementEnabled",
    "NSAutomaticCapitalizationEnabled",
    "NSAutomaticPeriodSubstitutionEnabled",
    "NSAutomaticTextCompletionEnabled",
    "WebContinuousSpellCheckingEnabled",
    "WebGrammarCheckingEnabled",
    "WebAutomaticSpellingCorrectionEnabled",
    "WebAutomaticQuoteSubstitutionEnabled",
    "WebAutomaticDashSubstitutionEnabled",
    "WebAutomaticTextReplacementEnabled",
];

/// Call before the webview exists. Written to the app's own defaults domain, which wins over anything
/// the user set globally (registering defaults would not).
#[cfg(target_os = "macos")]
pub fn disable_text_assistance() {
    use objc2_foundation::{NSString, NSUserDefaults};
    let defaults = NSUserDefaults::standardUserDefaults();
    for key in TEXT_ASSIST {
        defaults.setBool_forKey(false, &NSString::from_str(key));
    }
}

#[cfg(not(target_os = "macos"))]
pub fn disable_text_assistance() {}

/// The Mac's region format (System Settings › General › Language & Region), for dates and times in the interface:
/// `AppleLocale` as macOS writes it ("en_US", "en_GB@rg=sazzzz") and whether the 12- or 24-hour clock was forced.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Region {
    locale: Option<String>,
    force24: bool,
    force12: bool,
}

#[tauri::command]
pub fn region_format() -> Region {
    #[cfg(target_os = "macos")]
    {
        use objc2_foundation::{NSString, NSUserDefaults};
        let d = NSUserDefaults::standardUserDefaults();
        let locale = d.stringForKey(&NSString::from_str("AppleLocale")).map(|s| s.to_string());
        Region { locale, force24: d.boolForKey(&NSString::from_str("AppleICUForce24HourTime")), force12: d.boolForKey(&NSString::from_str("AppleICUForce12HourTime")) }
    }
    #[cfg(not(target_os = "macos"))]
    Region { locale: None, force24: false, force12: false }
}
