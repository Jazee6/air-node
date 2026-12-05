/**
 * 测试用的外部服务（在 Node 中运行，经 miniflare outboundService 接管 Worker 的出站 fetch）：
 * - Cloudflare API：Zone 查询与 DNS 记录
 * - ACME（Let's Encrypt 正式与 staging 目录）：严格校验 JWS 签名、nonce、url 与 dns-01 的 TXT 记录值
 * 测试通过 http://upstreams.test/state 读取状态，/reset 清空。
 */
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

export const TEST_CF_TOKEN = "test-cf-token";
/** 假 GitHub 上最新的 Agent 发布 */
export const TEST_AGENT_RELEASE = "v9.0.0";
const ZONES = [{ id: "zone-example", name: "example.com" }];

const fixtureChain = (): string =>
  JSON.parse(
    readFileSync(path.join(import.meta.dirname, "../../packages/protocol/fixtures/desired-state-acme.json"), "utf8"),
  ).state.acmeCertificate.pem;

type Record_ = { id: string; type: string; name: string; content: string; proxied?: boolean; comment?: string };
type Account = { jwk: webcrypto.JsonWebKey; id: string };
type Authz = { id: string; name: string; token: string; status: string; error?: string };
type Order = { id: string; names: string[]; authz: string[]; status: string; csr?: string };

const state = {
  records: [] as Record_[],
  nonces: new Set<string>(),
  accounts: [] as Account[],
  authz: new Map<string, Authz>(),
  orders: new Map<string, Order>(),
  /** 每个 ACME 请求类型第一次返回 badNonce，检验客户端的重试 */
  badNonceOnce: new Set<string>(),
  requests: [] as string[],
  /** 假推送服务收到的推送 */
  pushes: [] as { path: string; authorization: string | null; encoding: string | null; bytes: number }[],
  seq: 0,
};

const id = (prefix: string) => `${prefix}${++state.seq}`;
const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { ...init, headers: { "content-type": "application/json", ...init.headers } });
const b64url = (buf: Buffer | Uint8Array) => Buffer.from(buf).toString("base64url");

function reset() {
  state.records = [];
  state.nonces.clear();
  state.accounts = [];
  state.authz.clear();
  state.orders.clear();
  state.badNonceOnce.clear();
  state.requests = [];
  state.pushes = [];
}

// ---------------- Cloudflare API ----------------

function cloudflare(req: Request, url: URL, body: any): Response {
  if (req.headers.get("authorization") !== `Bearer ${TEST_CF_TOKEN}`) {
    return json({ success: false, errors: [{ code: 9109, message: "Invalid access token" }] }, { status: 403 });
  }
  const p = url.pathname.replace("/client/v4", "");
  if (p === "/zones")
    return json({ success: true, result: ZONES.filter((z) => z.name === url.searchParams.get("name")) });
  const m = p.match(/^\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/);
  if (!m || m[1] !== ZONES[0]!.id)
    return json({ success: false, errors: [{ code: 7003, message: "not found" }] }, { status: 404 });
  const recordId = m[2];
  switch (req.method) {
    case "GET": {
      const name = url.searchParams.get("name");
      const type = url.searchParams.get("type");
      return json({
        success: true,
        result: state.records.filter((r) => r.name === name && (!type || r.type === type)),
      });
    }
    case "POST": {
      const record = { id: id("rec"), ...body };
      state.records.push(record);
      return json({ success: true, result: record });
    }
    case "PATCH": {
      const record = state.records.find((r) => r.id === recordId);
      if (!record) return json({ success: false, errors: [{ code: 81044, message: "not found" }] }, { status: 404 });
      Object.assign(record, body);
      return json({ success: true, result: record });
    }
    case "DELETE": {
      const before = state.records.length;
      state.records = state.records.filter((r) => r.id !== recordId);
      if (state.records.length === before) return json({ success: false, errors: [] }, { status: 404 });
      return json({ success: true, result: { id: recordId } });
    }
  }
  return new Response("method not allowed", { status: 405 });
}

// ---------------- ACME ----------------

const problem = (status: number, type: string, detail: string, nonce = true) =>
  json(
    { type: `urn:ietf:params:acme:error:${type}`, detail },
    { status, headers: nonce ? { "replay-nonce": newNonce() } : {} },
  );

