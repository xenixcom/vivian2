# Vivian Recorder

Vivian App 專用 Android／iOS Capacitor Local Plugin。產品契約與驗收條件以專案私人知識倉庫保存的 V1.5 正式規格書和驗收包為準。

## 安裝與建置

Android 可在 Linux 或 macOS 建置，iOS 需 macOS 與 Xcode。依目標安裝 Node.js、Android SDK 與 Java。最低支援 Android API 24、iOS 15。

```sh
npm ci
npm run build
cd android && ./gradlew :app:assembleDebug
```

iOS Simulator Debug 建置（從專案根目錄執行）：

```sh
xcodebuild -project ios/App/App.xcodeproj -scheme App -sdk iphonesimulator \
  -configuration Debug CODE_SIGNING_ALLOWED=NO build
```

Release 可用 `cd android && ./gradlew :app:assembleRelease` 與
`xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Release build`；
實際裝置與發行建置需要對應簽章。

首次安裝或前端資產更新後，依 Capacitor 工作流程執行 `npx cap sync`。如需 Release 簽署，使用專案所屬團隊的 Xcode／Android 簽章設定。

## 使用

```ts
import { Recorder } from './plugins/recorder';

const data = await Recorder.addListener('data', (result) => {
  // 在下次 start 前，由 App 自行保存 result.uri 指向的 WAV。
});
const errors = await Recorder.addListener('error', (error) => {
  console.error(error.code, error.detail);
});
await Recorder.requestPermissions();
await Recorder.start({ auto: false, options: { input: { quality: 'medium' } } });
await Recorder.pause();
await Recorder.resume();
await Recorder.stop(); // Promise<void>；音訊由 data event 交付
await data.remove();
await errors.remove();
```

`start({ auto: true })` 和非 WAV 輸出在 V1 不支援。`minDuration`、`maxDuration`、`maxSuspend` 的單位是毫秒；各設為 0 表示該限制停用。Preset、欄位與錯誤碼見 `src/plugins/recorder/`。

| 狀態 | 可操作 |
| --- | --- |
| idle | start、查詢 |
| initializing | cancel、查詢 |
| recording | pause、stop、cancel、查詢 |
| paused | resume、stop、cancel、查詢 |
| stopping／canceling | 查詢 |

同時只允許一項狀態操作；初始化期間的 Cancel 是例外。Resume 失敗時，清理完成後保持 paused，已保存錄音可繼續 Stop。

Recorder 在私有 Cache 的 `recorder/` 建立暫存 WAV。正常或可封檔的異常錄音由 `data` event 交付；App 負責移至自己的 History。App 重啟可使用 Capacitor Filesystem 掃描 Cache，不應自動修改 WAV；下一次 Start 會清理舊 Cache。Cancel 與不足 `minDuration` 的錄音不交付。

## 檢查與驗收

日常開發使用一般 App 建置或 Remote Development；需要測試時選擇案例與平台，可使用 fast 保留模擬器。正式驗收採固定 SHA、非 fast、完整案例證據及正常清理。工具鏈 Self-Test 獨立於 Recorder 產品驗收，不是每次開發的必要前置。

私人專案知識倉庫保存的 V1.5 驗收包包含矩陣、固定 WAV、產生器與 SHA-256。逐項驗收須依規格保留裝置／OS、命令、結果、事件與音訊等證據；沒有證據的項目保持 `NOT_TESTED`。真實系統音訊中斷須有獨立系統證據，不能以模擬命令成功代替。

Vivian Toolchain 源自 MiniTools v1.7.2，並包含 Vivian 專案的 Host Command Matrix 與 Linux Android Session 擴充；這不是正式的 MiniTools v1.8 發行版。現行操作及驗證指南見 [Vivian Toolchain](test/VIVIAN-TOOLCHAIN.md)，原始框架說明見 [test/README.md](test/README.md)。

```sh
./run build                     # 一般建置
./run android                   # 一般 Android 建置與執行
./run ios                       # 一般 iOS 建置與執行
(cd test && npm ci)              # MiniTools 依賴，僅測試需要
./run test android --test A-01  # Android 測試建置、安裝、測試
./run test ios --test A-01      # iOS 測試建置、安裝、測試
./run test                     # 使用設定檔的預設平台（共用預設 both）
./run test both                # 明確選擇兩平台，依序測試
```

只有 `vite build --mode test` 注入 `test/app/entry.ts`；正常及 debug 建置不注入測試入口。切回正常版時須重新建置並同步 Capacitor Web Assets，不可直接發行上一輪測試版的 Native Build。MiniTools Core 只在 Host 端執行，不打包進 WebView。

