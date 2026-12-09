//! vChat's suggested actions on Android (design screens 13 and 16).
//!
//! The Kotlin side (android/, `ActionsPlugin`) finds dates, addresses and
//! the like in a received message with Google ML Kit's entity extraction,
//! which runs on the phone (the message never leaves it), and opens Android's
//! own new-event screen and Maps. The app's Rust calls it through [`Actions`].
//!
//! On other platforms nothing is found and the calendar isn't offered.

use serde::{Deserialize, Serialize};
use tauri::{plugin::TauriPlugin, Runtime};

#[cfg(target_os = "android")]
use tauri::{plugin::PluginHandle, Manager};

/// Something found in a message: where (UTF-16 offsets, as the page counts),
/// what kind ("datetime", "address", "phone", "tracking", …), and for a date
/// the moment it means and how precise that is ("day", "hour", "minute", …).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Found {
    #[serde(rename = "type")]
    pub kind: String,
    pub start: u32,
    pub end: u32,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub datetime_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub granularity: Option<String>,
}

/// What a message holds. `ready` is false while the model is still
/// downloading (ask again later) and wherever there is no model at all.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Extracted {
    pub entities: Vec<Found>,
    pub ready: bool,
}

/// A new calendar event, for the person to check and save.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewEvent {
    pub title: String,
    pub begin_ms: Option<i64>,
    pub end_ms: Option<i64>,
    pub all_day: bool,
    pub location: Option<String>,
    pub description: Option<String>,
}

/// The Android side, from the app's Rust. Every call blocks until Kotlin
/// answers, so call it off the main thread.
pub struct Actions<R: Runtime> {
    #[cfg(target_os = "android")]
    handle: PluginHandle<R>,
    #[cfg(not(target_os = "android"))]
    _marker: std::marker::PhantomData<fn() -> R>,
}

#[cfg(target_os = "android")]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExtractArgs<'a> {
    text: &'a str,
    reference_time_ms: i64,
}

#[cfg(target_os = "android")]
impl<R: Runtime> Actions<R> {
    pub fn extract(&self, text: &str, reference_time_ms: i64) -> Extracted {
        self.handle
            .run_mobile_plugin::<Extracted>("extract", ExtractArgs { text, reference_time_ms })
            .unwrap_or_default()
    }

    pub fn calendar_supported(&self) -> bool {
        true
    }

    pub fn open_calendar(&self, event: &NewEvent) -> Result<(), String> {
        self.handle
            .run_mobile_plugin::<serde::de::IgnoredAny>("openCalendar", event)
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    pub fn open_map(&self, address: &str) -> Result<(), String> {
        self.handle
            .run_mobile_plugin::<serde::de::IgnoredAny>(
                "openMap",
                std::collections::HashMap::from([("address", address)]),
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

#[cfg(not(target_os = "android"))]
impl<R: Runtime> Actions<R> {
    /// No on-device model here: nothing found (the phrase rules in the page
    /// still offer Add task).
    pub fn extract(&self, _text: &str, _reference_time_ms: i64) -> Extracted {
        Extracted {
            entities: Vec::new(),
            ready: true,
        }
    }

    pub fn calendar_supported(&self) -> bool {
        false
    }

    pub fn open_calendar(&self, _event: &NewEvent) -> Result<(), String> {
        Err("Adding to the calendar is Android-only".into())
    }

    /// The caller opens a maps search in the browser instead.
    pub fn open_map(&self, _address: &str) -> Result<(), String> {
        Err("no maps app here".into())
    }
}

pub trait ActionsExt<R: Runtime> {
    fn actions(&self) -> &Actions<R>;
}

impl<R: Runtime, T: tauri::Manager<R>> ActionsExt<R> for T {
    fn actions(&self) -> &Actions<R> {
        self.state::<Actions<R>>().inner()
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("vchat-actions")
        .setup(|app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin("com.crowdersoup.vchat.actions", "ActionsPlugin")?;
                app.manage(Actions { handle });
            }
            #[cfg(not(target_os = "android"))]
            {
                use tauri::Manager as _;
                app.manage(Actions::<R> {
                    _marker: std::marker::PhantomData,
                });
            }
            Ok(())
        })
        .build()
}
