import { m } from "@/paraglide/messages.js";
import {
  BATCH_DO_PUSH_LIMIT,
  BATCH_USER_MAX,
  type BatchFailure,
  type BatchResult,
  type NodeBatchAction,
  type UserBatchAction,
} from "../../shared/batch.ts";
import { api, unwrap } from "./api.ts";

function chunk<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** 自动分片推送剩余受影响节点，保证单次 Worker 请求严格 ≤ 40 个 DO 子请求，并返回推送失败明细 */
async function flushPendingPushes(pending: readonly string[]): Promise<BatchFailure[]> {
  const unique = [...new Set(pending)];
  const failed: BatchFailure[] = [];
  for (const part of chunk(unique, BATCH_DO_PUSH_LIMIT)) {
    try {
      const res = (await unwrap(api.admin.nodes["batch-push"].$post({ json: { nodeIds: part } }))) as BatchResult;
      failed.push(...res.failed);
    } catch {
      for (const id of part) failed.push({ id, reason: "push_failed" });
    }
  }
  return failed;
}

/** 批量用户操作：按 200 上限自动分片，并在受影响节点 > 40 时自动续推；部分分片失败时仍保留已生效结果 */
export async function runUserBatch(ids: readonly string[], action: UserBatchAction): Promise<BatchResult> {
  const succeeded: string[] = [];
  const failed: BatchFailure[] = [];
  const pendingPush = new Set<string>();
  const parts = chunk(ids, BATCH_USER_MAX);

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    try {
      const res = (await unwrap(api.admin.users.batch.$post({ json: { ids: part, action } }))) as BatchResult;
      succeeded.push(...res.succeeded);
      failed.push(...res.failed);
      if (res.pendingPushNodeIds) {
        for (const nid of res.pendingPushNodeIds) pendingPush.add(nid);
      }
    } catch (error) {
      if (i === 0 && succeeded.length === 0) throw error;
      for (const id of part) failed.push({ id, reason: "request_failed" });
    }
  }

  if (pendingPush.size > 0) {
    failed.push(...(await flushPendingPushes([...pendingPush])));
  }
  return { succeeded, failed };
}

/** 批量节点操作：按 40 上限自动分片，严格遵守单次请求 ≤ 40 个 DO 子请求约束；部分分片失败时仍保留已生效结果 */
export async function runNodeBatch(ids: readonly string[], action: NodeBatchAction): Promise<BatchResult> {
  const succeeded: string[] = [];
  const failed: BatchFailure[] = [];
  const pendingPush = new Set<string>();
  const parts = chunk(ids, BATCH_DO_PUSH_LIMIT);

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    try {
      const res = (await unwrap(api.admin.nodes.batch.$post({ json: { ids: part, action } }))) as BatchResult;
      succeeded.push(...res.succeeded);
      failed.push(...res.failed);
      if (res.pendingPushNodeIds) {
        for (const nid of res.pendingPushNodeIds) pendingPush.add(nid);
      }
    } catch (error) {
      if (i === 0 && succeeded.length === 0) throw error;
      for (const id of part) failed.push({ id, reason: "request_failed" });
    }
  }

  if (pendingPush.size > 0) {
    failed.push(...(await flushPendingPushes([...pendingPush])));
  }
  return { succeeded, failed };
}

export function formatBatchReason(reason: string): string {
  switch (reason) {
    case "not_found":
      return m.batch_reason_not_found();
    case "never_expires":
      return m.batch_reason_never_expires();
    case "node_offline":
      return m.batch_reason_node_offline();
    case "up_to_date":
      return m.batch_reason_up_to_date();
    case "helper_unavailable":
      return m.batch_reason_helper_unavailable();
    case "routing_cycle":
      return m.batch_reason_routing_cycle();
    case "push_failed":
      return m.batch_reason_push_failed();
    case "batch_do_limit":
      return m.batch_reason_batch_do_limit();
    case "upgrade_failed":
      return m.batch_reason_upgrade_failed();
    default:
      return reason;
  }
}
