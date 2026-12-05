import { TUNING_ITEMS, type TuningItem } from "@airnode/protocol";
import * as v from "valibot";

export { TUNING_ITEMS, type TuningItem };

/** 节点调优的四项开关（ADR-0006）；时间同步关闭时不做改动 */
export type TuningSwitches = Record<TuningItem, boolean>;

export const TUNING_OFF: TuningSwitches = { network: false, resources: false, timeSync: false, firewall: false };
export const TUNING_ON: TuningSwitches = { network: true, resources: true, timeSync: true, firewall: true };

/** 修改部分开关 */
export const TuningInput = v.partial(
  v.object({ network: v.boolean(), resources: v.boolean(), timeSync: v.boolean(), firewall: v.boolean() }),
);
export type TuningInput = v.InferOutput<typeof TuningInput>;
