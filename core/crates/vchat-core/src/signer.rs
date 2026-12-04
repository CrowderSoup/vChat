//! The device's signing key.

use openmls_traits::signatures::{Signer, SignerError};
use openmls_traits::types::SignatureScheme;
use p256::ecdsa::{signature::Signer as _, Signature, SigningKey};

/// A device's long-lived MLS signing key. Only signing is ever asked of it,
/// so the private key can stay in hardware.
///
/// Signatures must be **DER**-encoded ECDSA (P-256, SHA-256). Raw `r‖s`
/// signatures build a group without complaint and then fail on the *joining*
/// device with `InvalidNodeSignature` (found in the Nov 17 spike).
pub trait DeviceSigner: Signer {
    /// The public key, uncompressed SEC1 (65 bytes, `0x04…`).
    fn public_key(&self) -> Vec<u8>;
}

/// A P-256 key held in memory. For tests, the CLI, and Linux (no hardware
/// keystore there). The secret is persisted by the caller ([`Self::to_bytes`]).
pub struct SoftwareP256 {
    key: SigningKey,
}

impl SoftwareP256 {
    pub fn generate() -> Self {
        loop {
            let mut bytes = [0u8; 32];
            getrandom::getrandom(&mut bytes).expect("no randomness");
            if let Ok(key) = SigningKey::from_slice(&bytes) {
                return Self { key };
            }
        }
    }

    pub fn from_bytes(bytes: &[u8]) -> Option<Self> {
        SigningKey::from_slice(bytes).ok().map(|key| Self { key })
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        self.key.to_bytes().to_vec()
    }
}

impl Signer for SoftwareP256 {
    fn sign(&self, payload: &[u8]) -> Result<Vec<u8>, SignerError> {
        let signature: Signature = self.key.sign(payload);
        Ok(signature.to_der().as_bytes().to_vec())
    }

    fn signature_scheme(&self) -> SignatureScheme {
        SignatureScheme::ECDSA_SECP256R1_SHA256
    }
}

impl DeviceSigner for SoftwareP256 {
    fn public_key(&self) -> Vec<u8> {
        self.key
            .verifying_key()
            .to_encoded_point(false)
            .as_bytes()
            .to_vec()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn der_signatures_and_sec1_keys() {
        let signer = SoftwareP256::generate();
        let public = signer.public_key();
        assert_eq!(public.len(), 65);
        assert_eq!(public[0], 0x04);
        let signature = signer.sign(b"milk + eggs?").unwrap();
        assert_eq!(signature[0], 0x30, "DER SEQUENCE");
        let again = SoftwareP256::from_bytes(&signer.to_bytes()).unwrap();
        assert_eq!(again.public_key(), public);
    }
}
