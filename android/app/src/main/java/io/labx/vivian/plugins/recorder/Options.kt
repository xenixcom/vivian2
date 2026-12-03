
package io.labx.vivian.plugins.recorder

import com.getcapacitor.JSObject
import org.json.JSONObject

// ============================================================
// 1. Audio Quality Presets
// ============================================================

data class RecorderPreset(
    val sampleRate: Int,
    val channelCount: Int,
    val echoCancellation: Boolean,
    val noiseSuppression: Boolean,
    val autoGainControl: Boolean,
) {
    fun toJSObject(): JSObject = JSObject().apply {
        put("sampleRate", sampleRate)
        put("channelCount", channelCount)
        put("echoCancellation", echoCancellation)
        put("noiseSuppression", noiseSuppression)
        put("autoGainControl", autoGainControl)
    }
}

enum class RecorderQuality(val preset: RecorderPreset) {
    LOW(
        RecorderPreset(
            sampleRate = 16_000,
            channelCount = 1,
            echoCancellation = true,
            noiseSuppression = true,
            autoGainControl = true,
        )
    ),

    MEDIUM(
        RecorderPreset(
            sampleRate = 44_100,
            channelCount = 2,
            echoCancellation = false,
            noiseSuppression = false,
            autoGainControl = false,
        )
    ),

    HIGH(
        RecorderPreset(
            sampleRate = 48_000,
            channelCount = 2,
            echoCancellation = false,
            noiseSuppression = false,
            autoGainControl = false,
        )
    );

    companion object {
        fun fromString(value: String): RecorderQuality =
            when (value) {
                "low" -> LOW
                "medium" -> MEDIUM
                "high" -> HIGH
                else -> invalidOption("input.quality")
            }
    }
}

// ============================================================
// 2. Custom Quality
// ============================================================

sealed interface QualityConfig {

    data class Preset(
        val quality: RecorderQuality,
    ) : QualityConfig

    data class Custom(
        val sampleRate: Int? = null,
        val channelCount: Int? = null,
        val echoCancellation: Boolean? = null,
        val noiseSuppression: Boolean? = null,
        val autoGainControl: Boolean? = null,
    ) : QualityConfig

    fun resolve(): RecorderPreset = when (this) {
        is Preset -> quality.preset

        is Custom -> {
            val base = RecorderQuality.MEDIUM.preset

            base.copy(
                sampleRate = sampleRate ?: base.sampleRate,
                channelCount = channelCount ?: base.channelCount,
                echoCancellation = echoCancellation
                    ?: base.echoCancellation,
                noiseSuppression = noiseSuppression
                    ?: base.noiseSuppression,
                autoGainControl = autoGainControl
                    ?: base.autoGainControl,
            )
        }
    }
}

// ============================================================
// 3. Output Format
// ============================================================

enum class AudioOutputFormat(
    val extension: String,
    val mimeType: String,
) {
    WAV("wav", "audio/wav"),
    MP3("mp3", "audio/mpeg"),
    FLAC("flac", "audio/flac");

    companion object {
        fun fromString(value: String): AudioOutputFormat =
            when (value) {
                "wav" -> WAV
                "mp3" -> MP3
                "flac" -> FLAC
                else -> invalidOption("output.format")
            }
    }
}

// ============================================================
// 4. Input Options
// ============================================================

data class RecorderInputOptions(
    val quality: RecorderPreset = RecorderQuality.MEDIUM.preset,
    val volume: Float = 1.0f,
) {
    fun toJSObject(): JSObject = JSObject().apply {
        put("quality", quality.toJSObject())
        put("volume", volume.toDouble())
    }
}

// ============================================================
// 5. Output Options
// ============================================================

data class RecorderOutputOptions(
    val format: AudioOutputFormat = AudioOutputFormat.WAV,

    // Effective recording duration, excluding paused time.
    // 0 = disabled. Short recordings are discarded normally.
    val minDuration: Long = 0L,

    // Maximum effective recording duration in ms.
    // 0 = disabled. Reaching the limit triggers Stop.
    val maxDuration: Long = 3_600_000L,

    // Maximum duration of one continuous Pause in ms.
    // 0 = disabled. Reaching the limit triggers Stop.
    val maxSuspend: Long = 0L,
) {
    fun toJSObject(): JSObject = JSObject().apply {
        put("format", format.name.lowercase())
        put("minDuration", minDuration)
        put("maxDuration", maxDuration)
        put("maxSuspend", maxSuspend)
    }
}

// ============================================================
// 6. Notification Options
// ============================================================

