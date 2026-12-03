
package io.labx.vivian.plugins.recorder

import java.io.FileNotFoundException
import java.io.IOException

// ============================================================
// 1. Error Codes
// ============================================================

/**
 * Recorder error codes shared with errors.ts.
 *
 * Native returns code and optional detail only.
 * Standard messages and numeric codes are resolved in TS.
 */
enum class RecorderErrorCode {

    // 21xx: Lifecycle & State
    INVALID_STATE,
    INVALID_OPTIONS,

    // 22xx: Permission & Security
    PERMISSION_DENIED,
    PERMISSION_UNKNOWN,
    INSECURE_CONTEXT,

    // 23xx: Hardware & Device
    MICROPHONE_UNAVAILABLE,
    DEVICE_DISCONNECTED,

    // 24xx: Storage & FileSystem
    STORAGE_FULL,
    FILE_WRITE_FAILED,

    // 25xx: Network & Transport (reserved)

    // 26xx: Processing & Codec
    RECORDING_FAILED,
    ENCODING_FAILED,
    UNSUPPORTED_FORMAT,

    // 27xx: OS & Resource
    AUDIO_INTERRUPTED,
    BACKGROUND_RESTRICTED,

    // 28xx: Policy & Quota
    LIMIT_REACHED,
    MAX_SUSPEND_REACHED,
    MIN_DURATION_NOT_REACHED,

    // 29xx: Unknown & External
    UNKNOWN,
}

// ============================================================
// 2. Error Result
// ============================================================

data class RecorderErrorResult(
    val code: RecorderErrorCode,
    val detail: String? = null,
) {
    /**
     * Payload for JS:
     * {
     *   code: RecorderErrorCode,
     *   detail?: string
     * }
     */
    fun toMap(): Map<String, Any> = buildMap {
        put("code", code.name)

        if (!detail.isNullOrBlank()) {
            put("detail", detail)
        }
    }
}

// ============================================================
// 3. Recorder Exception
// ============================================================

class RecorderException(
    val errorCode: RecorderErrorCode,
    val detail: String? = null,
    cause: Throwable? = null,
) : Exception(detail ?: errorCode.name, cause) {

    fun toResult(): RecorderErrorResult =
        RecorderErrorResult(
            code = errorCode,
            detail = detail,
        )

    companion object {

        /**
         * Normalize a native exception into RecorderErrorResult.
         *
         * Explicit RecorderException codes always take priority.
         *
         * Do not infer specific Recorder failures from
         * ambiguous generic exceptions.
         */
        fun parse(
            throwable: Throwable?,
        ): RecorderErrorResult {
            if (throwable == null) {
                return RecorderErrorResult(
                    RecorderErrorCode.UNKNOWN
                )
            }

            if (throwable is RecorderException) {
                return throwable.toResult()
            }

            val detail = throwable.localizedMessage
                ?: throwable.message

            val code = when (throwable) {

                is CaptureStopTimeout ->
                    RecorderErrorCode.RECORDING_FAILED

                is SecurityException ->
                    RecorderErrorCode.PERMISSION_DENIED

                is FileNotFoundException ->
                    RecorderErrorCode.FILE_WRITE_FAILED

                is IOException -> {
                    if (isStorageFull(throwable)) {
                        RecorderErrorCode.STORAGE_FULL
                    } else {
                        // In this Recorder, checked java.io.IOExceptions originate
                        // from WAV/cache file operations, not AudioRecord.read().
                        RecorderErrorCode.FILE_WRITE_FAILED
                    }
                }

                else ->
                    RecorderErrorCode.UNKNOWN
            }

            return RecorderErrorResult(
                code = code,
                detail = detail,
            )
        }

        /**
         * Recognize commonly reported no-space errors.
         *
         * Other I/O errors must be classified by the
         * subsystem that knows what operation failed.
         */
        private fun isStorageFull(
            error: IOException,
        ): Boolean {
            val message = error.message ?: return false

            return message.contains(
                "ENOSPC",
                ignoreCase = true,
            ) || message.contains(
                "No space left on device",
                ignoreCase = true,
            )
        }
    }
}
