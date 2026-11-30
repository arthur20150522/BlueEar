package app.blueear.companion

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaFormat
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.Process
import android.os.SystemClock
import java.nio.ByteOrder
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

class MicrophoneService : Service() {
    private val controller get() = (application as BlueEarApplication).controller
    private var token: UUID? = null
    private var capture: OpusMicrophone? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val request = intent?.getStringExtra(sessionKey)?.let { runCatching { Wire.uuid(it) }.getOrNull() }
        if (request == null) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        if (intent?.action == stopAction) {
            controller.stopMic(request)
            return START_NOT_STICKY
        }
        if (token == request) return START_NOT_STICKY
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            controller.captureFailed(request, "手机的麦克风权限尚未授权")
            stopSelf(startId)
            return START_NOT_STICKY
        }
        token = request
        try {
            val notification = buildNotification(request)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                startForeground(notificationId, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            } else {
                startForeground(notificationId, notification)
            }
            capture?.stop()
            capture = OpusMicrophone(
                onReady = { controller.captureReady(request) },
                onFrame = { sequence, sampleIndex, packet -> controller.captureFrame(request, sequence, sampleIndex, packet) },
                onError = { status ->
                    controller.captureFailed(request, status)
                    stopSelf(startId)
                }
            ).also { it.start() }
        } catch (_: Exception) {
            controller.captureFailed(request, "手机系统拒绝启动麦克风，请保持 BlueEar 界面打开后重试")
            stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        capture?.stop()
        capture = null
        token?.let(controller::captureEnded)
        token = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    private fun buildNotification(session: UUID): Notification {
        val notifications = requireNotNull(getSystemService(NotificationManager::class.java))
        notifications.createNotificationChannel(
            NotificationChannel(channel, "麦克风传输", NotificationManager.IMPORTANCE_LOW)
        )
        val pendingFlags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        val open = PendingIntent.getActivity(
            this, 20, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), pendingFlags
        )
        val stop = PendingIntent.getService(
            this, 21, Intent(this, MicrophoneService::class.java).setAction(stopAction)
                .setData(Uri.parse("blueear://microphone/$session")).putExtra(sessionKey, session.toString()), pendingFlags
        )
        return Notification.Builder(this, channel)
            .setSmallIcon(R.drawable.ic_mic_status)
            .setContentTitle("BlueEar 已开启麦克风")
            .setContentText("点按查看传输状态")
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_mic_status), "关闭麦克风", stop
            ).build())
            .build()
    }

    companion object {
        private const val stopAction = "app.blueear.companion.STOP_MICROPHONE"
        private const val sessionKey = "captureToken"
        private const val channel = "microphone-stream"
        private const val notificationId = 12

        internal fun startIntent(context: Context, session: UUID): Intent =
            Intent(context, MicrophoneService::class.java).putExtra(sessionKey, session.toString())
    }
}

