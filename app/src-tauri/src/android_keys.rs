//! The Android Keystore signing key, through Kotlin's `DeviceKeys`
//! (app/plugins/push): `ensureKey()Z`, `publicKey()[B` (uncompressed SEC1),
//! `sign([B)[B` (DER ECDSA, SHA-256), `delete()V`.
//!
//! Kotlin hands Rust a `DeviceKeys` object (`PushBridge.registerKeys`) when
//! the app's plugin loads and when the push service wakes. Rust keeps it as a
//! global reference with the JavaVM, so any thread can call it: calling an
//! object's methods needs no class lookup (which fails on native threads).

use jni::objects::{GlobalRef, JByteArray, JObject, JValue};
use jni::{JNIEnv, JavaVM};
use openmls_traits::signatures::{Signer, SignerError};
use openmls_traits::types::SignatureScheme;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use vchat_core::DeviceSigner;

static KEYS: Mutex<Option<(JavaVM, GlobalRef)>> = Mutex::new(None);

pub fn register(env: &mut JNIEnv, keys: &JObject) {
    let (Ok(vm), Ok(global)) = (env.get_java_vm(), env.new_global_ref(keys)) else {
        log::error!("couldn't keep DeviceKeys");
        return;
    };
    *KEYS.lock().unwrap_or_else(|e| e.into_inner()) = Some((vm, global));
}

fn call<T>(f: impl FnOnce(&mut JNIEnv, &JObject) -> jni::errors::Result<T>) -> Result<T, String> {
    let guard = KEYS.lock().unwrap_or_else(|e| e.into_inner());
    let (vm, keys) = guard.as_ref().ok_or("device keys aren't ready")?;
    let mut env = vm.attach_current_thread().map_err(|e| e.to_string())?;
    let result = f(&mut env, keys.as_obj());
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_describe();
        let _ = env.exception_clear();
        return Err("the keystore refused".into());
    }
    result.map_err(|e| e.to_string())
}

fn bytes(env: &mut JNIEnv, value: jni::objects::JValueOwned) -> jni::errors::Result<Vec<u8>> {
    let array = JByteArray::from(value.l()?);
    env.convert_byte_array(&array)
}

pub struct KeystoreSigner {
    public: Vec<u8>,
}

impl KeystoreSigner {
    /// The key, made the first time. Waits briefly for Kotlin to register
    /// `DeviceKeys` (the plugin loads with the window).
    pub fn open() -> Result<Self, String> {
        let deadline = Instant::now() + Duration::from_secs(10);
        while KEYS.lock().map(|k| k.is_none()).unwrap_or(true) {
            if Instant::now() > deadline {
                return Err("device keys aren't ready".into());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let hardware = call(|env, keys| env.call_method(keys, "ensureKey", "()Z", &[])?.z())?;
        log::info!("signing key ready (hardware-backed: {hardware})");
        let public = call(|env, keys| {
            let value = env.call_method(keys, "publicKey", "()[B", &[])?;
            bytes(env, value)
        })?;
        if public.len() != 65 || public[0] != 0x04 {
            return Err("the keystore's public key isn't P-256".into());
        }
        Ok(Self { public })
    }
}

impl Signer for KeystoreSigner {
    fn sign(&self, payload: &[u8]) -> Result<Vec<u8>, SignerError> {
        call(|env, keys| {
            let input = env.byte_array_from_slice(payload)?;
            let value = env.call_method(keys, "sign", "([B)[B", &[JValue::Object(&input)])?;
            bytes(env, value)
        })
        .map_err(|_| SignerError::SigningError)
    }

    fn signature_scheme(&self) -> SignatureScheme {
        SignatureScheme::ECDSA_SECP256R1_SHA256
    }
}

impl DeviceSigner for KeystoreSigner {
    fn public_key(&self) -> Vec<u8> {
        self.public.clone()
    }
}

pub fn delete() {
    let _ = call(|env, keys| env.call_method(keys, "delete", "()V", &[]).map(|_| ()));
}
