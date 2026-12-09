package com.dshago

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * 开机自启：收到 BOOT_COMPLETED 后拉起常驻 DSH 服务。
 *
 * 2026-12-10 修正：**开机不再做 root 初始化、不再申请任何权限**（那会在开机后连弹
 * Magisk 授权框）。这里只做两件事：
 *  1) [PermissionGate.onFlowStart]：清流程标记（零申请 / 零 su）；
 *  2) [DshServerService.start]：前台服务内部拉起 node（私有 runtime 路径零 su）。
 * root / 权限改为「功能真正需要时」按需触发（见 RootBootstrap.runAsRoot、PermissionGate.require）。
 *
 * - BOOT_COMPLETED 是系统受保护广播（API 26+ 仍在豁免清单内，Manifest 注册可用）；
 * - 每步独立 runCatching，任何一步失败都不影响其余步骤（避免开机广播超时/崩溃）。
 */
class BootReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED &&
            action != "android.intent.action.QUICKBOOT_POWERON"
        ) {
            return
        }

        // 1) 新流程标记（不申请权限、不调用 su）
        runCatching { PermissionGate.onFlowStart(context) }
        // 2) 启动常驻前台服务（服务内拉起 node 并监控重启）
        runCatching { DshServerService.start(context) }
    }
}
