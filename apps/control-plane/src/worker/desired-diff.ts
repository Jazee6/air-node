import { stableThreshold } from "@airnode/domain";
import type { DesiredState, PatchOp } from "@airnode/protocol";

/**
 * 沿用与旧值相差不超过 10% 的落库阈值（architecture §5.3）：
 * 否则每次落库、每次 Cron 重新计算都会向节点推送 patch。
 */
export function stabilizeThresholds(prev: DesiredState | undefined, next: DesiredState): DesiredState {
  if (!prev) return next;
  const before = new Map(prev.users.map((u) => [u.id, u.flushThreshold]));
  return {
    ...next,
    users: next.users.map((u) => ({ ...u, flushThreshold: stableThreshold(before.get(u.id), u.flushThreshold) })),
  };
}

/**
 * 比较两份期望状态：只有用户变化时返回增量操作（可能为空数组，表示完全相同）；
 * 入站、路由策略或 Xray 版本变化时返回 null，需要下发全量状态。
 */
export function diffUsers(prev: DesiredState, next: DesiredState): PatchOp[] | null {
  const { users: prevUsers, ...prevRest } = prev;
  const { users: nextUsers, ...nextRest } = next;
  if (JSON.stringify(prevRest) !== JSON.stringify(nextRest)) return null;
  const before = new Map(prevUsers.map((u) => [u.id, u]));
  const after = new Map(nextUsers.map((u) => [u.id, u]));
  const ops: PatchOp[] = [];
  for (const id of before.keys()) if (!after.has(id)) ops.push({ op: "remove_user", userId: id });
  for (const [id, user] of after) {
    const old = before.get(id);
    if (!old || JSON.stringify(old) !== JSON.stringify(user)) ops.push({ op: "upsert_user", user });
  }
  return ops;
}
