/**
 * Cloudflare API 的最小封装：只用到 Zone 查询与 DNS 记录（ADR-0002）。
 * 令牌为 Worker secret DNS_API_TOKEN，只需对指定 Zone 拥有 DNS Edit（以及能读取该 Zone）。
 */

const API = "https://api.cloudflare.com/client/v4";

export class CloudflareError extends Error {
  constructor(
    readonly status: number,
    readonly codes: number[],
    message: string,
  ) {
    super(`Cloudflare API ${status}: ${message}`);
    this.name = "CloudflareError";
  }
}

type Envelope<T> = { success: boolean; result: T; errors?: { code: number; message: string }[] };

async function request<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
  });
  const body = (await res.json().catch(() => null)) as Envelope<T> | null;
  if (!res.ok || !body?.success) {
    const errors = body?.errors ?? [];
    throw new CloudflareError(
      res.status,
      errors.map((e) => e.code),
      errors.map((e) => e.message).join("; ") || res.statusText,
    );
  }
  return body.result;
}

export type DnsRecord = {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
};

export type RecordInput = { type: string; name: string; content: string; proxied?: boolean };

export class CloudflareDns {
  constructor(
    private readonly token: string,
    readonly zoneId: string,
  ) {}

  /** 按名称查找 Zone；看不到时返回 null */
  static async findZone(token: string, name: string): Promise<{ id: string; name: string } | null> {
    const zones = await request<{ id: string; name: string }[]>(token, `/zones?name=${encodeURIComponent(name)}`);
    return zones[0] ?? null;
  }

  async list(name: string, type?: string): Promise<DnsRecord[]> {
    const q = new URLSearchParams({ name, per_page: "100" });
    if (type) q.set("type", type);
    return request<DnsRecord[]>(this.token, `/zones/${this.zoneId}/dns_records?${q}`);
  }

  async create(record: RecordInput): Promise<DnsRecord> {
    return request<DnsRecord>(this.token, `/zones/${this.zoneId}/dns_records`, {
      method: "POST",
      body: JSON.stringify({ ttl: 1, comment: "airnode", ...record }),
    });
  }

  async update(id: string, record: RecordInput): Promise<DnsRecord> {
    return request<DnsRecord>(this.token, `/zones/${this.zoneId}/dns_records/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ ttl: 1, ...record }),
    });
  }

  async delete(id: string): Promise<void> {
    try {
      await request(this.token, `/zones/${this.zoneId}/dns_records/${id}`, { method: "DELETE" });
    } catch (error) {
      // 已被删除
      if (!(error instanceof CloudflareError && error.status === 404)) throw error;
    }
  }

  /**
   * 让 name 只有一条指向 ip 的地址记录：类型跟随地址族（A / AAAA），多余的地址记录被删除。
   * 这些主机名由 AirNode 随机生成，只属于 AirNode。
   */
  async setAddress(name: string, ip: string, proxied: boolean): Promise<void> {
    const type = ip.includes(":") ? "AAAA" : "A";
    const existing = (await this.list(name)).filter((r) => r.type === "A" || r.type === "AAAA");
    const keep = existing.find((r) => r.type === type);
    await Promise.all(existing.filter((r) => r !== keep).map((r) => this.delete(r.id)));
    const record = { type, name, content: ip, proxied };
    if (!keep) await this.create(record);
    else if (keep.content !== ip || Boolean(keep.proxied) !== proxied) await this.update(keep.id, record);
  }

  /** 删除 name 的全部地址记录 */
  async removeAddress(name: string): Promise<void> {
    const existing = (await this.list(name)).filter((r) => r.type === "A" || r.type === "AAAA");
    await Promise.all(existing.map((r) => this.delete(r.id)));
  }
}
