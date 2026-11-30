package app.blueear.companion

import android.annotation.SuppressLint
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothSocket
import android.content.Context
import android.net.InetAddresses
import android.net.Network
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.io.DataInputStream
import java.net.InetAddress
import java.net.Proxy
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.X509TrustManager

internal interface LinkListener {
    fun progress(status: String) {}
    fun networkReady() {}
    fun connected()
    fun received(message: Incoming)
    fun ended(reason: String)
}

internal interface CompanionLink {
    fun open()
    fun send(frame: ByteArray, audio: Boolean = false): Boolean
    fun close()
}

internal class BluetoothLink(
    private val context: Context,
    private val target: Target,
    private val listener: LinkListener
) : CompanionLink {
    private val terminated = AtomicBoolean()
    private val writer = ThreadPoolExecutor(1, 1, 0, TimeUnit.SECONDS, ArrayBlockingQueue(8)) { body ->
        Thread(body, "BlueEar Bluetooth writer")
    }
    private val socketLock = Any()
    @Volatile private var socket: BluetoothSocket? = null
    @Volatile private var ready = false

    @SuppressLint("MissingPermission")
    override fun open() {
        Thread({
            try {
                val adapter = context.getSystemService(BluetoothManager::class.java)?.adapter
                    ?: error("此手机没有蓝牙适配器")
                check(adapter.isEnabled) { "请开启手机蓝牙" }
                val pc = adapter.getRemoteDevice(target.address)
                check(pc.bondState == BluetoothDevice.BOND_BONDED) { "请先在系统设置配对电脑" }
                val connection = pc.createRfcommSocketToServiceRecord(Wire.bluetoothService)
                synchronized(socketLock) {
                    if (terminated.get()) {
                        connection.close()
                        return@Thread
                    }
                    socket = connection
                }
                connection.connect()
                ready = true
                listener.connected()
                val input = DataInputStream(connection.inputStream)
                while (!terminated.get()) listener.received(Wire.readControl(input))
            } catch (error: Exception) {
                end(error.linkMessage("蓝牙连接已中断"))
            }
        }, "BlueEar Bluetooth reader").start()
    }

    override fun send(frame: ByteArray, audio: Boolean): Boolean {
        if (!ready || terminated.get()) return false
        if (audio && writer.queue.size >= 6) return false
        return try {
            writer.execute {
                try {
                    socket?.outputStream?.write(frame)
                } catch (error: Exception) {
                    end(error.linkMessage("蓝牙发送失败"))
                }
            }
            true
        } catch (_: RejectedExecutionException) {
            false
        }
    }

    override fun close() {
        end(null)
    }

    private fun end(reason: String?) {
        if (!terminated.compareAndSet(false, true)) return
        ready = false
        writer.shutdownNow()
        synchronized(socketLock) { runCatching { socket?.close() } }
        if (reason != null) listener.ended(reason)
    }
}

