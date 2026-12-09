plugins {
    id("com.android.application") version "8.2.2"
    id("org.jetbrains.kotlin.android") version "1.9.22"
}

android {
    namespace = "com.dshago"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.dshago"
        minSdk = 28          // targetSdk ≤ 28 才豁免 Android 10+ 的 exec-from-data 限制（bionic node 从 filesDir exec）
        targetSdk = 28       // ActivityView 仅 API 29+，低版本由 MainActivity 自动降级系统 WebView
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
    // androidx 已移除：MainActivity 改用 android.app.Activity + 系统 WebView 降级路径
}