private class OpusMicrophone(
    private val onReady: () -> Unit,
    private val onFrame: (sequence: Int, sampleIndex: Long, packet: ByteArray) -> Unit,
    private val onError: (status: String) -> Unit
) {
    private val running = AtomicBoolean()
    private val worker = Thread(::capture, "BlueEar microphone")

    fun start() {
        check(running.compareAndSet(false, true))
        worker.start()
    }

    fun stop() {
        running.set(false)
        worker.interrupt()
    }

    @SuppressLint("MissingPermission")
    private fun capture() {
        var recorder: AudioRecord? = null
        var encoder: MediaCodec? = null
        try {
            Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
            val minimum = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            check(minimum > 0) { "手机不支持 48 kHz 单声道录音" }
            val source = AudioRecord.Builder().setAudioSource(MediaRecorder.AudioSource.MIC)
                .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(rate).setChannelMask(AudioFormat.CHANNEL_IN_MONO).build())
                .setBufferSizeInBytes(maxOf(minimum * 2, frameSize * 4)).build()
            recorder = source
            check(source.state == AudioRecord.STATE_INITIALIZED) { "无法初始化麦克风，可能被其他应用占用" }
            val codec = try {
                MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
            } catch (error: Exception) {
                throw IllegalStateException("手机没有可用的 Opus 编码器", error)
            }
            encoder = codec
            val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, rate, 1).apply {
                setInteger(MediaFormat.KEY_BIT_RATE, 32_000)
                setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, frameSize)
            }
            codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            codec.start()
            source.startRecording()
            check(source.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "无法启动手机麦克风" }
            encode(source, codec)
        } catch (error: Exception) {
            if (running.get()) {
                val message = when (error) {
                    is SecurityException -> "手机系统拒绝了录音权限"
                    is MediaCodec.CodecException -> "手机 Opus 编码器无法启动或已停止"
                    else -> error.message?.take(100) ?: "手机无法采集音频"
                }
                onError(message)
            }
        } finally {
            running.set(false)
            runCatching { recorder?.stop() }
            runCatching { recorder?.release() }
            runCatching { encoder?.stop() }
            runCatching { encoder?.release() }
        }
    }

    private fun encode(source: AudioRecord, codec: MediaCodec) {
        val pcm = ShortArray(samplesPerFrame)
        val info = MediaCodec.BufferInfo()
        var inputSamples = 0L
        var sequence = 0
        var sampleIndex = 0L
        var lastPacketAt = SystemClock.elapsedRealtime()
        while (running.get()) {
            val input = codec.dequeueInputBuffer(10_000)
            if (input >= 0) {
                var filled = 0
                while (filled < pcm.size && running.get()) {
                    val count = source.read(pcm, filled, pcm.size - filled, AudioRecord.READ_BLOCKING)
                    check(count > 0) { "麦克风读入失败，请关闭可能占用麦克风的应用" }
                    filled += count
                }
                if (!running.get()) return
                val buffer = requireNotNull(codec.getInputBuffer(input))
                buffer.clear()
                buffer.order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().put(pcm)
                codec.queueInputBuffer(input, 0, frameSize, inputSamples * 1_000_000 / rate, 0)
                inputSamples += pcm.size
            }
            while (running.get()) {
                val output = codec.dequeueOutputBuffer(info, 0)
                if (output < 0) break
                try {
                    if (info.size > 0 && (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                        check(info.size in 1..1275) { "手机 Opus 编码器返回了无效的音频帧" }
                        val packet = ByteArray(info.size)
                        val buffer = requireNotNull(codec.getOutputBuffer(output)).duplicate()
                        buffer.clear()
                        buffer.position(info.offset)
                        buffer.limit(info.offset + info.size)
                        buffer.get(packet)
                        check(opusSampleCount(packet) == samplesPerFrame) { "手机 Opus 编码器不支持 20 ms 单声道帧" }
                        if (sequence % (rate / samplesPerFrame) == 0) {
                            check(source.activeRecordingConfiguration?.isClientSilenced != true) {
                                "系统已静音手机麦克风。请检查麦克风隐私开关，并结束占用麦克风的通话或录音。"
                            }
                        }
                        if (sequence == 0) onReady()
                        onFrame(sequence++, sampleIndex, packet)
                        sampleIndex += samplesPerFrame
                        lastPacketAt = SystemClock.elapsedRealtime()
                    }
                } finally {
                    codec.releaseOutputBuffer(output, false)
                }
            }
            check(SystemClock.elapsedRealtime() - lastPacketAt <= 2500) { "手机 Opus 编码器没有输出音频" }
        }
    }

    private fun opusSampleCount(packet: ByteArray): Int {
        val toc = packet[0].toInt() and 0xff
        if ((toc and 4) != 0) return 0
        val config = toc shr 3
        val frameSamples = when {
            config >= 16 -> 120 shl (config and 3)
            config >= 12 -> 480 shl (config and 1)
            (config and 3) == 3 -> 2880
            else -> 480 shl (config and 3)
        }
        val frames = when (toc and 3) {
            0 -> 1
            1, 2 -> 2
            else -> packet.getOrNull(1)?.let { it.toInt() and 63 } ?: 0
        }
        return frameSamples * frames
    }

    companion object {
        private const val rate = 48_000
        private const val samplesPerFrame = 960
        private const val frameSize = samplesPerFrame * 2
    }
}
