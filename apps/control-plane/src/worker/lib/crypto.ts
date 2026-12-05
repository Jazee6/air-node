const encoder = new TextEncoder();

export function toHex(bytes: ArrayBuffer | Uint8Array): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(input: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", encoder.encode(input)));
}

export function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** 解码 base64url（容忍填充）；非法输入返回 null */
export function fromBase64Url(input: string): Uint8Array<ArrayBuffer> | null {
  try {
    const bin = atob(input.replaceAll("-", "+").replaceAll("_", "/"));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** 随机令牌：默认 256 位，base64url 编码 */
export function randomToken(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function randomHex(bytes: number): string {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** 用原始 32 字节的 Ed25519 公钥（base64url）验签 */
export async function verifyEd25519(publicKey: string, signature: string, message: string): Promise<boolean> {
  const key = fromBase64Url(publicKey);
  const sig = fromBase64Url(signature);
  if (!key || key.length !== 32 || !sig || sig.length !== 64) return false;
  try {
    const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, cryptoKey, sig, encoder.encode(message));
  } catch {
    return false;
  }
}

/** Reality 用的 X25519 密钥对，与 `xray x25519` 的输出格式一致（base64url，无填充） */
export async function generateX25519KeyPair(): Promise<{ privateKey: string; publicKey: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
  const [jwk, raw] = await Promise.all([
    crypto.subtle.exportKey("jwk", pair.privateKey) as Promise<JsonWebKey>,
    crypto.subtle.exportKey("raw", pair.publicKey) as Promise<ArrayBuffer>,
  ]);
  if (!jwk.d) throw new Error("X25519 export failed");
  return { privateKey: jwk.d.replace(/=+$/, ""), publicKey: toBase64Url(raw) };
}

/** PEM 证书（第一张）的 DER 字节；格式不对时返回 null */
export function pemToDer(pem: string): Uint8Array<ArrayBuffer> | null {
  const match = pem.match(/-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----/);
  if (!match) return null;
  try {
    return Uint8Array.from(atob(match[1]!.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** 证书指纹：叶子证书 DER 的 SHA-256（小写 hex），与 Xray pinnedPeerCertSha256、mihomo fingerprint 一致 */
export async function certificateFingerprint(pem: string): Promise<string | null> {
  const der = pemToDer(pem);
  return der ? toHex(await crypto.subtle.digest("SHA-256", der)) : null;
}

/** 常量时间比较：先各自取 SHA-256，长度恒定，再用 timingSafeEqual 比较 */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}
