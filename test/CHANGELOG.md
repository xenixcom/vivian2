# Changelog

> 本文件保留原 MiniTools 的歷史說明；Vivian 移植版現行入口、平台、驗證及維護方式見 [Vivian Toolchain](VIVIAN-TOOLCHAIN.md)。歷史驗收紀錄不代表本次收尾版本已通過。

## v1.7.2（候選，待整合驗證）

- Android Power readback 同時驗證目標 `mWakefulness` 與 `mWakefulnessChanging=false`；保留既有輪詢設定，新增狀態轉換回歸測試。

- Android Force-stop 案例以有界 PID readback 取代啟動及停止後的單次判定；不重複執行狀態變更指令。
- 新增 `polling.appPid`、公開 `wait_pid()` 及 PID 判定、輪詢和案例順序回歸測試。
- 對異常 PID 查詢結果保留 FAIL；空輸出的 exit 1 暫依 `pidof` 無匹配程序契約解讀，仍需目標環境確認。
- 紀錄 Intel macOS 上 Android API 32 x86_64 音訊失真與 API 33 替代環境；不變更音訊標準。

## v1.7.1

- 支援選用的本機配置 `test.config.local.json`，保留共用配置及既有環境變數優先順序。
- Git 忽略本機配置與根目錄 `reports.zip`。
- `clear reports` / `clear all` 保留或重建 `reports/.gitkeep`。
- 新增本機配置及報告清理回歸測試。

## v1.7.0

初始正式發行。

- TypeScript CLI、配置管理、跨平台共用案例與公開 Test Case API。
- Core / Environment / Integration 自身驗證、官方 Demos、客戶案例目錄。
- 音訊閉環品質分析、Host 音量控制及 Readback/還原。
- 模擬器所有權驗證、Fast 保留與重用、Graceful Shutdown、跨目錄 Session Lock。
- Report Schema 2、獨立 Test/Cleanup/Session 結果、未覆蓋能力統計。
- 正式使用手冊、架構、開發與交接維護文件。