data class RecorderToneOptions(
    val start: String = "/assets/tones/notifications/start.mp3",
    val pause: String = "/assets/tones/notifications/pause.mp3",
    val resume: String = "/assets/tones/notifications/resume.mp3",
    val stop: String = "/assets/tones/notifications/stop.mp3",
    val error: String = "/assets/tones/notifications/error.mp3",
) {
    fun toJSObject(): JSObject = JSObject().apply {
        put("start", start)
        put("pause", pause)
        put("resume", resume)
        put("stop", stop)
        put("error", error)
    }
}

data class RecorderNotificationOptions(
    // Only Recorder-generated state notification tones.
    // Does not control OS/Foreground Service notifications.
    val enabled: Boolean = true,
    val volume: Float = 0.8f,
    val tones: RecorderToneOptions = RecorderToneOptions(),
) {
    fun toJSObject(): JSObject = JSObject().apply {
        put("enabled", enabled)
        put("volume", volume.toDouble())
        put("tones", tones.toJSObject())
    }
}

// ============================================================
// 7. Recorder Options
// ============================================================

data class RecorderOptions(
    val input: RecorderInputOptions = RecorderInputOptions(),
    val output: RecorderOutputOptions = RecorderOutputOptions(),
    val notifications: RecorderNotificationOptions =
        RecorderNotificationOptions(),
    val keepAwake: Boolean = false,
) {
    fun toJSObject(): JSObject = JSObject().apply {
        put("input", input.toJSObject())
        put("output", output.toJSObject())
        put("notifications", notifications.toJSObject())
        put("keepAwake", keepAwake)
    }

    companion object {
        val DEFAULT = RecorderOptions()

        fun fromJSObject(obj: JSObject?): RecorderOptions {
            if (obj == null) return DEFAULT

            // ------------------------------------------------
            // Input
            // ------------------------------------------------

            val inputObj = obj.optionalObject("input")

            val quality = when (
                val rawQuality = inputObj?.optionalValue("quality")
            ) {
                null -> RecorderQuality.MEDIUM.preset

                is String ->
                    QualityConfig.Preset(
                        RecorderQuality.fromString(rawQuality)
                    ).resolve()

                is JSONObject -> {
                    QualityConfig.Custom(
                        sampleRate = rawQuality.optionalInt(
                            "sampleRate",
                            "input.quality.sampleRate",
                            positive = true,
                        ),
                        channelCount = rawQuality.optionalInt(
                            "channelCount",
                            "input.quality.channelCount",
                        ),
                        echoCancellation = rawQuality.optionalBoolean(
                            "echoCancellation",
                        ),
                        noiseSuppression = rawQuality.optionalBoolean(
                            "noiseSuppression",
                        ),
                        autoGainControl = rawQuality.optionalBoolean(
                            "autoGainControl",
                        ),
                    ).resolve()
                }

                else -> invalidOption("input.quality")
            }

            if (quality.channelCount !in 1..2) {
                invalidOption("input.quality.channelCount")
            }
            if (quality.sampleRate !in 4_000..192_000) {
                invalidOption("input.quality.sampleRate")
            }

            val input = RecorderInputOptions(
                quality = quality,
                volume = (
                    inputObj?.optionalDouble(
                        "volume",
                        "input.volume",
                    ) ?: DEFAULT.input.volume.toDouble()
                ).toFloat(),
            )

            if (!input.volume.isFinite()) {
                invalidOption("input.volume")
            }

            if (input.volume < 0f) {
                invalidOption("input.volume")
            }

            // ------------------------------------------------
            // Output
            // ------------------------------------------------

            val outputObj = obj.optionalObject("output")

            val format = when (
                val rawFormat = outputObj?.optionalValue("format")
            ) {
                null -> DEFAULT.output.format

                is String ->
                    AudioOutputFormat.fromString(rawFormat)

                else -> invalidOption("output.format")
            }

            val output = RecorderOutputOptions(
                format = format,

                minDuration = outputObj?.optionalLong(
                    "minDuration",
                    "output.minDuration",
                ) ?: DEFAULT.output.minDuration,

                maxDuration = outputObj?.optionalLong(
                    "maxDuration",
                    "output.maxDuration",
                ) ?: DEFAULT.output.maxDuration,

                maxSuspend = outputObj?.optionalLong(
                    "maxSuspend",
                    "output.maxSuspend",
                ) ?: DEFAULT.output.maxSuspend,
            )

            if (
                output.maxDuration > 0 &&
                output.minDuration > output.maxDuration
            ) {
                invalidOption(
                    "output.minDuration > output.maxDuration"
                )
            }

            if (output.maxDuration > 0) {
                val projected = output.maxDuration.toDouble() / 1000.0 *
                    quality.sampleRate * quality.channelCount * 2
                if (projected > Encoder.MAX_WAV_BYTES) {
                    invalidOption("output.maxDuration exceeds WAV RIFF limit")
                }
            }

            // ------------------------------------------------
            // Notifications
            // ------------------------------------------------

            val notifObj = obj.optionalObject("notifications")
            val tonesObj = notifObj?.optionalObject("tones")

            val defaultTones = DEFAULT.notifications.tones

            val tones = RecorderToneOptions(
                start = tonesObj?.optionalString("start")
                    ?: defaultTones.start,

                pause = tonesObj?.optionalString("pause")
                    ?: defaultTones.pause,

                resume = tonesObj?.optionalString("resume")
                    ?: defaultTones.resume,

                stop = tonesObj?.optionalString("stop")
                    ?: defaultTones.stop,

                error = tonesObj?.optionalString("error")
                    ?: defaultTones.error,
            )

            val notifications = RecorderNotificationOptions(
                enabled = notifObj?.optionalBoolean("enabled")
                    ?: DEFAULT.notifications.enabled,

                volume = (
                    notifObj?.optionalDouble(
                        "volume",
                        "notifications.volume",
                    ) ?: DEFAULT.notifications.volume.toDouble()
                ).toFloat(),

                tones = tones,
            )

            if (
                !notifications.volume.isFinite() ||
                notifications.volume < 0f ||
                notifications.volume > 1f
            ) {
                invalidOption("notifications.volume")
            }

            // ------------------------------------------------
            // Keep Awake
            // ------------------------------------------------

            val keepAwake = obj.optionalBoolean("keepAwake")
                ?: DEFAULT.keepAwake

            return RecorderOptions(
                input = input,
                output = output,
                notifications = notifications,
                keepAwake = keepAwake,
            )
        }
    }
}

