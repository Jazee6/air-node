import { fromBase64Url, toBase64Url } from "./crypto.ts";
import { isPrivateIpv4, isPrivateIpv6, parseIpv4Bytes, parseIpv6Groups } from "./ip.ts";

// Web Push（RFC 8291 消息加密 + RFC 8188 aes128gcm + RFC 8292 VAPID），仅依赖 WebCrypto

const encoder = new TextEncoder();
const P256 = { name: "ECDH", namedCurve: "P-256" } as const;
const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;
const RECORD_SIZE = 4096;
// 单记录：明文 + 填充分隔符(1) + GCM tag(16) 不能超过记录大小
const MAX_PLAINTEXT = RECORD_SIZE - 17;

/** publicKey：base64url 的未压缩 P-256 点（65 字节），即 PushManager.subscribe 的 applicationServerKey */
export type VapidKeys = { publicKey: string; privateKey: JsonWebKey };

/** 订阅端点与密钥（PushSubscription.toJSON().keys，base64url） */
export type PushTarget = { endpoint: string; p256dh: string; auth: string };

export type PushResult = { ok: true } | { ok: false; status: number; gone: boolean; error: string };

function decode(input: string, what: string): Uint8Array<ArrayBuffer> {
  const bytes = fromBase64Url(input);
  if (!bytes) throw new Error(`invalid base64url: ${what}`);
  return bytes;
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** HKDF-SHA256（Extract + Expand），输出 length 字节 */
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

export async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = (await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"])) as CryptoKeyPair;
  const [privateKey, raw] = await Promise.all([
    crypto.subtle.exportKey("jwk", pair.privateKey) as Promise<JsonWebKey>,
    crypto.subtle.exportKey("raw", pair.publicKey) as Promise<ArrayBuffer>,
  ]);
  return { publicKey: toBase64Url(raw), privateKey };
}

/** RFC 8291 加密：输出 aes128gcm 消息体 = salt(16) | rs(4) | idlen(1) | as_public(65) | 密文；salt/ephemeral 仅供测试固定 */
export async function encryptPayload(
  target: PushTarget,
  plaintext: Uint8Array,
  opts: { salt?: Uint8Array; ephemeral?: CryptoKeyPair } = {},
): Promise<Uint8Array> {
  if (plaintext.length > MAX_PLAINTEXT)
    throw new Error(`push payload too large: ${plaintext.length} > ${MAX_PLAINTEXT}`);
  const uaPublic = decode(target.p256dh, "p256dh");
  const authSecret = decode(target.auth, "auth");
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04)
    throw new Error("invalid p256dh: expected uncompressed P-256 point");
  if (authSecret.length !== 16) throw new Error("invalid auth: expected 16 bytes");

  const salt = new Uint8Array(opts.salt ?? crypto.getRandomValues(new Uint8Array(16)));
  if (salt.length !== 16) throw new Error("salt must be 16 bytes");
  const ephemeral = opts.ephemeral ?? ((await crypto.subtle.generateKey(P256, true, ["deriveBits"])) as CryptoKeyPair);
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", ephemeral.publicKey)) as ArrayBuffer);

  // ECDH 共享密钥 → IKM（以 auth_secret 为盐，key_info 绑定双方公钥）
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, P256, false, []);
  const ecdhSecret = new Uint8Array(
    // workers-types 把参数名写作 $public，运行时实际读取 public
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
      ephemeral.privateKey,
      256,
    ),
  );
  const keyInfo = concat(encoder.encode("WebPush: info\0"), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);

  // RFC 8188：由 salt 派生内容加密密钥与 nonce（单记录，序号 0，nonce 无需异或）
  const [cek, nonce] = await Promise.all([
    hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16),
    hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12),
  ]);
  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // 末记录填充分隔符为 0x02
  const padded = concat(plaintext, new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, padded));

  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, ciphertext);
}

/** RFC 8292 VAPID Authorization 头：`vapid t=<ES256 JWT>, k=<公钥>`，aud 为端点 origin，有效期 12 小时 */
export async function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  now = Date.now(),
): Promise<string> {
  const b64json = (value: unknown) => toBase64Url(encoder.encode(JSON.stringify(value)));
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject };
  const signingInput = `${b64json({ typ: "JWT", alg: "ES256" })}.${b64json(claims)}`;
  const key = await crypto.subtle.importKey("jwk", keys.privateKey, ECDSA, false, ["sign"]);
  // WebCrypto 的 ECDSA 签名已是 r||s（IEEE P1363），正是 JWS ES256 所需格式
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(signingInput));
  return `vapid t=${signingInput}.${toBase64Url(signature)}, k=${keys.publicKey}`;
}

const PUSH_TIMEOUT_MS = 10_000;

/** 校验浏览器推送端点：必须为无认证信息的公网 HTTPS 地址，拒绝回环/私网/本地保留主机 */
export function isSafePushEndpoint(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    !host.includes(".")
  ) {
    // 裸主机名（如内网服务名或无点号主机）与本地域名均拒绝；合法 IPv6 字面量带方括号
    if (!host.startsWith("[")) return false;
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    const groups = parseIpv6Groups(host.slice(1, -1));
    return groups !== null && !isPrivateIpv6(groups);
  }
  const v4 = parseIpv4Bytes(host);
  if (v4) return !isPrivateIpv4(v4);
  return true;
}

/** 加密并投递一条推送；404/410 表示订阅已失效（gone），调用方应删除该订阅 */
export async function sendPush(
  target: PushTarget,
  payload: string,
  keys: VapidKeys,
  subject: string,
  opts: { ttl?: number; urgency?: "very-low" | "low" | "normal" | "high" } = {},
): Promise<PushResult> {
  if (!isSafePushEndpoint(target.endpoint)) {
    return { ok: false, status: 400, gone: false, error: "invalid_push_endpoint" };
  }
  const [body, authorization] = await Promise.all([
    encryptPayload(target, encoder.encode(payload)),
    vapidAuthorization(target.endpoint, keys, subject),
  ]);
  const res = await fetch(target.endpoint, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    headers: {
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(opts.ttl ?? 86400),
      Urgency: opts.urgency ?? "high",
      Authorization: authorization,
    },
    body: body as Uint8Array<ArrayBuffer>,
  });
  await res.body?.cancel().catch(() => {});
  if (res.status >= 200 && res.status < 300) return { ok: true };
  return {
    ok: false,
    status: res.status,
    gone: res.status === 404 || res.status === 410,
    error: `HTTP ${res.status}`,
  };
}
