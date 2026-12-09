//! vChat's Android push plugin.
//!
//! The Kotlin side (android/) has three parts:
//! - `PushPlugin`: the FCM registration token and the notification permission,
//!   called from the app's Rust through [`Push`].
//! - `VchatMessagingService`: receives FCM wake-ups even when the app is
//!   closed, calls into the app's Rust (`PushBridge`, JNI, implemented in the
//!   app crate) to fetch what's waiting, and posts the notifications.
//! - `Notifications`: the channel, and the lock-screen version with no content
//!   (previews off by default, plan decision 11).
//!
//! On other platforms the plugin does nothing.

#[cfg(target_os = "android")]
use serde::Deserialize;
use tauri::{plugin::TauriPlugin, Runtime};

#[cfg(target_os = "android")]
use tauri::{plugin::PluginHandle, Manager};

#[cfg(target_os = "android")]
#[derive(Debug, Deserialize)]
struct TokenResponse {
    token: String,
}

#[cfg(target_os = "android")]
#[derive(Debug, Deserialize)]
struct OpenChatResponse {
    chat: String,
}

#[cfg(target_os = "android")]
#[derive(Debug, Deserialize)]
struct FontScaleResponse {
    scale: f64,
}

#[cfg(target_os = "android")]
#[derive(Debug, Deserialize)]
struct PermissionResponse {
    granted: bool,
}

/// The Android side, from the app's Rust. Every call blocks until Kotlin
/// answers, so call it off the main thread.
pub struct Push<R: Runtime> {
    #[cfg(target_os = "android")]
    handle: PluginHandle<R>,
    #[cfg(not(target_os = "android"))]
    _marker: std::marker::PhantomData<fn() -> R>,
}

#[cfg(target_os = "android")]
impl<R: Runtime> Push<R> {
    /// This install's FCM registration token.
    pub fn token(&self) -> Result<String, String> {
        self.handle
            .run_mobile_plugin::<TokenResponse>("token", ())
            .map(|r| r.token)
            .map_err(|e| e.to_string())
    }

    /// Whether notifications may be shown.
    pub fn permission(&self) -> Result<bool, String> {
        self.handle
            .run_mobile_plugin::<PermissionResponse>("permission", ())
            .map(|r| r.granted)
            .map_err(|e| e.to_string())
    }

    /// Save a photo file into the gallery (Pictures/vChat).
    pub fn save_image(&self, path: &std::path::Path) -> Result<(), String> {
        self.handle
            .run_mobile_plugin::<serde::de::IgnoredAny>(
                "saveImage",
                std::collections::HashMap::from([("path", path.to_string_lossy().to_string())]),
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    /// The chat a tapped notification asked to open, once.
    pub fn take_open_chat(&self) -> Option<String> {
        self.handle
            .run_mobile_plugin::<OpenChatResponse>("takeOpenChat", ())
            .ok()
            .map(|r| r.chat)
            .filter(|c| !c.is_empty())
    }

    /// Android's font size setting as a multiplier (1.0 if unknown).
    pub fn font_scale(&self) -> f64 {
        self.handle
            .run_mobile_plugin::<FontScaleResponse>("fontScale", ())
            .map(|r| r.scale)
            .ok()
            .filter(|s| s.is_finite() && *s > 0.0)
            .unwrap_or(1.0)
    }

    /// Ask for the notification permission (Android 13+). Returns at once;
    /// check `permission` again when the app comes back to the front.
    pub fn request_permission(&self) -> Result<(), String> {
        self.handle
            .run_mobile_plugin::<serde::de::IgnoredAny>("requestPermission", ())
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

#[cfg(not(target_os = "android"))]
impl<R: Runtime> Push<R> {
    pub fn token(&self) -> Result<String, String> {
        Err("push is Android-only for now".into())
    }
    pub fn permission(&self) -> Result<bool, String> {
        Ok(false)
    }
    pub fn request_permission(&self) -> Result<(), String> {
        Ok(())
    }
    pub fn take_open_chat(&self) -> Option<String> {
        None
    }
    pub fn font_scale(&self) -> f64 {
        1.0
    }
    pub fn save_image(&self, _path: &std::path::Path) -> Result<(), String> {
        Err("saving to the gallery is Android-only for now".into())
    }
}

pub trait PushExt<R: Runtime> {
    fn push(&self) -> &Push<R>;
}

impl<R: Runtime, T: tauri::Manager<R>> PushExt<R> for T {
    fn push(&self) -> &Push<R> {
        self.state::<Push<R>>().inner()
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("vchat-push")
        .setup(|app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin("com.crowdersoup.vchat.push", "PushPlugin")?;
                app.manage(Push { handle });
            }
            #[cfg(not(target_os = "android"))]
            {
                use tauri::Manager as _;
                app.manage(Push::<R> {
                    _marker: std::marker::PhantomData,
                });
            }
            Ok(())
        })
        .build()
}
