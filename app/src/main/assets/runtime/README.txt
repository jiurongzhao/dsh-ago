Placeholder asset.

The real DSH runtime bundle (node + server/start.js + vendor/deepseek-ai/dsh)
must be placed under assets/runtime/ before this APK can actually serve DSH.

Current contents are intentionally minimal so the manual build pipeline
(aapt2 -> kotlinc -> d8 -> apksigner) produces an installable, launchable APK.
