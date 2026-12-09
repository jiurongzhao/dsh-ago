Placeholder asset.

The real embedded Chromium APK must be placed at assets/chromium/browser.apk
(applicationId org.chromium.chrome.browser) before the ActivityView path can work.

Current contents are intentionally minimal; MainActivity degrades to system WebView
when Chromium is not provisioned.
