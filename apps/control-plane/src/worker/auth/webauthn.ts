import { and, eq, lt } from "drizzle-orm";
import type { Context } from "hono";
import { ulid } from "@airnode/domain";
import { getDb, schema } from "../db/index.ts";

export const RP_NAME = "AirNode";
export const ADMIN_ID = "admin";
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

type Purpose = (typeof schema.authChallenge.$inferSelect)["purpose"];

/** rpID 与 origin 取自请求本身，workers.dev、自定义域名与 localhost 都可用。 */
export function relyingParty(c: Context) {
  const url = new URL(c.req.url);
  return { rpID: url.hostname, origin: url.origin };
}

export async function saveChallenge(db: D1Database, purpose: Purpose, challenge: string) {
  const d = getDb(db);
  const id = ulid();
  await d.batch([
    d.delete(schema.authChallenge).where(lt(schema.authChallenge.expiresAt, new Date())),
    d.insert(schema.authChallenge).values({
      id,
      purpose,
      challenge,
      expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
    }),
  ]);
  return id;
}

/** 一次性消费挑战：DELETE … RETURNING，重复使用或过期都返回 null。 */
export async function consumeChallenge(db: D1Database, purpose: Purpose, id: string) {
  const row = await getDb(db)
    .delete(schema.authChallenge)
    .where(and(eq(schema.authChallenge.id, id), eq(schema.authChallenge.purpose, purpose)))
    .returning()
    .get();
  if (!row || row.expiresAt.getTime() < Date.now()) return null;
  return row.challenge;
}
