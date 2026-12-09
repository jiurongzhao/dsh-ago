package com.dshago

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.view.accessibility.AccessibilityEvent

/**
 * 无障碍服务：仅声明「可读取窗口内容 + 上报 view id」的能力，供上层在需要时自动确认弹窗。
 *
 * 默认不做任何危险动作：`onAccessibilityEvent` 为空实现，不自动点击、不自动授权。
 * 需要自动确认弹窗时，再由上层在 `onAccessibilityEvent` 里按 packageName/className 白名单处理。
 *
 * 开关状态通过 [enabled] 暴露（在 onServiceConnected/onUnbind/onDestroy 维护）。
 */
class DshAccessibilityService : AccessibilityService() {

    override fun onServiceConnected() {
        super.onServiceConnected()
        enabled = true
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        // 默认空实现：不做任何动作。
        // 扩展点：在此按 event.packageName / event.className 白名单匹配后，再决定是否处理。
    }

    override fun onInterrupt() {
        // 服务被系统中断（如配置变化），无状态需要清理。
    }

    override fun onUnbind(intent: Intent?): Boolean {
        enabled = false
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        enabled = false
        super.onDestroy()
    }

    companion object {
        /** 本服务当前是否已连接（供上层判断无障碍是否已启用）。 */
        @Volatile
        var enabled: Boolean = false
            private set
    }
}
