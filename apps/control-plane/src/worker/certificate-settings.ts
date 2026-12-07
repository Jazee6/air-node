import { eq, inArray } from "drizzle-orm";
import type { AcmeEnvironmentName } from "../shared/certificates.ts";
import { getDb, schema } from "./db/index.ts";
import { ACME_DIRECTORIES } from "./lib/acme.ts";

export type DnsZone = { id: string; name: string };

export type CertificateSettings = {
  /** 管理员配置的 DNS Zone；null 表示没有 Zone（使用自签证书） */
  zone: DnsZone | null;
  acmeEnvironment: AcmeEnvironmentName;
};

export type AcmeAccount = { jwk: JsonWebKey; kid: string };

/** 旧版汇总存储格式（v0.7.0 兼容读取） */
export type AcmeAccounts = Record<string, AcmeAccount>;

const KEYS = { zone: "dnsZone", acmeEnvironment: "acmeEnvironment", legacyAccounts: "acmeAccounts" } as const;
const accountKey = (directory: string) => `acmeAccount:${directory}`;

export async function readCertificateSettings(d1: D1Database): Promise<CertificateSettings> {
  const rows = await getDb(d1)
    .select()
    .from(schema.setting)
    .where(inArray(schema.setting.key, [KEYS.zone, KEYS.acmeEnvironment]));
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    zone: (map.get(KEYS.zone) as DnsZone | null | undefined) ?? null,
    acmeEnvironment: (map.get(KEYS.acmeEnvironment) as AcmeEnvironmentName | undefined) ?? "production",
  };
}

export async function writeCertificateSettings(d1: D1Database, settings: CertificateSettings) {
  const db = getDb(d1);
  const put = (key: string, value: unknown) =>
    db.insert(schema.setting).values({ key, value }).onConflictDoUpdate({ target: schema.setting.key, set: { value } });
  await db.batch([
    settings.zone ? put(KEYS.zone, settings.zone) : db.delete(schema.setting).where(eq(schema.setting.key, KEYS.zone)),
    put(KEYS.acmeEnvironment, settings.acmeEnvironment),
  ]);
}

export function acmeDirectoryUrl(environment: AcmeEnvironmentName): string {
  return ACME_DIRECTORIES[environment];
}

export function isStagingDirectory(url: string | null): boolean {
  return url === ACME_DIRECTORIES.staging;
}

/** 读取指定 ACME 目录的账户：优先读独立 key，兼容旧版汇总 key（acmeAccounts） */
export async function readAcmeAccount(d1: D1Database, directory: string): Promise<AcmeAccount | null> {
  const key = accountKey(directory);
  const rows = await getDb(d1)
    .select()
    .from(schema.setting)
    .where(inArray(schema.setting.key, [key, KEYS.legacyAccounts]));
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const direct = byKey.get(key) as AcmeAccount | undefined;
  if (direct) return direct;
  const legacy = byKey.get(KEYS.legacyAccounts) as AcmeAccounts | undefined;
  return legacy?.[directory] ?? null;
}

/** 原子写入指定目录的 ACME 账户：并发注册时以先写入的为准，避免互相覆盖私钥/kid */
export async function saveAcmeAccountIfAbsent(
  d1: D1Database,
  directory: string,
  account: AcmeAccount,
): Promise<AcmeAccount> {
  await getDb(d1)
    .insert(schema.setting)
    .values({ key: accountKey(directory), value: account })
    .onConflictDoNothing();
  return (await readAcmeAccount(d1, directory)) ?? account;
}
