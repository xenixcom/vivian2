# Vivian Toolchain — 現行入口與驗證指南

本文件補充源自 MiniTools v1.7.2 的 Vivian 專用移植版；不是上游 MiniTools v1.8 發行版。保留 [原框架手冊](README.md) 供查閱歷史介面，現行平台及 Self-Test 以本文件及實際程式為準。候選版尚未完成三平台及 Apple Silicon 實機驗收，不是正式封版。

## 操作入口

從專案根目錄執行，先安裝 test 依賴；產品案例另需根目錄產品依賴、SDK、Gradle 或 Xcode。以下指令需在已準備且專供測試的環境執行。配置 fast=false 才是非保留模式，省略 --fast 不會覆寫已存在的 fast=true。

```sh
npm ci --prefix test
node test/run.ts config check
./run test self test core
./run test self test env android
./run test self test android
./run test android --test A-01
node test/run.ts devices
node test/run.ts devices clear all
```

macOS 的 iOS 驗證改為明確指定 ios；兩平台必須依序執行。獨立 Self-Test 預設 macOS both、Linux android；Linux 不支援 ios 或 both。一般產品 CLI 未指定平台時仍採配置，Linux 應明確指定 android。Self-Test 不允許 --test 或 --tests-dir；根目錄入口自動 unset VIVIAN_TEST_TARGET，使用獨立 MiniTest 及內建 demos。直接呼叫 test/run.ts 時不要設定該環境變數。不要使用內部 __integration 子程序入口作為操作介面。

| Host | Android | iOS | 音訊 |
|---|---|---|---|
| Linux | 支援的目標，真實最終驗收待完成 | 不支援 | 本機 PulseAudio server、pactl、paplay |
| macOS | 支援的目標，真實最終驗收待完成 | 支援的目標，真實最終驗收待完成 | BlackHole 2ch、SwitchAudioSource |
| Apple Silicon Mac | 本機實測待完成，使用 ARM64 AVD | 本機實測待完成 | 同 macOS |

配置優先序：CLI > environment > test.config.local.json > test.config.json > defaults。保留既有 timeout/polling 與音訊判定。不得因測試失敗任意放寬。

## Self-Test 是獨立的驗證防線

- CORE：離線測試，不啟動真實設備、不改 host 音訊；包含 host-aware CLI/env fixtures、Darwin command matrix、Linux audio/ownership/lock 與 lifecycle mocks。
- ENV：唯讀檢查實際 host、target 與依賴，不能取代真實整合，也不替使用者自動修復環境。
- INTEGRATION：完整 self test <platform> 在同一次呼叫先執行 CORE、ENV，再以獨立 MiniTest 驗證現有 demos 與 cleanup；原始產品 A-01 不可代替。
- 正式報告：test/reports/self-test/*.json，保留 schemaVersion 2、requiredCoverage、各階段結果、必要與可選缺項、source SHA-256、有效設定。requiredChecksPassed 必須為 true；PASS_WITH_WARNING 須核對已知可選限制與實際 warning，不得把必要缺項誤當成功。fullSuitePassed 是既有雙平台欄位，不可將單平台的 false 誤解為失敗。
- Android 12 個必要 demo steps，iOS 5 個；另有已明示不適用或可選能力的 steps，依 report.ts 既有契約判定。未驗證的 Recorder crash recovery 不屬 MiniTest。
- 測試報告、run.log、WAV、事件及診斷可能包含私有資料。保留各次證據；下一次同平台測試前先另存 run.log。公開輸出只應有允許的狀態與非敏感結果。

## 資源管理與異常復原

使用 test/run.ts devices 觀察設備及所有權；devices clear <name-or-ID> 或 devices clear all 只清理工具能驗證所有權的設備。名稱不唯一時使用 ID。未驗證的裝置不接管、不強制終止。Linux fast 保留需驗證 boot、server、resource identity；下次仍須 build/install。Linux nonfast 異常退出可能留下未具備完整 retained metadata 的設備，後續不能保證自動接管或回復；先停止新測試，檢查裝置、registry 與音訊資源，由操作者確認確屬自己的殘留資源再依原生工具正常處理。不刪鎖檔、不偽造 owner、不任意清除其他裝置或 PulseAudio 資源。未確認 cleanup/restore 不得視為成功。nonfast 當前程序自有裝置的原有清理契約不變。

iOS optional native diagnostic unavailable 不等於產品案例失敗，也不等於已取證。Android am start 回傳 timeout、PID verified、App ready 為不同觀察；依所選案例的實際證據判定。

## 正式依賴與歷史資料

core/source-identity.ts 是共用核心來源指紋清單。雖然路徑含 experimental，linux-live-audio-identity.mjs 與 linux-owner-record.mjs 是正式 Session 相依，不可任意刪除；linux-owner-emulator-test.mjs 亦供 retained-session regression 驗證。S3/S5 啟動與路由實驗已從正式 Core 移除；linux-owner-emulator-test.mjs 只保留實際使用的跨程序 verify 模式，舊 deploy/record 實驗及其專用程式保留於既有 Git 版本。產品案例 NOT_TESTED 不視為 PASS_WITH_WARNING；前置環境診斷缺項獨立記錄。Self-Test 的必要及可選覆蓋規則不變。上游手冊與現行指南分開維護。

## Workflow 索引

日常 Remote Agent 啟動不再先跑產品案例；準備完成後可依現有 Mailbox 命令執行 build、reinstall、test、shutdown。Session 及個別案例結果分開記錄。

現行開發分支三個手動入口共用單一 concurrency group，普通提交不啟動 Runner。選擇一個平台及工作模式。

| Workflow（.github/workflows/） | 用途 |
|---|---|
| vivian-offline.yml | Linux 離線回歸，或單一 macOS Runner 依序執行 Core 與 iOS 環境檢查 |
| vivian-android-remote.yml | Linux / macOS Android 遠端開發（managed_audio 僅 macOS） |
| vivian-validation.yml | Linux Android、macOS Android、macOS iOS 正式產品案例或獨立 Self-Test；Linux retained 模式為既有兩次 fast CLI 回歸 |

產品驗收使用 product 模式與既有案例 ID，固定 checkout SHA、非 fast、原始案例判定、私有證據與 cleanup；不需要建立專用分支或 Workflow。尚未實作的案例不會被當作成功。Self-Test 與 retained 回歸分開選擇。既有 A-01 專用診斷及封存歷史仍可查閱，並非每個產品案例的必要前置。手動入口需完成 GitHub 預設分支註冊後才能選擇實際開發分支；本候選尚未完成註冊與動態驗證。

## 驗證與交付

日常開發、工具鏈驗證、Recorder 正式驗收各自執行，不強制固定次序或無關案例。需要驗證工具鏈變更時，先選擇受影響的離線檢查，按需要執行獨立 Self-Test 或 retained regression；正式產品驗收使用原 62 項矩陣中已實作的案例。固定候選 SHA 並保存實際證據，未完成的案例維持 NOT_TESTED。歷史 PASS 不可跨 commit 合併為同候選驗收。Apple Silicon Mac 本機仍待實測。本收尾版本尚未完成離線與動態回歸。
