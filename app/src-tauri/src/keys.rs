//! This device's MLS signing key.
//!
//! Android: a P-256 key in the Android Keystore (StrongBox when the phone has
//! one), made and used by Kotlin (`DeviceKeys` in app/plugins/push); the
//! private key never leaves the hardware. Rust reaches it through the object
//! Kotlin registers with `PushBridge.registerKeys` (see android_keys.rs).
//! Elsewhere (Linux, macOS): a software key in a 0600 file in the app's data
//! directory.

use openmls_traits::signatures::{Signer, SignerError};
use openmls_traits::types::SignatureScheme;
use std::path::Path;
use vchat_core::{DeviceSigner, SoftwareP256};

pub enum AppSigner {
    Software(SoftwareP256),
    #[cfg(target_os = "android")]
    Keystore(crate::android_keys::KeystoreSigner),
}

impl Signer for AppSigner {
    fn sign(&self, payload: &[u8]) -> Result<Vec<u8>, SignerError> {
        match self {
            AppSigner::Software(s) => s.sign(payload),
            #[cfg(target_os = "android")]
            AppSigner::Keystore(s) => s.sign(payload),
        }
    }

    fn signature_scheme(&self) -> SignatureScheme {
        SignatureScheme::ECDSA_SECP256R1_SHA256
    }
}

impl DeviceSigner for AppSigner {
    fn public_key(&self) -> Vec<u8> {
        match self {
            AppSigner::Software(s) => s.public_key(),
            #[cfg(target_os = "android")]
            AppSigner::Keystore(s) => s.public_key(),
        }
    }
}

const KEY_FILE: &str = "signing.key";

/// This device's signer, making the key the first time.
pub fn signer(data_dir: &Path) -> Result<AppSigner, String> {
    #[cfg(target_os = "android")]
    {
        let _ = data_dir;
        crate::android_keys::KeystoreSigner::open().map(AppSigner::Keystore)
    }
    #[cfg(not(target_os = "android"))]
    {
        software(data_dir).map(AppSigner::Software)
    }
}

/// Forget the key (signing out: the next sign-in is a new device).
pub fn delete(data_dir: &Path) {
    let _ = std::fs::remove_file(data_dir.join(KEY_FILE));
    #[cfg(target_os = "android")]
    crate::android_keys::delete();
}

#[cfg_attr(target_os = "android", allow(dead_code))]
fn software(data_dir: &Path) -> Result<SoftwareP256, String> {
    let path = data_dir.join(KEY_FILE);
    if let Ok(bytes) = std::fs::read(&path) {
        if let Some(signer) = SoftwareP256::from_bytes(&bytes) {
            return Ok(signer);
        }
    }
    std::fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    let signer = SoftwareP256::generate();
    crate::session::write_private(&path, &signer.to_bytes()).map_err(|e| e.to_string())?;
    Ok(signer)
}