// ============================================================
// 8. JSON Parsing Helpers
// ============================================================

private fun invalidOption(name: String): Nothing {
    throw RecorderException(
        RecorderErrorCode.INVALID_OPTIONS,
        name,
    )
}

/**
 * Missing fields use defaults.
 * Explicit null or invalid types are rejected.
 */
private fun JSONObject.optionalValue(
    key: String,
): Any? {
    if (!has(key)) return null

    if (isNull(key)) {
        invalidOption(key)
    }

    return get(key)
}

private fun JSONObject.optionalObject(
    key: String,
): JSONObject? {
    return when (val value = optionalValue(key)) {
        null -> null
        is JSONObject -> value
        else -> invalidOption(key)
    }
}

private fun JSONObject.optionalString(
    key: String,
): String? {
    return when (val value = optionalValue(key)) {
        null -> null
        is String -> value
        else -> invalidOption(key)
    }
}

private fun JSONObject.optionalBoolean(
    key: String,
): Boolean? {
    return when (val value = optionalValue(key)) {
        null -> null
        is Boolean -> value
        else -> invalidOption(key)
    }
}

private fun JSONObject.optionalDouble(
    key: String,
    name: String,
    positive: Boolean = false,
): Double? {
    val value = optionalValue(key) ?: return null

    if (value !is Number) {
        invalidOption(name)
    }

    val number = value.toDouble()

    if (
        !number.isFinite() ||
        number < 0.0 ||
        (positive && number <= 0.0)
    ) {
        invalidOption(name)
    }

    return number
}

private fun JSONObject.optionalInt(
    key: String,
    name: String,
    positive: Boolean = false,
): Int? {
    val value = optionalValue(key) ?: return null

    if (value !is Number) {
        invalidOption(name)
    }

    val number = value.toDouble()

    if (
        !number.isFinite() ||
        number % 1.0 != 0.0 ||
        number < Int.MIN_VALUE.toDouble() ||
        number > Int.MAX_VALUE.toDouble() ||
        (positive && number <= 0.0)
    ) {
        invalidOption(name)
    }

    return number.toInt()
}

private fun JSONObject.optionalLong(
    key: String,
    name: String,
): Long? {
    val value = optionalValue(key) ?: return null

    if (value !is Number) {
        invalidOption(name)
    }

    val number = value.toDouble()

    // JavaScript Number.MAX_SAFE_INTEGER
    val maxSafeInteger = 9_007_199_254_740_991.0

    if (
        !number.isFinite() ||
        number % 1.0 != 0.0 ||
        number < 0.0 ||
        number > maxSafeInteger
    ) {
        invalidOption(name)
    }

    return number.toLong()
}
