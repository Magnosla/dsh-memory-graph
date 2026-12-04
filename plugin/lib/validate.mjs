// 校验形状的三件套（2026-12-02）：把「补一个个例」换成「落在集合外就拒」。
//
// 为什么单独成文件：以前每个校验点都手写 `if (!SET.has(x)) throw`，于是「补一个特例」永远比
// 「建一个集合」便宜，代码就一路往黑名单滑。把三种判据做成一行调用后，正确做法比错误做法短。
//
// 约定：这里只判形状，不读盘、不 import 业务模块（lib 的底层，谁都能用）。
// 与重试闸不同：没有状态，纯函数。

/** 值必须落在闭合集合里（数组或 Set）。 */
export function assertIn(set, value, label) {
  const members = set instanceof Set ? set : new Set(Array.isArray(set) ? set : []);
  if (!members.has(value)) {
    const available = [...members].join("、") || "(空集合)";
    throw new Error(`${label} 不在闭合集合里：${JSON.stringify(value)}。可用值：${available}`);
  }
  return value;
}

/** 值必须是规范形：canon(value) === value，否则拒（用来堵「同一含义的多种写法」）。 */
export function assertCanon(canon, value, label) {
  const folded = canon(value);
  if (folded !== value) {
    throw new Error(`${label} 不是规范形：${JSON.stringify(value)} 应写作 ${JSON.stringify(folded)}`);
  }
  return value;
}

/**
 * 形状判据：键集闭合 + 逐键类型/必填/枚举。
 * spec: { key: { type: "string"|"number"|"integer"|"boolean"|"object", required?: boolean, enum?: any[] } }
 * 未知键一律拒（这就是 additionalProperties: false 的手写版）。
 */
export function assertShape(spec, value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} 必须是对象；收到 ${JSON.stringify(value)}`);
  }
  const known = new Set(Object.keys(spec));
  for (const key of Object.keys(value)) {
    if (!known.has(key)) {
      throw new Error(`${label} 有不认识的键：${key}。可用键：${[...known].join("、")}`);
    }
  }
  for (const [key, rule] of Object.entries(spec)) {
    const item = value[key];
    if (item === undefined) {
      if (rule.required === true) throw new Error(`${label} 缺必填键：${key}`);
      continue;
    }
    const okType =
      rule.type === "integer"
        ? Number.isSafeInteger(item)
        : rule.type === "number"
          ? typeof item === "number" && Number.isFinite(item)
          : rule.type === "array"
            ? Array.isArray(item)
            : rule.type === "object"
              ? item !== null && typeof item === "object" && !Array.isArray(item)
              : typeof item === rule.type;
    if (!okType) {
      throw new Error(`${label}.${key} 类型不对：要 ${rule.type}，收到 ${JSON.stringify(item)}`);
    }
    if (Array.isArray(rule.enum) && !rule.enum.includes(item)) {
      throw new Error(`${label}.${key} 不在枚举里：${JSON.stringify(item)}。可用值：${rule.enum.join("、")}`);
    }
  }
  return value;
}
