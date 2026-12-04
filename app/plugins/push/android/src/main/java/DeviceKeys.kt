package com.crowdersoup.vchat.push

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.Log
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * This device's MLS signing key: P-256 in the Android Keystore, in StrongBox
 * when the phone has one. Only Rust calls these (app/src-tauri/src/android_keys.rs),
 * through the object registered with PushBridge.registerKeys. The private
 * key never leaves the keystore. No user authentication on the key: every
 * send signs, so a biometric prompt would come up each time.
 */
class DeviceKeys {
    private fun store(): KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun generate(strongBox: Boolean) {
        val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
            .apply { if (strongBox && Build.VERSION.SDK_INT >= 28) setIsStrongBoxBacked(true) }
            .build()
        KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").run {
            initialize(spec)
            generateKeyPair()
        }
    }

    /** Make the key if there isn't one. Returns whether it's in secure hardware. */
    fun ensureKey(): Boolean {
        if (!store().containsAlias(ALIAS)) {
            try {
                generate(strongBox = true)
            } catch (e: Exception) {
                // No StrongBox (or it refused): the TEE-backed keystore instead.
                if (Build.VERSION.SDK_INT >= 28 && e !is StrongBoxUnavailableException) {
                    Log.w(TAG, "StrongBox key failed, using the TEE", e)
                }
                store().deleteEntry(ALIAS)
                generate(strongBox = false)
            }
        }
        return try {
            val key = (store().getEntry(ALIAS, null) as KeyStore.PrivateKeyEntry).privateKey
            val info = KeyFactory.getInstance(key.algorithm, "AndroidKeyStore").getKeySpec(key, KeyInfo::class.java)
            if (Build.VERSION.SDK_INT >= 31) {
                info.securityLevel != KeyProperties.SECURITY_LEVEL_SOFTWARE
            } else {
                @Suppress("DEPRECATION")
                info.isInsideSecureHardware
            }
        } catch (e: Exception) {
            false
        }
    }

    /** The public key as an uncompressed SEC1 point (65 bytes, 0x04…). */
    fun publicKey(): ByteArray {
        val spki = store().getCertificate(ALIAS).publicKey.encoded
        // A P-256 SubjectPublicKeyInfo ends with the 65-byte point.
        return spki.copyOfRange(spki.size - 65, spki.size)
    }

    /** ECDSA P-256 / SHA-256, DER-encoded (what OpenMLS expects). */
    fun sign(data: ByteArray): ByteArray {
        val key = (store().getEntry(ALIAS, null) as KeyStore.PrivateKeyEntry).privateKey as PrivateKey
        return Signature.getInstance("SHA256withECDSA").run {
            initSign(key)
            update(data)
            sign()
        }
    }

    fun delete() {
        store().deleteEntry(ALIAS)
    }

    companion object {
        private const val TAG = "vChatKeys"
        const val ALIAS = "vchat-mls-signing"
    }
}
