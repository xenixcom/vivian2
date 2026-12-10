# MiniTools 系統架構

> 本文件保留原 MiniTools 的歷史說明；Vivian 移植版現行入口、平台、驗證及維護方式見 [Vivian Toolchain](VIVIAN-TOOLCHAIN.md)。歷史驗收紀錄不代表本次收尾版本已通過。

## 模組責任

| 模組 | 職責 |
|---|---|
| run.ts | CLI、配置入口、平台串行調度、Session 生命週期 |
| test-api.ts | 對外 TestCase、TestStep、TestAPI 型別 |
| core/config.ts | 預設值、共用與本機配置逐層合併、驗證、外部工具路徑 |
| core/version.ts | 工具版本常數 |
| core/session.ts | 平台準備、所有權、命令執行、資源管理、Cleanup |
| core/session-lock.ts / .swift | 同一系統使用者跨目錄互斥、父子程序共用 OS 鎖 |
| core/host-audio.ts / audio-diagnostics.swift | 音訊裝置與 volume/mute 交易、Readback、還原 |
| core/commands.ts | 平台 Action 與 argv 映射、Timeout |
| core/tests.ts | 案例載入、驗證、排序、篩選及共用 API |
| core/audio.ts | WAV 特徵與品質判定 |
| core/self-tests/ | Core、Environment、Integration 調度、報告與替身驗證 |
| core/test-app/、core/assets/ | Android/iOS MiniTest fixture 與參考 WAV |
| demos/、tests/ | 官方案例、客戶案例（相同介面） |

## 執行關係

`run.ts` → 配置及 CLI → Session Lock → Session 準備 → Test Loader/Runner → 平台 Action / 音訊分析 → Cleanup → Session 結果。

雙平台依序執行 Android、iOS，父程序及子程序共用鎖。Core 與唯讀 Environment 不占用真實 Session 鎖。整合階段使用正式測試引擎，不另建一套案例邏輯。

## 不變量

- 測試順序由 Step order 決定，而非檔案名稱；跨平台共享案例規格，特殊能力用明確平台限制。
- `--fast` 僅決定是否保留已驗證所有權的模擬器。一般模式亦可重用，完成後 Shutdown 並查詢確認。
- 所有權以 Android boot ID / iOS boot marker 與本地紀錄查驗。未確認所有權不接管。
- Host 音量交易以裝置 UID 驗證身份；只還原實際修改的控制值，Cleanup 狀態獨立於 Test Result。
- 報告 Schema 2 分開頂層檢查與未驗證子項目；Exit Code 0 不代表全部能力已覆蓋。
- 音訊判定門檻屬於測試標準，而非執行環境配置。iOS volume 是唯讀診斷。

詳細 CLI、配置、API、支援矩陣及報告欄位見 [README](README.md)。
