/** Cron 入口。M0 只占位：每 5 分钟与每天的任务分别在 M3/M4/M5 中实现。 */
export async function handleScheduled(controller: ScheduledController, _env: Env): Promise<void> {
  switch (controller.cron) {
    case "*/5 * * * *":
    case "0 3 * * *":
      return;
    default:
      console.warn("unknown cron", controller.cron);
  }
}
