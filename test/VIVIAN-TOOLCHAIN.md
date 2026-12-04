# Vivian Toolchain — 現行入口與驗證指南

本文件補充源自 MiniTools v1.7.2 的 Vivian 專用移植版；不是上游 MiniTools v1.8 發行版。保留 [原框架手冊](README.md) 供查閱歷史介面，現行平台及 Self-Test 以本文件及實際程式為準。候選版尚未完成三平台及 Apple Silicon 實機驗收，不是正式封版。

## 操作入口

從專案根目錄執行，先安裝 test 依賴；產品 A-01 另需根目錄產品依賴、SDK、Gradle 或 Xcode。以下指令需在已準備且專供測試的環境執行。配置 fast=false 才是非保留模式，省略 --fast 不會覆寫已存在的 fast=true。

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

iOS optional native diagnostic unavailable 不等於 A-01 失敗，也不等於已取證。Android am start 回傳 timeout、PID verified、App ready 為不同觀察，仍以原 A-01 gate 判定。

## 正式依賴與歷史資料

core/source-identity.ts 是共用核心來源指紋清單。雖然路徑含 experimental，linux-live-audio-identity.mjs 與 linux-owner-record.mjs 是正式 Session 相依，不可任意刪除；linux-owner-emulator-test.mjs 亦供 retained-session regression 驗證。其他研究 fixture 與既有歷史流程保留，不以路徑名稱推斷可以移除。上游手冊與現行指南分開維護。

## Workflow 索引

以下為本移植版現行 19 個 workflow 的用途分類，不代表所有入口已通過最終驗收，也不代表允許同時執行。除明示 dispatch 外，多數研究 workflow 由自身檔案 push 觸發。修改前必須核對 branch/path、public guard 與實際 runner 資源。不可透過修改多個 workflow 同時觸發真實驗收。

| Workflow（.github/workflows/） | 分類 / 用途 |
|---|---|
| vivian-linux-host-audio.yml | 正式離線 Core/host audio 回歸 |
| vivian-a01-offline-regression.yml | A-01 離線回歸 |
| vivian-test-selfcheck.yml | macOS 離線 Core / 唯讀 env，非完整 integration |
| vivian-linux-fast-regression.yml | 真實兩次獨立 fast CLI / 同 boot 與資源驗證 |
| vivian-ios-a01-recheck.yml | iOS A-01 回歸，待補完整 Self-Test 與診斷摘要接線 |
| vivian-android-a01-once.yml | macOS Intel Android A-01，待補完整 Self-Test |
| vivian-android-remote.yml | 遠端開發入口，非正式驗收 |
| remote-agent-unit.yml | 遠端開發離線測試 |
| vivian-ios-a01.yml | 歷史雙平台選擇 A-01 入口 |
| vivian-linux-a01.yml | Linux S10 port isolation 研究 |
| vivian-linux-repeat-a01.yml | 同 boot repeated A-01 實驗 |
| vivian-linux-owner-emulator.yml | emulator ownership binding |
| vivian-linux-owner-live.yml | 真實 PulseAudio identity |
| vivian-linux-owner-record.yml | ownership record 離線 |
| vivian-linux-persistent-deploy.yml | persistent deployment |
| vivian-linux-signal-control.yml | synthetic positive control |
| vivian-linux-wav-analysis.yml | 私有 WAV 獨立分析 |
| vivian-audio-feature-research.yml | controlled audio features |
| vivian-natural-audio-research.yml | natural audio fixtures |

## 封版前驗證

固定候選版本，單一平台依序 Linux Android、macOS iOS、macOS Android。每平台先完整獨立 Self-Test，再原有 A-01；Linux 另需兩次獨立 fast session 及實際 identity/build/install/cleanup。最後由 Apple Silicon Mac 本機驗收。歷史 PASS 不可跨 commit 合併為同候選驗收。未完成必要驗證須標為 NOT_TESTED 或 BLOCKED；產品 Recorder V1.5 62 項驗收另立基準。此指南沒有聲稱任何真實平台的新測試已執行。
