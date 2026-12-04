import * as v from "valibot";

export const RoutingPolicyInput = v.object({
  blockPrivate: v.boolean(),
  blockBittorrent: v.boolean(),
});
export type RoutingPolicyInput = v.InferOutput<typeof RoutingPolicyInput>;

/** 默认屏蔽内网与回环地址（architecture §8），BT 可选 */
export const DEFAULT_ROUTING_POLICY: RoutingPolicyInput = { blockPrivate: true, blockBittorrent: false };