Vivian 測試入口使用 `./run test`，僅在測試專用模擬器上使用。Android 非 fast 測試初始化會清除 Vivian App 資料；fast 模式保留產品資料，只重置測試介面的暫存證據。目前已實作 A-01、A-02、A-03 三個案例。歷史 A-01、Linux Android A-02/A-03 與 iOS A-03 的驗證結果僅適用於當時版本；收尾後的新版本尚未回歸，不能視為全部 62 項驗收通過。

### Apple Silicon Mac 本機開發與測試

使用與雲端相同的原始碼、CLI、測試案例及報告格式；不需要 GitHub Actions、Mailbox、Runner 憑證或遠端 Agent。首次建置須能取得 npm、Gradle 與 Swift Package 依賴。

環境需求（Vivian 產品建置，與獨立 MiniTest fixture 需求不同）：

- Node.js 24（與目前 CI 一致）、Python 3。
- Android：JDK 21、Android SDK Platform-Tools、Emulator、SDK Platform 36、Build-Tools 36.0.0；使用倉庫內 Gradle 8.14.3 Wrapper。Apple Silicon 建議建立 API 33 Google APIs ARM64 (`arm64-v8a`) 測試 AVD，不使用 Linux Runner 的 x86_64 映像。
- iOS：完整 Xcode、已安裝的 iOS Simulator Runtime；Simulator Debug 建置不需實機發行簽章。專案使用 Swift Package Manager。
- 音訊：BlackHole 2ch、SwitchAudioSource；確認輸入和輸出清單都存在所配置的裝置，並授予必要的 macOS 麥克風權限。不要為本工具強制重啟本機音訊服務。

從專案根目錄執行：

```sh
npm ci
npm ci --prefix test
node test/run.ts config check
node test/run.ts self test core
```

Self Test 使用獨立 fixture，直接呼叫 `test/run.ts`，不要設定 `VIVIAN_TEST_TARGET`。只測單一平台時執行對應的環境檢查即可。

在 `test/test.config.local.json` 設定本機名稱；檔案已排除於 Git。下列為範例，請以實際存在的 AVD、Simulator 及音訊裝置為準：

```json
{
  "platform": "android",
  "fast": false,
  "avd": "Vivian_API33",
  "ios": "iPhone 17",
  "tools": { "gradle": "../android/gradlew" },
  "audio": {
    "inputDevice": "BlackHole 2ch",
    "outputDevice": "BlackHole 2ch"
  }
}
```

可用 `adb devices`、`emulator -list-avds`（Android SDK emulator 需位於 PATH）、`xcrun simctl list devices available` 及 `SwitchAudioSource -a -t input` / `SwitchAudioSource -a -t output` 查閱實際環境。Android SDK 路徑可用 ANDROID_HOME 或 ANDROID_SDK_ROOT，未設定時使用 macOS 預設 SDK 路徑。CLI 明確平台選擇優先於本機設定。

設定本機裝置名稱後，先檢查所需平台環境：

```sh
node test/run.ts self test env android
node test/run.ts self test env ios
```

```sh
./run test --test A-01
./run test android --fast --test A-01
./run test android --fast --test A-03
node test/run.ts devices
node test/run.ts devices clear all
./run test ios --test A-01
```

`--fast` 保留已驗證所有權的模擬器，下次仍執行 Build、Install 與測試。Mac 本機建議單平台使用 `--fast`，切換平台前先清理；兩平台依序測試時使用 `./run test both --test A-01` 且配置 `fast: false`，避免兩台保留裝置同時運行。正常測試不指定 `--fast` 時仍依配置的 fast 值決定是否保留。

報告保留於 `test/reports/android/` 或 `test/reports/ios/`，目前 A-01、A-02、A-03 各自建立獨立案例證據目錄；run.log 會由下一次同平台測試覆寫，需保留時先複製。正常 App 執行使用 `./run android` 或 `./run ios`，不注入測試入口。

本機 M1 環境尚需實際驗證；上述是共用工具鏈的使用方式，不宣稱已在使用者 Mac 上完成測試。

### 移植版識別及相容性

獨立自測 fixture 使用 `io.labx.minitools.probe`（不影響 Vivian App ID）。iOS 裝置所有權 marker 使用 `MINITOOLS_OWNER`；升級前應由原工具正常結束其保留的 Simulator，或由使用者自行正常關閉。新版本不會認領使用舊 marker 的 boot instance。共用 OS session lock、所有權 token 核對、清理規則及音訊判定標準不變。公開前執行 `python3 scripts/public_guard.py`；其結果僅為啟發式文字、檔名和文件封存檢查，不代表完整安全認證。
