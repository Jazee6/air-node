import { queryOptions } from "@tanstack/react-query";
import type { InferResponseType } from "hono/client";
import { api, unwrap } from "./api.ts";

export const nodesQuery = queryOptions({
  queryKey: ["admin", "nodes"],
  queryFn: () => unwrap(api.admin.nodes.$get()),
  refetchInterval: 15_000,
});

export const nodeQuery = (id: string) =>
  queryOptions({
    queryKey: ["admin", "nodes", id],
    queryFn: () => unwrap(api.admin.nodes[":id"].$get({ param: { id } })),
    refetchInterval: 10_000,
  });

export const routingPolicyQuery = queryOptions({
  queryKey: ["admin", "routing-policy"],
  queryFn: () => unwrap(api.admin["routing-policy"].$get()),
});

export type NodeListItem = InferResponseType<typeof api.admin.nodes.$get, 200>[number];
export type NodeDetail = InferResponseType<(typeof api.admin.nodes)[":id"]["$get"], 200>;
export type InboundItem = NodeDetail["inbounds"][number];

export function installCommand(token: string): string {
  return `curl -fsSL ${location.origin}/install.sh | sudo bash -s -- --token ${token}`;
}

export function uninstallCommand(): string {
  return `curl -fsSL ${location.origin}/install.sh | sudo bash -s -- --uninstall`;
}

export type NodeState = "online" | "offline" | "pending";

export function nodeState(node: Pick<NodeListItem, "enrolled" | "live">): NodeState {
  if (!node.enrolled) return "pending";
  return node.live.online ? "online" : "offline";
}
