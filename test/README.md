# MiniTools 使用手冊

> 本頁保留原框架的 macOS 說明。Vivian 移植版現行 Linux/macOS 能力、Self-Test 預設平台及正式入口見 [Vivian Toolchain 指南](VIVIAN-TOOLCHAIN.md)。如有不同，以現行指南與實際程式為準。

MiniTools 是一套在 macOS 上執行的 Android Emulator / iOS Simulator 測試工具，使用共用的 TypeScript 案例介面、內建 MiniTest 測試程式與虛擬音訊裝置，驗證錄音閉環及系統控制行為。工具提供環境配置、自身驗證、模擬器管理、音訊品質分析及可供自動化處理的測試報告。

## 1. 系統需求

| 項目 | 需求 |
|---|---|
| 主機 | macOS，具有執行指定模擬器所需的 CPU、記憶體與磁碟空間 |
| Node.js | 建議 22.18+ 或 24+，支援原生 TypeScript 型別移除；22.6–22.17 使用 `--experimental-strip-types` |
| npm | 安裝 `package.json` 所列依賴（FFT.js 4.0.4） |
| Xcode / Swift | Xcode Command Line Tools、Swift 與 `xcrun`；iOS 測試另需完整 Xcode 與已安裝的 iOS Simulator Runtime |
| Android | Android SDK Platform-Tools、Emulator、Android SDK 35、可用的 AVD、相容的 JDK 與 Gradle（AGP 8.7.2；建議 JDK 17、Gradle 8.11.1） |
| 音訊 | BlackHole 2ch 或其他可用的虛擬音訊路由裝置、SwitchAudioSource、macOS `afplay` |

請先安裝所需 SDK、建立 AVD 與 iOS Simulator，並依 macOS 提示授予必要的麥克風存取權限。只執行單平台測試時，不需要另一平台的整合環境。

## 2. 安裝及快速開始

