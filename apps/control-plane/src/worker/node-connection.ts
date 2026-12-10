import {
  type AckMessage,
  AgentMessage,
  type AsyncDiagnosticKind,
  type CsrRequestMessage,
  type DesiredState,
  type DesiredStateMessage,
  type DiagnosticAcceptedMessage,
  type DiagnosticData,
  type DiagnosticResultMessage,
  HEADER_NODE,
  HEARTBEAT_PING,
  HEARTBEAT_PONG,
  type HelloMessage,
  type HopRule,
  type IpLimitEventMessage,
  type LiveUsageMessage,
  type NodeTrafficReport,
  type PatchMessage,
  type RequestLiveUsageMessage,
  type RunDiagnosticMessage,
  type StartDiagnosticMessage,
  type StatusMessage,
  type SyncDiagnosticKind,
  type UsageEntry,
  type UpgradeAgentMessage,
  type UsageFlushMessage,
} from "@airnode/protocol";
import { startOfHour, ulid } from "@airnode/domain";
import { DurableObject } from "cloudflare:workers";
import { and, eq, isNull } from "drizzle-orm";
import { reconcileCertificates } from "./certificates.ts";
import * as v from "valibot";
import {
  ASYNC_DIAGNOSTIC_ACCEPT_TIMEOUT_MS,
  ASYNC_DIAGNOSTIC_STALE_RUNNING_MS,
  ASYNC_DIAGNOSTIC_TTL_MS,
  CSR_TIMEOUT_MS,
  LIVE_USAGE_TIMEOUT_MS,
  OFFLINE_AFTER_MS,
  ONLINE_GRACE_MS,
  SYNC_DIAGNOSTIC_TIMEOUT_MS,
} from "./constants.ts";
import { getDb, schema } from "./db/index.ts";
import { diffUsers, stabilizeThresholds } from "./desired-diff.ts";
import {
  buildDesiredState,
  projectPatchOpsForCapabilities,
  pushDesiredState,
  reachableNodeIds,
  stripIpLimitV2,
  stripOutboundsV2,
} from "./desired-state.ts";
import { pushChainSourcesForTarget } from "./outbounds.ts";
import { publishEvents } from "./notifications.ts";
import { certificateFingerprint } from "./lib/crypto.ts";
import { parseClientIp } from "./lib/ip.ts";
import {
  persistEvents,
  persistNodeTraffic,
  shouldPersist,
  trafficDelta,
  type TrafficPending,
  type TrafficPersisted,
  type TrafficSeen,
} from "./node-traffic.ts";
import { readSettings } from "./settings.ts";
import { recordUsageFlush } from "./usage.ts";

/** 同一用户同一节点在线 IP 超限事件的服务端二次节流窗口（10 分钟，ADR-0013） */
const IP_LIMIT_EVENT_THROTTLE_MS = 10 * 60_000;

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
  capabilities: string[];
  lastAck: (Pick<AckMessage, "revision" | "ok" | "errors"> & { at: number }) | null;
  status: Omit<StatusMessage, "type" | "id"> | null;
};

/** 暂存在 DO 存储 diag:current 的异步节点诊断任务（10 分钟 TTL，0 次 D1 写入，ADR-0014） */
export type AsyncDiagnosticJob = {
  jobId: string;
  kind: AsyncDiagnosticKind;
  outboundTag?: string;
  status: "running" | "done" | "failed";
  startedAt: number;
  finishedAt: number | null;
  expiresAt: number;
  durationMs: number | null;
  data?: DiagnosticData;
  error?: string;
};

export type SyncDiagnosticRpcResult =
  | { result: DiagnosticResultMessage }
  | { error: "node_offline" | "diagnostics_unsupported" | "outbound_not_found" | "diagnostic_timeout" };

export type StartDiagnosticRpcResult =
  | { job: AsyncDiagnosticJob }
  | {
      error:
        | "node_offline"
        | "diagnostics_unsupported"
        | "outbound_not_found"
        | "diagnostic_busy"
        | "node_over_cap"
        | "node_traffic_insufficient"
        | "xray_not_running"
        | "diagnostic_timeout"
        | "diagnostic_rejected";
      activeJobId?: string;
    };

/**
 * 每个节点一个的 NodeConnection DO（ADR-0001）。
 * 只使用可休眠 WebSocket API；任何延迟任务都不得使用 setTimeout/setInterval。
 * 唯一例外是 liveUsage 与 requestCsr：计时器只存在于一次进行中的 RPC 内，结束时总会清除，不跨越空闲期。
 * 存储：desired（期望状态与 revision）、appliedRevision、lastAck、status、deployedCertificate、disconnectedAt、
 * nodeId、offlineAt、activeHops、ntMeter（节点流量的上次累计值与未落库增量）、ntPersisted——全部覆盖写入。
 * 离线判定（architecture §7.3）用 DO alarm：断连时与每次收到 status 时把 alarm 推迟到 3 分钟后；
 * alarm 触发说明 3 分钟内既没有连接也没有状态上报，写入一次 node.offline。不在 Cron 中轮询各 DO。
 */
