package app.blueear.companion

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.bluetooth.BluetoothManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModel
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import java.util.UUID
import kotlin.math.roundToInt

internal sealed interface WifiConnectionAction {
    data class Pair(val code: PairCode) : WifiConnectionAction
    data class Saved(val pcId: UUID) : WifiConnectionAction
}

internal class PairingUiState : ViewModel() {
    var bluetoothCode: PairCode? = null
    var pendingWifi: WifiConnectionAction? = null
    var readyWifi: WifiConnectionAction? = null
    var lastNetworkCode: PairCode? = null
    var feedback = ""
}

class MainActivity : ComponentActivity() {
    private val controller get() = (application as BlueEarApplication).controller
    private val pairingUi by viewModels<PairingUiState>()
    private val night get() = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
    private val background get() = shade("#F3F6FD", "#121825")
    private val surface get() = shade("#FFFFFF", "#1A2334")
    private val border get() = shade("#D8E0F0", "#34435C")
    private val ink get() = shade("#17243D", "#F0F4FF")
    private val subdued get() = shade("#566480", "#B6C2DB")
    private val accent get() = shade("#3157CE", "#A8BDFF")
    private val accentInk get() = shade("#FFFFFF", "#132451")
    private val readyInk get() = shade("#15583D", "#A1E3C3")
    private val readyBackground get() = shade("#E0F4E9", "#193A35")
    private val errorInk get() = shade("#912931", "#FFB4BA")
    private val errorBackground get() = shade("#FCE9EC", "#43232B")

    private lateinit var statusTitle: TextView
    private lateinit var statusDetail: TextView
    private lateinit var statusChip: TextView
    private lateinit var scanFeedback: TextView
    private lateinit var retryConnection: Button
    private lateinit var micTitle: TextView
    private lateinit var micDetail: TextView
    private lateinit var accept: Button
    private lateinit var decline: Button
    private lateinit var mute: Button
    private lateinit var stop: Button
    private lateinit var disconnect: Button
    private lateinit var reminders: Button
    private lateinit var savedComputers: LinearLayout
    private var subscription: AutoCloseable? = null
    private var state = CompanionState()
    private var renderedComputers: List<Computer>? = null
    private var awaitingPermission: UUID? = null
    private var deferredApproval: UUID? = null
    private var awaitingBluetoothPc: UUID? = null
    private var resumed = false

