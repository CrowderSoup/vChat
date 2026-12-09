import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.crowdersoup.vchat.actions"
    compileSdk = 36

    defaultConfig {
        // ML Kit entity extraction needs 23; the app is 24.
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

dependencies {
    // Dates, addresses, phone numbers in received messages, found on the
    // phone. The English model (a few MB) downloads on first use.
    implementation("com.google.mlkit:entity-extraction:16.0.0-beta6")
    implementation(project(":tauri-android"))
}
