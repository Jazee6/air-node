import type { Context } from "hono";
import { validator } from "hono/validator";
import * as v from "valibot";

type Target = "json" | "param" | "query";

/** 用 Valibot schema 校验请求，失败时返回 400 与首个问题。类型会经由 Hono RPC 传到前端。 */
export function vValidator<T extends Target, S extends v.GenericSchema>(target: T, schema: S) {
  return validator(target, (value, c: Context) => {
    const result = v.safeParse(schema, value);
    if (!result.success) {
      return c.json({ error: "invalid_request", issues: v.flatten(result.issues) }, 400);
    }
    return result.output as v.InferOutput<S>;
  });
}