取得 [MiniTools Repository](https://github.com/xenixcom/minitools) 或解壓交付 ZIP 後，在工具根目錄執行：

```sh
npm ci
node run.ts ver
node run.ts config check
node run.ts self test core
node run.ts self test env
```

`ver` 顯示工具版本。`config check` 驗證配置格式，`self test core` 驗證工具自身，`self test env` 檢查本機環境。若環境檢查回報缺少 Gradle，請在 `test.config.local.json` 的 `tools.gradle` 指定已安裝的可執行檔。

確認環境檢查通過後：

```sh
node run.ts self test --verbose
```

完整自身驗證依序執行 Core、Environment 與 Android/iOS 內建案例。若需要保留模擬器供下一次測試使用：

```sh
node run.ts self test --fast --verbose
node run.ts devices
```

下一次不加 `--fast`，工具會重用可驗證所有權的模擬器，並於測試結束後正常關閉：

```sh
node run.ts self test --verbose
node run.ts devices
```

使用舊版 Node.js 時，將各範例中的 `node run.ts` 改為 `node --experimental-strip-types run.ts`。

## 3. 目錄結構

```text
run.ts                  CLI 入口
test.config.json        共用預設配置
test.config.local.json  選用的本機覆寫配置（不納入 Git）
test-api.ts             公開案例型別介面
package.json            套件及依賴
package-lock.json       鎖定依賴版本
core/                   工具程式及內部資源
  assets/               內建參考音訊
  test-app/             Android/iOS MiniTest
  self-tests/           工具自身驗證
demos/                  官方示範案例
tests/                  使用者自訂案例
reports/                執行結果（執行時建立）
```

所有相對配置及案例目錄均以工具根目錄為基準，不依賴啟動時的工作目錄。使用者通常只需操作 CLI、配置、`demos/`、`tests/` 與 `reports/`。

## 4. CLI 指令

| 指令（接在 `node run.ts` 後） | 用途 |
|---|---|
| `android` / `ios` / `both` | 執行使用者案例；both 依序執行 Android、iOS |
| `self test [android\|ios\|both]` | Core + Environment + 內建示範案例；預設 both |
| `self test core` | 自身邏輯與音訊分析驗證，不啟動模擬器 |
| `self test env [android\|ios\|both]` | 環境及依賴檢查，不啟動模擬器、不修改音量或音訊路由 |
| `ver` | 顯示工具版本，不依賴配置 |
| `config` | 顯示合併預設值、配置與環境變數後的配置 |
| `config check` | 驗證配置格式及範圍，不檢查外部工具是否存在 |
| `devices` | 列出運行中的模擬器及所有權 |
| `devices clear <name或ID>` | 正常關閉指定模擬器；同名裝置須使用 ID |
| `devices clear all` | 正常關閉本工具已確認所有權的模擬器 |
| `clear` | 清除本機 Build、暫存資料與運行中模擬器內的 MiniTest 資料 |
| `clear reports` | 清除 reports 內容，保留或重建 `.gitkeep` |
| `clear all` | 結合兩種清除，並正常關閉已確認所有權的模擬器 |
| `--help` / `-h` | 顯示使用說明 |

測試指令選項：

| 選項 | 用途 |
|---|---|
| `--fast` | 測試後保留已確認所有權的模擬器 |
| `--verbose` | 即時顯示命令及 stdout/stderr |
| `--avd <name>` | 指定 Android AVD |
| `--ios <name>` | 指定 iOS Simulator |
| `--tests-dir <dir>` | 指定使用者案例目錄；相對或絕對路徑 |
| `--test <id>` | 依案例 ID 精確選取單一使用者案例 |

Self Test 一律使用內建 `demos/`，不接受 `--tests-dir` 或 `--test`。普通測試不指定平台時採用配置的 `platform`。`--fast`、`--verbose` 為啟用旗標，若需停用，請將配置中的對應值設為 `false` 並省略旗標。

## 5. 配置參考

`test.config.json` 使用 JSON 格式。省略欄位時採預設值；未知欄位、型別錯誤、超出範圍的數值及互相衝突的配置會被拒絕。優先順序為 CLI、適用的環境變數、`test.config.local.json`、`test.config.json`、內建預設值。兩份 JSON 逐層合併，皆使用相同驗證；本機檔可省略，不存在時不影響原有用法。

例如在工具根目錄建立 `test.config.local.json`：

```json
{
  "tools": {
    "gradle": "/absolute/path/to/gradle"
  }
}
```

本機配置與根目錄 `reports.zip` 均由 `.gitignore` 排除；共用配置仍由 Git 追蹤。

### 5.1 一般配置與工具路徑

| 欄位 | 預設值 | 用途 |
|---|---|---|
| `platform` | `both` | 普通測試預設平台 |
| `fast` | `false` | 測試後保留模擬器 |
| `verbose` | `false` | 即時顯示執行過程 |
| `avd` | `Medium_Phone` | Android AVD 名稱 |
| `ios` | `iPhone 17` | iOS Simulator 名稱 |
| `testsDir` | `tests/` | 普通測試案例目錄 |
| `tools.gradle` | `gradle` | Gradle 可執行檔或完整路徑 |
| `tools.emulator` | `auto` | 自 SDK 及 PATH 尋找 Emulator，亦可指定路徑 |
| `tools.node` | `node` | 音訊分析子程序使用的 Node |
| `tools.adb` | `adb` | Android Platform-Tools |
| `tools.xcrun` / `tools.xcodebuild` | 同名命令 | Apple 工具及 Swift |
| `tools.switchAudioSource` | `SwitchAudioSource` | 主機音訊路由工具 |
| `tools.afplay` / `tools.ps` / `tools.cat` / `tools.touch` | 同名命令 | 播放、系統監控與檔案操作 |

工具路徑可使用 PATH 中的命令或絕對路徑。雙平台調度使用當前執行中的 Node。環境變數 `MINITOOLS_AVD`、`MINITOOLS_IOS`、`MINITOOLS_GRADLE` 可覆蓋對應配置。相容配置鍵 `gradle`、`androidVolume` 仍可讀取，但不得與新配置衝突。

環境相容性觀察：特定 Intel macOS 主機上的 Android API 32 x86_64 Google APIs AVD 曾出現音訊閉環失真；改用 API 33 x86_64 AVD 後多次通過音訊門檻。遇到相同現象可保留原 AVD 並以 `MINITOOLS_AVD` 選擇 API 33 作對照。此為環境替代方案，不代表已定位 API 32 底層根因，也不保證其他環境的結果。

### 5.2 音訊配置

```json
{
  "audio": {
    "inputDevice": "BlackHole 2ch",
    "outputDevice": "BlackHole 2ch",
    "volume": {
      "android": 0.6,
      "ios": 0.6,
      "hostInput": 1.0,
      "hostOutput": 1.0,
      "playback": 1.0
    },
    "hostVolumePolicy": "supported"
  }
}
```

音量值均為 0–1。Android 媒體音量依實際範圍轉為最接近的音量級數並 Readback；`playback` 控制 `afplay` 播放增益。iOS 音量值是診斷比較的參考目標，不控制 Simulator 音量。主機輸入及輸出可配置不同裝置，但路由必須符合實際音訊閉環需求。

`hostVolumePolicy`：

| 值 | 行為 |
|---|---|
| `supported` | 設定可控制的音量與靜音屬性並驗證；無控制能力的項目標示 NOT_TESTED |
| `required` | 要求可讀取且達成指定音量；不具音量控制能力且無法確認目標值時停止測試。無靜音屬性仍如實標示 NOT_TESTED |
| `observe` | 僅進行音量診斷，不修改主機音量或靜音屬性；音訊路由仍照配置切換及還原 |

工具以裝置 ID 與 UID 保存目標音訊裝置的控制值，必要時寫入後讀回確認，並於 Cleanup 還原被修改的控制值與原路由。若設定、讀回或還原失敗，報告會記錄失敗。Sample Rate 為診斷資訊，不強制修改。

### 5.3 Timeout 與 Polling

`timeouts.commands` 使用 Action ID 及平台配置各命令的時間上限（秒）。完整 Action 清單與預設值見附錄。其他 Timeout 除名稱含 `Ms` 外均使用秒；允許為 0 的項目表示無額外子程序時間限制。

| 欄位 | 預設值 |
|---|---:|
| `timeouts.audioRoute` | 10 s |
| `timeouts.audioRouteQuery` / `hostLoad` / `audioAnalysis` / `childSession` | 0 |
| `timeouts.iosAppServiceReady` | 120 s |
| `timeouts.iosAppServiceLatency` | 8 s |
| `timeouts.iosInstallGrace` | 5 s |
| `timeouts.consoleSocketMs` | 1000 ms |
| `timeouts.selfTestCLI` / `selfTestProbe` / `selfTestAudio` / `selfTestHarness` | 10 / 15 / 15 / 30 s |
| `timeouts.sessionLock` | 30 s（鎖輔助程序的時間上限，競爭鎖時直接拒絕） |
| `android.emulatorWaitTimeBeforeKill` | 120 s |

| Polling 欄位 | 預設次數或條件 | 間隔 |
|---|---:|---:|
| `appEvent` | 80 | 250 ms |
| `screenState` | 32 | 250 ms |
| `callState` | 30 | 300 ms |
| `androidDiscovery` | 120 | 2000 ms |
| `androidReady` | 90 | 2000 ms |
| `iosAppService` | 連續 2 次成功 | 3000 ms |
| `iosInstall` | 持續監控 | 1000 ms；監控 Log 每 5 s |
| `shutdown`（iOS） | 60 | 1000 ms |
| `androidShutdown` | 180 | 1000 ms |
| `androidHostMicSettleMs` | — | 3000 ms |
| `emulatorLogIntervalMs` | — | 250 ms |

輪詢上限為查詢次數，而非絕對經過時間；外部命令執行時間另計。調整環境參數不會改變案例中的測試持續時間或音訊判定門檻。

`android.emulatorWaitTimeBeforeKill` 在新啟動 Emulator 時設定其內建 Graceful Shutdown 寬限時間；重用已啟動的 Emulator 時，仍沿用該次啟動的設定。此參數不等同於 Shutdown Command Timeout 或 Shutdown 狀態確認上限。工具不主動強制終止模擬器，但 Emulator 自身仍可能依其內建機制強制終止程序。

## 6. Self Test 與平台功能

Self Test 由三層組成：Core 驗證 CLI、配置、命令矩陣、案例載入及排序、音訊分析、所有權、輪詢、互斥及資源還原等工具邏輯；Environment 檢查實際依賴與裝置；Integration 使用正式測試引擎執行 `demos/` 內建案例。Core 或 Environment 失敗時不啟動 Integration。`[EXPECTED_FAILURE]` 是自身驗證刻意產生且已確認的預期失敗，不是測試套件故障。

| Demo ID | Android | iOS |
|---|---|---|
| `audio-loopback` | 錄音與音訊品質分析 | 錄音與音訊品質分析 |
| `app-switch` | Home、Settings 與前景回復事件確認 | NOT_TESTED：無等價狀態 Readback |
| `screen` | Off/On 及狀態確認 | NOT_TESTED |
| `mic-permission` | 撤銷/授予及權限 Readback | 撤銷/授予命令；效果未獨立驗證 |
| `force-stop` | 終止、PID 查詢與重新錄音事件 | Terminate / Relaunch 與重新錄音事件；PID 未獨立驗證 |
| `incoming-call` | RINGING/IDLE 系統狀態確認 | NOT_TESTED：無支援的 simctl GSM 命令 |
| `cpu-load` | 執行裝置端 CPU 負載命令 | 不適用 |
| `wav-crash-recovery` | NOT_TESTED | NOT_TESTED |

內建案例使用獨立 MiniTest，而非使用者產品中的 Recorder。系統來電狀態不代表應用程式音訊中斷策略已驗證；CPU 負載命令執行不等於產品效能達標。iOS 音量、Recorder interruption handling、WAV crash recovery 等無法由現有 fixture 獨立驗證的能力，不計為通過。

## 7. 自訂案例與公開 API

將可信任的 TypeScript 案例放在 `tests/`（預設為空），或以 `--tests-dir` 指定其他目錄。掃描只包含目錄第一層的 `.ts` 檔案，不包含 `.d.ts`；所有模組都會被載入以識別案例，因此頂層不得包含直接執行測試的副作用。案例是可執行程式碼，僅使用可信任來源。

建立 `tests/capture-start.ts`：

```ts
import type { TestCase } from '../test-api.ts';

export default {
  id: 'capture-start',
  steps: [{
    order: 10,
    async run(api) {
      await api.startCapture();
      api.pass('Capture started');
    }
  }]
} satisfies TestCase;
```

```sh
node run.ts both --test capture-start --verbose
node run.ts android --tests-dir tests/ --test capture-start
```

執行官方示範案例：

```sh
node run.ts both --tests-dir demos/ --test audio-loopback
node run.ts android --tests-dir demos/ --test incoming-call
```

每個案例必須匯出預設 `TestCase`，具有唯一且非空的 `id`、至少一個 `steps`，可選擇提供 `prepareStandalone(api)`。Step 包含整數 `order`、`async run(api)` 及選用的 `platforms: ['android']` 或 `['ios']`。未指定平台表示共用。各平台依數字順序執行選取的 Step，不依檔名排序；同一平台不得有重複的 Step order。`prepareStandalone` 在該案例第一個適用的 Step 前呼叫一次，可透過 `api.caseIds` / `api.selected` 判斷前置狀態。空目錄、非法案例、重複 ID/order 或未知 ID 會拒絕執行。

公開型別入口為 `test-api.ts`，提供 `TestCase`、`TestStep`、`TestAPI`。請使用 type-only import，不直接依賴 `core/` 實作。

| API | 說明 |
|---|---|
| `platform`, `selected`, `caseIds` | 目前平台、單選 ID（可無）、選取案例 ID 集合 |
| `startCapture()` | 啟動 MiniTest 並等待新增 capture_started 事件 |
| `run(action)` | 執行平台 Action；非零退出時失敗 |
| `read_action(action, quiet?)` | 執行 Action 並取得 code、out、err |
| `limit(seconds, argv, capture?, quiet?, output?, binary?)` | 執行外部命令；argv 陣列避免 shell 字串展開；返回 code、out、err |
| `text(result)` / `requireOK(result)` | 讀取文字輸出／檢查退出碼 |
| `events()` / `count(name)` | 讀取 fixture 事件／計算符合名稱的事件行數 |
| `wait_event(name, oldCount)` | 等待指定事件數增加 |
| `wait_power(state)` | Android 電源狀態輪詢；目標 `mWakefulness` 與 `mWakefulnessChanging=false` 須同時成立 |
| `wait_call_state(number)` | Android 來電狀態輪詢 |
| `wait_pid('running' \| 'stopped')` | Android PID 有界狀態讀回；不啟動或終止 App |
| `setCallActive(value)` | 登記模擬來電狀態，讓 Cleanup 能處理掛斷 |
| `log(value)` / `say(message)` | 寫入 Log／同步顯示訊息 |
| `pass(message)` / `fail(message)` | 記錄通過／記錄失敗並中止 |
| `sleep(ms)` / `dateStamp()` | 測試持續時間／時間戳字串 |
| `audioAnalysisTimeout` | 生效的音訊分析子程序時間上限 |

需要在剩餘控制步驟完成後才回報失敗的案例，可由 `run` 回傳 `{ deferredFailure: '原因' }`。一般驗證失敗應使用 `api.fail`；不支援的能力應記錄 `[NOT_TESTED] 原因`，有品質警告則記錄 `[PASS+WARNING] 原因`。不得以僅有命令退出碼為 0 代替必要的狀態驗證。

Android `wait_pid()` 使用 `polling.appPid.maxAttempts`（預設 20）及 `intervalMs`（預設 250），僅讀取 `fault.pid`。首次符合預期即返回，查詢錯誤或耗盡次數則失敗；不重發 start/stop。`fault.pid` 的單次命令 timeout 仍由 Command Matrix 管理（預設 15 秒），輪詢間隔總和最多 4.75 秒，不是整體硬性 timeout。`pidof` exit 1 且 stdout/stderr 皆空暫視為無匹配程序；同樣回傳的無聲傳輸錯誤尚無法區分。iOS 不支援此 Helper。

## 8. 音訊品質與報告

音訊分析比較有效音訊特徵，而非逐 Sample 或逐 Byte 比對。支援 PCM16 或 Float32 WAV（1–8 聲道、8–192 kHz）；預設分析聲道 0。使用 20 ms RMS 包絡與 2048 點 FFT 的 24 個頻帶特徵，排除前後近乎靜音區段，保留內部缺損。可離線使用：

```sh
node core/audio.ts inspect core/assets/tone.wav
node core/audio.ts check core/assets/tone.wav reports/android/capture.wav
node core/audio.ts compare core/assets/tone.wav reports/ios/capture.wav
```

`check` 依判定返回退出碼；`compare` 輸出分析結果，需由呼叫者讀取 JSON 的 `status`。上述錄音檔須先由相應平台測試產生。

| 分析指標 | FAIL 條件 |
|---|---|
| 時域包絡相似度 | < 0.90 |
| 頻域相似度 | < 0.93 |
| 有效長度差 | > max(150 ms, 5%) |
| RMS 衰減或放大 | 絕對值 > 3 dB；> 1 dB 為 Warning |
| Peak 差 | 絕對值 > 3 dB |
| 疑似音訊缺失 | > 10%；少量缺失為 Warning |
| 非預期削波 | Capture Peak > 0.99 且 Reference Peak < 0.95 |

疑似 PCM 局部不連續與零交越頻率差超過 8 Hz 另列診斷 Warning。以上是 MiniTools 內建音訊特徵判定標準，不代表所有錄音產品的驗收規格。

報告位於 `reports/android/`、`reports/ios/`，包含 `run.log`、案例產生的 WAV／事件檔，以及 Android Emulator Log。每個平台的 `run.log` 會於下一次該平台執行時更新，請依需要先備份。自我驗證另產生 `reports/self-test/<unique-run>.json`，各次 JSON 保留獨立檔名。報告記錄工具版本、檔案 SHA-256、實際配置與結果。

| 狀態 | 意義 |
|---|---|
| PASS | 所執行的驗證通過 |
| PASS_WITH_WARNING | 已執行的驗證無失敗，存在品質警告或覆蓋限制 |
| FAIL | 驗證、環境或資源管理失敗 |
| NOT_TESTED | 未執行或不具備所需驗證能力 |

CLI 成功退出碼為 0（包含 PASS_WITH_WARNING），驗證失敗為非零；CLI／配置格式錯誤通常為 2。中斷或外部命令錯誤亦可能返回對應非零碼。

每個平台分別輸出 `TEST_RESULT`、`CLEANUP`、`SESSION_RESULT`。測試失敗但 Cleanup 成功時，整體仍為 FAIL；Cleanup 失敗也會使整體失敗。

### Self Test JSON Schema 2

| 欄位 | 意義 |
|---|---|
| `schemaVersion` | 報告格式版本（2） |
| `version` / `mode` / `platform` | 工具版本、執行範圍、平台 |
| `startedAt` / `finishedAt` | ISO 8601 時間 |
| `status` / `exitCode` / `stages` | 整體結果、退出碼與各階段結果 |
| `summary.checks` | 頂層檢查項目統計（PASS、PASS_WITH_WARNING、FAIL、NOT_TESTED） |
| `summary.coverage.notTested` | 所有已記錄的未驗證項目數，包含 Integration 子項目 |
| `summary.coverage.allRequestedChecksExecuted` | 本次要求的檢查沒有記錄未驗證項目或整體執行異常 |
| `summary.coverage.fullSuitePassed` | both 完整 Self Test 且無警告、失敗或未驗證項目 |
| `notTested` | 未驗證項目明細 |
| `results` | 個別檢查結果；Integration 另含 `testStatus`、`cleanupStatus`、`sessionStatus`（有相應輸出時） |
| `sha256` / `config` | 檔案雜湊與生效配置 |

頂層 `counts`、`allRequestedChecksExecuted` 與 `fullSuitePassed` 亦保留。自動化流程應同時檢查報告狀態、覆蓋資訊與退出碼，不能將未驗證項目視為通過。

## 9. 資源管理及常見問題

- 工具依 Android boot ID 與 iOS boot marker 確認模擬器所有權；紀錄保存在工具目錄的 `.minitools-devices.json`，請勿在保留模擬器時刪除此檔。其他安裝目錄的模擬器不會被自動接管。
- `--fast` 只決定保留與否；已確認所有權的模擬器在一般模式也可重用。重用仍執行 Build、Install 及 Ready 檢查；一般模式測試後正常關閉。中斷或無法安全保留時使用正常 Cleanup。
- 同一 macOS 使用者的 MiniTools 執行個體共用 Session Lock，跨安裝目錄互斥；Android/iOS 子程序沿用同一鎖。鎖競爭會拒絕新 Session。OS 在所有持有程序結束後釋放鎖，不需刪除鎖檔；請勿自行移除 `/tmp/recorder-minitools-<uid>.lock`。工具的鎖不限制其他應用程式或其他系統使用者的音訊操作。
- `devices clear all` 只關閉可驗證所有權的模擬器。`devices clear <name或ID>` 是使用者明確指定的關閉操作，也可關閉外部啟動的模擬器。這些操作不抹除模擬器。
- `clear` 不啟動離線模擬器、不刪除套件依賴、不卸載 App、不抹除裝置或刪除報告；會清除運行中模擬器的 MiniTest 資料，請先備份需要保留的測試資料。
- 正常結束與可處理的中斷會執行 Cleanup；OS 強制終止、主機斷電等無法處理的情境不能保證音訊還原。請避免測試期間手動修改主機音量及路由。

| 問題 | 處理方式 |
|---|---|
| Gradle missing | 檢查 `tools.gradle` 或 `MINITOOLS_GRADLE`；先確認 `gradle --version` |
| AVD / Simulator 找不到 | 檢查名稱、Runtime、SDK，使用 `--avd` / `--ios` 指定 |
| Existing simulator not owned | 先執行 `devices`；確認是否需手動正常關閉指定裝置，再重新執行 |
| Another MiniTools session is active | 讓原有 Session 完成，或正常中斷原有程序；不要刪除鎖檔 |
| Host audio device unavailable / Readback mismatch | 檢查虛擬音訊裝置及系統音訊設定，確認裝置支援指定控制值 |
| Audio FAIL / WARNING | 檢查 `capture.wav`、分析輸出、音訊路由、音量與主機負載 |
| No test cases | 在 `tests/` 新增案例，或使用 `self test`、`--tests-dir demos/` |
| Shutdown not confirmed | 檢查 Emulator Log、`devices` 及實際狀態；必要時調整 Shutdown 配置 |
| Cleanup FAIL | 檢查 `run.log`，確認音訊路由及模擬器狀態；不要將該次 Session 視為通過 |

## 附錄：命令 Action 與預設 Timeout

`—` 表示沒有該平台的對應 Action。`platform.boot` 的 Android 項為命令矩陣值；長時間運行的 Emulator 本體依 Ready 與 Shutdown 監控管理，不適用一般短命令 Timeout。

| Action | Android（秒） | iOS（秒） |
|---|---:|---:|
| `diagnostics.hostAudio` | 30 | 30 |
| `diagnostics.mediaVolume` | 15 | — |
| `audio.mediaVolume.set` | 15 | — |
| `diagnostics.audioState` | 15 | — |
| `devices.list` | 15 | 15 |
| `devices.bootid` | 15 | 15 |
| `devices.mark` | — | 15 |
| `fixture.exists` | 15 | — |
| `fixture.clear` | 15 | — |
| `platform.avds` | 15 | — |
| `platform.devices` | 15 | 15 |
| `platform.wait` | 240 | — |
| `platform.boot` | 15 | 60 |
| `platform.name` | 15 | — |
| `platform.ready` | 15 | 240 |
| `platform.hostmic` | 15 | — |
| `platform.shutdown` | 20 | 30 |
| `platform.appservice` | — | 12 |
| `app.build` | 300 | 300 |
| `app.install` | 120 | 120 |
| `app.clear` | 15 | — |
| `app.start` | 30 | 30 |
| `app.container` | — | 15 |
| `audio.play` | 120 | 120 |
| `audio.stop` | 30 | 15 |
| `lifecycle.home` | 20 | — |
| `lifecycle.settings` | 20 | — |
| `screen.off` | 15 | — |
| `screen.on` | 15 | — |
| `screen.state` | 15 | — |
| `telephony.call` | 20 | — |
| `telephony.cancel` | 20 | — |
| `telephony.state` | 15 | — |
| `permission.revoke` | 15 | 15 |
| `permission.grant` | 15 | 15 |
| `permission.state` | 15 | — |
| `fault.stop` | 15 | 15 |
| `fault.pid` | 15 | — |
| `fault.cpu` | 15 | — |
| `fixture.events` | 15 | 15 |
| `fixture.wav` | 15 | 15 |
