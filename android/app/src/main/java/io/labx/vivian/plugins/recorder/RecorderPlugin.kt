package io.labx.vivian.plugins.recorder

import android.Manifest
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import android.view.WindowManager
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

/** Capacitor bridge only: permissions, binding, Promise completion and events. */
@CapacitorPlugin(
    name = "Recorder",
    permissions = [Permission(alias = "microphone", strings = [Manifest.permission.RECORD_AUDIO])],
)
class RecorderPlugin : Plugin(), Recorder.Listener {
    private val main = Handler(Looper.getMainLooper())
    private var recorder: Recorder? = null
    private var bound = false
    private var destroyed = false

    // One command at a time; the Recorder Service owns all recording state.
    private var activeCall: PluginCall? = null
    private var startCall: PluginCall? = null
    private var pendingInitializationCancel: PluginCall? = null
    private var waitingStart: (() -> Unit)? = null
    private val pendingQueries = mutableMapOf<PluginCall, (Recorder) -> Unit>()
    override fun load() {
        super.load()
        bindRecorder()
    }
    private var connectionTimeout: Runnable? = null

    private fun invalid(message: String) =
        RecorderException(RecorderErrorCode.INVALID_STATE, message)

    private fun reject(call: PluginCall, error: Throwable) {
        val result = RecorderException.parse(error)
        Log.e(
            TAG,
            "reject id=${call.callbackId} code=${result.code} detail=${result.detail}",
            error,
        )
        call.reject(result.detail ?: result.code.name, result.code.name)
    }

    private fun clearConnectionTimeout() {
        connectionTimeout?.let(main::removeCallbacks)
        connectionTimeout = null
    }

    /** Only called on main. A call is resolved or rejected once. */
    private fun finish(call: PluginCall, error: Throwable?) {
        main.post {
            if (activeCall !== call) return@post
            clearConnectionTimeout()
            waitingStart = null
            activeCall = null
            val pendingCancel = if (startCall === call) pendingInitializationCancel else null
            if (startCall === call) {
                startCall = null
                pendingInitializationCancel = null
            }
            if (pendingCancel != null) {
                // A start can finish racing with Cancel. Never leave it recording.
                if (recorder?.state == "recording") {
                    reject(call, invalid("Initialization cancelled"))
                    recorder?.cancel { failure ->
                        main.post {
                            if (failure == null) pendingCancel.resolve() else reject(pendingCancel, failure)
                        }
                    }
                } else {
                    reject(call, error ?: invalid("Initialization cancelled"))
                    pendingCancel.resolve()
                }
            } else if (error == null) call.resolve() else reject(call, error)
        }
    }

    private fun failActive(error: Throwable) {
        activeCall?.let { finish(it, error) }
    }

