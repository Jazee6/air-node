import { BUILTIN_TEMPLATES, TEMPLATE_FORMATS, validateTemplate } from "@airnode/domain";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import * as v from "valibot";
import { getDb, schema } from "../db/index.ts";
import { vValidator } from "../lib/validator.ts";
import type { AppEnv } from "../types.ts";

const FormatParam = v.object({ format: v.picklist(TEMPLATE_FORMATS) });
const TemplateBody = v.object({ body: v.pipe(v.string(), v.minLength(1), v.maxLength(64 * 1024)) });

/** 订阅模板：管理员按格式覆盖内置模板 */
export const templateRoutes = new Hono<AppEnv>()
  .get("/subscription-templates", async (c) => {
    const rows = await getDb(c.env.DB).select().from(schema.subscriptionTemplate);
    return c.json(
      TEMPLATE_FORMATS.map((format) => ({
        format,
        builtin: BUILTIN_TEMPLATES[format],
        override: rows.find((r) => r.format === format)?.body ?? null,
      })),
    );
  })
  .put(
    "/subscription-templates/:format",
    vValidator("param", FormatParam),
    vValidator("json", TemplateBody),
    async (c) => {
      const { format } = c.req.valid("param");
      const { body } = c.req.valid("json");
      const error = validateTemplate(format, body);
      if (error) return c.json({ error }, 400);
      await getDb(c.env.DB)
        .insert(schema.subscriptionTemplate)
        .values({ format, body })
        .onConflictDoUpdate({ target: schema.subscriptionTemplate.format, set: { body } });
      return c.json({ ok: true as const });
    },
  )
  .delete("/subscription-templates/:format", vValidator("param", FormatParam), async (c) => {
    const { format } = c.req.valid("param");
    await getDb(c.env.DB).delete(schema.subscriptionTemplate).where(eq(schema.subscriptionTemplate.format, format));
    return c.json({ ok: true as const });
  });
