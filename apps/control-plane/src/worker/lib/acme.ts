import { toBase64Url } from "./crypto.ts";

/** Let's Encrypt 的 ACME 目录（RFC 8555） */
export const ACME_DIRECTORIES = {
  production: "https://acme-v02.api.letsencrypt.org/directory",
  staging: "https://acme-staging-v02.api.letsencrypt.org/directory",
} as const;
export type AcmeEnvironment = keyof typeof ACME_DIRECTORIES;

const encoder = new TextEncoder();
const b64json = (value: unknown) => toBase64Url(encoder.encode(JSON.stringify(value)));
const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;

export class AcmeError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    readonly detail: string,
  ) {
    super(`ACME ${status} ${type}: ${detail}`);
    this.name = "AcmeError";
  }
}

type Directory = { newNonce: string; newAccount: string; newOrder: string };

export type AcmeOrder = {
  status: "pending" | "ready" | "processing" | "valid" | "invalid";
  identifiers: { type: "dns"; value: string }[];
  authorizations: string[];
  finalize: string;
  certificate?: string;
  error?: { type: string; detail: string };
};

export type AcmeChallenge = {
  type: string;
  url: string;
  token: string;
  status: "pending" | "processing" | "valid" | "invalid";
  error?: { type: string; detail: string };
};

export type AcmeAuthorization = {
  status: "pending" | "valid" | "invalid" | "deactivated" | "expired" | "revoked";
  identifier: { type: "dns"; value: string };
  challenges: AcmeChallenge[];
  wildcard?: boolean;
};

/** 账户私钥：P-256 的 JWK（含 d） */
export async function generateAccountKey(): Promise<JsonWebKey> {
  const pair = (await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"])) as CryptoKeyPair;
  return (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
}

/**
 * 基于 WebCrypto 的最小 ACME 客户端：JWS 使用 ES256，签名为 WebCrypto 原生的 r‖s（即 JWS 要求的格式）。
 * 每个实例自带 nonce 缓存，遇到 badNonce 自动重试；调用方（Workflow 的各个 step）可以随时新建实例。
 */
export class AcmeClient {
  private dir?: Directory;
  private nonce?: string;
  private key?: CryptoKey;

  constructor(
    private readonly directoryUrl: string,
    private readonly accountKey: JsonWebKey,
    private kid: string | null = null,
  ) {}

  get accountUrl(): string | null {
    return this.kid;
  }

  /** RFC 7638：成员按字典序（crv、kty、x、y），不含空白 */
  private publicJwk() {
    const { crv, kty, x, y } = this.accountKey;
    return { crv: crv!, kty: kty!, x: x!, y: y! };
  }

  async thumbprint(): Promise<string> {
    return toBase64Url(await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(this.publicJwk()))));
  }

  /** dns-01 的 TXT 记录值：base64url(SHA-256(token "." thumbprint)) */
  async dns01Value(token: string): Promise<string> {
    const keyAuthorization = `${token}.${await this.thumbprint()}`;
    return toBase64Url(await crypto.subtle.digest("SHA-256", encoder.encode(keyAuthorization)));
  }

  private async directory(): Promise<Directory> {
    if (!this.dir) {
      const res = await fetch(this.directoryUrl);
      if (!res.ok) throw new AcmeError(res.status, "directory", await res.text());
      this.dir = (await res.json()) as Directory;
    }
    return this.dir;
  }

  private async signingKey(): Promise<CryptoKey> {
    this.key ??= await crypto.subtle.importKey("jwk", this.accountKey, ECDSA, false, ["sign"]);
    return this.key;
  }

  private async freshNonce(): Promise<string> {
    const res = await fetch((await this.directory()).newNonce, { method: "HEAD" });
    const nonce = res.headers.get("replay-nonce");
    if (!nonce) throw new AcmeError(res.status, "nonce", "no Replay-Nonce header");
    return nonce;
  }

  /** 发送 JWS 签名的 POST；payload 为 null 表示 POST-as-GET */
  private async post(url: string, payload: unknown | null, accept?: string): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const nonce = this.nonce ?? (await this.freshNonce());
      this.nonce = undefined;
      const header = { alg: "ES256", nonce, url, ...(this.kid ? { kid: this.kid } : { jwk: this.publicJwk() }) };
      const protectedB64 = b64json(header);
      const payloadB64 = payload === null ? "" : b64json(payload);
      const signature = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        await this.signingKey(),
        encoder.encode(`${protectedB64}.${payloadB64}`),
      );
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/jose+json", ...(accept ? { accept } : {}) },
        body: JSON.stringify({ protected: protectedB64, payload: payloadB64, signature: toBase64Url(signature) }),
      });
      const next = res.headers.get("replay-nonce");
      if (next) this.nonce = next;
      if (res.ok) return res;
      const problem = (await res.json().catch(() => ({}))) as { type?: string; detail?: string };
      if (problem.type === "urn:ietf:params:acme:error:badNonce" && attempt < 2) continue;
      throw new AcmeError(res.status, problem.type ?? "unknown", problem.detail ?? res.statusText);
    }
  }

  /** 创建（或找回已有的）账户，返回账户 URL（kid） */
  async register(): Promise<string> {
    const res = await this.post((await this.directory()).newAccount, { termsOfServiceAgreed: true });
    const kid = res.headers.get("location");
    if (!kid) throw new AcmeError(res.status, "account", "no account location");
    this.kid = kid;
    return kid;
  }

  async newOrder(names: string[]): Promise<{ url: string; order: AcmeOrder }> {
    const res = await this.post((await this.directory()).newOrder, {
      identifiers: names.map((value) => ({ type: "dns", value })),
    });
    const url = res.headers.get("location");
    if (!url) throw new AcmeError(res.status, "order", "no order location");
    return { url, order: (await res.json()) as AcmeOrder };
  }

  async order(url: string): Promise<AcmeOrder> {
    return (await (await this.post(url, null)).json()) as AcmeOrder;
  }

  async authorization(url: string): Promise<AcmeAuthorization> {
    return (await (await this.post(url, null)).json()) as AcmeAuthorization;
  }

  /** 通知 CA 可以开始校验 */
  async respond(challengeUrl: string): Promise<AcmeChallenge> {
    return (await (await this.post(challengeUrl, {})).json()) as AcmeChallenge;
  }

  /** csr：DER */
  async finalize(finalizeUrl: string, csr: Uint8Array): Promise<AcmeOrder> {
    return (await (await this.post(finalizeUrl, { csr: toBase64Url(csr) })).json()) as AcmeOrder;
  }

  /** 下载证书链（PEM，叶子在前） */
  async certificate(url: string): Promise<string> {
    const res = await this.post(url, null, "application/pem-certificate-chain");
    return new TextDecoder().decode(await res.arrayBuffer());
  }
}

/** PEM 中第一个指定类型的块 → DER */
export function pemBlock(pem: string, label: string): Uint8Array<ArrayBuffer> | null {
  const match = pem.match(new RegExp(`-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]+)-----END ${label}-----`));
  if (!match) return null;
  const b64 = match[1]!.replace(/\s+/g, "");
  try {
    return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}
