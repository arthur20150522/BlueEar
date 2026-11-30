package app.blueear.companion

import android.content.Context
import android.net.ConnectivityManager
import android.net.InetAddresses
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiNetworkSpecifier
import android.os.SystemClock
import java.net.Inet4Address
import java.net.URI

internal class DirectWifiLink(
    private val context: Context,
    private val target: Target,
    private val listener: LinkListener
) : CompanionLink {
    private val manager = context.getSystemService(ConnectivityManager::class.java)
    private val wifi = requireNotNull(target.wifi)
    private val pcAddress = runCatching { InetAddresses.parseNumericAddress(URI(target.address).host) }
        .getOrNull() as? Inet4Address
    private val gate = Any()
    private var closed = false
    private var registered = false
    private var startedAt = 0L
    private var network: Network? = null
    private var delegate: LanLink? = null

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            synchronized(gate) {
                if (closed || this@DirectWifiLink.network != null) return
                this@DirectWifiLink.network = network
            }
            listener.progress("已连接直连 Wi-Fi，正在等待手机取得网络地址")
        }

        override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) {
            val destination = pcAddress ?: return
            val routable = try {
                properties.linkAddresses.any { it.address is Inet4Address } &&
                    properties.routes.any { it.matches(destination) }
            } catch (_: RuntimeException) {
                end("系统无法读取直连 Wi-Fi 的 IPv4 路由，请重新扫码。")
                return
            }
            if (!routable) return
            val link = synchronized(gate) {
                if (closed || this@DirectWifiLink.network != network || delegate != null) return
                LanLink(target, object : LinkListener {
                    override fun connected() = listener.connected()
                    override fun received(message: Incoming) = listener.received(message)
                    override fun ended(reason: String) = end(reason)
                }, network).also { delegate = it }
            }
            listener.networkReady()
            link.open()
        }

        override fun onUnavailable() {
            val expired = synchronized(gate) { SystemClock.elapsedRealtime() - startedAt >= requestTimeoutMs - 500L }
            end(if (expired) {
                "等待加入直连 Wi-Fi 超时。请确认电脑仍开着原来的直连，再在系统弹窗确认。电脑重开直连后，请扫描新配对码。"
            } else {
                "系统未加入直连 Wi-Fi。请重新连接并确认系统提示。卓易通如果一直没有提示，可在电脑上改用局域网或纯蓝牙。"
            })
        }

        override fun onLost(network: Network) {
            if (synchronized(gate) { this@DirectWifiLink.network == network }) {
                end("直连 Wi-Fi 已断开，请重新连接")
            }
        }
    }

    override fun open() {
        val service = manager
        if (service == null) {
            end(unsupported)
            return
        }
        if (pcAddress == null) {
            end("直连配对码缺少有效的电脑 IPv4 地址，请在电脑上重新生成。")
            return
        }
        try {
            val specifier = WifiNetworkSpecifier.Builder()
                .setSsid(wifi.ssid)
                .setWpa2Passphrase(wifi.passphrase)
                .build()
            val request = NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .setNetworkSpecifier(specifier)
                .build()
            listener.progress("请在系统弹窗中确认连接 Wi-Fi「${wifi.ssid}」")
            synchronized(gate) {
                if (closed) return
                registered = true
                startedAt = SystemClock.elapsedRealtime()
                service.requestNetwork(request, networkCallback, requestTimeoutMs)
            }
        } catch (_: UnsupportedOperationException) {
            end(unsupported)
        } catch (_: SecurityException) {
            end("系统拒绝了 Wi-Fi 请求。请检查附近 Wi-Fi 设备授权和卓易通的接口兼容性。")
        } catch (_: Exception) {
            end("系统未能发起 Wi-Fi 请求。请确认 WLAN 已开启，并检查卓易通的接口兼容性。")
        }
    }

    override fun send(frame: ByteArray, audio: Boolean): Boolean =
        synchronized(gate) { delegate }?.send(frame, audio) ?: false

    override fun close() = end(null)

    private fun end(reason: String?) {
        val (link, unregister) = synchronized(gate) {
            if (closed) return
            closed = true
            (delegate to registered).also {
                delegate = null
                network = null
                registered = false
            }
        }
        link?.close()
        if (unregister) runCatching { manager?.unregisterNetworkCallback(networkCallback) }
        if (reason != null) listener.ended(reason)
    }

    companion object {
        const val requestTimeoutMs = 60_000
        private const val unsupported =
            "当前 Android 环境未提供应用内 Wi-Fi 连接接口。若使用卓易通，请检查其 Android Wi-Fi 接口兼容性。"
    }
}
