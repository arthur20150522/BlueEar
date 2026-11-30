package app.blueear.companion

import android.util.Base64
import org.json.JSONObject
import java.io.DataInputStream
import java.net.URI
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.UUID
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

internal enum class Transport(val wire: String, val title: String) {
    Bluetooth("bluetooth", "纯蓝牙"),
    Lan("lan", "局域网");

    companion object {
        fun parse(value: String): Transport = entries.firstOrNull { it.wire == value }
            ?: throw IllegalArgumentException("不支持此连接方式")
    }
}

internal data class WifiJoin(val ssid: String, val passphrase: String) {
    init {
        require(ssid.toByteArray(Charsets.UTF_8).size in 1..32 && ssid.none(Char::isISOControl)) {
            "直连 Wi-Fi 名称无效"
        }
        require(passphrase.length in 8..63 && passphrase.all { it in ' '..'~' }) {
            "直连 Wi-Fi 密码无效"
        }
    }

    fun toJson() = Wire.properties("ssid" to ssid, "passphrase" to passphrase)

    override fun toString() = "WifiJoin(ssid=$ssid)"

    companion object {
        fun fromJson(value: JSONObject) = WifiJoin(value.getString("ssid"), value.getString("passphrase"))
    }
}

internal data class Target(
    val transport: Transport,
    val address: String,
    val fingerprint: String? = null,
    val wifi: WifiJoin? = null
)

internal data class PairCode(
    val pcId: UUID,
    val name: String,
    val transport: Transport,
    val token: ByteArray,
    val lanTarget: Target?
) {
    companion object {
        fun parse(raw: String): PairCode {
            require(raw.length <= 4096) { "配对码过长" }
            val code = JSONObject(raw)
            require(code.getString("type") == "blueear-pair" && code.getInt("v") == 1) {
                "此配对码与当前 BlueEar 版本不兼容"
            }
            val transport = Transport.parse(code.getString("transport"))
            val target = if (transport == Transport.Lan) {
                val uri = URI(code.getString("url"))
                require(uri.scheme == "wss" && uri.host != null && uri.rawPath == "/blueear" &&
                    uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null
                ) { "局域网连接地址无效" }
                val fingerprint = code.getString("fingerprint").lowercase()
                require(fingerprint.matches(Regex("[0-9a-f]{64}"))) { "证书指纹无效" }
                val wifi = if (code.has("wifi") && !code.isNull("wifi")) {
                    WifiJoin.fromJson(code.getJSONObject("wifi"))
                } else {
                    null
                }
                Target(transport, uri.toASCIIString(), fingerprint, wifi)
            } else {
                null
            }
            return PairCode(
                Wire.uuid(code.getString("pcId")),
                code.getString("name").take(80).ifBlank { "Windows 电脑" },
                transport,
                Wire.secret(code.getString("token")),
                target
            )
        }
    }
}

internal data class Incoming(val type: String, val payload: JSONObject, val requestId: String?)

internal object Wire {
    val bluetoothService: UUID = UUID.fromString("84a54ca3-1951-42ec-9d24-9b7e7c6d5369")
    private val random = SecureRandom()
    private const val base64Flags = Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
    private const val headerSize = 5
    private const val control = 1
    private const val audio = 2
    private const val maxControl = 16 * 1024
    private const val maxOpus = 1275

    fun uuid(value: String): UUID = UUID.fromString(value).also {
        require(it.toString() == value.lowercase()) { "标识无效" }
    }

    fun secret(value: String): ByteArray = Base64.decode(value, base64Flags).also {
        require(it.size == 32 && encode(it) == value) { "会话凭据无效" }
    }

    fun encode(bytes: ByteArray): String = Base64.encodeToString(bytes, base64Flags)

    fun nonce(): String = encode(ByteArray(32).also(random::nextBytes))

    fun proof(
        secret: ByteArray,
        role: String,
        pcId: UUID,
        peerId: UUID,
        clientNonce: String,
        serverNonce: String
    ): ByteArray {
        val transcript = "blueear-v1|$role|$pcId|$peerId|$clientNonce|$serverNonce"
        return Mac.getInstance("HmacSHA256").run {
            init(SecretKeySpec(secret, "HmacSHA256"))
            doFinal(transcript.toByteArray(Charsets.UTF_8))
        }
    }

    fun equal(a: ByteArray, b: ByteArray): Boolean = MessageDigest.isEqual(a, b)

    fun properties(vararg entries: Pair<String, Any>): JSONObject = JSONObject().apply {
        entries.forEach { (key, value) -> put(key, value) }
    }

    fun control(type: String, payload: JSONObject = JSONObject(), requestId: String? = null): ByteArray {
        val body = properties("v" to 1, "type" to type, "payload" to payload).apply {
            requestId?.let { put("requestId", it) }
        }.toString().toByteArray(Charsets.UTF_8)
        require(body.size <= maxControl)
        return ByteBuffer.allocate(headerSize + body.size)
            .put(control.toByte()).putInt(body.size).put(body).array()
    }

    fun audio(session: UUID, sequence: Int, sampleIndex: Long, packet: ByteArray): ByteArray {
        require(packet.size in 1..maxOpus)
        val size = 16 + 4 + 4 + 8 + packet.size
        return ByteBuffer.allocate(headerSize + size)
            .put(audio.toByte()).putInt(size)
            .putLong(session.mostSignificantBits).putLong(session.leastSignificantBits)
            .putInt(1).putInt(sequence).putLong(sampleIndex).put(packet).array()
    }

    fun readControl(input: DataInputStream): Incoming {
        val kind = input.readUnsignedByte()
        val length = input.readInt()
        require(kind == control && length in 1..maxControl) { "控制报文无效" }
        val payload = ByteArray(length)
        input.readFully(payload)
        return parse(payload)
    }

    fun readControl(message: ByteArray): Incoming {
        require(message.size in (headerSize + 1)..(headerSize + maxControl)) { "控制报文过长" }
        val buffer = ByteBuffer.wrap(message)
        val kind = buffer.get().toInt()
        val length = buffer.int
        require(kind == control && length == buffer.remaining()) { "控制报文长度无效" }
        return parse(message.copyOfRange(headerSize, message.size))
    }

    private fun parse(payload: ByteArray): Incoming {
        val json = JSONObject(payload.toString(Charsets.UTF_8))
        require(json.getInt("v") == 1) { "不支持的 BlueEar 协议版本" }
        val request = if (json.has("requestId") && !json.isNull("requestId")) {
            json.getString("requestId").also { require(it.length <= 128) }
        } else {
            null
        }
        return Incoming(json.getString("type"), json.getJSONObject("payload"), request)
    }
}
