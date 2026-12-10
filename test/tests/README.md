# Vivian test cases

These host-side cases use MiniTools TestAPI and the existing Vivian Recorder API via `../app/entry.ts`, injected exclusively by `vite build --mode test`. Run `./run test android --test A-01` or `./run test ios --test A-02` from the project root; select any implemented case by its ID. Evidence is saved in `test/reports/<platform>/`. The V1.5 specification and 62-case matrix in the private project knowledge repository are the source of truth.

A-01, A-02 and A-03 have case implementations. Historical results apply to their tested revisions, not automatically to the current revision. The other formal cases remain to be implemented or verified. MiniTools demos and its fixture are for independent toolkit checks. Use the same validation workflow for each implemented case. A case without the required evidence is NOT_TESTED, not a quality warning. No additional case-specific workflow or branch is needed.
