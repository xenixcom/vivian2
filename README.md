# Vivian Recorder

Vivian App 專用 Android／iOS Capacitor Local Plugin。產品契約與驗收條件以 `docs/` 中的 V1.5 規格書和驗收包為準。

## 安裝與建置

需 macOS、Node.js、Xcode、Android SDK 與 Java。最低支援 Android API 24、iOS 15。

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

`docs/Vivian_Recorder_V1_5_驗收測資與62項測試矩陣.zip` 包含矩陣、固定 WAV、產生器與 SHA-256。逐項驗收須依規格保留裝置／OS、命令、結果、事件與音訊等證據；沒有證據的項目保持 `NOT_TESTED`。真實系統音訊中斷須有獨立系統證據，不能以模擬命令成功代替。

測試框架使用已移植的 MiniTools v1.7.1；框架說明見 [test/README.md](test/README.md)。

```sh
./run build                     # 一般建置
./run android                   # 一般 Android 建置與執行
./run ios                       # 一般 iOS 建置與執行
(cd test && npm ci)              # MiniTools 依賴，僅測試需要
./run test android --test A-01  # Android 測試建置、安裝、測試
./run test ios --test A-01      # iOS 測試建置、安裝、測試
./run test                     # 兩平台依序執行
```

只有 `vite build --mode test` 注入 `test/app/entry.ts`；正常及 debug 建置不注入測試入口。切回正常版時須重新建置並同步 Capacitor Web Assets，不可直接發行上一輪測試版的 Native Build。MiniTools Core 只在 Host 端執行，不打包進 WebView。

測試需符合 MiniTools 的 macOS、模擬器及音訊環境要求。獨立 MiniTools Self Test 使用原本的 fixture；直接在 `test/` 執行其 Self Test，不設定 `VIVIAN_TEST_TARGET`。Vivian 測試入口使用 `./run test`，僅在測試專用模擬器上使用。Android 測試初始化會清除 Vivian App 資料。首案 A-01 已實作，尚未完成實機／模擬器驗證；不得將語法或命令解析檢查當作錄音驗收。

### 移植版識別及相容性

獨立自測 fixture 使用 `io.labx.minitools.probe`（不影響 Vivian App ID）。iOS 裝置所有權 marker 使用 `MINITOOLS_OWNER`；升級前應由原工具正常結束其保留的 Simulator，或由使用者自行正常關閉。新版本不會認領使用舊 marker 的 boot instance。共用 OS session lock、所有權 token 核對、清理規則及音訊判定標準不變。公開前執行 `python3 scripts/public_guard.py`；其結果僅為啟發式文字、檔名和文件封存檢查，不代表完整安全認證。
