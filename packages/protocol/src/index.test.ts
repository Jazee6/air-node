import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { AgentMessage, ControlMessage, EnrollRequest, EnrollResponse, Envelope, signingPayload } from "./index.ts";

const FIXTURES = path.join(import.meta.dirname, "../fixtures");
const fixture = (name: string): unknown => JSON.parse(readFileSync(path.join(FIXTURES, name), "utf8"));

/** golden fixtures 与 schema 的对应关系；Go 端（agent/internal/protocol）读取同一批文件 */
const SCHEMAS: Record<string, v.GenericSchema> = {
  "hello.json": AgentMessage,
  "hello-fresh.json": AgentMessage,
  "ack-ok.json": AgentMessage,
  "ack-error.json": AgentMessage,
  "status.json": AgentMessage,
  "desired-state.json": ControlMessage,
  "desired-state-tls.json": ControlMessage,
  "desired-state-acme.json": ControlMessage,
  "csr-request.json": ControlMessage,
  "upgrade-agent.json": ControlMessage,
  "csr.json": AgentMessage,
  "hello-cert.json": AgentMessage,
  "hello-v2.json": AgentMessage,
  "desired-state-outbounds.json": ControlMessage,
  "patch.json": ControlMessage,
  "usage-flush.json": AgentMessage,
  "usage-flush-ack.json": ControlMessage,
  "request-live-usage.json": ControlMessage,
  "live-usage.json": AgentMessage,
  "enroll-request.json": EnrollRequest,
  "enroll-request-tuning.json": EnrollRequest,
  "desired-state-tuning.json": ControlMessage,
  "status-helper.json": AgentMessage,
  "enroll-response.json": EnrollResponse,
  "desired-state-node-traffic.json": ControlMessage,
  "status-node-traffic.json": AgentMessage,
  "status-node-traffic-error.json": AgentMessage,
  "desired-state-ip-limit.json": ControlMessage,
  "status-ip-limit.json": AgentMessage,
  "ip-limit-event.json": AgentMessage,
  "run-diagnostic.json": ControlMessage,
  "start-diagnostic.json": ControlMessage,
  "diagnostic-accepted.json": AgentMessage,
  "diagnostic-result-logs.json": AgentMessage,
  "diagnostic-result-self-check.json": AgentMessage,
  "diagnostic-result-ping.json": AgentMessage,
  "diagnostic-result-streaming.json": AgentMessage,
  "diagnostic-result-speedtest.json": AgentMessage,
};

describe("golden fixtures", () => {
  it("每个 fixture 都登记了 schema", () => {
    expect(
      readdirSync(FIXTURES)
        .filter((f) => f.endsWith(".json"))
        .sort(),
    ).toEqual(Object.keys(SCHEMAS).sort());
  });

  for (const [name, schema] of Object.entries(SCHEMAS)) {
    it(`${name} 通过 schema 校验且解析后不丢字段`, () => {
      const raw = fixture(name);
      const result = v.safeParse(schema, raw);
      expect(result.issues ?? []).toEqual([]);
      expect(result.output).toEqual(raw);
    });
  }
});

describe("Envelope", () => {
  it("accepts a message with type and id and keeps extra fields", () => {
    const msg = v.parse(Envelope, { type: "hello", id: "1", revision: 3 });
    expect(msg).toEqual({ type: "hello", id: "1", revision: 3 });
  });

  it("rejects a message without type", () => {
    expect(v.safeParse(Envelope, { id: "1" }).success).toBe(false);
  });
});

