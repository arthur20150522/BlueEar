package app.blueear.companion

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class BlueEarApplication : Application() {
    internal val controller by lazy { CompanionController(this) }
}

internal enum class LinkPhase { Idle, JoiningWifi, Connecting, Authenticating, Ready, Failed }
internal enum class MicPhase { Closed, Pending, Starting, Streaming, Muted }

internal data class Computer(
    val id: UUID,
    val name: String,
    val transports: List<Transport>,
    val directWifi: Boolean
)

internal data class CompanionState(
    val pcs: List<Computer> = emptyList(),
    val pcId: UUID? = null,
    val pcName: String? = null,
    val transport: Transport? = null,
    val directWifi: Boolean = false,
    val linkPhase: LinkPhase = LinkPhase.Idle,
    val canRetryConnection: Boolean = false,
    val retrySaved: Boolean = false,
    val micPhase: MicPhase = MicPhase.Closed,
    val consentId: UUID? = null,
    val status: String = "扫描电脑上的配对码开始"
)

internal class CompanionController(private val context: Context) {
    private class Connection(
        val generation: Long,
        val pc: BoundPc,
        val target: Target,
        val pairing: Boolean,
        var attempt: Int
    ) {
        val clientNonce = Wire.nonce()
        lateinit var link: CompanionLink
        var serverNonce: String? = null
        var lastReceived = SystemClock.elapsedRealtime()
    }

    private data class MicSession(
        val id: UUID,
        val localToken: UUID = UUID.randomUUID(),
        val requestId: String?
    )

    private val bindings = Bindings(context)
    private val actor = ScheduledThreadPoolExecutor(1) { Thread(it, "BlueEar state") }
    private val main = Handler(Looper.getMainLooper())
    private val observers = CopyOnWriteArraySet<(CompanionState) -> Unit>()
    private val queuedAudio = AtomicInteger()
    private val notifications = requireNotNull(context.getSystemService(NotificationManager::class.java))
    private var devices: List<BoundPc> = emptyList()
    private var generation = 0L
    private var current: Connection? = null
    private var linkPhase = LinkPhase.Idle
    private var micPhase = MicPhase.Closed
    private var mic: MicSession? = null
    @Volatile private var snapshot = CompanionState()

    init {
        notifications.createNotificationChannel(
            NotificationChannel(requestChannel, "开麦请求", NotificationManager.IMPORTANCE_DEFAULT)
        )
        dispatch {
            devices = bindings.load()
            publish(when {
                bindings.loadError -> "无法读取绑定记录，请重新扫描配对码"
                devices.isNotEmpty() -> "选择要连接的电脑"
                else -> "扫描电脑上的配对码开始"
            })
        }
        actor.scheduleWithFixedDelay({ expireHeartbeat() }, 2, 2, TimeUnit.SECONDS)
    }

    fun observe(observer: (CompanionState) -> Unit): AutoCloseable {
        observers.add(observer)
        main.post { if (observers.contains(observer)) observer(snapshot) }
        return AutoCloseable { observers.remove(observer) }
    }

    fun pair(code: PairCode, target: Target) = dispatch {
        val savedTargets = devices.firstOrNull { it.id == code.pcId }?.targets.orEmpty()
        val peer = BoundPc(code.pcId, code.name, code.token, savedTargets)
        begin(peer, target, pairing = true)
    }

    fun connect(pcId: UUID, transport: Transport) = dispatch {
        if (current?.pc?.id == pcId && current?.target?.transport == transport) return@dispatch
        val pc = devices.firstOrNull { it.id == pcId } ?: return@dispatch
        val target = pc.targets.firstOrNull { it.transport == transport } ?: return@dispatch
        begin(pc, target, pairing = false)
    }

    fun disconnect(idleDirectWifiOnly: Boolean = false) = dispatch {
        if (idleDirectWifiOnly && (current?.target?.wifi == null || mic != null)) return@dispatch
        if (mic != null) finishMic(notifyPeer = true)
        disconnectLink()
        publish("已断开连接")
    }

