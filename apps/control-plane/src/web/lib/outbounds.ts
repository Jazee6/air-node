import { queryOptions } from "@tanstack/react-query";
import type { InferResponseType } from "hono/client";
import { m } from "@/paraglide/messages.js";
import type { OutboundType } from "../../shared/outbounds.ts";
import { type ApiError, api, unwrap } from "./api.ts";

export const outboundsQuery = queryOptions({
  queryKey: ["admin", "outbounds"],
  queryFn: () => unwrap(api.admin.outbounds.$get()),
});

export const chainTargetsQuery = queryOptions({
  queryKey: ["admin", "outbounds", "chain-targets"],
  queryFn: () => unwrap(api.admin.outbounds["chain-targets"].$get()),
});

export const routingRulesQuery = (nodeId?: string) =>
  queryOptions({
    queryKey: ["admin", "routing-rules", nodeId ?? "global"],
    queryFn: () => unwrap(api.admin["routing-rules"].$get({ query: nodeId ? { nodeId } : {} })),
  });

export type OutboundItem = InferResponseType<typeof api.admin.outbounds.$get, 200>[number];
export type ChainTargetNode = InferResponseType<(typeof api.admin.outbounds)["chain-targets"]["$get"], 200>[number];
export type RoutingRuleItem = InferResponseType<(typeof api.admin)["routing-rules"]["$get"], 200>[number];

const TYPE_LABELS: Record<OutboundType, () => string> = {
  wireguard: m.outbound_type_wireguard,
  socks: m.outbound_type_socks,
  http: m.outbound_type_http,
  managed_chain: m.outbound_type_managed_chain,
  external_vless: m.outbound_type_external_vless,
  external_hysteria2: m.outbound_type_external_hysteria2,
};

export function outboundTypeLabel(type: OutboundType): string {
  return TYPE_LABELS[type]();
}

export function outboundSummary(item: OutboundItem): string {
  const cfg = item.config as Record<string, unknown>;
  switch (item.type) {
    case "wireguard":
      return String(cfg.endpoint ?? "—");
    case "socks":
    case "http":
    case "external_vless":
    case "external_hysteria2":
      return `${String(cfg.address ?? "")}:${String(cfg.port ?? "")}`;
    case "managed_chain":
      return [item.targetNodeName, item.targetInboundName].filter(Boolean).join(" / ") || "—";
  }
}

export function chainReasonLabel(reason: string): string {
  switch (reason) {
    case "target_missing":
      return m.outbound_chain_reason_target_missing();
    case "target_no_address":
      return m.outbound_chain_reason_target_no_address();
    case "target_cert_unavailable":
      return m.outbound_chain_reason_target_cert_unavailable();
    case "target_cdn_cert_unavailable":
      return m.outbound_chain_reason_target_cdn_cert_unavailable();
    case "target_unsupported_transport":
      return m.outbound_chain_reason_target_unsupported_transport();
    default:
      return reason;
  }
}

export function formatCycleError(error: ApiError): string {
  const cycle = (error.body?.cycle as Array<{ id: string; name: string }> | undefined) ?? [];
  const text = cycle.map((c) => c.name).join(" → ");
  return m.routing_cycle_error({ cycle: text || "—" });
}

export function formatOutboundInUseError(error: ApiError): string {
  const refs = error.body?.references as
    { nodes?: Array<{ name: string }>; rules?: Array<{ name: string }> } | undefined;
  const parts = [...(refs?.nodes?.map((n) => n.name) ?? []), ...(refs?.rules?.map((r) => r.name) ?? [])];
  return m.outbound_in_use({ refs: parts.join(", ") || "—" });
}

export function formatTargetReferencedError(error: ApiError, kind: "node" | "inbound"): string {
  const refs = error.body?.references as
    { outbounds?: Array<{ name: string }>; sourceNodes?: Array<{ name: string }> } | undefined;
  const parts = [...(refs?.outbounds?.map((o) => o.name) ?? []), ...(refs?.sourceNodes?.map((n) => n.name) ?? [])];
  return kind === "node"
    ? m.node_delete_referenced_by_outbound({ refs: parts.join(", ") || "—" })
    : m.inbound_delete_referenced_by_outbound({ refs: parts.join(", ") || "—" });
}
