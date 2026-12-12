// 宿主契约台账（2026-12-12）：宿主行为假设的**唯一出处**。
// 只登记「我们代码依赖了宿主行为」的条目，不抄宿主 API 清单。
// 引用口径：代码头注写 `immunity/tables/host-contracts.mjs#HC-x`，不再各自复述宿主行为；
// 运行期层提到已登记包名时必须带这类引用（断言在 tests/suites/static-guards-selftest.mjs）。
// hostVer = 核对当天的宿主包版本（从宿主 package.json 读），供将来 gate 比对——当前 gate 尚未比对。
// hostModule + hostExt 两个字段拼出宿主文件路径：宿主包内路径是**外部标识**，不是本树文件，
// 所以不落成本树裸文件名（写 `lib/output` 加「扩展名 js」，不写全名）；这样也不撞裸文件名闸。
// 数据表零 import（immunity/tables 的约定）：这里只放声明数据。
export const HOST_CONTRACTS = [
  {
    id: "HC-1",
    hostPackage: "dsh-subprocess-local",
    hostModule: "lib/output",
    hostExt: ".js",
    hostLines: "71-84/116-134/142-155",
    behavior: "保留尾部、丢头部；首次溢出 spill 写全量；字节级切、整段解码 ⇒ 伪影在保留段开头",
    impact: "若方向反过来，剥位逻辑会错；spill 若只存保留段，「full output」文案会撒谎",
    assumedAt: { date: "2026-12-12", plugin: "2.41.0", hostVer: "0.2.2-rc.5" },
    codeRefs: ["lib/ps-shell.mjs::withoutTruncationArtifact", "lib/post-execute.mjs"],
    verifiedBy: "read",
  },
  {
    id: "HC-2",
    hostPackage: "dsh-jobs-local",
    hostModule: "lib/index",
    hostExt: ".js",
    hostLines: "419-446",
    behavior: "JobRegistry.start 同步跑完 starter 才返回（start 返回前调用 spec.run(handle)）",
    impact: "若改成异步调度，tools/ps.mjs 的 hooks.current 会在 start 返回时还没就位——取消路径按「命令未启动」兜底",
    assumedAt: { date: "2026-12-12", plugin: "2.41.0", hostVer: "0.2.2-rc.5" },
    codeRefs: ["tools/ps.mjs"],
    verifiedBy: "read",
  },
];
