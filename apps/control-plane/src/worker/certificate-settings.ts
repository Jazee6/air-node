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

/** 各 ACME 目录下的账户：私钥（JWK）与账户 URL */
export type AcmeAccounts = Record<string, { jwk: JsonWebKey; kid: string }>;

const KEYS = { zone: "dnsZone", acmeEnvironment: "acmeEnvironment", accounts: "acmeAccounts" } as const;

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

export async function readAcmeAccounts(d1: D1Database): Promise<AcmeAccounts> {
  const row = await getDb(d1)
    .select()
    .from(schema.setting)
    .where(inArray(schema.setting.key, [KEYS.accounts]))
    .get();
  return (row?.value as AcmeAccounts | undefined) ?? {};
}

export async function writeAcmeAccount(d1: D1Database, directory: string, account: { jwk: JsonWebKey; kid: string }) {
  const accounts = { ...(await readAcmeAccounts(d1)), [directory]: account };
  await getDb(d1)
    .insert(schema.setting)
    .values({ key: KEYS.accounts, value: accounts })
    .onConflictDoUpdate({ target: schema.setting.key, set: { value: accounts } });
}
