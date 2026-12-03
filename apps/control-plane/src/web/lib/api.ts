import { hc, type InferResponseType } from "hono/client";
import type { AppType } from "../../worker/app.ts";

export const api = hc<AppType>("/api");

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

type OkBody<T> = T extends { ok: false } ? never : T extends { json(): Promise<infer B> } ? B : never;

/** 把非 2xx 响应转换为 ApiError，并只保留成功响应的类型 */
export async function unwrap<T extends { ok: boolean; status: number; json(): Promise<unknown> }>(
  promise: Promise<T>,
): Promise<OkBody<T>> {
  const res = await promise;
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, body.error ?? "unknown");
  }
  return (await res.json()) as OkBody<T>;
}

export type AuthState = InferResponseType<(typeof api.auth.state)["$get"]>;

export const authStateQuery = {
  queryKey: ["auth", "state"] as const,
  queryFn: () => unwrap(api.auth.state.$get()),
  staleTime: 0,
};