    private val connection =
        object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
                main.post {
                    if (destroyed) return@post
                    val connected = (binder as? Recorder.LocalBinder)?.getService()
                    if (connected == null) {
                        failActive(invalid("Invalid Recorder Service binder"))
                        unbindRecorder()
                        return@post
                    }
                    recorder = connected
                    try {
                        connected.addBridgeListener(this@RecorderPlugin)
                        val queries = pendingQueries.values.toList()
                        pendingQueries.clear()
                        queries.forEach { it(connected) }
                        clearConnectionTimeout()
                        val start = waitingStart
                        waitingStart = null
                        if (start != null) start() else onState(connected.state)
                    } catch (error: Throwable) {
                        failActive(error)
                    }
                }
            }

            override fun onServiceDisconnected(name: ComponentName?) {
                main.post { connectionLost("Recorder Service disconnected") }
            }

            override fun onBindingDied(name: ComponentName?) {
                main.post { connectionLost("Recorder Service binding died") }
            }

            override fun onNullBinding(name: ComponentName?) {
                main.post { connectionLost("Recorder Service returned null binder") }
            }
        }

    private fun connectionLost(message: String) {
        recorder = null
        clearConnectionTimeout()
        updateKeepAwake(false)
        failActive(invalid(message))
        val queries = pendingQueries.keys.toList()
        pendingQueries.clear()
        queries.forEach { reject(it, invalid(message)) }
        unbindRecorder()
    }

    private fun serviceIntent() = Intent(context, Recorder::class.java)

    private fun startService() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(serviceIntent())
        } else {
            context.startService(serviceIntent())
        }
    }

    private fun bindRecorder() {
        if (bound) return
        if (!context.bindService(serviceIntent(), connection, Context.BIND_AUTO_CREATE)) {
            throw invalid("Unable to bind Recorder Service")
        }
        bound = true
    }

    private fun unbindRecorder() {
        if (!bound) return
        bound = false
        try {
            context.unbindService(connection)
        } catch (error: IllegalArgumentException) {
            Log.w(TAG, "unbindService", error)
        }
    }

    @PluginMethod
    fun start(call: PluginCall) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            try {
                requestPermissionForAlias("microphone", call, "microphonePermissionCallback")
            } catch (error: Exception) {
                reject(call, error)
            }
            return
        }
        executeStart(call)
    }

    @PermissionCallback
    private fun microphonePermissionCallback(call: PluginCall) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) executeStart(call)
        else
            reject(
                call,
                RecorderException(
                    RecorderErrorCode.PERMISSION_DENIED,
                    "Microphone permission denied",
                ),
            )
    }

    private fun executeStart(call: PluginCall) {
        val auto: Boolean
        val options: RecorderOptions
        try {
            // Typed accessors return null for BOTH absent and wrong-typed JSON.
            // Explicit invalid/null fields must not silently become defaults.
            if (call.data.has("auto") && call.getBoolean("auto") == null) {
                throw RecorderException(RecorderErrorCode.INVALID_OPTIONS, "Invalid auto")
            }
            if (call.data.has("options") && call.getObject("options") == null) {
                throw RecorderException(RecorderErrorCode.INVALID_OPTIONS, "Invalid options")
            }
            auto = call.getBoolean("auto") ?: false
            options = RecorderOptions.fromJSObject(call.getObject("options"))
            if (auto) throw RecorderException(RecorderErrorCode.INVALID_OPTIONS, "Auto mode is not implemented")
            if (options.output.format != AudioOutputFormat.WAV) {
                throw RecorderException(RecorderErrorCode.UNSUPPORTED_FORMAT, "Only WAV is implemented")
            }
        } catch (error: Exception) {
            reject(call, error)
            return
        }

        main.post {
            if (!begin(call)) return@post
            startCall = call
            try {
                // A request canceled before binding must not leave an idle microphone
                // foreground Service running. Promote only once a target is bound.
                val start = {
                    val target = requireNotNull(recorder) { "Recorder Service not connected" }
                    Log.d(TAG, "start id=${call.callbackId} serviceState=${target.state}")
                    // INVALID_STATE may not re-promote an existing recorder or
                    // interfere with its foreground Session (V1.5 A-09).
                    if (target.state != "idle") {
                        finish(call, invalid("Recorder is ${target.state}"))
                    } else {
                        startService()
                        target.start(auto, options) { error -> finish(call, error) }
                    }
                }
                if (recorder != null) start()
                else {
                    waitingStart = start
                    bindRecorder()
                    // Timeout is for the *connection only*: do not pretend a running
                    // native Recorder operation has been canceled after a timeout.
                    val timeout = Runnable {
                        if (activeCall === call && waitingStart != null) {
                            waitingStart = null
                            failActive(invalid("Recorder Service connection timed out"))
                            unbindRecorder()
                        }
                    }
                    connectionTimeout = timeout
                    main.postDelayed(timeout, CONNECTION_TIMEOUT_MS)
                }
            } catch (error: Throwable) {
                finish(call, error)
            }
        }
    }

    private fun begin(call: PluginCall): Boolean {
        if (destroyed || activeCall != null) {
            reject(
                call,
                invalid(
                    if (destroyed) "Recorder Plugin destroyed" else "Recorder operation pending"
                ),
            )
            return false
        }
        activeCall = call
        return true
    }

    private fun command(call: PluginCall, execute: (Recorder, (Throwable?) -> Unit) -> Unit) {
        main.post {
            if (!begin(call)) return@post
            val target = recorder
            if (target == null) {
                finish(call, invalid("Recorder Service not connected"))
                return@post
            }
            try {
                execute(target) { error -> finish(call, error) }
            } catch (error: Throwable) {
                finish(call, error)
            }
        }
    }

    @PluginMethod fun pause(call: PluginCall) = command(call) { r, done -> r.pause(done) }

    @PluginMethod fun resume(call: PluginCall) = command(call) { r, done -> r.resume(done) }

    @PluginMethod fun stop(call: PluginCall) = command(call) { r, done -> r.stop(done) }

    @PluginMethod
    fun cancel(call: PluginCall) {
        main.post {
            if (startCall != null && activeCall === startCall) {
                if (pendingInitializationCancel != null) {
                    reject(call, invalid("Cancel already pending"))
                    return@post
                }
                pendingInitializationCancel = call
                if (waitingStart != null) {
                    finish(requireNotNull(startCall), invalid("Initialization cancelled"))
                } else {
                    recorder?.requestInitializationCancel()
                }
            } else {
                command(call) { r, done -> r.cancel(done) }
            }
        }
    }

    @PluginMethod
    fun getState(call: PluginCall) {
        query(call) { call.resolve(JSObject().put("state", it.state)) }
    }

    @PluginMethod
    fun getOptions(call: PluginCall) {
        query(call) { call.resolve(it.options.toJSObject().put("unavailableEffects", com.getcapacitor.JSArray(it.unavailableEffects))) }
    }

    private fun query(call: PluginCall, resolve: (Recorder) -> Unit) {
        main.post {
            val current = recorder
            if (current != null) {
                resolve(current)
            } else if (destroyed) {
                reject(call, invalid("Recorder Plugin destroyed"))
            } else {
                pendingQueries[call] = resolve
                try {
                    bindRecorder()
                    main.postDelayed({
                        if (pendingQueries.remove(call) != null) {
                            reject(call, invalid("Recorder Service connection timed out"))
                        }
                    }, CONNECTION_TIMEOUT_MS)
                } catch (error: Exception) {
                    pendingQueries.remove(call)
                    reject(call, error)
                }
            }
        }
    }

    @PluginMethod
    override fun requestPermissions(call: PluginCall) {
        val aliases = call.getArray("permissions")?.toList<String>()?.toTypedArray()
        if (aliases.isNullOrEmpty()) requestAllPermissions(call, "permissionCallback")
        else requestPermissionForAliases(aliases, call, "permissionCallback")
    }

    @PermissionCallback
    private fun permissionCallback(call: PluginCall) {
        super.checkPermissions(call)
    }

    private fun updateKeepAwake(enabled: Boolean) {
        activity?.runOnUiThread {
            val window = activity?.window ?: return@runOnUiThread
            if (enabled) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    override fun onState(state: String) {
        main.post {
            val keepAwake = recorder?.options?.keepAwake == true
            updateKeepAwake(keepAwake && (state == "recording" || state == "paused"))
            notifyListeners("state", JSObject().put("state", state))
        }
    }

    override fun onDuration(
        rmsDb: Pair<Double, Double>,
        peakDb: Pair<Double, Double>,
        duration: Long,
    ) {
        main.post {
            notifyListeners(
                "duration",
                JSObject().apply {
                    put(
                        "rmsDb",
                        JSArray().apply {
                            put(rmsDb.first)
                            put(rmsDb.second)
                        },
                    )
                    put(
                        "peakDb",
                        JSArray().apply {
                            put(peakDb.first)
                            put(peakDb.second)
                        },
                    )
                    put("duration", duration)
                },
            )
        }
    }

    override fun onData(
        uri: String,
        size: Long,
        duration: Long,
        mimeType: String,
        sampleRate: Int,
        sampleSize: Int,
        channelCount: Int,
    ) {
        main.post {
            notifyListeners(
                "data",
                JSObject().apply {
                    put("uri", uri)
                    put("size", size)
                    put("duration", duration)
                    put("mimeType", mimeType)
                    put("sampleRate", sampleRate)
                    put("sampleSize", sampleSize)
                    put("channelCount", channelCount)
                },
            )
        }
    }

    override fun onError(code: RecorderErrorCode, detail: String?) {
        main.post {
            notifyListeners(
                "error",
                JSObject().apply {
                    put("code", code.name)
                    if (!detail.isNullOrBlank()) put("detail", detail)
                },
            )
        }
    }

    override fun handleOnDestroy() {
        destroyed = true
        main.post {
            clearConnectionTimeout()
            failActive(invalid("Recorder Plugin destroyed"))
            val queries = pendingQueries.keys.toList()
            pendingQueries.clear()
            queries.forEach { reject(it, invalid("Recorder Plugin destroyed")) }
            recorder?.removeBridgeListener(this@RecorderPlugin)
            recorder = null
            unbindRecorder()
            updateKeepAwake(false)
        }
        super.handleOnDestroy()
    }

    companion object {
        private const val TAG = "RecorderPlugin"
        private const val CONNECTION_TIMEOUT_MS = 12_000L
    }
}