describe("消息校验", () => {
  it("拒绝未知的消息类型", () => {
    expect(v.safeParse(AgentMessage, { type: "nope", id: "1" }).success).toBe(false);
  });

  it("拒绝非法端口", () => {
    const msg = structuredClone(fixture("desired-state.json")) as any;
    msg.state.inbounds[0].port = 70000;
    expect(v.safeParse(ControlMessage, msg).success).toBe(false);
  });

  it("拒绝不支持的传输与安全层组合", () => {
    const msg = structuredClone(fixture("desired-state-tls.json")) as any;
    msg.state.inbounds[2].flow = "xtls-rprx-vision";
    expect(v.safeParse(ControlMessage, msg).success).toBe(false);
    const reality = structuredClone(fixture("desired-state-tls.json")) as any;
    reality.state.inbounds[2].security = reality.state.inbounds[0].security;
    expect(v.safeParse(ControlMessage, reality).success).toBe(false);
    const hy2 = structuredClone(fixture("desired-state-tls.json")) as any;
    hy2.state.inbounds[1].security = reality.state.inbounds[0].security;
    expect(v.safeParse(ControlMessage, hy2).success).toBe(false);
  });

  it("入站引用 acme 证书时必须提供 acmeCertificate", () => {
    const msg = structuredClone(fixture("desired-state-acme.json")) as any;
    delete msg.state.acmeCertificate;
    expect(v.safeParse(ControlMessage, msg).success).toBe(false);
  });

  it("CSR 请求的域名必须是小写的完整域名", () => {
    const msg = structuredClone(fixture("csr-request.json")) as any;
    msg.hostnames = ["Upper.example.com"];
    expect(v.safeParse(ControlMessage, msg).success).toBe(false);
    msg.hostnames = ["localhost"];
    expect(v.safeParse(ControlMessage, msg).success).toBe(false);
  });

  it("旧版 Agent 的 hello 不带证书", () => {
    expect(v.safeParse(AgentMessage, fixture("hello.json")).success).toBe(true);
  });

  it("拒绝保留出站 tag 与空匹配条件的路由规则", () => {
    const msg = structuredClone(fixture("desired-state-outbounds.json")) as any;
    msg.state.outbounds[0].tag = "direct";
    expect(v.safeParse(ControlMessage, msg).success).toBe(false);

    const emptyRule = structuredClone(fixture("desired-state-outbounds.json")) as any;
    emptyRule.state.routingRules = [{ outboundTag: "direct" }];
    expect(v.safeParse(ControlMessage, emptyRule).success).toBe(false);
  });

  it("拒绝非法在线 IP 上限与宽限/冷却策略", () => {
    const badLimit = structuredClone(fixture("desired-state-ip-limit.json")) as any;
    badLimit.state.users[0].maxOnlineIps = 0;
    expect(v.safeParse(ControlMessage, badLimit).success).toBe(false);

    const badPolicy = structuredClone(fixture("desired-state-ip-limit.json")) as any;
    badPolicy.state.ipLimit.graceSeconds = 5;
    expect(v.safeParse(ControlMessage, badPolicy).success).toBe(false);

    const badEvent = structuredClone(fixture("ip-limit-event.json")) as any;
    badEvent.limit = 0;
    expect(v.safeParse(AgentMessage, badEvent).success).toBe(false);
  });

  it("拒绝非法节点诊断消息与超 64 KiB 的结果", () => {
    const badKind = structuredClone(fixture("run-diagnostic.json")) as any;
    badKind.kind = "shell_exec";
    expect(v.safeParse(ControlMessage, badKind).success).toBe(false);

    const bothIds = structuredClone(fixture("diagnostic-result-logs.json")) as any;
    bothIds.jobId = "01JDV7Q4ZB8M6N1K2P3R4S5TJ1";
    expect(v.safeParse(AgentMessage, bothIds).success).toBe(false);

    const mismatch = structuredClone(fixture("diagnostic-result-logs.json")) as any;
    mismatch.kind = "outbound_ping";
    expect(v.safeParse(AgentMessage, mismatch).success).toBe(false);

    const oversize = structuredClone(fixture("diagnostic-result-logs.json")) as any;
    oversize.data.lines = "x".repeat(40_000);
    expect(v.safeParse(AgentMessage, oversize).success).toBe(false);
  });

  it("status 允许空 onlineIps 对象与省略 onlineIps 字段", () => {
    const empty = structuredClone(fixture("status.json")) as any;
    empty.onlineIps = {};
    expect(v.safeParse(AgentMessage, empty).success).toBe(true);

    const omitted = structuredClone(fixture("status.json")) as any;
    delete omitted.onlineIps;
    expect(v.safeParse(AgentMessage, omitted).success).toBe(true);
  });

  it("签名内容为 nodeId|timestamp|path", () => {
    expect(signingPayload("n1", 1700000000, "/agent/v1/connect")).toBe("n1|1700000000|/agent/v1/connect");
  });
});
