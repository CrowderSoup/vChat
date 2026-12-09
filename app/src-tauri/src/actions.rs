//! Suggested actions (design screens 13 and 16): what's found in a received
//! message, on the phone (app/plugins/actions), and the calendar and Maps.
//! Nothing here touches the network: the text stays on the device, and
//! nothing happens until the person taps.

use crate::{failure, main_window, Failure};
use tauri::{Manager, WebviewWindow};
use tauri_plugin_vchat_actions::{ActionsExt, Extracted, NewEvent};

/// Dates, addresses and the like in a message. `ready` false: the model is
/// still downloading, ask again later.
#[tauri::command(rename_all = "snake_case")]
pub async fn extract_entities(window: WebviewWindow, text: String, reference_time_ms: i64) -> Result<Extracted, Failure> {
    main_window(&window)?;
    if text.len() > 5_000 {
        return Ok(Extracted {
            entities: Vec::new(),
            ready: true,
        });
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || app.actions().extract(&text, reference_time_ms))
        .await
        .map_err(|_| failure("Something went wrong"))
}

/// Android's new-event screen, filled in; the person saves it there.
#[tauri::command(rename_all = "snake_case")]
#[allow(clippy::too_many_arguments)]
pub async fn open_calendar(
    window: WebviewWindow,
    title: String,
    begin_ms: Option<i64>,
    end_ms: Option<i64>,
    all_day: bool,
    location: Option<String>,
    description: Option<String>,
) -> Result<(), Failure> {
    main_window(&window)?;
    let event = NewEvent {
        title: title.chars().take(200).collect(),
        begin_ms,
        end_ms,
        all_day,
        location,
        description,
    };
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || app.actions().open_calendar(&event))
        .await
        .map_err(|_| failure("Something went wrong"))?
        .map_err(|_| failure("Couldn't open the calendar"))
}

/// An address in Maps; where there's no maps app (a computer), a maps
/// search in the browser.
#[tauri::command]
pub async fn open_map(window: WebviewWindow, address: String) -> Result<(), Failure> {
    main_window(&window)?;
    let address: String = address.trim().chars().take(300).collect();
    if address.is_empty() {
        return Err(failure("No address"));
    }
    let app = window.app_handle().clone();
    let place = address.clone();
    let opened = tauri::async_runtime::spawn_blocking(move || app.actions().open_map(&place))
        .await
        .map_err(|_| failure("Something went wrong"))?;
    if opened.is_ok() {
        return Ok(());
    }
    let url = maps_search(&address);
    crate::open(&window, &url).map_err(|_| failure("Couldn't open the browser"))
}

fn maps_search(address: &str) -> String {
    reqwest::Url::parse_with_params(
        "https://www.google.com/maps/search/",
        &[("api", "1"), ("query", address)],
    )
    .map(|u| u.to_string())
    .unwrap_or_else(|_| "https://www.google.com/maps/".into())
}

#[cfg(test)]
mod tests {
    #[test]
    fn maps_search_is_encoded() {
        assert_eq!(
            super::maps_search("2140 Oak St & 3rd"),
            "https://www.google.com/maps/search/?api=1&query=2140+Oak+St+%26+3rd"
        );
    }
}
