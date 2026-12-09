plugins {
    id("com.android.application") version "8.2.2"
    id("org.jetbrains.kotlin.android") version "1.9.22"
}

android {
    namespace = "com.dshago"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.dshago"
        minSdk = 29          // ActivityView 需要 API 29
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }

    // APK 体积大是预期的：assets 内有 Chromium APK + node + vendor
    androidResources {
        noCompress += listOf("apk", "node", "so", "gz", "pek", "pak")
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.6.1")
    implementation("androidx.core:core-ktx:1.12.0")
}
