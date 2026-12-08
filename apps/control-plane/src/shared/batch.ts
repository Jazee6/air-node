import * as v from "valibot";

/** 单次批量用户操作上限 */
export const BATCH_USER_MAX = 200;
/** 单次批量节点操作上限 */
export const BATCH_NODE_MAX = 50;
/** 单次 Workers 请求向 NodeConnection DO 扇出子请求上限（留足余量低于 50 上限） */
export const BATCH_DO_PUSH_LIMIT = 40;

const Id = v.pipe(v.string(), v.minLength(1));
const GroupIds = v.pipe(v.array(Id), v.minLength(1), v.maxLength(100));

export const UserBatchAction = v.variant("type", [
  v.object({ type: v.literal("enable") }),
  v.object({ type: v.literal("disable") }),
  v.object({ type: v.literal("add_groups"), groupIds: GroupIds }),
  v.object({ type: v.literal("remove_groups"), groupIds: GroupIds }),
  v.object({
    type: v.literal("renew"),
    mode: v.literal("extend"),
    days: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(3650)),
  }),
  v.object({
    type: v.literal("renew_set"),
    expiresAt: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  }),
  v.object({
    type: v.literal("set_quota"),
    quotaBytes: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER))),
  }),
  v.object({
    type: v.literal("set_max_online_ips"),
    maxOnlineIps: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000))),
  }),
  v.object({ type: v.literal("reset_usage") }),
  v.object({ type: v.literal("delete") }),
]);
export type UserBatchAction = v.InferOutput<typeof UserBatchAction>;

export const UserBatchInput = v.object({
  ids: v.pipe(v.array(Id), v.minLength(1), v.maxLength(BATCH_USER_MAX)),
  action: UserBatchAction,
});
export type UserBatchInput = v.InferOutput<typeof UserBatchInput>;

export const NodeBatchAction = v.variant("type", [
  v.object({ type: v.literal("upgrade_agent") }),
  v.object({ type: v.literal("reapply_tuning") }),
  v.object({ type: v.literal("add_groups"), groupIds: GroupIds }),
  v.object({ type: v.literal("remove_groups"), groupIds: GroupIds }),
  v.object({ type: v.literal("set_default_outbound"), defaultOutboundId: v.nullable(Id) }),
]);
export type NodeBatchAction = v.InferOutput<typeof NodeBatchAction>;

export const NodeBatchInput = v.object({
  ids: v.pipe(v.array(Id), v.minLength(1), v.maxLength(BATCH_NODE_MAX)),
  action: NodeBatchAction,
});
export type NodeBatchInput = v.InferOutput<typeof NodeBatchInput>;

export const NodeBatchPushInput = v.object({
  nodeIds: v.pipe(v.array(Id), v.minLength(1), v.maxLength(BATCH_DO_PUSH_LIMIT)),
});
export type NodeBatchPushInput = v.InferOutput<typeof NodeBatchPushInput>;

export type BatchFailure = { id: string; reason: string };

export type BatchResult = {
  succeeded: string[];
  failed: BatchFailure[];
  /** 受影响节点数超出单次 DO 扇出上限时返回剩余待推节点，前端分片调用 /nodes/batch-push */
  pendingPushNodeIds?: string[];
};
