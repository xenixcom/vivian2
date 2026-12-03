# Vivian test cases

These host-side cases use MiniTools TestAPI and the existing Vivian Recorder API via `../app/entry.ts`, which is injected exclusively by `vite build --mode test`. Use `./run test android --test A-01` or `./run test ios --test A-01` from the project root. Evidence is saved in `test/reports/<platform>/a01-*/`. The source of truth is the V1.5 matrix in `docs/`.

A-01 is implemented but not dynamically verified. No other acceptance cases are implemented here. The original MiniTools demos and fixture remain available for independent toolkit checks.
