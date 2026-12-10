# MiniTools 開發指南

> 本文件保留原 MiniTools 的歷史說明；Vivian 移植版現行入口、平台、驗證及維護方式見 [Vivian Toolchain](VIVIAN-TOOLCHAIN.md)。歷史驗收紀錄不代表本次收尾版本已通過。

## 基準與環境

正式初始版本為 v1.7.0，Git 主分支為 `main`，使用 TypeScript（原生型別移除），不將核心轉換成 MJS。既有 `.mjs` 自身驗證替身是測試輔助程式。完整環境需求見 [README](README.md)。

```sh
npm ci
node run.ts ver
node run.ts config check
node run.ts self test core
node run.ts self test env
node run.ts self test --verbose
```

Node 22.6–22.17 需加 `--experimental-strip-types`。環境依賴缺失不得以替身成功冒充整合測試通過。Core 不啟動模擬器；Environment 為唯讀；Integration 使用實際 SDK 和音訊裝置。

## 修改規約

- 保持 CLI、Config、公開 `test-api.ts` 與 Report Schema 相容。破壞性修改需明確版本化。
- 保持測試順序、動態 Readback、輪詢上限、音訊門檻及 PASS/WARNING/FAIL/NOT_TESTED 語意；不要以盲等替代狀態檢查。
- 外部命令由 `core/commands.ts` 及配置管理，新增 Action 必須核對兩平台支援及驗證能力；不支援不可假判 PASS。
- 案例使用 `test-api.ts` 的 type-only import，客戶案例在 `tests/`，官方整合驗證在 `demos/`，工具自身測試在 `core/self-tests/`。
- Host 音訊與模擬器為共用資源；任何會改變狀態的操作須持有 Session Lock。保存原值，寫入、Readback、還原及確認。
- 不強制終止模擬器，不接管無法驗證所有權的裝置。外部 Emulator 自身的 kill 寬限不等同工具強制終止。
- 本機覆寫使用 Git 忽略的 `test.config.local.json`；不將本機絕對工具路徑、執行報告、所有權紀錄、SDK Build 或 node_modules 提交至 Git。

## 測試與提交

修改後先執行 Core，再檢查環境，依變更範圍進行整合及反向測試。涉及 Session、鎖或音訊還原時，需驗證真實 Ctrl+C、跨程序互斥、Fast→一般模式與原始音量還原。保留原始報告及對應 SHA-256 供驗收，不提交個人執行資料。命令矩陣基準 fixture 在 `core/self-tests/fixtures/commands-v1.5.json`，不得為了讓回歸測試過關而無理由更新。

正式版以 Git Tag 發行；更新 `core/version.ts`、`package.json`、`package-lock.json` 與 CHANGELOG，確認 `ver` 和報告版本一致。更新使用文件並重新驗證受影響功能。
