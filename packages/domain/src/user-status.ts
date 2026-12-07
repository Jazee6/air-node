/** 用户状态（ADR-0003）：由禁用标记、已用流量、流量配额与到期时间推导，从不存储 */
export type UserStatus = "active" | "disabled" | "expired" | "over_quota";

export type UserStatusInput = {
  disabled: boolean;
  /** 到期时间（毫秒时间戳），null 表示永不到期 */
  expiresAt: number | null;
  /** 流量配额（字节），null 表示不限 */
  quotaBytes: number | null;
  /** 当前重置周期内的已用流量（字节） */
  usageBytes: number;
};

/** 禁用 → 到期 → 超额 → 启用，按优先级取第一个成立的状态（architecture §5.1） */
export function userStatus(user: UserStatusInput, now: number): UserStatus {
  if (user.disabled) return "disabled";
  if (user.expiresAt !== null && now >= user.expiresAt) return "expired";
  if (user.quotaBytes !== null && user.usageBytes >= user.quotaBytes) return "over_quota";
  return "active";
}

/** 只有启用的用户会被下发到节点 */
export function isAvailable(user: UserStatusInput, now: number): boolean {
  return userStatus(user, now) === "active";
}

/**
 * “用户 × 节点”可用性：用户被授予的节点组所包含的节点 ∩ 用户状态为启用。
 * memberships 为 (groupId, nodeId) 列表。
 */
export function availableNodeIds(
  user: UserStatusInput & { groupIds: readonly string[] },
  memberships: readonly { groupId: string; nodeId: string }[],
  now: number,
): Set<string> {
  if (!isAvailable(user, now)) return new Set();
  const groups = new Set(user.groupIds);
  return new Set(memberships.filter((m) => groups.has(m.groupId)).map((m) => m.nodeId));
}
