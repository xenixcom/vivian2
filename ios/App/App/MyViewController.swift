import Capacitor

class MyViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(RecorderPlugin())
        super.capacitorDidLoad()
    }
}