    fun forget(pcId: UUID) = dispatch {
        val remaining = devices.filterNot { it.id == pcId }
        if (remaining.size == devices.size) return@dispatch
        if (snapshot.pcId == pcId) {
            if (mic != null) finishMic(notifyPeer = true)
            disconnectLink()
        }
        try {
            bindings.save(remaining)
            devices = remaining
            publish("已在手机上解除绑定")
        } catch (_: Exception) {
            publish("无法更新设备绑定，请重试")
        }
    }

    fun acceptMic(consentId: UUID) = dispatch {
        val session = mic ?: return@dispatch
        if (session.localToken != consentId || micPhase != MicPhase.Pending || linkPhase != LinkPhase.Ready) return@dispatch
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            declineMic("permission-denied", "请允许 BlueEar 使用麦克风")
            return@dispatch
        }
        notifications.cancel(requestNotification)
        micPhase = MicPhase.Starting
        publish("正在打开手机麦克风")
        try {
            context.startForegroundService(MicrophoneService.startIntent(context, session.localToken))
        } catch (_: Exception) {
            declineMic("capture-not-allowed", "请在 BlueEar 手机界面开启麦克风")
        }
    }

    fun rejectMic(consentId: UUID, permissionDenied: Boolean = false) = dispatch {
        if (micPhase != MicPhase.Pending || mic?.localToken != consentId) return@dispatch
        if (permissionDenied) {
            declineMic("permission-denied", "手机没有授予麦克风权限")
        } else {
            declineMic("user-declined", "已拒绝开麦")
        }
    }

    fun stopMic(localToken: UUID? = null) = dispatch {
        val session = mic ?: return@dispatch
        if (localToken != null && session.localToken != localToken) return@dispatch
        if (micPhase == MicPhase.Pending || micPhase == MicPhase.Starting) {
            declineMic("user-declined", "已关闭麦克风")
        } else {
            finishMic(notifyPeer = true)
            publish("麦克风已关闭")
        }
    }

    fun toggleMute() = dispatch {
        val session = mic ?: return@dispatch
        if (micPhase != MicPhase.Streaming && micPhase != MicPhase.Muted) return@dispatch
        val muted = micPhase == MicPhase.Streaming
        micPhase = if (muted) MicPhase.Muted else MicPhase.Streaming
        if (send("mic.mute", Wire.properties("sessionId" to session.id.toString(), "muted" to muted))) {
            publish(if (muted) "麦克风已静音" else "手机麦克风正在传输")
        }
    }

    fun captureReady(localToken: UUID) = dispatch {
        val session = mic ?: return@dispatch
        if (session.localToken != localToken || micPhase != MicPhase.Starting) return@dispatch
        micPhase = MicPhase.Streaming
        if (send("mic.accept", sessionPayload(session), session.requestId)) publish("手机麦克风正在传输")
    }

    fun captureFailed(localToken: UUID, status: String) = dispatch {
        val session = mic ?: return@dispatch
        if (session.localToken != localToken) return@dispatch
        if (micPhase == MicPhase.Starting) {
            declineMic("capture-failed", status)
        } else {
            finishMic(notifyPeer = true)
            publish(status)
        }
    }

    fun captureEnded(localToken: UUID) = dispatch {
        val session = mic ?: return@dispatch
        if (session.localToken != localToken) return@dispatch
        if (micPhase == MicPhase.Starting) {
            declineMic("capture-ended", "麦克风采集已停止")
        } else {
            finishMic(notifyPeer = true)
            publish("麦克风采集已停止")
        }
    }

    fun captureFrame(localToken: UUID, sequence: Int, sampleIndex: Long, packet: ByteArray) {
        if (queuedAudio.incrementAndGet() > 6) {
            queuedAudio.decrementAndGet()
            return
        }
        dispatch {
            try {
                val session = mic
                if (micPhase == MicPhase.Streaming && session?.localToken == localToken) {
                    current?.link?.send(Wire.audio(session.id, sequence, sampleIndex, packet), audio = true)
                }
            } finally {
                queuedAudio.decrementAndGet()
            }
        }
    }

    private fun begin(pc: BoundPc, target: Target, pairing: Boolean, attempt: Int = 0) {
        if (mic != null) finishMic(notifyPeer = true)
        disconnectLink()
        val connection = Connection(++generation, pc, target, pairing, attempt)
        val listener = object : LinkListener {
            override fun progress(status: String) = dispatch {
                if (current === connection && linkPhase == LinkPhase.JoiningWifi) {
                    publish(status)
                }
            }
            override fun networkReady() = dispatch {
                if (current === connection && linkPhase == LinkPhase.JoiningWifi) {
                    linkPhase = LinkPhase.Connecting
                    connection.lastReceived = SystemClock.elapsedRealtime()
                    publish("已加入直连 Wi-Fi，正在连接电脑")
                }
            }
            override fun connected() = dispatch {
                if (current === connection) connected(connection)
            }
            override fun received(message: Incoming) = dispatch {
                if (current === connection) {
                    try {
                        receive(connection, message)
                        connection.lastReceived = SystemClock.elapsedRealtime()
                    } catch (error: Exception) {
                        val reason = if (linkPhase == LinkPhase.Authenticating) {
                            authenticationFailure(connection)
                        } else {
                            error.message?.take(100) ?: "连接协议无效"
                        }
                        fail(connection, reason, retry = false)
                    }
                }
            }
            override fun ended(reason: String) = dispatch {
                if (current === connection) {
                    val authenticating = linkPhase == LinkPhase.Authenticating
                    fail(connection, if (authenticating) authenticationFailure(connection) else reason)
                }
            }
        }
        connection.link = when (target.transport) {
            Transport.Bluetooth -> BluetoothLink(context, target, listener)
            Transport.Lan -> if (target.wifi == null) LanLink(target, listener) else DirectWifiLink(context, target, listener)
        }
        current = connection
        linkPhase = if (target.wifi == null) LinkPhase.Connecting else LinkPhase.JoiningWifi
        publish(when {
            target.wifi != null -> "正在向系统请求加入电脑的直连 Wi-Fi"
            attempt == 0 -> "正在连接 ${pc.name}"
            else -> "正在重新连接 ${pc.name}"
        })
        connection.link.open()
    }

    private fun connected(connection: Connection) {
        connection.lastReceived = SystemClock.elapsedRealtime()
        linkPhase = LinkPhase.Authenticating
        publish(if (connection.pairing) "正在验证一次性配对码" else "正在验证电脑身份")
        send("hello", Wire.properties(
            "peerId" to bindings.phoneId.toString(),
            "name" to Build.MODEL.take(80).ifBlank { "Android 手机" },
            "clientNonce" to connection.clientNonce,
            "authType" to if (connection.pairing) "pair" else "resume"
        ))
    }

    private fun receive(connection: Connection, message: Incoming) {
        if (message.type == "error") {
            val fallback = if (connection.pairing) "配对失败，请重新扫描电脑上的配对码" else "电脑拒绝了连接"
            fail(connection, message.payload.optString("message", fallback).take(100), retry = false)
            return
        }
        if (linkPhase == LinkPhase.Authenticating) {
            when (message.type) {
                "challenge" -> challenge(connection, message.payload)
                "ready" -> authenticated(connection, message.payload)
                else -> error("电脑认证消息无效")
            }
            return
        }
        check(linkPhase == LinkPhase.Ready) { "会话尚未建立" }
        when (message.type) {
            "ping" -> send("pong", requestId = message.requestId)
            "mic.request" -> requestMic(message)
            "mic.mute" -> receiveMute(message.payload)
            "mic.stop" -> if (isCurrentMic(message.payload)) {
                finishMic(notifyPeer = false)
                publish("电脑已关闭麦克风")
            }
        }
    }

    private fun challenge(connection: Connection, payload: JSONObject) {
        val pcId = Wire.uuid(payload.getString("pcId"))
        require(pcId == connection.pc.id && connection.serverNonce == null) { "电脑身份与配对记录不匹配" }
        val serverNonce = payload.getString("serverNonce").also { Wire.secret(it) }
        val expected = proof(connection, "server", serverNonce)
        require(Wire.equal(expected, Wire.secret(payload.getString("proof")))) {
            "无法验证电脑身份，请重新配对"
        }
        connection.serverNonce = serverNonce
        send("auth", Wire.properties("proof" to Wire.encode(proof(connection, "client", serverNonce))))
    }

    private fun authenticated(connection: Connection, payload: JSONObject) {
        require(Wire.uuid(payload.getString("pcId")) == connection.pc.id) { "电脑身份验证失败" }
        val nonce = requireNotNull(connection.serverNonce) { "电脑未完成身份验证" }
        if (connection.pairing) {
            val saved = connection.pc.copy(
                secret = proof(connection, "secret", nonce),
                targets = connection.pc.targets.filter { it.transport != connection.target.transport } + connection.target
            )
            val updated = devices.filterNot { it.id == saved.id } + saved
            try {
                bindings.save(updated)
            } catch (_: Exception) {
                fail(connection, "电脑已通过验证，但手机无法安全保存绑定。请检查应用存储和 Android Keystore 是否可用。", retry = false)
                return
            }
            devices = updated
        }
        connection.attempt = 0
        linkPhase = LinkPhase.Ready
        publish("已连接 ${connection.pc.name}，等待电脑开麦")
    }

    private fun proof(connection: Connection, role: String, nonce: String): ByteArray =
        Wire.proof(connection.pc.secret, role, connection.pc.id, bindings.phoneId, connection.clientNonce, nonce)

    private fun authenticationFailure(connection: Connection): String = if (connection.pairing) {
        "配对验证未完成。请扫描电脑上新生成的配对码。"
    } else {
        "电脑未通过已存绑定的验证。请在电脑上重新生成配对码。"
    }

    private fun requestMic(message: Incoming) {
        val id = Wire.uuid(message.payload.getString("sessionId"))
        if (mic?.id == id) return
        if (mic != null) {
            send("mic.decline", Wire.properties("sessionId" to id.toString(), "reason" to "busy"), message.requestId)
            return
        }
        val session = MicSession(id = id, requestId = message.requestId)
        mic = session
        micPhase = MicPhase.Pending
        publish("电脑请求开启麦克风")
        announceMicRequest(current?.pc?.name.orEmpty())
        actor.schedule({
            if (mic === session && (micPhase == MicPhase.Pending || micPhase == MicPhase.Starting)) {
                declineMic("approval-timeout", "开麦请求已超时")
            }
        }, 45, TimeUnit.SECONDS)
    }

    private fun receiveMute(payload: JSONObject) {
        if (!isCurrentMic(payload) || (micPhase != MicPhase.Streaming && micPhase != MicPhase.Muted)) return
        val muted = payload.getBoolean("muted")
        micPhase = if (muted) MicPhase.Muted else MicPhase.Streaming
        publish(if (muted) "麦克风已静音" else "手机麦克风正在传输")
    }

    private fun isCurrentMic(payload: JSONObject): Boolean =
        mic?.id == Wire.uuid(payload.getString("sessionId"))

    private fun declineMic(reason: String, status: String) {
        val session = mic ?: return
        val payload = sessionPayload(session).put("reason", reason)
        finishMic(notifyPeer = false)
        if (send("mic.decline", payload, session.requestId)) publish(status)
    }

    private fun finishMic(notifyPeer: Boolean) {
        val session = mic ?: return
        mic = null
        micPhase = MicPhase.Closed
        notifications.cancel(requestNotification)
        context.stopService(Intent(context, MicrophoneService::class.java))
        if (notifyPeer) send("mic.stop", sessionPayload(session))
    }

    private fun send(type: String, payload: JSONObject = JSONObject(), requestId: String? = null): Boolean {
        val connection = current ?: return false
        if (connection.link.send(Wire.control(type, payload, requestId))) return true
        fail(connection, "无法发送控制消息，连接已关闭")
        return false
    }

    private fun sessionPayload(session: MicSession): JSONObject =
        Wire.properties("sessionId" to session.id.toString())

    private fun expireHeartbeat() {
        val connection = current ?: return
        val directJoin = linkPhase == LinkPhase.JoiningWifi
        val timeout = if (directJoin) DirectWifiLink.requestTimeoutMs + 10_000L else 14_000L
        if (SystemClock.elapsedRealtime() - connection.lastReceived > timeout) {
            val reason = when (linkPhase) {
                LinkPhase.JoiningWifi -> "系统迟迟未提供可连接电脑的 IPv4 路由。请确认已在系统提示中加入直连 Wi-Fi，再重新扫码。"
                LinkPhase.Connecting -> when {
                    connection.target.wifi != null -> "连接电脑超时。请确认电脑的 Wi-Fi 直连仍在运行，并检查 Windows 防火墙。"
                    connection.target.transport == Transport.Bluetooth -> "连接电脑超时。请检查系统蓝牙配对，并确认电脑上的 BlueEar 正在运行。"
                    else -> "连接电脑超时。请确认手机与电脑在同一个局域网，并检查 Windows 防火墙。"
                }
                LinkPhase.Authenticating -> authenticationFailure(connection)
                else -> "与电脑的连接已超时"
            }
            fail(connection, reason)
        }
    }

    private fun fail(connection: Connection, reason: String, retry: Boolean = true) {
        val saved = devices.firstOrNull { it.id == connection.pc.id }
            ?.takeIf { !connection.pairing || linkPhase == LinkPhase.Ready }
        val authenticating = linkPhase == LinkPhase.Authenticating
        val canRetry = retry && (!authenticating || saved != null && connection.target.wifi == null)
        val phaseNote = when (linkPhase) {
            LinkPhase.JoiningWifi -> "入网阶段"
            LinkPhase.Connecting -> "连接阶段"
            LinkPhase.Authenticating -> "验证阶段"
            else -> null
        }
        val detail = if (phaseNote == null) reason else "$phaseNote · $reason"
        disconnectLink()
        if (canRetry && saved != null && connection.target.wifi == null && connection.attempt < 3) {
            linkPhase = LinkPhase.Connecting
            val retryStatus = if (authenticating) "验证尚未完成 · 正在重试" else "$detail · 正在重试"
            publish(retryStatus, connection)
            val ticket = generation
            actor.schedule({
                if (ticket == generation && current == null) {
                    val binding = devices.firstOrNull { it.id == saved.id }
                    if (binding == null) {
                        linkPhase = LinkPhase.Idle
                        publish("已在手机上解除绑定")
                    } else {
                        begin(binding, connection.target, pairing = false, connection.attempt + 1)
                    }
                }
            }, 1L shl connection.attempt, TimeUnit.SECONDS)
        } else {
            linkPhase = LinkPhase.Failed
            publish(detail, connection, canRetryConnection = canRetry, retrySaved = saved != null)
        }
    }

    private fun disconnectLink() {
        generation++
        finishMic(notifyPeer = false)
        current?.link?.close()
        current = null
        linkPhase = LinkPhase.Idle
    }

    private fun announceMicRequest(name: String) {
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return
        val open = PendingIntent.getActivity(
            context, 0, Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val request = Notification.Builder(context, requestChannel)
            .setSmallIcon(R.drawable.ic_mic_status)
            .setContentTitle("BlueEar 开麦请求")
            .setContentText("${name.ifBlank { "电脑" }}请求开启手机麦克风")
            .setContentIntent(open)
            .setAutoCancel(true)
            .build()
        notifications.notify(requestNotification, request)
    }

    private fun dispatch(action: () -> Unit) {
        actor.execute(action)
    }

    private fun publish(
        status: String,
        previous: Connection? = null,
        canRetryConnection: Boolean = false,
        retrySaved: Boolean = false
    ) {
        val connection = current ?: previous
        val state = CompanionState(
            pcs = devices.map {
                Computer(it.id, it.name, it.targets.map(Target::transport), it.targets.any { target -> target.wifi != null })
            },
            pcId = connection?.pc?.id,
            pcName = connection?.pc?.name,
            transport = connection?.target?.transport,
            directWifi = connection?.target?.wifi != null,
            linkPhase = linkPhase,
            canRetryConnection = canRetryConnection,
            retrySaved = retrySaved,
            micPhase = micPhase,
            consentId = mic?.localToken?.takeIf { micPhase == MicPhase.Pending },
            status = status
        )
        snapshot = state
        main.post { observers.forEach { it(state) } }
    }

    private companion object {
        const val requestChannel = "mic-requests"
        const val requestNotification = 11
    }
}
