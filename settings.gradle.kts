// 单模块工程：app 即最终 APK（A2 路线：内嵌 Chromium APK + 后台 node）
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "dsh-ago"
include(":app")
