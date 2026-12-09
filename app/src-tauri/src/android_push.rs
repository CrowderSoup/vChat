//! JNI entry points for `com.crowdersoup.vchat.push.PushBridge`
//! (app/plugins/push). The messaging service calls these with no window
//! open; a panic must never cross into Java, so each is caught.

use jni::objects::{JClass, JObject, JString};
use jni::sys::jstring;
use jni::JNIEnv;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;

fn string(env: &mut JNIEnv, value: &JString) -> String {
    env.get_string(value).map(Into::into).unwrap_or_default()
}

#[no_mangle]
pub extern "system" fn Java_com_crowdersoup_vchat_push_PushBridge_onWake<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    data_dir: JString<'local>,
    since: JString<'local>,
) -> jstring {
    crate::init_logging();
    let dir = PathBuf::from(string(&mut env, &data_dir));
    let since = string(&mut env, &since);
    let json =
        catch_unwind(AssertUnwindSafe(|| crate::background::on_wake(&dir, &since))).unwrap_or_else(|_| "{}".into());
    env.new_string(json)
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

/// A photo to save after a wake (one of onWake's "saves"): its file's
/// path, or "" if it can't be had.
#[no_mangle]
pub extern "system" fn Java_com_crowdersoup_vchat_push_PushBridge_photoFile<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    data_dir: JString<'local>,
    message: JString<'local>,
    index: jni::sys::jint,
) -> jstring {
    let dir = PathBuf::from(string(&mut env, &data_dir));
    let message = string(&mut env, &message);
    let path = catch_unwind(AssertUnwindSafe(|| {
        crate::background::photo_file(&dir, &message, index.max(0) as usize)
    }))
    .ok()
    .flatten()
    .unwrap_or_default();
    env.new_string(path)
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_com_crowdersoup_vchat_push_PushBridge_onNewToken<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    data_dir: JString<'local>,
    token: JString<'local>,
) {
    let dir = PathBuf::from(string(&mut env, &data_dir));
    let token = string(&mut env, &token);
    let _ = catch_unwind(AssertUnwindSafe(|| crate::background::on_new_token(&dir, &token)));
}

/// Kotlin's `DeviceKeys` (the Keystore signing key), for Rust to sign with.
#[no_mangle]
pub extern "system" fn Java_com_crowdersoup_vchat_push_PushBridge_registerKeys<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    keys: JObject<'local>,
) {
    let _ = catch_unwind(AssertUnwindSafe(|| crate::android_keys::register(&mut env, &keys)));
}

/// Reply from a notification: queue it and send now. JSON
/// `{"sent": bool, "notice": Notice|null}`: once the server has it, the
/// chat's conversation with the reply in it, for Kotlin to repost (`since`:
/// where the showing notification starts). Not sent leaves it in the outbox
/// for the next sync.
#[no_mangle]
pub extern "system" fn Java_com_crowdersoup_vchat_push_PushBridge_reply<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    data_dir: JString<'local>,
    chat: JString<'local>,
    text: JString<'local>,
    since: JString<'local>,
) -> jstring {
    crate::init_logging();
    let dir = PathBuf::from(string(&mut env, &data_dir));
    let chat = string(&mut env, &chat);
    let text = string(&mut env, &text);
    let since = string(&mut env, &since);
    let result = catch_unwind(AssertUnwindSafe(|| {
        crate::core::with(&dir, |client| {
            let queued = client.queue_text(&chat, &text)?;
            let changed = client.flush_outbox()?;
            if !changed.iter().any(|m| m.id == queued.id && m.state == "sent") {
                return Ok(None);
            }
            // Sent, even if the conversation can't be read back (then Kotlin
            // just clears the notification).
            Ok(Some(crate::background::replied_notice(client, &chat, &since, &queued.id).ok()))
        })
    }));
    let json = match result {
        Ok(Ok(Some(notice))) => serde_json::json!({ "sent": true, "notice": notice }),
        Ok(Ok(None)) => serde_json::json!({ "sent": false, "notice": null }),
        Ok(Err(e)) => {
            log::warn!("reply failed: {e}");
            serde_json::json!({ "sent": false, "notice": null })
        }
        Err(_) => serde_json::json!({ "sent": false, "notice": null }),
    };
    env.new_string(json.to_string())
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_com_crowdersoup_vchat_push_PushBridge_markRead<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    data_dir: JString<'local>,
    chat: JString<'local>,
) {
    let dir = PathBuf::from(string(&mut env, &data_dir));
    let chat = string(&mut env, &chat);
    let _ = catch_unwind(AssertUnwindSafe(|| crate::core::with(&dir, |client| client.mark_read(&chat))));
}
