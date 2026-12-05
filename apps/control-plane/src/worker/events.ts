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
  | { type: "node.traffic_warning"; payload: { nodeId: string } };

export function eventRow(e: DomainEvent, now = Date.now()) {
  return { id: ulid(now), type: e.type, payload: e.payload, createdAt: new Date(now) };
}

export async function writeEvents(d1: D1Database, events: DomainEvent[]) {
  if (events.length === 0) return;
  const db = getDb(d1);
  const [first, ...rest] = events.map((e) => db.insert(schema.events).values(eventRow(e)));
  await db.batch([first!, ...rest]);
}

/** 用户可用性在前后两个状态间变化时对应的事件 */
export function availabilityEvent(userId: string, before: UserStatus, after: UserStatus): DomainEvent | null {
  if (before === "active" && after !== "active")
    return { type: "user.unavailable", payload: { userId, status: after } };
  if (before !== "active" && after === "active") return { type: "user.restored", payload: { userId } };
  return null;
}