export class NodeConnection extends DurableObject<Env> {
  /** 落库串行执行：D1 I/O 期间 DO 仍会处理其他消息，读改写必须排队（不跨越空闲期，不影响休眠） */
  private flushing: Promise<void> = Promise.resolve();
  /** 节点流量落库串行执行（同上） */
  private metering: Promise<void> = Promise.resolve();
  /** 在线 IP 超限事件节流与写入串行执行 */
  private ipLimitEvents: Promise<void> = Promise.resolve();
  /**
   * 期望状态的“读 → 重新构建（D1 I/O）→ 写 → 推送”串行执行：否则并发的调用会把同一个 revision
   * 分配给不同的内容，之后的 patch 基于错误的状态计算。与 flushing 分开，落库触发 push 时不会互相等待。
   */
  private syncing: Promise<unknown> = Promise.resolve();
  /** 异步诊断启动串行锁，防止并发 startDiagnostic 绕过单节点并发上限 1 */
  private diagStarting: Promise<unknown> = Promise.resolve();
  /** 等待 live_usage 回复的 liveUsage 调用（只在内存中，RPC 进行期间 DO 不会休眠） */
  private liveWaiters = new Map<string, (entries: UsageEntry[] | null) => void>();
  /** 等待 csr 回复的 requestCsr 调用（同上，只在一次 RPC 期间存在） */
  private csrWaiters = new Map<string, (csr: string | null) => void>();
  /** 等待同步诊断结果的 runDiagnostic 调用（同上，最多 8 秒） */
  private diagWaiters = new Map<string, (res: DiagnosticResultMessage | null) => void>();
  /** 等待异步诊断接收回执的 startDiagnostic 调用（同上，最多 5 秒） */
  private diagAcceptWaiters = new Map<string, (acc: DiagnosticAcceptedMessage | null) => void>();
  /** 异步诊断在 diag:current 落盘前提前到达的快速失败结果缓冲 */
  private earlyDiagResults = new Map<string, DiagnosticResultMessage>();
  /** 等待期望状态 ack 的调用（例如中继凭据轮换时等待目标节点确认，只在单次 RPC 期间存在） */
  private ackWaiters = new Set<{ minRevision: number; resolve: (ack: AckMessage | null) => void }>();

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.syncing.then(fn);
    this.syncing = run.catch(() => {});
    return run;
  }

  private serialDiag<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.diagStarting.then(fn);
    this.diagStarting = run.catch(() => {});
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
    await this.onConnected(nodeId, now);

    // 仅更新本次 WebSocket 握手协议族对应的公网地址（兼容未升级双栈探测的旧版 Agent，不覆盖另一协议族）
    const clientIp = parseClientIp(request.headers.get(HEADER_CLIENT_IP));
    const db = getDb(this.env.DB);
    let ipChanged = false;
    if (clientIp) {
      const existing = await db
        .select({ ipv4: schema.node.publicIpv4, ipv6: schema.node.publicIpv6 })
        .from(schema.node)
        .where(eq(schema.node.id, nodeId))
        .get();
      if (existing) {
        ipChanged =
          (clientIp.family === "ipv4" && existing.ipv4 !== clientIp.ip) ||
          (clientIp.family === "ipv6" && existing.ipv6 !== clientIp.ip);
      }
    }
    await db
      .update(schema.node)
      .set({
        lastSeenAt: new Date(now),
        ...(clientIp?.family === "ipv4"
          ? { publicIpv4: clientIp.ip }
          : clientIp?.family === "ipv6"
            ? { publicIpv6: clientIp.ip }
            : {}),
      })
      .where(eq(schema.node.id, nodeId));
    if (ipChanged) {
      this.ctx.waitUntil(
        pushChainSourcesForTarget(this.env, nodeId).catch((err) => console.error("push chain sources failed", err)),
      );
    }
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
        for (const waiter of [...this.ackWaiters]) {
          if (msg.revision >= waiter.minRevision) {
            this.ackWaiters.delete(waiter);
            waiter.resolve(msg);
          }
        }
        // 只有 Xray 版本切换失败时，期望状态的其余部分（含证书）已经生效
        if (msg.ok || msg.errors.every((e) => e.item === "xray_version")) {
          await this.markCertificateDeployed(nodeId, msg.revision);
        }
        return;
      case "csr":
        this.csrWaiters.get(msg.requestId)?.(msg.csr);
        return;
      case "status": {
        const { type: _t, id: _i, ...status } = msg;
        const alarm = this.ctx.storage.setAlarm(Date.now() + OFFLINE_AFTER_MS);
        const hops = status.helper ? this.saveActiveHops(nodeId, status.helper.hops) : null;
        if (status.nodeTraffic) {
          const report = status.nodeTraffic;
          const run = this.metering.then(() => this.onNodeTraffic(nodeId, report, status));
          this.metering = run.catch(() => {});
          await Promise.all([alarm, hops, run.catch((err) => console.error("node traffic failed", err))]);
        } else {
          await Promise.all([this.ctx.storage.put("status", status), alarm, hops]);
        }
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
      case "ip_limit_event": {
        const run = this.ipLimitEvents.then(() => this.onIpLimitEvent(nodeId, msg));
        this.ipLimitEvents = run.catch(() => {});
        return run.catch((err) => console.error("ip limit event failed", err));
      }
      case "diagnostic_accepted":
        this.diagAcceptWaiters.get(msg.jobId)?.(msg);
        return;
      case "diagnostic_result":
        if (msg.requestId) {
          this.diagWaiters.get(msg.requestId)?.(msg);
          return;
        }
        if (msg.jobId) {
          await this.onAsyncDiagnosticResult(msg);
        }
        return;
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string) {
    try {
      ws.close(code, reason);
    } catch {
      // 已关闭
    }
    const remaining = this.ctx.getWebSockets().filter((s) => s !== ws);
    if (remaining.length > 0) return;
    // 连接已断开：立即解除等待中的 RPC，避免调用方白等超时
    for (const resolve of this.liveWaiters.values()) resolve(null);
    this.liveWaiters.clear();
    for (const resolve of this.csrWaiters.values()) resolve(null);
    this.csrWaiters.clear();
    for (const resolve of this.diagWaiters.values()) resolve(null);
    this.diagWaiters.clear();
    for (const resolve of this.diagAcceptWaiters.values()) resolve(null);
    this.diagAcceptWaiters.clear();
    this.earlyDiagResults.clear();
    for (const waiter of this.ackWaiters) waiter.resolve(null);
    this.ackWaiters.clear();
    // 删除节点或重新接入主动断开（4001）以及已 purge 的 DO 不得复活 storage 与 alarm
    if (code === 4001) return;
    if ((await this.ctx.storage.get("nodeId")) === undefined) return;
    const now = Date.now();
    const curDiag = await this.ctx.storage.get<AsyncDiagnosticJob>("diag:current");
    const diagUpdate =
      curDiag && curDiag.status === "running"
        ? this.ctx.storage.put("diag:current", {
            ...curDiag,
            status: "failed",
            finishedAt: now,
            expiresAt: now + ASYNC_DIAGNOSTIC_TTL_MS,
            error: "node_disconnected",
          } satisfies AsyncDiagnosticJob)
        : null;
    await Promise.all([
      this.ctx.storage.put("disconnectedAt", now),
      this.ctx.storage.setAlarm(now + OFFLINE_AFTER_MS),
      diagUpdate,
    ]);
  }

  /** 3 分钟内没有连接也没有状态上报：记为离线（每次断连只记一次） */
  override async alarm() {
    const now = Date.now();
    if (this.ctx.getWebSockets().some((s) => this.isAlive(s, now))) {
      // 连接仍有心跳但没有状态上报：稍后再检查
      await this.ctx.storage.setAlarm(now + OFFLINE_AFTER_MS);
      return;
    }
    const stored = await this.ctx.storage.get<unknown>(["nodeId", "offlineAt"]);
    const nodeId = stored.get("nodeId") as string | undefined;
    if (!nodeId || stored.get("offlineAt") !== undefined) return;
    await publishEvents(this.env, [{ type: "node.offline", payload: { nodeId } }]);
    await this.ctx.storage.put("offlineAt", now);
  }

  /** 新连接：取消离线检查；此前记为离线时后台写入 node.online（不阻塞 WS 101 握手） */
  private async onConnected(nodeId: string, now: number) {
    const offlineAt = await this.ctx.storage.get<number>("offlineAt");
    await Promise.all([
      this.ctx.storage.put("nodeId", nodeId),
      this.ctx.storage.setAlarm(now + OFFLINE_AFTER_MS),
      offlineAt === undefined ? null : this.ctx.storage.delete("offlineAt"),
    ]);
    if (offlineAt !== undefined) {
      this.ctx.waitUntil(
        publishEvents(this.env, [{ type: "node.online", payload: { nodeId } }]).catch((err) =>
          console.error("node online event failed", err),
        ),
      );
    }
  }

  /**
   * 节点流量（ADR-0007）：每次上报都在 DO 存储中累加按小时分桶的网卡增量，只在整点变化、
   * 周期变化、超限状态变化或跨过预警线时写入 D1，并记录超限 / 解除 / 预警事件。
   * 上限与计费方向取自当前期望状态，与控制面推导节点超限时使用的一致。
   */
  private async onNodeTraffic(nodeId: string, r: NodeTrafficReport, status: Omit<StatusMessage, "type" | "id">) {
    const now = Date.now();
    const stored = await this.ctx.storage.get<unknown>(["ntMeter", "ntPersisted", "desired"]);
    const meter = stored.get("ntMeter") as { seen: TrafficSeen; pending: TrafficPending } | undefined;
    const seen = meter?.seen;
    const pending: TrafficPending = { ...(meter?.pending ?? {}) };
    const prev = stored.get("ntPersisted") as TrafficPersisted | undefined;
    const cfg = (stored.get("desired") as Desired | undefined)?.state.nodeTraffic;
    const hour = startOfHour(now);
    const delta = trafficDelta(seen, r);
    if (delta.rx + delta.tx > 0) {
      const cur = pending[hour] ?? { rx: 0, tx: 0 };
      pending[hour] = { rx: cur.rx + delta.rx, tx: cur.tx + delta.tx };
    }
    const ntSeen: TrafficSeen = { epoch: r.epoch, totalRx: r.totalRx, totalTx: r.totalTx };
    const capBytes = cfg?.capBytes ?? null;
    const direction = cfg?.direction ?? "out";
    const next = { periodStart: r.periodStart, hour, rx: r.rx, tx: r.tx, offset: r.offset, overCap: r.overCap };
    if (!shouldPersist(prev, next, capBytes, direction)) {
      // 合并 status 与 ntMeter 为单次存储写，减少 DO 写入行数
      await this.ctx.storage.put({ status, ntMeter: { seen: ntSeen, pending } });
      return;
    }
    const { timezone } = await readSettings(this.env.DB);
    await persistNodeTraffic(this.env.DB, nodeId, r, pending, timezone, now);
    const { events, warnedPeriod } = persistEvents(nodeId, prev, next, capBytes, direction);
    // 先清空 pending 再发通知：避免通知异常导致日流量增量重复累加
    await this.ctx.storage.put({
      status,
      ntMeter: { seen: ntSeen, pending: {} },
      ntPersisted: { ...next, warnedPeriod },
    });
    if (events.length > 0) {
      await publishEvents(this.env, events).catch((err) => console.error("node traffic event failed", err));
    }
  }

  /** helper 上报的已生效端口跳跃：变化时写入 D1，订阅据此决定是否写入端口跳跃 */
  private async saveActiveHops(nodeId: string, hops: HopRule[]) {
    const key = JSON.stringify(hops);
    if ((await this.ctx.storage.get<string>("activeHops")) === key) return;
    await getDb(this.env.DB).update(schema.node).set({ activeHops: hops }).where(eq(schema.node.id, nodeId));
    await this.ctx.storage.put("activeHops", key);
  }

  override async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws, 1011, "error");
  }

  private async onHello(ws: WebSocket, nodeId: string, msg: HelloMessage) {
    const caps = msg.capabilities ? [...new Set(msg.capabilities)].sort() : [];
    const prevCaps = (await this.ctx.storage.get<string[]>("capabilities")) ?? [];
    const capsChanged = JSON.stringify(prevCaps) !== JSON.stringify(caps);
    await Promise.all([
      msg.selfSignedCertificate ? this.saveSelfSigned(nodeId, msg.selfSignedCertificate) : null,
      this.ctx.storage.put({ appliedRevision: msg.revision, capabilities: caps }),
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
    // hello 的 revision 与当前期望状态不一致，或 Agent 能力集合变化（如 v1 升级到 v2）时，下发全量期望状态
    await this.serial(async () => {
      const desired = await this.ensureDesired(nodeId, caps);
      if (msg.revision !== desired.revision || capsChanged) this.send(ws, desired, caps);
    });
    // 公网 IP 可能已变化、节点可能刚重新接入：同步 DNS 记录并按需签发证书（没有 Zone 时立即返回）
    this.ctx.waitUntil(reconcileCertificates(this.env, [nodeId]));
  }

  /**
   * 节点确认应用了带 acme 证书的期望状态后，记录证书已生效：订阅从此按这张证书生成（ADR-0002）。
   * 只比较当前期望状态；较早 revision 的 ack 由之后的 ack 补上。
   */
  private async markCertificateDeployed(nodeId: string, revision: number) {
    const desired = await this.ctx.storage.get<Desired>("desired");
    const pem = desired?.revision === revision ? desired.state.acmeCertificate?.pem : undefined;
    if (!pem || (await this.ctx.storage.get<string>("deployedCertificate")) === pem) return;
    await getDb(this.env.DB)
      .update(schema.certificate)
      .set({ deployedAt: new Date() })
      .where(
        and(
          eq(schema.certificate.nodeId, nodeId),
          eq(schema.certificate.source, "acme"),
          eq(schema.certificate.certPem, pem),
          isNull(schema.certificate.deployedAt),
        ),
      );
    await this.ctx.storage.put("deployedCertificate", pem);
    // 落地节点 ACME 证书生效后，自动重新合成并推送引用它的链式源节点
    this.ctx.waitUntil(
      pushChainSourcesForTarget(this.env, nodeId).catch((err) => console.error("push chain sources failed", err)),
    );
  }

  /**
   * 保存 Agent 上报的自签证书（ADR-0002）；内容未变时不写入。
   * 订阅按它生成证书固定，所以证书变化（例如节点重装）后用户需要重新拉取订阅。
   */
  private async saveSelfSigned(nodeId: string, cert: NonNullable<HelloMessage["selfSignedCertificate"]>) {
    const fingerprint = await certificateFingerprint(cert.pem);
    if (!fingerprint) {
      console.warn("ignore malformed self-signed certificate", nodeId);
      return;
    }
    const db = getDb(this.env.DB);
    const where = and(eq(schema.certificate.nodeId, nodeId), eq(schema.certificate.source, "self-signed"));
    const existing = await db
      .select({ fingerprint: schema.certificate.fingerprintSha256, hostname: schema.certificate.hostname })
      .from(schema.certificate)
      .where(where)
      .get();
    if (existing?.fingerprint === fingerprint && existing.hostname === cert.serverName) return;
    const values = {
      hostname: cert.serverName,
      certPem: cert.pem,
      fingerprintSha256: fingerprint,
      updatedAt: new Date(),
    };
    await db
      .insert(schema.certificate)
      .values({ id: ulid(), nodeId, source: "self-signed", ...values })
      .onConflictDoUpdate({ target: [schema.certificate.nodeId, schema.certificate.source], set: values });
    // 自签证书指纹变化时，自动重新推送引用该节点作为链式目标的源节点
    this.ctx.waitUntil(
      pushChainSourcesForTarget(this.env, nodeId).catch((err) => console.error("push chain sources failed", err)),
    );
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

  /**
   * 在线 IP 上限冷却事件（ADR-0013）：验证用户属于本节点期望状态，执行服务端 10 分钟二次节流，
   * 通过后写入 events 并经现有 outbox 投递管理员通知。
   */
  private async onIpLimitEvent(nodeId: string, msg: IpLimitEventMessage) {
    const stored = await this.ctx.storage.get<unknown>(["desired", "ipLimitThrottle"]);
    const desired = stored.get("desired") as Desired | undefined;
    const user = desired?.state.users.find((u) => u.id === msg.userId);
    if (!user || user.maxOnlineIps == null) return;
    const now = Date.now();
    const prev = (stored.get("ipLimitThrottle") as Record<string, number> | undefined) ?? {};
    const throttle: Record<string, number> = {};
    for (const [uid, ts] of Object.entries(prev)) {
      if (now - ts < IP_LIMIT_EVENT_THROTTLE_MS) throttle[uid] = ts;
    }
    const last = throttle[msg.userId];
    if (last !== undefined && now - last < IP_LIMIT_EVENT_THROTTLE_MS) return;
    throttle[msg.userId] = now;
    await this.ctx.storage.put("ipLimitThrottle", throttle);
    await publishEvents(this.env, [
      {
        type: "user.ip_limit_exceeded",
        payload: {
          userId: msg.userId,
          nodeId,
          activeIps: msg.activeIps,
          limit: msg.limit,
          cooldownSeconds: msg.cooldownSeconds,
        },
      },
    ]);
  }

  private async onAsyncDiagnosticResult(msg: DiagnosticResultMessage) {
    if (!msg.jobId) return;
    if (this.diagAcceptWaiters.has(msg.jobId)) {
      // startDiagnostic 尚未把 diag:current 落盘，先暂存，由 startDiagnostic 落盘时合并
      this.earlyDiagResults.set(msg.jobId, msg);
      return;
    }
    const cur = await this.ctx.storage.get<AsyncDiagnosticJob>("diag:current");
    if (!cur || cur.jobId !== msg.jobId) return;
    const now = Date.now();
    await this.ctx.storage.put("diag:current", {
      ...cur,
      status: msg.ok ? "done" : "failed",
      finishedAt: now,
      expiresAt: now + ASYNC_DIAGNOSTIC_TTL_MS,
      durationMs: msg.durationMs,
      ...(msg.data !== undefined ? { data: msg.data } : {}),
      ...(msg.error !== undefined ? { error: msg.error } : {}),
    } satisfies AsyncDiagnosticJob);
  }

  /** hello 时按 D1 刷新期望状态（例如升级后新增了字段），仅在 Agent 能力可见投影变化时递增 revision */
  private async ensureDesired(nodeId: string, caps: readonly string[]): Promise<Desired> {
    return (await this.refresh(nodeId, caps)).desired;
  }

  /**
   * 重新构建期望状态：完整 v2 状态总是持久化到 DO 存储，但仅在按当前 Agent 能力裁剪后的投影
   * 真正发生变化时才递增 revision 并触发推送，避免 v1 Agent 在升级或修改 v2 配置时被无谓推送。
   */
  private async refresh(
    nodeId: string,
    caps: readonly string[],
  ): Promise<{
    desired: Desired;
    changed: boolean;
    prev?: Desired;
    projPrev?: DesiredState;
    projNext?: DesiredState;
  }> {
    const stored = await this.ctx.storage.get<Desired>("desired");
    const state = stabilizeThresholds(stored?.state, await buildDesiredState(this.env.DB, nodeId));
    if (stored && JSON.stringify(stored.state) === JSON.stringify(state)) return { desired: stored, changed: false };
    const projNext = this.projectForCapabilities(state, caps);
    const projPrev = stored ? this.projectForCapabilities(stored.state, caps) : undefined;
    if (stored && projPrev && JSON.stringify(projPrev) === JSON.stringify(projNext)) {
      const updated = { revision: stored.revision, state };
      await this.ctx.storage.put("desired", updated);
      return { desired: updated, changed: false };
    }
    const desired = { revision: (stored?.revision ?? 0) + 1, state };
    await this.ctx.storage.put("desired", desired);
    return {
      desired,
      changed: true,
      ...(stored ? { prev: stored } : {}),
      ...(projPrev ? { projPrev } : {}),
      projNext,
    };
  }

  private projectForCapabilities(state: DesiredState, capabilities: readonly string[]): DesiredState {
    let out = state;
    if (!capabilities.includes("outbounds-v2")) out = stripOutboundsV2(out);
    if (!capabilities.includes("ip-limit-v2")) out = stripIpLimitV2(out);
    return out;
  }

  private send(ws: WebSocket, desired: Desired, capabilities: readonly string[]) {
    const state = this.projectForCapabilities(desired.state, capabilities);
    const msg: DesiredStateMessage = { type: "desired_state", id: ulid(), revision: desired.revision, state };
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // 连接已关闭：重连后按 hello.revision 补齐
    }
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
    return this.serial(async () => (await this.pushNow(nodeId)).revision);
  }

  /**
   * 推送期望状态并等待节点返回对应 revision 的 ack（用于中继凭据轮换先确认目标节点生效再切源节点）。
   */
  async pushAndWaitAck(
    nodeId: string,
    timeoutMs = 8_000,
  ): Promise<{ ok: true; revision: number } | { ok: false; error: "node_offline" | "ack_timeout" | "apply_failed" }> {
    const now = Date.now();
    if (!this.ctx.getWebSockets().some((s) => this.isAlive(s, now))) {
      return { ok: false, error: "node_offline" };
    }
    let waiter: { minRevision: number; resolve: (ack: AckMessage | null) => void } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const ackPromise = new Promise<AckMessage | null>((resolve) => {
        waiter = { minRevision: Number.MAX_SAFE_INTEGER, resolve };
        this.ackWaiters.add(waiter);
      });
      const { revision, changed } = await this.serial(async () => {
        const res = await this.pushNow(nodeId, (rev) => {
          if (waiter) waiter.minRevision = rev;
        });
        return res;
      });
      if (!changed) {
        const stored = await this.ctx.storage.get<unknown>(["appliedRevision", "lastAck"]);
        const applied = stored.get("appliedRevision") as number | undefined;
        const lastAck = stored.get("lastAck") as NodeLiveInfo["lastAck"] | undefined;
        if (applied === revision && lastAck?.ok !== false) {
          return { ok: true, revision };
        }
        // 已是最新 revision 但节点尚未应用：补发全量并等待 ack
        if (waiter) waiter.minRevision = revision;
        const caps = (await this.ctx.storage.get<string[]>("capabilities")) ?? [];
        const desired = await this.ctx.storage.get<Desired>("desired");
        if (desired) {
          for (const ws of this.ctx.getWebSockets()) this.send(ws, desired, caps);
        }
      }
      const timeoutPromise = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      });
      const ack = await Promise.race([ackPromise, timeoutPromise]);
      if (!ack) return { ok: false, error: "ack_timeout" };
      if (!ack.ok) return { ok: false, error: "apply_failed" };
      return { ok: true, revision };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (waiter) this.ackWaiters.delete(waiter);
    }
  }

  private async pushNow(
    nodeId: string,
    beforeSend?: (revision: number) => void,
  ): Promise<{ revision: number; changed: boolean }> {
    const caps = (await this.ctx.storage.get<string[]>("capabilities")) ?? [];
    const { desired, changed, prev: stored, projPrev, projNext } = await this.refresh(nodeId, caps);
    if (!changed) return { revision: desired.revision, changed: false };
    beforeSend?.(desired.revision);
    const ops = stored && projPrev && projNext ? diffUsers(projPrev, projNext) : null;
    for (const ws of this.ctx.getWebSockets()) {
      if (stored && ops) {
        const patch: PatchMessage = {
          type: "patch",
          id: ulid(),
          baseRevision: stored.revision,
          revision: desired.revision,
          ops: projectPatchOpsForCapabilities(ops, caps),
        };
        try {
          ws.send(JSON.stringify(patch));
        } catch {
          // 连接已关闭：重连后按 hello.revision 补齐
        }
      } else {
        this.send(ws, desired, caps);
      }
    }
    return { revision: desired.revision, changed: true };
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

  /**
   * 请在线的 Agent 生成新私钥与包含 hostnames 的 CSR（PEM）；离线、超时或旧版 Agent 时返回 null。
   */
  async requestCsr(hostnames: string[]): Promise<string | null> {
    const now = Date.now();
    const ws = this.ctx.getWebSockets().find((s) => this.isAlive(s, now));
    if (!ws) return null;
    const msg: CsrRequestMessage = { type: "csr_request", id: ulid(), hostnames };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<string | null>((resolve) => {
        timer = setTimeout(() => resolve(null), CSR_TIMEOUT_MS);
        this.csrWaiters.set(msg.id, resolve);
        ws.send(JSON.stringify(msg));
      });
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.csrWaiters.delete(msg.id);
    }
  }

  /**
   * 请在线的 Agent 升级到 version：Agent 写入 helper 的升级请求，helper 验签后替换二进制并重启 Agent。
   * 结果随 status.helper.upgrade 上报。没有 helper（M5 之前的 Agent）时无法升级。
   */
  async upgradeAgent(version: string): Promise<{ id: string } | { error: "node_offline" | "helper_unavailable" }> {
    const now = Date.now();
    const ws = this.ctx.getWebSockets().find((s) => this.isAlive(s, now));
    if (!ws) return { error: "node_offline" };
    const status = await this.ctx.storage.get<StatusMessage>("status");
    if (!status?.helper) return { error: "helper_unavailable" };
    const msg: UpgradeAgentMessage = { type: "upgrade_agent", id: ulid(), version };
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      return { error: "node_offline" };
    }
    return { id: msg.id };
  }

  /**
   * 同步节点诊断 RPC（日志尾部、运行自检、出站连通性）：最多等待 8 秒，0 次 D1 写入（ADR-0014）。
   */
  async runDiagnostic(kind: SyncDiagnosticKind, outboundTag?: string): Promise<SyncDiagnosticRpcResult> {
    const now = Date.now();
    const ws = this.ctx.getWebSockets().find((s) => this.isAlive(s, now));
    if (!ws) return { error: "node_offline" };
    const stored = await this.ctx.storage.get<unknown>(["capabilities", "desired"]);
    const caps = (stored.get("capabilities") as string[] | undefined) ?? [];
    if (!caps.includes("diagnostics-v2")) return { error: "diagnostics_unsupported" };
    const tag = outboundTag && outboundTag !== "direct" ? outboundTag : undefined;
    if (tag) {
      const desired = stored.get("desired") as Desired | undefined;
      if (!desired?.state.outbounds?.some((o) => o.tag === tag)) return { error: "outbound_not_found" };
    }
    const msg: RunDiagnosticMessage = {
      type: "run_diagnostic",
      id: ulid(),
      kind,
      ...(outboundTag ? { outboundTag } : {}),
      sentAt: now,
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await new Promise<DiagnosticResultMessage | null>((resolve) => {
        timer = setTimeout(() => resolve(null), SYNC_DIAGNOSTIC_TIMEOUT_MS);
        this.diagWaiters.set(msg.id, resolve);
        ws.send(JSON.stringify(msg));
      });
      if (!res) return { error: "diagnostic_timeout" };
      return { result: res };
    } catch {
      return { error: "node_offline" };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.diagWaiters.delete(msg.id);
    }
  }

  /**
   * 异步节点诊断状态机（流媒体解锁、受控带宽测速）：单节点并发上限 1，写入 DO 存储 diag:current（10 分钟 TTL），
   * 提交后立即返回让 DO 正常休眠，全程 0 次 D1 写入（ADR-0014）。
   */
  async startDiagnostic(kind: AsyncDiagnosticKind, outboundTag?: string): Promise<StartDiagnosticRpcResult> {
    return this.serialDiag(() => this.startDiagnosticNow(kind, outboundTag));
  }

  private async startDiagnosticNow(kind: AsyncDiagnosticKind, outboundTag?: string): Promise<StartDiagnosticRpcResult> {
    const now = Date.now();
    const ws = this.ctx.getWebSockets().find((s) => this.isAlive(s, now));
    if (!ws) return { error: "node_offline" };
    const stored = await this.ctx.storage.get<unknown>(["capabilities", "desired", "diag:current"]);
    const caps = (stored.get("capabilities") as string[] | undefined) ?? [];
    if (!caps.includes("diagnostics-v2")) return { error: "diagnostics_unsupported" };
    const tag = outboundTag && outboundTag !== "direct" ? outboundTag : undefined;
    if (tag) {
      const desired = stored.get("desired") as Desired | undefined;
      if (!desired?.state.outbounds?.some((o) => o.tag === tag)) return { error: "outbound_not_found" };
    }
    const current = stored.get("diag:current") as AsyncDiagnosticJob | undefined;
    if (current && current.status === "running" && now - current.startedAt < ASYNC_DIAGNOSTIC_STALE_RUNNING_MS) {
      return { error: "diagnostic_busy", activeJobId: current.jobId };
    }
    const jobId = ulid();
    const msg: StartDiagnosticMessage = {
      type: "start_diagnostic",
      id: ulid(),
      jobId,
      kind,
      ...(outboundTag ? { outboundTag } : {}),
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let acc: DiagnosticAcceptedMessage | null = null;
    try {
      acc = await new Promise<DiagnosticAcceptedMessage | null>((resolve) => {
        timer = setTimeout(() => resolve(null), ASYNC_DIAGNOSTIC_ACCEPT_TIMEOUT_MS);
        this.diagAcceptWaiters.set(jobId, resolve);
        ws.send(JSON.stringify(msg));
      });
    } catch {
      this.earlyDiagResults.delete(jobId);
      return { error: "node_offline" };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.diagAcceptWaiters.delete(jobId);
    }
    if (!acc) {
      this.earlyDiagResults.delete(jobId);
      return { error: "diagnostic_timeout" };
    }
    if (!acc.ok) {
      this.earlyDiagResults.delete(jobId);
      const code = acc.error;
      if (
        code === "diagnostic_busy" ||
        code === "node_over_cap" ||
        code === "node_traffic_insufficient" ||
        code === "outbound_not_found" ||
        code === "xray_not_running"
      ) {
        return { error: code };
      }
      return { error: "diagnostic_rejected" };
    }
    const acceptedAt = Date.now();
    const early = this.earlyDiagResults.get(jobId);
    this.earlyDiagResults.delete(jobId);
    const job: AsyncDiagnosticJob = early
      ? {
          jobId,
          kind,
          ...(outboundTag ? { outboundTag } : {}),
          status: early.ok ? "done" : "failed",
          startedAt: acceptedAt,
          finishedAt: acceptedAt,
          expiresAt: acceptedAt + ASYNC_DIAGNOSTIC_TTL_MS,
          durationMs: early.durationMs,
          ...(early.data !== undefined ? { data: early.data } : {}),
          ...(early.error !== undefined ? { error: early.error } : {}),
        }
      : {
          jobId,
          kind,
          ...(outboundTag ? { outboundTag } : {}),
          status: "running",
          startedAt: acceptedAt,
          finishedAt: null,
          expiresAt: acceptedAt + ASYNC_DIAGNOSTIC_TTL_MS,
          durationMs: null,
        };
    await this.ctx.storage.put("diag:current", job);
    return { job };
  }

  /** 读取当前（或指定 jobId）的异步诊断状态；过期或不存在返回 null，0 次 D1 读取 */
  async getDiagnostic(jobId?: string): Promise<AsyncDiagnosticJob | null> {
    const cur = await this.ctx.storage.get<AsyncDiagnosticJob>("diag:current");
    if (!cur) return null;
    const now = Date.now();
    if (now > cur.expiresAt) return null;
    if (jobId && cur.jobId !== jobId) return null;
    if (cur.status === "running" && now - cur.startedAt >= ASYNC_DIAGNOSTIC_STALE_RUNNING_MS) {
      const failed: AsyncDiagnosticJob = {
        ...cur,
        status: "failed",
        finishedAt: now,
        expiresAt: now + ASYNC_DIAGNOSTIC_TTL_MS,
        error: "diagnostic_timeout",
      };
      await this.ctx.storage.put("diag:current", failed);
      return failed;
    }
    return cur;
  }

  /** 合并节点运行态与用户实时未落库增量，单次 DO RPC 返回，减少一半 DO 子请求与配额消耗 */
  async infoWithLiveUsage(userIds: string[]): Promise<{ info: NodeLiveInfo; live: UsageEntry[] | null }> {
    const info = await this.info();
    const live = info.online && userIds.length > 0 ? await this.liveUsage(userIds) : null;
    return { info, live };
  }

  async info(): Promise<NodeLiveInfo> {
    const now = Date.now();
    const sockets = this.ctx.getWebSockets();
    const stored = await this.ctx.storage.get<unknown>([
      "desired",
      "appliedRevision",
      "capabilities",
      "lastAck",
      "status",
      "disconnectedAt",
    ]);
    const desired = stored.get("desired") as Desired | undefined;
    const ws = sockets[0];
    return {
      online: sockets.some((s) => this.isAlive(s, now)),
      connectedAt: ws ? (ws.deserializeAttachment() as Attachment).connectedAt : null,
      disconnectedAt: (stored.get("disconnectedAt") as number | undefined) ?? null,
      desiredRevision: desired?.revision ?? 0,
      appliedRevision: (stored.get("appliedRevision") as number | undefined) ?? null,
      capabilities: (stored.get("capabilities") as string[] | undefined) ?? [],
      lastAck: (stored.get("lastAck") as NodeLiveInfo["lastAck"] | undefined) ?? null,
      status: (stored.get("status") as NodeLiveInfo["status"] | undefined) ?? null,
    };
  }

  /** 断开当前连接（重新接入或删除节点时调用）；purge 时清空所有存储 */
  async disconnect(purge = false): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) ws.close(4001, purge ? "deleted" : "re-enrolled");
    if (purge) {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    } else {
      // 重新接入：旧 Agent 的运行态、证书部署态与流量基线一起作废（保留 desired 维持 revision 递增）
      await this.ctx.storage.delete([
        "activeHops",
        "capabilities",
        "status",
        "lastAck",
        "ntPersisted",
        "deployedCertificate",
        "disconnectedAt",
        "offlineAt",
        "ipLimitThrottle",
        "diag:current",
      ]);
    }
  }
}
