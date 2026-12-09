//! Photos: encrypted on the phone with a fresh AES-256-GCM key, uploaded
//! as ciphertext, and decrypted only by chat members (the key travels inside
//! the MLS message, `PhotoRef`).

use crate::api::{b64, unb64};
use crate::envelope::PhotoRef;
use crate::error::{Error, Result};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use sha2::{Digest, Sha256};

/// The biggest photo (ciphertext) the app sends. Phones resize to 2048 px
/// first, so this is generous.
pub const MAX_BYTES: usize = 15 * 1024 * 1024;

pub struct Sealed {
    pub ciphertext: Vec<u8>,
    pub key: [u8; 32],
    pub nonce: [u8; 12],
    pub sha256: String,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn seal(plaintext: &[u8]) -> Result<Sealed> {
    let mut key = [0u8; 32];
    let mut nonce = [0u8; 12];
    getrandom::getrandom(&mut key).map_err(|e| Error::Mls(e.to_string()))?;
    getrandom::getrandom(&mut nonce).map_err(|e| Error::Mls(e.to_string()))?;
    let ciphertext = Aes256Gcm::new_from_slice(&key)
        .map_err(|e| Error::Mls(e.to_string()))?
        .encrypt(Nonce::from_slice(&nonce), plaintext)
        .map_err(|_| Error::Mls("couldn't encrypt the photo".into()))?;
    if ciphertext.len() > MAX_BYTES {
        return Err(Error::Mls("that photo is too big".into()));
    }
    let sha256 = hex(&Sha256::digest(&ciphertext));
    Ok(Sealed { ciphertext, key, nonce, sha256 })
}

pub fn open(ciphertext: &[u8], photo: &PhotoRef) -> Result<Vec<u8>> {
    if hex(&Sha256::digest(ciphertext)) != photo.sha256 {
        return Err(Error::BadKey("the photo changed on the server".into()));
    }
    let key = unb64(&photo.key)?;
    let nonce = unb64(&photo.nonce)?;
    if key.len() != 32 || nonce.len() != 12 {
        return Err(Error::BadKey("bad photo key".into()));
    }
    Aes256Gcm::new_from_slice(&key)
        .map_err(|e| Error::Mls(e.to_string()))?
        .decrypt(Nonce::from_slice(&nonce), ciphertext)
        .map_err(|_| Error::BadKey("couldn't decrypt the photo".into()))
}

/// The picture type of these bytes, if they're one a photo may be sent as
/// ([`crate::envelope::PHOTO_MIMES`]).
pub fn sniff(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"\x89PNG") {
        Some("image/png")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

pub fn reference(sealed: &Sealed, blob: String, width: u32, height: u32, preview: &[u8]) -> PhotoRef {
    PhotoRef {
        blob,
        key: b64(&sealed.key),
        nonce: b64(&sealed.nonce),
        sha256: sealed.sha256.clone(),
        size: sealed.ciphertext.len() as u64,
        width,
        height,
        preview: b64(preview),
        mime: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_tamper() {
        let sealed = seal(b"jpeg bytes").unwrap();
        let photo = reference(&sealed, "blob-1".into(), 4, 3, b"tiny");
        assert_eq!(open(&sealed.ciphertext, &photo).unwrap(), b"jpeg bytes");
        let mut tampered = sealed.ciphertext.clone();
        tampered[0] ^= 1;
        assert!(open(&tampered, &photo).is_err());
        let mut wrong_key = photo.clone();
        wrong_key.key = b64(&[7u8; 32]);
        assert!(open(&sealed.ciphertext, &wrong_key).is_err());
    }

    #[test]
    fn sniffs_pictures() {
        assert_eq!(sniff(b"GIF89a\x01\x00"), Some("image/gif"));
        assert_eq!(sniff(b"GIF87a"), Some("image/gif"));
        assert_eq!(sniff(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(sniff(b"RIFF\0\0\0\0WEBPVP8X"), Some("image/webp"));
        assert_eq!(sniff(b"<html>"), None);
    }
}
