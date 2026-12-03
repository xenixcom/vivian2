package io.labx.vivian

import android.os.Bundle
import com.getcapacitor.BridgeActivity
import io.labx.vivian.plugins.recorder.RecorderPlugin

class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(RecorderPlugin::class.java)
        super.onCreate(savedInstanceState)
    }
}
