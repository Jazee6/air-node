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
  "patch.json": ControlMessage,
  "usage-flush.json": AgentMessage,
  "usage-flush-ack.json": ControlMessage,
  "request-live-usage.json": ControlMessage,
  "live-usage.json": AgentMessage,
  "enroll-request.json": EnrollRequest,
  "enroll-response.json": EnrollResponse,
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

  it("签名内容为 nodeId|timestamp|path", () => {
    expect(signingPayload("n1", 1700000000, "/agent/v1/connect")).toBe("n1|1700000000|/agent/v1/connect");
  });
});
