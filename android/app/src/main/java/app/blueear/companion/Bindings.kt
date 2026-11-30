package app.blueear.companion

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal data class BoundPc(
    val id: UUID,
    val name: String,
    val secret: ByteArray,
    val targets: List<Target>
)

internal class Bindings(context: Context) {
    private val prefs = context.getSharedPreferences("blueear-bindings", Context.MODE_PRIVATE)
    private val alias = "blueear.binding.v1"
    private val encoder = Base64.NO_WRAP
    val phoneId: UUID = prefs.getString("phoneId", null)?.let(Wire::uuid)
        ?: UUID.randomUUID().also { check(prefs.edit().putString("phoneId", it.toString()).commit()) }
    var loadError = false
        private set

    fun load(): List<BoundPc> {
        val stored = prefs.getString("bindings", null) ?: return emptyList()
        return runCatching {
            val encrypted = Base64.decode(stored, encoder)
            require(encrypted.size > 12)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, encrypted.copyOfRange(0, 12)))
            val entries = JSONArray(cipher.doFinal(encrypted.copyOfRange(12, encrypted.size)).toString(Charsets.UTF_8))
            (0 until entries.length()).map { index ->
                val item = entries.getJSONObject(index)
                val targets = item.getJSONArray("targets")
                BoundPc(
                    Wire.uuid(item.getString("id")),
                    item.getString("name"),
                    Wire.secret(item.getString("secret")),
                    (0 until targets.length()).map {
                        val target = targets.getJSONObject(it)
                        Target(
                            Transport.parse(target.getString("transport")),
                            target.getString("address"),
                            if (target.isNull("fingerprint")) null else target.getString("fingerprint"),
                            target.optJSONObject("wifi")?.let(WifiJoin::fromJson)
                        )
                    }
                )
            }
        }.getOrElse {
            loadError = true
            emptyList()
        }
    }

    fun save(devices: List<BoundPc>) {
        val entries = JSONArray()
        devices.forEach { pc ->
            val targets = JSONArray()
            pc.targets.forEach { target ->
                targets.put(
                    Wire.properties("transport" to target.transport.wire, "address" to target.address).apply {
                        put("fingerprint", target.fingerprint ?: JSONObject.NULL)
                        target.wifi?.let { put("wifi", it.toJson()) }
                    }
                )
            }
            entries.put(Wire.properties(
                "id" to pc.id.toString(),
                "name" to pc.name,
                "secret" to Wire.encode(pc.secret),
                "targets" to targets
            ))
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        require(cipher.iv.size == 12)
        val ciphertext = cipher.iv + cipher.doFinal(entries.toString().toByteArray(Charsets.UTF_8))
        check(prefs.edit().putString("bindings", Base64.encodeToString(ciphertext, encoder)).commit())
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        return (store.getKey(alias, null) as? SecretKey) ?: KeyGenerator
            .getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
                init(KeyGenParameterSpec.Builder(
                    alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
                ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .build())
                generateKey()
            }
    }
}
