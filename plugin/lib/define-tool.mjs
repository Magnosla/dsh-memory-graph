// 工具定义编译：把作者方言编成标准 JSON Schema 的唯一实现。
//
// 拥有：参数表 → {type:"object", properties, required?} 的编译规则。
// 不拥有：业务校验、执行顺序、渲染——那些在 tools/ 适配器与器官里。
// 依赖：无。纯函数，不读文件、不读时钟、不读宿主。
// 契约：defineTool({ name, parameters, ... }) → { ...definition, parameters: JSON Schema }
// 调用方：index.js；tools/ 需要时可直接 import（它们不再经 index 转手）。
//
// 为什么必须编译（手册 §3⑥）：`ctx.tools.register()` 把 parameters 原样发给模型
// 服务端，不做编译。直接发裸属性表有两个后果：
//   ① 属性名撞上 JSON Schema 关键字（参数名叫 `type`），服务端把它的值当关键字
//      校验，直接 400：`… is not valid under any of the schemas listed in the
//      'anyOf' keyword`（2026-11-07 真踩过）。
//   ② `required: true` 只存在于作者方言里，服务端看不见，必填形同虚设。

export function defineTool(definition) {
  const properties = {};
  const required = [];
  for (const [key, spec] of Object.entries(definition.parameters ?? {})) {
    const { required: isRequired, ...schema } = spec;
    // required 只认布尔（2026-12-02）：写 "yes" 会被静默丢掉，必填悄悄变可选，
    // 而注释/手册/运行期三处都还写着「必填」。
    if (isRequired !== undefined && typeof isRequired !== "boolean") {
      throw new Error(`工具 ${definition.name} 的参数 ${key}：required 必须是布尔，收到 ${JSON.stringify(isRequired)}`);
    }
    properties[key] = schema;
    if (isRequired === true) required.push(key);
  }
  return {
    ...definition,
    parameters: {
      type: "object",
      properties,
      // 空数组也要给：结构守卫要求每个工具都有 required（2026-11-21，memory_authority 无必填参数）。
      required,
      // 未知参数一律拒（2026-12-02）：`tags` 写成 `tag` 时旧行为是静默丢内容——
      // 写出去的东西少了，却没有任何信号。
      additionalProperties: false,
    },
  };
}
