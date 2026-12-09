import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpCircleIcon, CircleAlertIcon } from "lucide-react";
import { useState } from "react";
import { ConfirmAction } from "@/components/confirm-action";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { ApiError, api, unwrap } from "@/lib/api";
import type { NodeDetail } from "@/lib/nodes";
import { m } from "@/paraglide/messages.js";
import { agentUpgradable } from "../../shared/settings.ts";

export const agentReleaseQuery = queryOptions({
  queryKey: ["admin", "agent-release"],
  queryFn: () => unwrap(api.admin["agent-release"].$get()),
  staleTime: 10 * 60_000,
});

const UPGRADE_ERRORS: Record<string, () => string> = {
  node_offline: m.node_agent_upgrade_error_node_offline,
  helper_unavailable: m.node_agent_upgrade_error_helper_unavailable,
  release_unavailable: m.node_agent_upgrade_error_release_unavailable,
  up_to_date: m.node_agent_upgrade_error_up_to_date,
};

/** Agent 自升级：有新版本时提示并提供升级按钮；展示 helper 上报的最近一次升级结果（ADR-0006） */
export function AgentUpgradeNotice({ node }: { node: NodeDetail }) {
  const queryClient = useQueryClient();
  const { data: release } = useQuery(agentReleaseQuery);
  // 本次会话中发起的升级请求：在 helper 上报结果或版本变化之前显示为进行中
  const [requested, setRequested] = useState<{ id: string; version: string } | null>(null);
  const upgrade = useMutation({
    mutationFn: () => unwrap(api.admin.nodes[":id"]["agent-upgrade"].$post({ param: { id: node.id } })),
    onSuccess: async (res) => {
      setRequested(res);
      toast.add({ type: "success", title: m.node_agent_upgrade_requested() });
      await queryClient.invalidateQueries({ queryKey: ["admin", "nodes", node.id] });
    },
    onError: (e) =>
      toast.add({
        type: "error",
        title: (e instanceof ApiError && UPGRADE_ERRORS[e.code]?.()) || m.error_generic(),
      }),
  });

  const result = node.live.status?.helper?.upgrade;
  const pending =
    requested !== null && requested.version !== node.agentVersion && (!result || result.id !== requested.id);
  const failed = result && result.state !== "succeeded" && result.version !== node.agentVersion ? result : null;
  const latest = release?.version;

  if (pending) {
    return (
      <Alert>
        <Spinner />
        <AlertTitle>{m.node_agent_upgrading({ version: requested.version })}</AlertTitle>
      </Alert>
    );
  }
  return (
    <>
      {failed && (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertTitle>
            {failed.state === "unsupported"
              ? m.node_agent_upgrade_unsupported_title()
              : m.node_agent_upgrade_failed_title({ version: failed.version })}
          </AlertTitle>
          {failed.message && (
            <AlertDescription>
              <p className="font-mono text-xs break-all">{failed.message}</p>
            </AlertDescription>
          )}
        </Alert>
      )}
      {node.live.online && agentUpgradable(node.agentVersion, latest) && (
        <Alert>
          <ArrowUpCircleIcon />
          <AlertTitle>{m.node_agent_upgrade_available({ version: latest })}</AlertTitle>
          <AlertDescription>{m.node_agent_upgrade_description()}</AlertDescription>
          <AlertAction>
            <ConfirmAction
              trigger={<Button size="sm">{m.node_agent_upgrade()}</Button>}
              title={m.node_agent_upgrade_title({ version: latest })}
              description={m.node_agent_upgrade_description()}
              confirmLabel={m.node_agent_upgrade()}
              onConfirm={() => upgrade.mutateAsync()}
            />
          </AlertAction>
        </Alert>
      )}
    </>
  );
}