    private val scanner = registerForActivityResult(ScanContract()) { result ->
        val contents = result.contents
        if (contents.isNullOrBlank()) {
            setPairFeedback("未读取到配对码。请在 BlueEar 内重新扫描电脑上的二维码。")
        } else {
            acceptQr(contents)
        }
    }
    private val nearbyPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        val pair = pairingUi.bluetoothCode
        pairingUi.bluetoothCode = null
        when {
            !allowed -> setPairFeedback("请允许 BlueEar 访问附近设备，再扫描纯蓝牙配对码。")
            pair == null -> setPairFeedback("附近设备已授权，请重新扫描配对码。")
            else -> selectBondedComputer(pair)
        }
    }
    private val wifiPermission = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val action = pairingUi.pendingWifi
        pairingUi.pendingWifi = null
        when {
            !hasWifiPermission() -> setPairFeedback(wifiPermissionHelp())
            action == null -> setPairFeedback("Wi-Fi 授权已开启，请重新扫描配对码或在已绑定列表中连接。")
            else -> startWifiWhenVisible(action)
        }
    }
    private val micPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        val consent = awaitingPermission
        awaitingPermission = null
        if (consent != null) {
            if (!allowed) {
                controller.rejectMic(consent, permissionDenied = true)
            } else if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
                controller.acceptMic(consent)
            } else {
                deferredApproval = consent
            }
        }
    }
    private val noticePermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        render(state)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        awaitingPermission = savedInstanceState?.getString("awaitingPermission")?.let(Wire::uuid)
        awaitingBluetoothPc = savedInstanceState?.getString("awaitingBluetoothPc")?.let(Wire::uuid)
        makeScreen()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        awaitingPermission?.let { outState.putString("awaitingPermission", it.toString()) }
        awaitingBluetoothPc?.let { outState.putString("awaitingBluetoothPc", it.toString()) }
        super.onSaveInstanceState(outState)
    }

    override fun onStart() {
        super.onStart()
        subscription = controller.observe(::render)
    }

    override fun onPostResume() {
        super.onPostResume()
        resumed = true
        deferredApproval?.let(controller::acceptMic)
        deferredApproval = null
        pairingUi.readyWifi?.let { action ->
            pairingUi.readyWifi = null
            startWifi(action)
        }
    }

    override fun onPause() {
        resumed = false
        super.onPause()
    }

    override fun onStop() {
        subscription?.close()
        subscription = null
        super.onStop()
    }

    override fun onDestroy() {
        if (isFinishing) controller.disconnect(idleDirectWifiOnly = true)
        super.onDestroy()
    }

    private fun makeScreen() {
        val scroller = ScrollView(this).apply {
            isFillViewport = true
            setBackgroundColor(this@MainActivity.background)
        }
        ViewCompat.setOnApplyWindowInsetsListener(scroller) { view, insets ->
            val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            insets
        }
        val content = vertical().apply { setPadding(dp(22), dp(22), dp(22), dp(26)) }
        scroller.addView(content, FrameLayout.LayoutParams(-1, -2))

        val brand = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        brand.addView(ImageView(this).apply {
            setImageResource(R.drawable.ic_blueear)
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }, LinearLayout.LayoutParams(dp(46), dp(46)))
        val identity = vertical().apply {
            addView(label("BlueEar", 24, bold = true))
            addView(label("手机麦克风", 13, subdued))
        }
        brand.addView(identity, LinearLayout.LayoutParams(-2, -2).apply { marginStart = dp(10) })
        content.addView(brand)

        val connection = card()
        statusChip = label("未连接", 12, accent, bold = true).apply {
            setPadding(dp(9), dp(4), dp(9), dp(4))
        }
        connection.addView(statusChip, LinearLayout.LayoutParams(-2, -2))
        statusTitle = label("连接电脑", 21, bold = true).apply { setAccessibilityHeading(true) }
        statusDetail = label("扫描电脑上的配对码开始", 14, subdued).apply {
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        connection.addView(statusTitle, row(top = 9))
        connection.addView(statusDetail, row(top = 4))
        retryConnection = action("重新连接", onPress = ::retryFailedConnection)
        connection.addView(retryConnection, row(top = 8))
        connection.addView(action("扫描配对码", featured = true, onPress = ::scanQr), row(top = 13))
        scanFeedback = label("", 13, subdued).apply {
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        connection.addView(scanFeedback, row(top = 6))
        setPairFeedback(pairingUi.feedback)
        connection.addView(action("打开系统蓝牙设置") { startActivity(Intent(Settings.ACTION_BLUETOOTH_SETTINGS)) }, row(top = 8))
        disconnect = action("断开电脑") { controller.disconnect() }
        connection.addView(disconnect, row(top = 8))
        content.addView(connection, row(top = 22))

        val microphone = card()
        micTitle = label("麦克风已关闭", 18, bold = true).apply { setAccessibilityHeading(true) }
        micDetail = label("收到电脑发出的请求后，可在这里确认开麦。", 14, subdued)
        microphone.addView(micTitle)
        microphone.addView(micDetail, row(top = 4))
        accept = action("允许开麦", featured = true, onPress = ::askForCapture)
        decline = action("拒绝请求") { state.consentId?.let { controller.rejectMic(it) } }
        mute = action("静音") { controller.toggleMute() }
        stop = action("关闭麦克风", featured = true) { controller.stopMic() }
        reminders = action("开启开麦提醒") {
            if (Build.VERSION.SDK_INT >= 33) noticePermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        listOf(accept, decline, mute, stop, reminders).forEach { microphone.addView(it, row(top = 8)) }
        content.addView(microphone, row(top = 12))

        content.addView(label("已绑定电脑", 16, bold = true).apply { setAccessibilityHeading(true) }, row(top = 22))
        savedComputers = vertical()
        content.addView(savedComputers, row(top = 8))
        setContentView(scroller)
        scroller.requestApplyInsets()
        render(state)
    }

    private fun render(next: CompanionState) {
        val previousPhase = state.linkPhase
        state = next
        statusTitle.text = next.pcName ?: "连接电脑"
        val phase = when (next.linkPhase) {
            LinkPhase.Idle -> "未连接"
            LinkPhase.JoiningWifi -> "正在入网"
            LinkPhase.Connecting -> "正在连接"
            LinkPhase.Authenticating -> "正在验证"
            LinkPhase.Ready -> "已连接"
            LinkPhase.Failed -> "连接失败"
        }
        val transportTitle = if (next.directWifi) "Wi-Fi 直连" else next.transport?.title
        statusChip.text = listOfNotNull(phase, transportTitle).joinToString(" · ")
        val connected = next.linkPhase == LinkPhase.Ready
        val failed = next.linkPhase == LinkPhase.Failed
        statusChip.setTextColor(if (failed) errorInk else if (connected) readyInk else accent)
        statusChip.background = rounded(if (failed) errorBackground else if (connected) readyBackground else background, 6)
        statusDetail.setTextColor(if (failed) errorInk else subdued)
        statusDetail.text = next.status
        val hasRetry = if (next.retrySaved) {
            next.pcs.any { it.id == next.pcId }
        } else {
            next.transport == Transport.Lan && pairingUi.lastNetworkCode?.pcId == next.pcId
        }
        retryConnection.setVisible(failed && next.canRetryConnection && hasRetry)
        if ((connected && previousPhase != LinkPhase.Ready) || (failed && !next.canRetryConnection)) {
            pairingUi.lastNetworkCode = null
        }
        disconnect.setVisible(!failed && next.linkPhase != LinkPhase.Idle)
        val microphone = next.micPhase
        micTitle.text = when (microphone) {
            MicPhase.Closed -> "麦克风已关闭"
            MicPhase.Pending -> "等待开麦确认"
            MicPhase.Starting -> "正在开启麦克风"
            MicPhase.Streaming -> "麦克风传输中"
            MicPhase.Muted -> "麦克风已静音"
        }
        micDetail.text = when (microphone) {
            MicPhase.Closed -> "收到电脑发出的请求后，可在这里确认开麦。"
            MicPhase.Pending -> "${next.pcName ?: "电脑"}想使用你的麦克风。"
            MicPhase.Starting -> "正在请求手机音频输入。"
            MicPhase.Streaming -> "声音正在通过${transportTitle.orEmpty()}发送到 ${next.pcName}。手机媒体可继续通过系统蓝牙播放。"
            MicPhase.Muted -> "电脑当前收不到手机声音。"
        }
        accept.setVisible(microphone == MicPhase.Pending)
        decline.setVisible(microphone == MicPhase.Pending)
        mute.setVisible(microphone == MicPhase.Streaming || microphone == MicPhase.Muted)
        mute.text = if (microphone == MicPhase.Muted) "取消静音" else "静音"
        stop.setVisible(microphone == MicPhase.Starting || microphone == MicPhase.Streaming || microphone == MicPhase.Muted)
        reminders.setVisible(
            microphone == MicPhase.Closed && Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        )
        if (renderedComputers != next.pcs) {
            renderedComputers = next.pcs
            showComputers(next.pcs)
        }
    }

    private fun showComputers(computers: List<Computer>) {
        savedComputers.removeAllViews()
        if (computers.isEmpty()) {
            savedComputers.addView(label("暂无已绑定电脑", 14, subdued))
            return
        }
        for (computer in computers) {
            val item = card()
            item.addView(label(computer.name, 16, bold = true))
            item.addView(label(computer.transports.joinToString(" · ") { connectionTitle(computer, it) }, 13, subdued), row(top = 3))
            val controls = LinearLayout(this).apply { gravity = Gravity.TOP }
            controls.addView(action("连接") { connectTo(computer) }, LinearLayout.LayoutParams(0, -2, 1f))
            controls.addView(action("解除绑定") {
                AlertDialog.Builder(this).setTitle("解除绑定")
                    .setMessage("解除此手机与 ${computer.name} 的绑定？")
                    .setNegativeButton("取消", null)
                    .setPositiveButton("解除") { _, _ -> controller.forget(computer.id) }
                    .show()
            }, LinearLayout.LayoutParams(0, -2, 1f).apply { marginStart = dp(8) })
            item.addView(controls, row(top = 8))
            savedComputers.addView(item, row(bottom = 8))
        }
    }

    private fun scanQr() {
        if (!packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
            setPairFeedback("此手机没有可用的扫码摄像头。")
            return
        }
        setPairFeedback("")
        try {
            scanner.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                .setPrompt("扫描电脑上的 BlueEar 配对码").setBeepEnabled(false).setOrientationLocked(false))
        } catch (_: Exception) {
            setPairFeedback("系统无法打开扫码界面。请检查相机权限后重试。")
        }
    }

    private fun acceptQr(raw: String) {
        val code = try {
            PairCode.parse(raw)
        } catch (_: Exception) {
            setPairFeedback("配对码无效。请扫描电脑上新生成的 BlueEar 二维码。")
            return
        }
        pairingUi.lastNetworkCode = null
        retryConnection.setVisible(false)
        when (code.transport) {
            Transport.Lan -> connectWithNetworkCode(code)
            Transport.Bluetooth -> {
                if (hasBluetoothPermission()) {
                    selectBondedComputer(code)
                } else {
                    pairingUi.bluetoothCode = code
                    setPairFeedback("已读取蓝牙配对码，等待系统授予附近设备权限。")
                    try {
                        nearbyPermission.launch(Manifest.permission.BLUETOOTH_CONNECT)
                    } catch (_: Exception) {
                        pairingUi.bluetoothCode = null
                        setPairFeedback("系统无法授予附近设备权限。可在系统设置中授权后重新扫描。")
                    }
                }
            }
        }
    }

    @SuppressLint("MissingPermission")
    private fun selectBondedComputer(code: PairCode) {
        setPairFeedback("正在检查已配对的蓝牙设备。")
        val devices = try {
            val bt = getSystemService(BluetoothManager::class.java)?.adapter
            if (bt?.isEnabled != true) {
                setPairFeedback("请先在系统设置打开蓝牙，并与电脑配对。")
                return
            }
            bt.bondedDevices.orEmpty().map { (it.name ?: it.address) to it.address }.sortedBy { it.first }
        } catch (_: SecurityException) {
            setPairFeedback("请允许 BlueEar 访问附近设备后重新扫描。")
            return
        } catch (_: Exception) {
            setPairFeedback("系统无法读取已配对的蓝牙设备，可改用局域网配对。")
            return
        }
        if (devices.isEmpty()) {
            setPairFeedback("Android 环境未找到已配对设备。")
            AlertDialog.Builder(this).setTitle("先配对电脑")
                .setMessage("在系统设置与电脑完成蓝牙配对，然后重新扫描 BlueEar 配对码。")
                .setNegativeButton("取消", null)
                .setPositiveButton("蓝牙设置") { _, _ -> startActivity(Intent(Settings.ACTION_BLUETOOTH_SETTINGS)) }
                .show()
            return
        }
        setPairFeedback("已读取蓝牙配对码，请选择已在系统配对的电脑。")
        AlertDialog.Builder(this).setTitle("选择 ${code.name} 的蓝牙设备")
            .setItems(devices.map { "${it.first}\n${it.second}" }.toTypedArray()) { _, index ->
                setPairFeedback("")
                controller.pair(code, Target(Transport.Bluetooth, devices[index].second))
            }.setNegativeButton("取消") { _, _ ->
                setPairFeedback("已取消选择电脑，可以重新扫描配对码。")
            }.setOnCancelListener {
                setPairFeedback("已取消选择电脑，可以重新扫描配对码。")
            }.show()
    }

    private fun retryFailedConnection() {
        if (state.retrySaved) {
            val computer = state.pcs.firstOrNull { it.id == state.pcId } ?: return
            connectTo(computer, state.transport)
        } else {
            pairingUi.lastNetworkCode?.let(::connectWithNetworkCode)
        }
    }

    private fun connectTo(computer: Computer, preferredTransport: Transport? = null) {
        val modes = computer.transports
        val connect: (Transport) -> Unit = { transport ->
            if (transport == Transport.Bluetooth && !hasBluetoothPermission()) {
                requestBondedConnect(computer)
            } else if (transport == Transport.Lan && computer.directWifi) {
                requestWifi(WifiConnectionAction.Saved(computer.id))
            } else {
                setPairFeedback("")
                controller.connect(computer.id, transport)
            }
        }
        if (preferredTransport != null) {
            connect(preferredTransport)
        } else if (modes.size == 1) {
            connect(modes.single())
        } else {
            AlertDialog.Builder(this).setTitle("连接方式")
                .setItems(modes.map { connectionTitle(computer, it) }.toTypedArray()) { _, index -> connect(modes[index]) }
                .setNegativeButton("取消", null).show()
        }
    }

    private val savedNearbyPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        val pc = awaitingBluetoothPc
        awaitingBluetoothPc = null
        when {
            !allowed -> setPairFeedback("请允许 BlueEar 访问附近设备后重新连接。")
            pc == null -> setPairFeedback("附近设备已授权，请在已绑定列表中重新连接。")
            else -> {
                setPairFeedback("")
                controller.connect(pc, Transport.Bluetooth)
            }
        }
    }
    private fun requestBondedConnect(pc: Computer) {
        awaitingBluetoothPc = pc.id
        try {
            savedNearbyPermission.launch(Manifest.permission.BLUETOOTH_CONNECT)
        } catch (_: Exception) {
            awaitingBluetoothPc = null
            setPairFeedback("系统无法授予附近设备权限。可在系统设置中授权后重新连接。")
        }
    }

    private fun connectionTitle(computer: Computer, transport: Transport): String =
        if (transport == Transport.Lan && computer.directWifi) "Wi-Fi 直连" else transport.title

    private fun requestWifi(action: WifiConnectionAction) {
        if (hasWifiPermission()) {
            startWifiWhenVisible(action)
            return
        }
        pairingUi.pendingWifi = action
        setPairFeedback("等待系统授予 Wi-Fi 直连所需权限。")
        val permissions = if (Build.VERSION.SDK_INT >= 33) {
            arrayOf(Manifest.permission.NEARBY_WIFI_DEVICES)
        } else {
            arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION)
        }
        try {
            wifiPermission.launch(permissions)
        } catch (_: Exception) {
            pairingUi.pendingWifi = null
            setPairFeedback(wifiPermissionHelp())
        }
    }

    private fun hasBluetoothPermission(): Boolean = Build.VERSION.SDK_INT < Build.VERSION_CODES.S ||
        checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED

    private fun hasWifiPermission(): Boolean {
        val permission = if (Build.VERSION.SDK_INT >= 33) Manifest.permission.NEARBY_WIFI_DEVICES
            else Manifest.permission.ACCESS_FINE_LOCATION
        return checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
    }

    private fun wifiPermissionHelp(): String = if (Build.VERSION.SDK_INT >= 33) {
        "请允许 BlueEar 访问附近的 Wi-Fi 设备。卓易通若未提供此授权项，需要验证其 Android Wi-Fi 接口兼容性。"
    } else {
        "Android 12 需要精确位置权限才能申请直连 Wi-Fi，请授予此权限后重试。"
    }

    private fun startWifiWhenVisible(action: WifiConnectionAction) {
        if (resumed) {
            startWifi(action)
        } else {
            pairingUi.readyWifi = action
        }
    }

    private fun startWifi(action: WifiConnectionAction) {
        when (action) {
            is WifiConnectionAction.Pair -> pairNetwork(action.code)
            is WifiConnectionAction.Saved -> {
                setPairFeedback("")
                controller.connect(action.pcId, Transport.Lan)
            }
        }
    }

    private fun connectWithNetworkCode(code: PairCode) {
        if (requireNotNull(code.lanTarget).wifi != null) requestWifi(WifiConnectionAction.Pair(code))
        else pairNetwork(code)
    }

    private fun pairNetwork(code: PairCode) {
        pairingUi.lastNetworkCode = code
        setPairFeedback("")
        controller.pair(code, requireNotNull(code.lanTarget))
    }

    private fun setPairFeedback(message: String) {
        pairingUi.feedback = message
        scanFeedback.text = message
        scanFeedback.setVisible(message.isNotEmpty())
    }

    private fun askForCapture() {
        val consent = state.consentId ?: return
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            controller.acceptMic(consent)
        } else {
            awaitingPermission = consent
            micPermission.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    private fun action(title: String, featured: Boolean = false, onPress: () -> Unit): Button =
        Button(this).apply {
            text = title
            textSize = 14f
            isAllCaps = false
            setTextColor(if (featured) accentInk else accent)
            minimumHeight = dp(48)
            setPadding(dp(12), dp(8), dp(12), dp(8))
            background = RippleDrawable(
                ColorStateList.valueOf(shade("#29456BBD", "#2DDEEAFF")),
                rounded(if (featured) accent else surface, 9, if (featured) null else border), null
            )
            setOnClickListener { onPress() }
        }

    private fun label(value: String, size: Int, color: Int = ink, bold: Boolean = false): TextView =
        TextView(this).apply {
            text = value
            textSize = size.toFloat()
            setTextColor(color)
            if (bold) setTypeface(null, Typeface.BOLD)
        }

    private fun card() = vertical().apply {
        background = rounded(surface, 14, border)
        setPadding(dp(16), dp(14), dp(16), dp(14))
    }

    private fun vertical() = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }

    private fun rounded(color: Int, radius: Int, line: Int? = null) = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(radius).toFloat()
        if (line != null) setStroke(dp(1), line)
    }

    private fun row(top: Int = 0, bottom: Int = 0) = LinearLayout.LayoutParams(-1, -2).apply {
        topMargin = dp(top)
        bottomMargin = dp(bottom)
    }

    private fun View.setVisible(visible: Boolean) { visibility = if (visible) View.VISIBLE else View.GONE }
    private fun dp(value: Int): Int = (resources.displayMetrics.density * value).roundToInt()
    private fun shade(light: String, dark: String): Int = Color.parseColor(if (night) dark else light)
}
