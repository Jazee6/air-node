import {
  type AckMessage,
  AgentMessage,
  type DesiredState,
  type DesiredStateMessage,
  HEADER_NODE,
  HEARTBEAT_PING,
  HEARTBEAT_PONG,
  type HelloMessage,
  type LiveUsageMessage,
  type PatchMessage,
  type RequestLiveUsageMessage,
  type StatusMessage,
  type UsageEntry,
  type UsageFlushMessage,
} from "@airnode/protocol";
import { ulid } from "@airnode/domain";
import { DurableObject } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import * as v from "valibot";
import { LIVE_USAGE_TIMEOUT_MS, ONLINE_GRACE_MS } from "./constants.ts";
import { getDb, schema } from "./db/index.ts";
import { diffUsers, stabilizeThresholds } from "./desired-diff.ts";
import { buildDesiredState, pushDesiredState, reachableNodeIds } from "./desired-state.ts";
import { recordUsageFlush } from "./usage.ts";

/** Worker 验签通过后转发给 DO 时附带的来源 IP */
export const HEADER_CLIENT_IP = "x-airnode-client-ip";

type Attachment = { nodeId: string; connectedAt: number };

type Desired = { revision: number; state: DesiredState };

export type NodeLiveInfo = {
  online: boolean;
  connectedAt: number | null;
  disconnectedAt: number | null;
  desiredRevision: number;
  appliedRevision: number | null;
  lastAck: (Pick<AckMessage, "revision" | "ok" | "errors"> & { at: number }) | null;
  status: Omit<StatusMessage, "type" | "id"> | null;
};

/**
 * 每个节点一个的 NodeConnection DO（ADR-0001）。
 * 只使用可休眠 WebSocket API；任何延迟任务都不得使用 setTimeout/setInterval（verification.md §4）。
 * 唯一例外是 liveUsage：计时器只存在于一次进行中的 RPC 内，结束时总会清除，不跨越空闲期。
 * 存储：desired（期望状态与 revision）、appliedRevision、lastAck、status、disconnectedAt——全部覆盖写入。
 */
