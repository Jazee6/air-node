import * as v from "valibot";

/** Agent ↔ 控制面协议版本。消息类型在 M1 中补齐。 */
export const PROTOCOL_VERSION = 1;

/** 所有消息共用的 JSON 信封：带 `type` 与 `id`。 */
export const Envelope = v.looseObject({
  type: v.pipe(v.string(), v.minLength(1)),
  id: v.pipe(v.string(), v.minLength(1)),
});
export type Envelope = v.InferOutput<typeof Envelope>;
