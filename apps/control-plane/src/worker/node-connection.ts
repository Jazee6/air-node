import { DurableObject } from "cloudflare:workers";

/**
 * 每个节点一个的 NodeConnection DO（ADR-0001）。
 * M0 只占位，可休眠 WebSocket 与期望状态管理在 M1 实现。
 */
export class NodeConnection extends DurableObject<Env> {
  override async fetch(_request: Request): Promise<Response> {
    return new Response("Not implemented", { status: 501 });
  }
}
