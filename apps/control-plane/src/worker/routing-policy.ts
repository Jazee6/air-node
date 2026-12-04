import { eq } from "drizzle-orm";
import * as v from "valibot";
import { DEFAULT_ROUTING_POLICY, RoutingPolicyInput } from "../shared/routing-policy.ts";
import { getDb, schema } from "./db/index.ts";

const KEY = "routingPolicy";

export async function readRoutingPolicy(d1: D1Database): Promise<RoutingPolicyInput> {
  const row = await getDb(d1).select().from(schema.setting).where(eq(schema.setting.key, KEY)).get();
  const parsed = v.safeParse(RoutingPolicyInput, row?.value);
  return parsed.success ? parsed.output : DEFAULT_ROUTING_POLICY;
}

export async function writeRoutingPolicy(d1: D1Database, policy: RoutingPolicyInput) {
  await getDb(d1)
    .insert(schema.setting)
    .values({ key: KEY, value: policy })
    .onConflictDoUpdate({ target: schema.setting.key, set: { value: policy } });
}
