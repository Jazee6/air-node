/**
 * 用户在当前重置周期内的已用流量（字节）。
 * M2 先以 0 接入状态推导（roadmap M2），M3 实现记账后改为 Σ usage_period.billedBytes。
 */
export async function usageOf(_d1: D1Database, userIds: readonly string[]): Promise<Map<string, number>> {
  return new Map(userIds.map((id) => [id, 0]));
}
