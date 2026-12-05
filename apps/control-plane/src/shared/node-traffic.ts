import { NODE_TRAFFIC_DIRECTIONS } from "@airnode/protocol";
import * as v from "valibot";
import { ResetCycleInput } from "./users.ts";

export { NODE_TRAFFIC_DIRECTIONS };

/** 节点流量上限设置（ADR-0007） */
export const NodeTrafficInput = v.object({
  /** 节点流量上限（字节），null 表示不限（只统计） */
  capBytes: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(Number.MAX_SAFE_INTEGER))),
  direction: v.picklist(NODE_TRAFFIC_DIRECTIONS),
  resetCycle: ResetCycleInput,
});
export type NodeTrafficInput = v.InferOutput<typeof NodeTrafficInput>;

/** 手动校准：把本周期的节点流量设为 VPS 商面板上的数值 */
export const NodeTrafficCalibrationInput = v.object({
  bytes: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER)),
});
export type NodeTrafficCalibrationInput = v.InferOutput<typeof NodeTrafficCalibrationInput>;
