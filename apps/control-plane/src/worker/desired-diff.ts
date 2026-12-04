import type { DesiredState, PatchOp } from "@airnode/protocol";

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
