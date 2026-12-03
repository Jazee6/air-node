import { app } from "./app.ts";
import { handleScheduled } from "./cron.ts";

export { CertificateWorkflow } from "./certificate-workflow.ts";
export { NodeConnection } from "./node-connection.ts";

export default {
  fetch: app.fetch,
  scheduled: (controller, env, ctx) => {
    ctx.waitUntil(handleScheduled(controller, env));
  },
} satisfies ExportedHandler<Env>;
