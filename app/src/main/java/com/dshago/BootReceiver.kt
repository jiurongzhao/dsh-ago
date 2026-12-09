package com.dshago

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * 开机自启：收到 BOOT_COMPLETED 后重新初始化权限 + 拉起 Node 守护进程。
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

        // 1) 最高权限初始化（含存储授权、电池白名单、/data/local/tmp/dsh-ago 目录）
        runCatching { RootBootstrap.init(context) }
        // 2) 权限层：开机后重跑一次，补回被系统回收的授权
        runCatching { PermissionGate.init(context) }
        // 3) 启动 Node 守护进程
        runCatching { RootNodeLauncher.ensure(context) }
    }
}
