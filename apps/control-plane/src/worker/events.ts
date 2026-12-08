import { ulid, type UserStatus } from "@airnode/domain";
import { getDb, schema } from "./db/index.ts";

/** 领域事件（outbox，architecture §3.1）：由计算产生，不对应任何状态列（ADR-0003） */
export type DomainEvent =
  | { type: "user.unavailable"; payload: { userId: string; status: Exclude<UserStatus, "active"> } }
  | { type: "user.restored"; payload: { userId: string } }
  | { type: "node.offline"; payload: { nodeId: string } }
  | { type: "node.online"; payload: { nodeId: string } }
  /** 节点超限（ADR-0007）：节点流量达到节点流量上限 */
  | { type: "node.over_cap"; payload: { nodeId: string } }
  /** 节点超限解除：周期重置、上限提高或校准 */
  | { type: "node.cap_restored"; payload: { nodeId: string } }
  /** 节点流量首次达到上限的 90%（每周期一次） */
  | { type: "node.traffic_warning"; payload: { nodeId: string } }
  /** 证书签发 Workflow 重试用尽后最终失败 */
  | { type: "certificate.failed"; payload: { nodeId: string; error: string } }
  /** 用户在单节点触发在线 IP 上限冷却暂停（ADR-0013） */
  | {
      type: "user.ip_limit_exceeded";
      payload: { userId: string; nodeId: string; activeIps: number; limit: number; cooldownSeconds: number };
    };

export function eventRow(e: DomainEvent, now = Date.now()) {
  return { id: ulid(now), type: e.type, payload: e.payload, createdAt: new Date(now) };
}

export type EventRow = ReturnType<typeof eventRow>;

export async function writeEvents(d1: D1Database, events: DomainEvent[]): Promise<EventRow[]> {
  if (events.length === 0) return [];
  const db = getDb(d1);
  const rows = events.map((e) => eventRow(e));
  for (let i = 0; i < rows.length; i += 50) {
    const part = rows.slice(i, i + 50);
    const [first, ...rest] = part.map((row) => db.insert(schema.events).values(row));
    await db.batch([first!, ...rest]);
  }
  return rows;
}

/** 用户可用性在前后两个状态间变化时对应的事件 */
export function availabilityEvent(userId: string, before: UserStatus, after: UserStatus): DomainEvent | null {
  if (before === "active" && after !== "active")
    return { type: "user.unavailable", payload: { userId, status: after } };
  if (before !== "active" && after === "active") return { type: "user.restored", payload: { userId } };
  return null;
}
