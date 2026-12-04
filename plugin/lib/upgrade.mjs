// 升级检查的清单：静态四项 + 三件实机。数据在这里，gate --upgrade 只负责跑与打印。
// 测试直接断言这份清单，不必 spawn CLI、也抓不到 stdout 文本就当通过。
export const UPGRADE_CHECKS = ["doc-check", "params", "selftest", "check-injection"];

export const UPGRADE_LIVE = [
  "memory_read 一个不存在的 id → 应回「没有这个 id。」",
  "看状态行：记忆图 / 冒烟 / 落盘 / 检索 四段都在",
  "搜一次 → memory_cite 一个召回 id → 该节点 stats.cite 应 +1",
  "对一个已存在的文件用 write → 没读过全文且没写过必须被拒；读过全文且文件没变，或本会话写过且写后没变应放行；edit 成功不算。守卫失效不报警，只会不再拦",
];

export function upgradePlan() {
  return { checks: [...UPGRADE_CHECKS], live: [...UPGRADE_LIVE] };
}
