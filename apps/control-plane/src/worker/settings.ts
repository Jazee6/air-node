import { inArray } from "drizzle-orm";
import { DEFAULT_SETTINGS, type InstanceSettings } from "../shared/settings.ts";
import { getDb, schema } from "./db/index.ts";

const KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof InstanceSettings)[];

export async function readSettings(d1: D1Database): Promise<InstanceSettings> {
  const rows = await getDb(d1).select().from(schema.setting).where(inArray(schema.setting.key, KEYS));
  const stored = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return { ...DEFAULT_SETTINGS, ...stored } as InstanceSettings;
}

export async function writeSettings(d1: D1Database, settings: InstanceSettings) {
  const db = getDb(d1);
  const [first, ...rest] = KEYS.map((key) =>
    db
      .insert(schema.setting)
      .values({ key, value: settings[key] })
      .onConflictDoUpdate({ target: schema.setting.key, set: { value: settings[key] } }),
  );
  await db.batch([first!, ...rest]);
}
