import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.crowdersoup.vchat.push"
    compileSdk = 36

    defaultConfig {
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
    // 1.10+ for IntentCompat's typed extras; setAuthenticationRequired,
    // pushDynamicShortcut and long-lived shortcuts are older.
    implementation("androidx.core:core-ktx:1.13.1")
    // FCM. Firebase starts itself from res/values/firebase.xml (the values
    // the google-services Gradle plugin would generate), so the app module
    // needs no Google plugin.
    implementation("com.google.firebase:firebase-messaging:24.1.0")
    implementation(project(":tauri-android"))
}