export class NodeConnection extends DurableObject<Env> {
  /** 落库串行执行：D1 I/O 期间 DO 仍会处理其他消息，读改写必须排队（不跨越空闲期，不影响休眠） */
  private flushing: Promise<void> = Promise.resolve();
  /**
   * 期望状态的“读 → 重新构建（D1 I/O）→ 写 → 推送”串行执行：否则并发的调用会把同一个 revision
   * 分配给不同的内容，之后的 patch 基于错误的状态计算。与 flushing 分开，落库触发 push 时不会互相等待。
   */
  private syncing: Promise<unknown> = Promise.resolve();
  /** 等待 live_usage 回复的 liveUsage 调用（只在内存中，RPC 进行期间 DO 不会休眠） */
  private liveWaiters = new Map<string, (entries: UsageEntry[]) => void>();

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.syncing.then(fn);
    this.syncing = run.catch(() => {});
    return run;
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // 心跳由运行时直接应答，不唤醒 DO
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(HEARTBEAT_PING, HEARTBEAT_PONG));
  }

  /** 由 Worker 在验签通过后转发的 WebSocket 升级请求 */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const nodeId = request.headers.get(HEADER_NODE);
    if (!nodeId) return new Response("Bad Request", { status: 400 });

    // 一个节点只保留一个连接：新连接替换旧连接
    for (const ws of this.ctx.getWebSockets()) ws.close(4000, "replaced");

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    const now = Date.now();
    server.serializeAttachment({ nodeId, connectedAt: now } satisfies Attachment);

    await getDb(this.env.DB)
      .update(schema.node)
      .set({ lastSeenAt: new Date(now), publicIp: request.headers.get(HEADER_CLIENT_IP) || null })
      .where(eq(schema.node.id, nodeId));
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    if (typeof data !== "string") return;
    let json: unknown;
    try {
      json = JSON.parse(data);
    } catch {
      return;
    }
    const parsed = v.safeParse(AgentMessage, json);
    if (!parsed.success) {
      console.warn("invalid agent message", v.flatten(parsed.issues));
      return;
    }
    const msg = parsed.output;
    const { nodeId } = ws.deserializeAttachment() as Attachment;
    switch (msg.type) {
      case "hello":
        return this.onHello(ws, nodeId, msg);
      case "ack":
        await this.ctx.storage.put({
          appliedRevision: msg.revision,
          lastAck: { revision: msg.revision, ok: msg.ok, errors: msg.errors, at: Date.now() },
        });
        return;
      case "status": {
        const { type: _t, id: _i, ...status } = msg;
        await this.ctx.storage.put("status", status);
        return;
      }
      case "live_usage":
        this.liveWaiters.get(msg.requestId)?.(msg.entries);
        return;
      case "usage_flush": {
        const run = this.flushing.then(() => this.onUsageFlush(ws, nodeId, msg));
        this.flushing = run.catch(() => {});
        return run.catch((err) => console.error("usage flush failed", err));
      }
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string) {
    try {
      ws.close(code, reason);
    } catch {
      // 已关闭
    }
    if (this.ctx.getWebSockets().length <= 1) await this.ctx.storage.put("disconnectedAt", Date.now());
  }

  override async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws, 1011, "error");
  }

  private async onHello(ws: WebSocket, nodeId: string, msg: HelloMessage) {
    await Promise.all([
      this.ctx.storage.put("appliedRevision", msg.revision),
      getDb(this.env.DB)
        .update(schema.node)
        .set({
          agentVersion: msg.agentVersion,
          xrayVersion: msg.xrayVersion,
          hostname: msg.hostname,
          os: msg.os,
          arch: msg.arch,
        })
        .where(eq(schema.node.id, nodeId)),
    ]);
    // hello 的 revision 与当前期望状态不一致时，先下发全量期望状态
    await this.serial(async () => {
      const desired = await this.ensureDesired(nodeId);
      if (msg.revision !== desired.revision) this.send(ws, desired);
    });
  }

  /**
   * 落库（architecture §7.2）：写入 D1 成功后才回执；未回执的累计值由 Agent 稍后重发（幂等）。
   * 可用性变化或剩余配额跨档的用户，重新下发其所有可达节点的期望状态。
   */
  private async onUsageFlush(ws: WebSocket, nodeId: string, msg: UsageFlushMessage) {
    const { ack, notifyUserIds } = await recordUsageFlush(this.env.DB, nodeId, msg);
    try {
      ws.send(JSON.stringify(ack));
    } catch {
      // 连接已断开：Agent 重连后补报
    }
    if (notifyUserIds.length === 0) return;
    const nodes = await reachableNodeIds(this.env.DB, notifyUserIds);
    const self = nodes.delete(nodeId);
    await Promise.all([self ? this.push(nodeId) : null, pushDesiredState(this.env, nodes)]);
  }

  /** hello 时按 D1 刷新期望状态（例如升级后新增了字段），内容变化时递增 revision，不推送 */
  private async ensureDesired(nodeId: string): Promise<Desired> {
    return (await this.refresh(nodeId)).desired;
  }

  /** 重新构建期望状态；内容变化时递增 revision 并保存 */
  private async refresh(nodeId: string): Promise<{ desired: Desired; changed: boolean; prev?: Desired }> {
    const stored = await this.ctx.storage.get<Desired>("desired");
    const state = stabilizeThresholds(stored?.state, await buildDesiredState(this.env.DB, nodeId));
    if (stored && JSON.stringify(stored.state) === JSON.stringify(state)) return { desired: stored, changed: false };
    const desired = { revision: (stored?.revision ?? 0) + 1, state };
    await this.ctx.storage.put("desired", desired);
    return { desired, changed: true, ...(stored ? { prev: stored } : {}) };
  }

  private send(ws: WebSocket, desired: Desired) {
    const msg: DesiredStateMessage = { type: "desired_state", id: ulid(), ...desired };
    ws.send(JSON.stringify(msg));
  }

  private isAlive(ws: WebSocket, now: number): boolean {
    const { connectedAt } = ws.deserializeAttachment() as Attachment;
    const lastPing = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
    return now - Math.max(connectedAt, lastPing) < ONLINE_GRACE_MS;
  }

  // ---------------- RPC ----------------

  /**
   * 重新构建期望状态；内容变化时递增 revision 并推送给在线的 Agent。
   * 只有用户变化时推送 patch（Agent 经 AlterInbound 热增删用户），否则推送全量状态。
   */
  async push(nodeId: string): Promise<number> {
    return this.serial(() => this.pushNow(nodeId));
  }

  private async pushNow(nodeId: string): Promise<number> {
    const { desired, changed, prev: stored } = await this.refresh(nodeId);
    if (!changed) return desired.revision;
    const ops = stored ? diffUsers(stored.state, desired.state) : null;
    for (const ws of this.ctx.getWebSockets()) {
      if (stored && ops) {
        const patch: PatchMessage = {
          type: "patch",
          id: ulid(),
          baseRevision: stored.revision,
          revision: desired.revision,
          ops,
        };
        ws.send(JSON.stringify(patch));
      } else {
        this.send(ws, desired);
      }
    }
    return desired.revision;
  }

  /**
   * 向在线的 Agent 拉取这些用户未落库的实时增量（原始流量）；离线、超时或旧版 Agent（不认识该消息）时返回 null。
   */
  async liveUsage(userIds: string[]): Promise<UsageEntry[] | null> {
    const now = Date.now();
    const ws = this.ctx.getWebSockets().find((s) => this.isAlive(s, now));
    if (!ws || userIds.length === 0) return null;
    const msg: RequestLiveUsageMessage = { type: "request_live_usage", id: ulid(), userIds };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<UsageEntry[] | null>((resolve) => {
        timer = setTimeout(() => resolve(null), LIVE_USAGE_TIMEOUT_MS);
        this.liveWaiters.set(msg.id, resolve);
        ws.send(JSON.stringify(msg));
      });
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.liveWaiters.delete(msg.id);
    }
  }

  async info(): Promise<NodeLiveInfo> {
    const now = Date.now();
    const sockets = this.ctx.getWebSockets();
    const [stored] = await Promise.all([
      this.ctx.storage.get<unknown>(["desired", "appliedRevision", "lastAck", "status", "disconnectedAt"]),
    ]);
    const desired = stored.get("desired") as Desired | undefined;
    const ws = sockets[0];
    return {
      online: sockets.some((s) => this.isAlive(s, now)),
      connectedAt: ws ? (ws.deserializeAttachment() as Attachment).connectedAt : null,
      disconnectedAt: (stored.get("disconnectedAt") as number | undefined) ?? null,
      desiredRevision: desired?.revision ?? 0,
      appliedRevision: (stored.get("appliedRevision") as number | undefined) ?? null,
      lastAck: (stored.get("lastAck") as NodeLiveInfo["lastAck"] | undefined) ?? null,
      status: (stored.get("status") as NodeLiveInfo["status"] | undefined) ?? null,
    };
  }

  /** 断开当前连接（重新接入或删除节点时调用）；purge 时清空所有存储 */
  async disconnect(purge = false): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) ws.close(4001, purge ? "deleted" : "re-enrolled");
    if (purge) await this.ctx.storage.deleteAll();
  }
}
