# MiniTools 維護與交接

> 本文件保留原 MiniTools 的歷史說明；Vivian 移植版現行入口、平台、驗證及維護方式見 [Vivian Toolchain](VIVIAN-TOOLCHAIN.md)。歷史驗收紀錄不代表本次收尾版本已通過。

## 初始交付與驗收基準

Git Repository：`https://github.com/xenixcom/minitools.git`；主分支 `main`，初始 Tag `v1.7.0`。本版本由已在 macOS 驗收的 1.7.0 候選版封版，正式化變更限於產品名稱、版本、依賴鎖檔、文件及 Git 管理；不調整核心測試標準。真實客戶案例尚未提供，因此不宣稱已驗證客戶產品。

候選版使用者提供的終端記錄顯示 Core 41 項、Environment 7 項通過；先前驗收亦涵蓋雙平台整合、Fast 保留及重用、正常關閉、跨程序互斥、Android Ctrl+C、Host 音量寫入及還原。保留平台 `NOT_TESTED` 與 Warning，不能將其解讀為所有能力皆已驗證。正式版封裝環境非 macOS，需以正式 ZIP 再執行 Core/Environment 作為版本及依賴鎖檔的交付核對。

## 維護流程

1. 從乾淨 checkout 執行 `npm ci`；確認 `node run.ts ver` 及 `config check`。
2. 在 `test.config.local.json` 設定本機 AVD、iOS Simulator、Gradle 路徑；不要提交個人配置值。
3. 依序執行 Core、Environment、Integration。收集 JSON、平台 Log 和必要 WAV；對照版本及 SHA-256。
4. 若有 Regression，先重現及定位，不先放寬 Timeout 或音訊門檻。修復後重跑受影響驗證。
5. 發行前更新版本、CHANGELOG、README 和鎖檔，建立 Git Tag 及乾淨 ZIP，產生 SHA-256。

## 常見維護情境

- `Gradle missing`：確認 `tools.gradle` 或 `MINITOOLS_GRADLE`，不可將個人絕對路徑加入交付配置。
- 模擬器所有權無法確認：用 `devices` 查詢，使用者確認後正常關閉；不篡改 token 或紀錄。
- 互斥鎖競爭：正常等待原 Session 結束，或由操作者 Ctrl+C；不要刪除 OS 鎖檔。為與候選版互斥，內部鎖檔名稱維持相同。
- 音量還原失敗：檢查 Cleanup 與裝置 UID、原始值、Readback；必要時使用音訊 MIDI 設定人工恢復。
- Self Test `EXPECTED_FAILURE`：刻意注入失敗以確認原 FAIL 路徑，不代表整體異常。
- `NOT_TESTED`：平台不具等價 Readback 或 fixture 未覆蓋；勿以成功命令替代驗證。

## 技術限制與後續注意

- iOS 音量維持唯讀，部分系統事件及產品錄音中斷、WAV recovery 不在現有驗證能力內。
- Emulator 內建 Shutdown 寬限已配置為 120 秒；工具不主動強制終止，但不能保證外部 Emulator 永不自行終止。
- Swift CoreAudio UID 查詢曾出現 Optional<CFString> 指標編譯警告。封版保留已通過實機測試的原始程式，避免在缺乏 macOS 編譯驗證時改變指標生命週期；若修正，須重新驗證裝置身份查詢、設定及還原。
- Android/iOS Native fixture ID 與內部所有權 marker 保持相容；產品名稱更改不應導致 fixture 身份改變。
- GitHub Actions 不沿用舊版 workflow；未來新增 CI 應以正式 CLI 與 Schema 2 為依據，分別保存 Core、環境及整合結果。
