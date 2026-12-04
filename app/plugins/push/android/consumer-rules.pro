# Rust calls these by name over JNI (app/src-tauri/src/android_push.rs,
# android_keys.rs), so the release build's shrinker must keep their names.
-keep class com.crowdersoup.vchat.push.PushBridge { *; }
-keep class com.crowdersoup.vchat.push.DeviceKeys { *; }
-keep class com.crowdersoup.vchat.push.VchatMessagingService
