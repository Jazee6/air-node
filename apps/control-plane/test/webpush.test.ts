import { describe, expect, it } from "vitest";
import { fromBase64Url, toBase64Url } from "../src/worker/lib/crypto.ts";
import { encryptPayload, generateVapidKeys, vapidAuthorization } from "../src/worker/lib/webpush.ts";

const b64 = (s: string) => fromBase64Url(s.replace(/\s+/g, ""))!;

// RFC 8291 第 5 节 / 附录 A 测试向量
const VECTOR = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  body:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
    "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
    "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

async function senderKeyPair(): Promise<CryptoKeyPair> {
  const pub = b64(VECTOR.asPublic);
  const alg = { name: "ECDH", namedCurve: "P-256" };
  const jwk: JsonWebKey = {
    kty: "EC",
    crv: "P-256",
    d: VECTOR.asPrivate,
    x: toBase64Url(pub.slice(1, 33)),
    y: toBase64Url(pub.slice(33, 65)),
  };
  const [privateKey, publicKey] = await Promise.all([
    crypto.subtle.importKey("jwk", jwk, alg, false, ["deriveBits"]),
    crypto.subtle.importKey("raw", pub, alg, true, []),
  ]);
  return { privateKey, publicKey };
}

describe("Web Push", () => {
  it("encryptPayload 与 RFC 8291 测试向量一致", async () => {
    const body = await encryptPayload(
      {
        endpoint: "https://push.example.net/push/JzLQ3raZJfFBR0aqvOMsLrt54w4rJUsV",
        p256dh: VECTOR.uaPublic,
        auth: VECTOR.auth,
      },
      new TextEncoder().encode(VECTOR.plaintext),
      { salt: b64(VECTOR.salt), ephemeral: await senderKeyPair() },
    );
    // 正文第 5 节标注 Content-Length: 145，但实际 base64 解码为 144 字节（86 头 + 41 明文 + 1 分隔符 + 16 tag）
    expect(body.length).toBe(144);
    expect(toBase64Url(body)).toBe(VECTOR.body);
  });

  it("encryptPayload 拒绝超出单记录的明文", async () => {
    const target = { endpoint: "https://push.example.net/x", p256dh: VECTOR.uaPublic, auth: VECTOR.auth };
    await expect(encryptPayload(target, new Uint8Array(4080))).rejects.toThrow(/too large/);
    expect((await encryptPayload(target, new Uint8Array(4079))).length).toBe(86 + 4096);
  });

  it("generateVapidKeys 返回 65 字节未压缩公钥", async () => {
    const keys = await generateVapidKeys();
    const pub = fromBase64Url(keys.publicKey)!;
    expect(pub.length).toBe(65);
    expect(pub[0]).toBe(0x04);
    expect(keys.privateKey.d).toBeTruthy();
  });

  it("vapidAuthorization 生成可验签的 ES256 JWT", async () => {
    const keys = await generateVapidKeys();
    const now = 1_700_000_000_123;
    const header = await vapidAuthorization(
      "https://fcm.googleapis.com/fcm/send/abc?x=1",
      keys,
      "mailto:admin@example.com",
      now,
    );
    const match = header.match(/^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/);
    expect(match).not.toBeNull();
    const [, h, p, s, k] = match!;
    expect(k).toBe(keys.publicKey);

    const json = (part: string) => JSON.parse(new TextDecoder().decode(b64(part)));
    expect(json(h!)).toEqual({ typ: "JWT", alg: "ES256" });
    expect(json(p!)).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: Math.floor(now / 1000) + 12 * 3600,
      sub: "mailto:admin@example.com",
    });

    const sig = b64(s!);
    expect(sig.length).toBe(64);
    const verifyKey = await crypto.subtle.importKey("raw", b64(k!), { name: "ECDSA", namedCurve: "P-256" }, false, [
      "verify",
    ]);
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      verifyKey,
      sig,
      new TextEncoder().encode(`${h}.${p}`),
    );
    expect(ok).toBe(true);
  });
});
