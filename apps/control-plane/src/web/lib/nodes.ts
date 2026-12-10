import { queryOptions } from "@tanstack/react-query";
import type { InferResponseType } from "hono/client";
import { formatBytes } from "@/lib/format";
import { m } from "@/paraglide/messages.js";
import type { InboundKind } from "../../shared/inbounds.ts";
import { INSTALL_SCRIPT_URL } from "../../shared/release.ts";
import { api, unwrap } from "./api.ts";

export const nodesQuery = queryOptions({
  queryKey: ["admin", "nodes"],
  queryFn: () => unwrap(api.admin.nodes.$get()),
  refetchInterval: 60_000,
});

/** 仅用于节点名称选择器的查询：复用缓存，不开启后台轮询，避免无谓消耗 DO 请求 */
export const nodesOptionsQuery = queryOptions({
  ...nodesQuery,
  refetchInterval: false,
  staleTime: 60_000,
});

export const nodeTrafficDailyQuery = (id: string) =>
  queryOptions({
    queryKey: ["admin", "nodes", id, "traffic-daily"],
    queryFn: () => unwrap(api.admin.nodes[":id"].traffic.daily.$get({ param: { id } })),
    refetchInterval: 300_000,
  });

export const nodeQuery = (id: string) =>
  queryOptions({
    queryKey: ["admin", "nodes", id],
    queryFn: () => unwrap(api.admin.nodes[":id"].$get({ param: { id } })),
    refetchInterval: 30_000,
  });

export const routingPolicyQuery = queryOptions({
  queryKey: ["admin", "routing-policy"],
  queryFn: () => unwrap(api.admin["routing-policy"].$get()),
});

export const certificateSettingsQuery = queryOptions({
  queryKey: ["admin", "settings", "certificates"],
  queryFn: () => unwrap(api.admin.settings.certificates.$get()),
});

export type NodeListItem = InferResponseType<typeof api.admin.nodes.$get, 200>[number];
export type NodeDetail = InferResponseType<(typeof api.admin.nodes)[":id"]["$get"], 200>;
export type InboundItem = NodeDetail["inbounds"][number];

const KIND_LABELS: Record<InboundKind, () => string> = {
  "vless-reality": m.inbound_kind_vless_reality,
  "vless-xhttp": m.inbound_kind_vless_xhttp,
  "vless-ws": m.inbound_kind_vless_ws,
  hysteria2: m.inbound_kind_hysteria2,
};

export function inboundKindLabel(kind: InboundKind): string {
  return KIND_LABELS[kind]();
}

/** 入站的主要参数：Reality 的 SNI、XHTTP/WS 的路径、Hysteria2 的端口跳跃范围 */
export function inboundDetails(inbound: InboundItem): string {
  if (inbound.security.type === "reality") return inbound.security.serverNames.join(", ");
  const t = inbound.transport;
  if (t.type === "xhttp" || t.type === "ws") return inbound.cdn ? `${t.path} · CDN` : t.path;
  if (t.type === "hysteria" && t.hopPorts) return `${t.hopPorts.start}-${t.hopPorts.end}`;
  return "—";
}

export function installCommand(token: string): string {
  return `curl -fsSL ${INSTALL_SCRIPT_URL} | sudo bash -s -- --server ${location.origin} --token ${token}`;
}

export function uninstallCommand(): string {
  return `curl -fsSL ${INSTALL_SCRIPT_URL} | sudo bash -s -- --uninstall`;
}

export type NodeState = "online" | "offline" | "pending" | "over_cap";

export function nodeState(node: Pick<NodeListItem, "enrolled" | "live" | "traffic">): NodeState {
  if (!node.enrolled) return "pending";
  if (!node.live.online) return "offline";
  return node.traffic.overCap ? "over_cap" : "online";
}

/** 节点流量摘要：设置了上限时为“已用 / 上限”，否则只有已用 */
export function nodeTrafficSummary(traffic: NodeListItem["traffic"]): string {
  return traffic.capBytes === null
    ? formatBytes(traffic.bytes)
    : `${formatBytes(traffic.bytes)} / ${formatBytes(traffic.capBytes)}`;
}
