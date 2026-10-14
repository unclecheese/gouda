// Adapted from acorn's notifications.rs and its show_notification and set_badge commands
// (apps/desktop/src-tauri/src/{notifications,commands}.rs @ 4311a678e).
use tauri::{AppHandle, Emitter, Manager};

/// What the renderer hears when a banner is clicked, with the tag it was shown with.
pub const ACTIVATED: &str = "notification-activated";

/// Shows a banner. A click on it brings Gouda forward and emits `ACTIVATED` with `tag`. False when macOS
/// won't take it.
#[cfg(target_os = "macos")]
pub fn show(app: AppHandle, title: String, body: String, tag: String) -> bool {
    use mac_notification_sys::Notification;

    // A bare dev binary has no identity macOS can post as. Borrow an installed Gouda's, else Terminal's.
    let identity = if tauri::is_dev() {
        mac_notification_sys::get_bundle_identifier("Gouda").unwrap_or_else(|| "com.apple.Terminal".into())
    } else {
        app.config().identifier.clone()
    };
    if mac_notification_sys::set_application(&identity).is_err() {
        return false;
    }
    // macOS answers through the notification's own wait, so each banner waits off the main thread
    // and keeps its own tag.
    std::thread::Builder::new()
        .name("notification-response".into())
        .spawn(move || {
            let response = mac_notification_sys::send_notification(&title, None, &body, Some(Notification::new().wait_for_click(true)));
            let Some(tag) = response.ok().and_then(|response| clicked(tag, response)) else {
                return;
            };
            let activated = app.clone();
            let _ = app.run_on_main_thread(move || {
                crate::show_main_window(&activated);
                let _ = activated.emit_to("main", ACTIVATED, tag);
            });
        })
        .is_ok()
}

#[cfg(not(target_os = "macos"))]
pub fn show(app: AppHandle, title: String, body: String, _tag: String) -> bool {
    use tauri_plugin_notification::NotificationExt;
    app.notification().builder().title(title).body(body).show().is_ok()
}

/// The tag when the banner itself was clicked. Dismissing it, or a button on it, isn't a request to go there.
#[cfg(target_os = "macos")]
fn clicked(tag: String, response: mac_notification_sys::NotificationResponse) -> Option<String> {
    (response == mac_notification_sys::NotificationResponse::Click).then_some(tag)
}

/// The number on the Dock icon, or none.
pub fn set_badge(app: &AppHandle, count: Option<i64>) {
    if let Some(window) = app.get_window("main") {
        let _ = window.set_badge_count(count);
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::clicked;
    use mac_notification_sys::NotificationResponse;

    #[test]
    fn only_a_click_on_the_banner_goes_to_its_session() {
        assert_eq!(clicked("s1".into(), NotificationResponse::Click), Some("s1".into()));
        for response in [
            NotificationResponse::None,
            NotificationResponse::CloseButton("Close".into()),
            NotificationResponse::ActionButton("Other".into()),
            NotificationResponse::Reply("Text".into()),
        ] {
            assert_eq!(clicked("s1".into(), response), None);
        }
    }
}