internal class LanLink(
    private val target: Target,
    private val listener: LinkListener,
    private val network: Network? = null
) : CompanionLink {
    private val terminated = AtomicBoolean()
    @Volatile private var webSocket: WebSocket? = null
    @Volatile private var client: OkHttpClient? = null
    @Volatile private var ready = false

    override fun open() {
        if (terminated.get()) return
        try {
            val request = Request.Builder().url(target.address).build()
            val expectedHost = request.url.host
            val expectedFingerprint = requireNotNull(target.fingerprint)
            val trust = object : X509TrustManager {
                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
                override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                    throw CertificateException("客户端证书验证未启用")
                }
                override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                    val certificate = chain?.firstOrNull() ?: throw CertificateException("电脑没有提供证书")
                    certificate.checkValidity()
                    val digest = MessageDigest.getInstance("SHA-256").digest(certificate.encoded)
                    val pin = expectedFingerprint.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
                    if (!Wire.equal(digest, pin)) throw CertificateException("电脑证书与绑定记录不匹配")
                }
            }
            val ssl = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
            val builder = OkHttpClient.Builder()
                .sslSocketFactory(ssl.socketFactory, trust)
                .hostnameVerifier { hostname, _ -> hostname.equals(expectedHost, ignoreCase = true) }
                .dns(object : Dns {
                    override fun lookup(hostname: String): List<InetAddress> {
                        val resolved = if (network == null) InetAddress.getAllByName(hostname).toList()
                            else listOf(InetAddresses.parseNumericAddress(hostname))
                        val addresses = resolved.filter { address ->
                            address.isSiteLocalAddress || address.isLinkLocalAddress ||
                                (address.address.size == 16 && (address.address[0].toInt() and 0xfe) == 0xfc)
                        }
                        if (addresses.isEmpty()) throw java.net.UnknownHostException("电脑地址不在局域网")
                        return addresses
                    }
                })
                .followRedirects(false)
                .followSslRedirects(false)
                .proxy(Proxy.NO_PROXY)
                .connectTimeout(8, TimeUnit.SECONDS)
            if (network != null) {
                builder.socketFactory(network.socketFactory)
            }
            val connectionClient = builder.build()
            client = connectionClient
            if (terminated.get()) {
                releaseClient(connectionClient)
                return
            }
            val connection = connectionClient.newWebSocket(request, callbacks)
            webSocket = connection
            if (terminated.get()) connection.cancel()
        } catch (error: Exception) {
            end(openFailure(error))
        }
    }

    private val callbacks = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            if (terminated.get()) {
                webSocket.cancel()
                return
            }
            this@LanLink.webSocket = webSocket
            ready = true
            listener.connected()
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            if (terminated.get()) return
            try {
                listener.received(Wire.readControl(bytes.toByteArray()))
            } catch (error: Exception) {
                end(error.linkMessage("电脑发来的控制消息无效"))
            }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            end("电脑发来了不支持的消息格式")
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            end(if (network == null) "电脑已关闭局域网连接" else "电脑已关闭直连会话")
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            val reason = if (!ready) openFailure(t, response?.code)
                else if (network == null) t.linkMessage("局域网连接已中断")
                else "与电脑的直连已中断。请确认电脑仍开着 Wi-Fi 直连。"
            end(reason)
        }
    }

    override fun send(frame: ByteArray, audio: Boolean): Boolean {
        val connection = webSocket ?: return false
        if (!ready || terminated.get()) return false
        if (audio && connection.queueSize() >= 1200) return false
        return connection.send(frame.toByteString())
    }

    override fun close() {
        end(null)
    }

    private fun end(reason: String?) {
        if (!terminated.compareAndSet(false, true)) return
        ready = false
        webSocket?.cancel()
        client?.let(::releaseClient)
        if (reason != null) listener.ended(reason)
    }

    private fun releaseClient(client: OkHttpClient) {
        client.connectionPool.evictAll()
        client.dispatcher.executorService.shutdown()
    }

    private fun openFailure(error: Throwable, httpCode: Int? = null): String {
        val networkCheck = if (network == null) "确认手机与电脑在同一个局域网"
            else "确认电脑仍开着 Wi-Fi 直连"
        val detail = when {
            httpCode == 403 -> "电脑拒绝了当前网络的连接（HTTP 403）。请$networkCheck，再生成二维码。"
            httpCode != null -> "电脑未建立配对连接（HTTP $httpCode）。请确认打开的是 BlueEar，并重新生成二维码。"
            error is SSLException -> "无法验证电脑证书。请检查两端的日期时间，再扫描新生成的配对码。"
            error is UnknownHostException -> "无法解析配对码里的电脑局域网地址。请重新生成二维码。"
            error is SocketTimeoutException -> "连接电脑超时。请$networkCheck，并检查电脑上的防火墙。"
            else -> "无法连接电脑。请$networkCheck，并检查电脑上的 BlueEar 和 Windows 防火墙。"
        }
        return if (network == null) detail else "已加入直连 Wi-Fi。$detail"
    }
}

private fun Throwable.linkMessage(fallback: String): String = when (this) {
    is SecurityException -> "请允许 BlueEar 访问附近设备"
    is javax.net.ssl.SSLHandshakeException -> "电脑证书验证失败，请重新绑定设备"
    is java.net.ConnectException -> "无法连接电脑，请确认 BlueEar 正在运行"
    is java.net.SocketTimeoutException -> "电脑连接超时"
    is java.io.EOFException, is java.io.IOException -> fallback
    else -> message?.take(100) ?: fallback
}
