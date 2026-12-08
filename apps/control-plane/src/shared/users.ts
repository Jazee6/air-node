import * as v from "valibot";

export const ResetCycleInput = v.variant("type", [
  v.object({ type: v.literal("monthly"), day: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(31)) }),
  v.object({ type: v.literal("every"), days: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(3650)) }),
  v.object({ type: v.literal("never") }),
]);

const Id = v.pipe(v.string(), v.minLength(1));

export const UserInput = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64), v.regex(/^[^\r\n]+$/)),
  /** 流量配额（字节），null 表示不限 */
  quotaBytes: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER))),
  resetCycle: ResetCycleInput,
  /** 到期时间（毫秒时间戳），null 表示永不到期 */
  expiresAt: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  /** 单节点在线 IP 上限（IPv6 按 /64 聚合），null 表示不限 */
  maxOnlineIps: v.optional(v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000))), null),
  disabled: v.boolean(),
  note: v.pipe(v.string(), v.maxLength(500)),
  groupIds: v.pipe(v.array(Id), v.maxLength(100)),
});
export type UserInput = v.InferOutput<typeof UserInput>;

export const NodeGroupInput = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64), v.regex(/^[^\r\n]+$/)),
  nodeIds: v.pipe(v.array(Id), v.maxLength(500)),
});
export type NodeGroupInput = v.InferOutput<typeof NodeGroupInput>;
