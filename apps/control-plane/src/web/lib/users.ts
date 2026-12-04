import { queryOptions } from "@tanstack/react-query";
import type { InferResponseType } from "hono/client";
import { api, unwrap } from "./api.ts";

export const usersQuery = queryOptions({
  queryKey: ["admin", "users"],
  queryFn: () => unwrap(api.admin.users.$get()),
});

export const nodeGroupsQuery = queryOptions({
  queryKey: ["admin", "node-groups"],
  queryFn: () => unwrap(api.admin["node-groups"].$get()),
});

export const templatesQuery = queryOptions({
  queryKey: ["admin", "subscription-templates"],
  queryFn: () => unwrap(api.admin["subscription-templates"].$get()),
});

export type UserItem = InferResponseType<typeof api.admin.users.$get, 200>[number];
export type NodeGroupItem = InferResponseType<(typeof api.admin)["node-groups"]["$get"], 200>[number];
export type UserStatus = UserItem["status"];
export type ResetCycle = UserItem["resetCycle"];

export const GIB = 1024 ** 3;

export function subscriptionUrl(token: string): string {
  return `${location.origin}/s/${token}`;
}

export function portalUrl(token: string): string {
  return `${location.origin}/u/${token}`;
}

/** 各客户端的一键导入链接；格式显式写在 ?format= 中，不依赖 User-Agent 识别 */
export function importLinks(token: string, name = "AirNode") {
  const url = (format: string) => `${subscriptionUrl(token)}?format=${format}`;
  return {
    mihomo: `clash://install-config?url=${encodeURIComponent(url("mihomo"))}&name=${encodeURIComponent(name)}`,
    singBox: `sing-box://import-remote-profile?url=${encodeURIComponent(url("sing-box"))}#${encodeURIComponent(name)}`,
    v2rayNG: `v2rayng://install-sub?url=${encodeURIComponent(url("xray"))}#${encodeURIComponent(name)}`,
    links: url("links"),
  };
}
