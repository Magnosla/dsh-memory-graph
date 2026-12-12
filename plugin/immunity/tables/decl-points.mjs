// 接入点名单单源（gate 与 decl 引擎共用）：新增接入点只改这一份。
// 2026-12-12（孔卡通电·第 1 级）：holes 进名单——gate 的 decl 行会打印它；执法仍只在
// tests/decl/holes.mjs 的 checks + policy 套件（第 2 级），gate 硬拦留第 3 级单开。
export const DECL_POINTS = ["identity-card", "failure-path", "render", "config", "holes"];