function newNonce() {
  const n = b64url(webcrypto.getRandomValues(new Uint8Array(16)));
  state.nonces.add(n);
  return n;
}

async function verifyJws(req: Request, url: URL) {
  const jws = (await req.json()) as { protected: string; payload: string; signature: string };
  const header = JSON.parse(Buffer.from(jws.protected, "base64url").toString());
  if (header.alg !== "ES256") throw problem(400, "badSignatureAlgorithm", header.alg);
  if (header.url !== url.href) throw problem(400, "unauthorized", `url mismatch ${header.url}`);
  if (!state.nonces.delete(header.nonce)) throw problem(400, "badNonce", "unknown nonce");
  const account = header.kid ? state.accounts.find((a) => `${url.origin}/acct/${a.id}` === header.kid) : null;
  const jwk = header.jwk ?? account?.jwk;
  if (!jwk || (header.kid && !account)) throw problem(400, "accountDoesNotExist", "no account");
  const key = await webcrypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const ok = await webcrypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    Buffer.from(jws.signature, "base64url"),
    Buffer.from(`${jws.protected}.${jws.payload}`),
  );
  if (!ok) throw problem(400, "malformed", "bad signature");
  const payload = jws.payload === "" ? null : JSON.parse(Buffer.from(jws.payload, "base64url").toString());
  return { header, payload, jwk };
}

const thumbprint = (jwk: webcrypto.JsonWebKey) =>
  b64url(
    createHash("sha256")
      .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
      .digest(),
  );

function authzBody(origin: string, a: Authz) {
  return {
    status: a.status,
    identifier: { type: "dns", value: a.name },
    challenges: [
      { type: "http-01", url: `${origin}/chall/${a.id}/http`, token: a.token, status: "pending" },
      {
        type: "dns-01",
        url: `${origin}/chall/${a.id}`,
        token: a.token,
        status: a.status === "valid" ? "valid" : a.status === "invalid" ? "invalid" : "pending",
        ...(a.error ? { error: { type: "urn:ietf:params:acme:error:unauthorized", detail: a.error } } : {}),
      },
    ],
  };
}

function orderBody(origin: string, o: Order) {
  const authz = o.authz.map((x) => state.authz.get(x)!);
  if (o.status === "pending" && authz.every((a) => a.status === "valid")) o.status = "ready";
  if (o.status === "pending" && authz.some((a) => a.status === "invalid")) o.status = "invalid";
  return {
    status: o.status,
    identifiers: o.names.map((value) => ({ type: "dns", value })),
    authorizations: o.authz.map((x) => `${origin}/authz/${x}`),
    finalize: `${origin}/finalize/${o.id}`,
    ...(o.status === "valid" ? { certificate: `${origin}/cert/${o.id}` } : {}),
  };
}

