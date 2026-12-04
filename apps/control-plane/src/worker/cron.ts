import { enrolledNodeIds, pushDesiredState } from "./desired-state.ts";

/** Cron 入口 */
export async function handleScheduled(controller: ScheduledController, env: Env): Promise<void> {
  switch (controller.cron) {
    case "*/5 * * * *":
      // 到期检查：重新推导所有节点的期望状态，DO 只在内容变化时推送（ADR-0003）。
      // 1 分钟内生效由 Agent 本地按 expiresAt 移除保证（ADR-0004），这里负责让控制面收敛。
      await pushDesiredState(env, await enrolledNodeIds(env.DB));
      return;
    case "0 3 * * *":
      return;
    default:
      console.warn("unknown cron", controller.cron);
  }
}
