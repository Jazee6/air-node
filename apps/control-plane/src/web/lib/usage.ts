import { queryOptions } from "@tanstack/react-query";
import type { InferResponseType } from "hono/client";
import { api, unwrap } from "./api.ts";
import { pollEvery } from "./refresh.ts";

export type TrendRange = "24h" | "30d";
export type TrendScope = { userId?: string; nodeId?: string };

export const trendQuery = (scope: TrendScope, range: TrendRange) =>
  queryOptions({
    queryKey: ["admin", "usage", "trend", scope, range],
    queryFn: () => unwrap(api.admin.usage.trend.$get({ query: { range, ...scope } })),
    staleTime: 60_000,
    refetchInterval: pollEvery(30_000, false),
  });

/** 总览会向每个节点的 DO 查询在线状态：只在窗口聚焦时轮询，控制 DO 请求预算 */
export const overviewQuery = queryOptions({
  queryKey: ["admin", "overview"],
  queryFn: () => unwrap(api.admin.overview.$get()),
  staleTime: 60_000,
  refetchInterval: pollEvery(30_000, false),
});

/** 实时增量：每次都向 Agent 拉取（可能需要数秒），只在打开用户详情或手动刷新时请求 */
export const userLiveQuery = (id: string) =>
  queryOptions({
    queryKey: ["admin", "users", id, "live"],
    queryFn: () => unwrap(api.admin.users[":id"].live.$get({ param: { id } })),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

export const userQuery = (id: string) =>
  queryOptions({
    queryKey: ["admin", "users", id],
    queryFn: () => unwrap(api.admin.users[":id"].$get({ param: { id } })),
  });

export type Overview = InferResponseType<typeof api.admin.overview.$get, 200>;
export type UserLive = InferResponseType<(typeof api.admin.users)[":id"]["live"]["$get"], 200>;