async function acme(req: Request, url: URL): Promise<Response> {
  const origin = url.origin;
  const p = url.pathname;
  if (p === "/directory") {
    return json({ newNonce: `${origin}/new-nonce`, newAccount: `${origin}/new-acct`, newOrder: `${origin}/new-order` });
  }
  if (p === "/new-nonce") return new Response(null, { status: 200, headers: { "replay-nonce": newNonce() } });
  const kind = p.split("/")[1]!;
  if (!state.badNonceOnce.has(kind)) {
    state.badNonceOnce.add(kind);
    await req.arrayBuffer();
    return problem(400, "badNonce", "injected");
  }
  let jws: Awaited<ReturnType<typeof verifyJws>>;
  try {
    jws = await verifyJws(req, url);
  } catch (res) {
    if (res instanceof Response) return res;
    throw res;
  }
  state.requests.push(kind);
  const headers = { "replay-nonce": newNonce() };
  if (p === "/new-acct") {
    if (!jws.payload?.termsOfServiceAgreed) return problem(400, "malformed", "must agree to terms");
    const existing = state.accounts.find((a) => thumbprint(a.jwk) === thumbprint(jws.jwk));
    const account = existing ?? { id: id("a"), jwk: jws.jwk };
    if (!existing) state.accounts.push(account);
    return json(
      { status: "valid" },
      { status: existing ? 200 : 201, headers: { ...headers, location: `${origin}/acct/${account.id}` } },
    );
  }
  if (!jws.header.kid) return problem(400, "malformed", "kid required");
  if (p === "/new-order") {
    const names: string[] = jws.payload.identifiers.map((i: { value: string }) => i.value);
    const authz = names.map((name) => {
      const a = { id: id("z"), name, token: b64url(webcrypto.getRandomValues(new Uint8Array(16))), status: "pending" };
      state.authz.set(a.id, a);
      return a.id;
    });
    const order = { id: id("o"), names, authz, status: "pending" };
    state.orders.set(order.id, order);
    return json(orderBody(origin, order), {
      status: 201,
      headers: { ...headers, location: `${origin}/order/${order.id}` },
    });
  }
  const [, what, key] = p.split("/");
  if (what === "authz") return json(authzBody(origin, state.authz.get(key!)!), { headers });
  if (what === "chall") {
    const a = state.authz.get(key!)!;
    const account = state.accounts.find((x) => `${origin}/acct/${x.id}` === jws.header.kid)!;
    const expected = b64url(
      createHash("sha256")
        .update(`${a.token}.${thumbprint(account.jwk)}`)
        .digest(),
    );
    const txt = state.records
      .filter((r) => r.type === "TXT" && r.name === `_acme-challenge.${a.name}`)
      .map((r) => r.content);
    if (txt.includes(expected)) a.status = "valid";
    else {
      a.status = "invalid";
      a.error = `no TXT record ${expected} at _acme-challenge.${a.name} (found ${txt.join(",")})`;
    }
    return json({ type: "dns-01", url: url.href, token: a.token, status: "processing" }, { headers });
  }
  if (what === "order") return json(orderBody(origin, state.orders.get(key!)!), { headers });
  if (what === "finalize") {
    const o = state.orders.get(key!)!;
    orderBody(origin, o);
    if (o.status !== "ready") return problem(403, "orderNotReady", o.status);
    const der = Buffer.from(jws.payload.csr, "base64url").toString("latin1");
    const missing = o.names.filter((n) => !der.includes(n));
    if (missing.length > 0) return problem(400, "badCSR", `CSR is missing ${missing.join(",")}`);
    o.csr = jws.payload.csr;
    o.status = "valid";
    return json(orderBody(origin, o), { headers });
  }
  if (what === "cert") {
    if (req.headers.get("accept") !== "application/pem-certificate-chain") return problem(406, "malformed", "accept");
    return new Response(fixtureChain(), {
      headers: { ...headers, "content-type": "application/pem-certificate-chain" },
    });
  }
  return new Response("not found", { status: 404 });
}

export async function upstreams(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.host === "upstreams.test") {
    if (url.pathname === "/reset") {
      reset();
      return json({ ok: true });
    }
    return json({
      records: state.records,
      orders: [...state.orders.values()],
      accounts: state.accounts.length,
      requests: state.requests,
      pushes: state.pushes,
    });
  }
  // 假 Web Push 服务：路径以 /gone 开头的订阅已注销，以 /fail 开头的暂时失败
  if (url.host === "push.test") {
    const bytes = (await req.arrayBuffer()).byteLength;
    state.pushes.push({
      path: url.pathname,
      authorization: req.headers.get("authorization"),
      encoding: req.headers.get("content-encoding"),
      bytes,
    });
    if (url.pathname.startsWith("/gone")) return new Response("gone", { status: 410 });
    if (url.pathname.startsWith("/fail")) return new Response("unavailable", { status: 503 });
    return new Response(null, { status: 201 });
  }
  if (url.host === "api.cloudflare.com") {
    const body = req.method === "POST" || req.method === "PATCH" ? await req.json() : null;
    return cloudflare(req, url, body);
  }
  if (url.host === "acme-v02.api.letsencrypt.org" || url.host === "acme-staging-v02.api.letsencrypt.org") {
    return acme(req, url);
  }
  if (url.host === "github.com" && url.pathname === "/Jazee6/air-node/releases/latest/download/manifest.json") {
    // Agent 发布清单：控制面只读取版本号，验签由节点上的 helper 完成
    return json({ version: TEST_AGENT_RELEASE, artifacts: [] });
  }
  return new Response(`unexpected outbound request ${req.method} ${url.href}`, { status: 599 });
}
