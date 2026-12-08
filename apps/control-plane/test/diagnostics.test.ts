import { beforeAll, describe, expect, it } from "vitest";
import { connectedNode } from "./agent-helpers.ts";
import { call, setupAdmin } from "./helpers.ts";

describe("节点诊断（V2-M3，ADR-0014）", () => {
  let cookie = "";
  beforeAll(async () => {
    cookie = await setupAdmin();
  });

  it("未声明 diagnostics-v2 能力的旧版 Agent 拒绝诊断并标注不支持", async () => {
    const v1 = await connectedNode(cookie, "Diag-V1", "203.0.113.61", {
      capabilities: ["outbounds-v2", "ip-limit-v2"],
    });
    const detail = (await (await call(`/api/admin/nodes/${v1.agent.nodeId}`, { cookie })).json()) as any;
    expect(detail.diagnosticsSupported).toBe(false);

    const res = await call(`/api/admin/nodes/${v1.agent.nodeId}/diagnostics`, {
      method: "POST",
      cookie,
      body: { kind: "xray_logs" },
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "diagnostics_unsupported" });
  });

  it("同步诊断（日志尾部 / 出站连通性）正常往返并校验出站绑定", async () => {
    const node = await connectedNode(cookie, "Diag-Sync", "203.0.113.62", {
      capabilities: ["outbounds-v2", "ip-limit-v2", "diagnostics-v2"],
    });
    const detail = (await (await call(`/api/admin/nodes/${node.agent.nodeId}`, { cookie })).json()) as any;
    expect(detail.diagnosticsSupported).toBe(true);
    expect(detail.boundOutbounds).toEqual([]);

    // 未绑定的自定义出站返回 400
    const badOut = await call(`/api/admin/nodes/${node.agent.nodeId}/diagnostics`, {
      method: "POST",
      cookie,
      body: { kind: "outbound_ping", outboundTag: "nonexistent-outbound" },
    });
    expect(badOut.status).toBe(400);
    expect(await badOut.json()).toEqual({ error: "outbound_not_found" });

    // 同步 xray_logs
    const reqPromise = call(`/api/admin/nodes/${node.agent.nodeId}/diagnostics`, {
      method: "POST",
      cookie,
      body: { kind: "xray_logs" },
    });
    const msg = await node.box.next();
    expect(msg.type).toBe("run_diagnostic");
    expect(msg.kind).toBe("xray_logs");
    expect(typeof msg.sentAt).toBe("number");

    node.ws.send(
      JSON.stringify({
        type: "diagnostic_result",
        id: "dr-1",
        requestId: msg.id,
        ok: true,
        kind: "xray_logs",
        durationMs: 5,
        data: { lines: "[Warning] core: Xray started\n", truncated: false, bytes: 29 },
      }),
    );

    const res = await reqPromise;
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.mode).toBe("sync");
    expect(body.result.ok).toBe(true);
    expect(body.result.data.lines).toContain("Xray started");
  });

  it("异步诊断状态机：提交立即返回 202、单节点并发锁返回 409、完成后可轮询结果", async () => {
    const node = await connectedNode(cookie, "Diag-Async", "203.0.113.63", {
      capabilities: ["outbounds-v2", "ip-limit-v2", "diagnostics-v2"],
    });

    // 1. 启动 streaming_unlock
    const startReq = call(`/api/admin/nodes/${node.agent.nodeId}/diagnostics`, {
      method: "POST",
      cookie,
      body: { kind: "streaming_unlock", outboundTag: "direct" },
    });
    const startMsg = await node.box.next();
    expect(startMsg.type).toBe("start_diagnostic");
    expect(startMsg.kind).toBe("streaming_unlock");
    expect(startMsg.outboundTag).toBe("direct");

    node.ws.send(
      JSON.stringify({
        type: "diagnostic_accepted",
        id: "da-1",
        jobId: startMsg.jobId,
        ok: true,
      }),
    );

    const startRes = await startReq;
    expect(startRes.status).toBe(202);
    const { mode, job } = (await startRes.json()) as any;
    expect(mode).toBe("async");
    expect(job.jobId).toBe(startMsg.jobId);
    expect(job.status).toBe("running");

    // 2. 并发启动第二个任务返回 409 diagnostic_busy
    const busyRes = await call(`/api/admin/nodes/${node.agent.nodeId}/diagnostics`, {
      method: "POST",
      cookie,
      body: { kind: "speedtest", outboundTag: "direct" },
    });
    expect(busyRes.status).toBe(409);
    expect(await busyRes.json()).toEqual({ error: "diagnostic_busy", activeJobId: startMsg.jobId });

    // 3. 轮询 current 与 :jobId 均返回 running
    const curRes = (await (
      await call(`/api/admin/nodes/${node.agent.nodeId}/diagnostics/current`, { cookie })
    ).json()) as any;
    expect(curRes.job.status).toBe("running");
    expect(curRes.job.jobId).toBe(startMsg.jobId);

    // 4. Agent 上报异步结果
    node.ws.send(
      JSON.stringify({
        type: "diagnostic_result",
        id: "dr-async-1",
        jobId: startMsg.jobId,
        ok: true,
        kind: "streaming_unlock",
        outboundTag: "direct",
        durationMs: 1850,
        data: {
          exitIp: "203.0.113.63",
          items: [
            { platform: "netflix", status: "native", region: "JP", latencyMs: 210 },
            { platform: "openai", status: "native", region: "JP", latencyMs: 180 },
          ],
        },
      }),
    );

    await new Promise((r) => setTimeout(r, 80));

    const doneRes = (await (
      await call(`/api/admin/nodes/${node.agent.nodeId}/diagnostics/${startMsg.jobId}`, { cookie })
    ).json()) as any;
    expect(doneRes.job.status).toBe("done");
    expect(doneRes.job.durationMs).toBe(1850);
    expect(doneRes.job.data.exitIp).toBe("203.0.113.63");
    expect(doneRes.job.data.items).toHaveLength(2);
  });

  it("节点超限或流量余量不足 200 MiB 时拒绝带宽测速", async () => {
    const node = await connectedNode(cookie, "Diag-Cap", "203.0.113.64", {
      capabilities: ["outbounds-v2", "ip-limit-v2", "diagnostics-v2"],
    });

    // 设置节点流量上限为 100 MiB（余量 100 MiB < 200 MiB）
    const setCap = await call(`/api/admin/nodes/${node.agent.nodeId}/traffic`, {
      method: "PATCH",
      cookie,
      body: {
        capBytes: 100 * 1024 * 1024,
        direction: "out",
        resetCycle: { type: "monthly", day: 1 },
      },
    });
    expect(setCap.status).toBe(200);
    await node.box.next(); // consume desired_state push

    const lowRem = await call(`/api/admin/nodes/${node.agent.nodeId}/diagnostics`, {
      method: "POST",
      cookie,
      body: { kind: "speedtest" },
    });
    expect(lowRem.status).toBe(409);
    expect(await lowRem.json()).toEqual({ error: "node_traffic_insufficient" });

    // 校准流量使其达到超限（100 MiB / 100 MiB）
    const cal = await call(`/api/admin/nodes/${node.agent.nodeId}/traffic/calibration`, {
      method: "POST",
      cookie,
      body: { bytes: 100 * 1024 * 1024 },
    });
    expect(cal.status).toBe(200);
    await node.box.next();

    const overCap = await call(`/api/admin/nodes/${node.agent.nodeId}/diagnostics`, {
      method: "POST",
      cookie,
      body: { kind: "speedtest" },
    });
    expect(overCap.status).toBe(409);
    expect(await overCap.json()).toEqual({ error: "node_over_cap" });
  });
});
