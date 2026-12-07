import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import { KeyRoundIcon, PencilIcon, PlusIcon, Trash2Icon, WaypointsIcon } from "lucide-react";
import { useState } from "react";
import { ConfirmAction } from "@/components/confirm-action";
import { DataTable } from "@/components/data-table";
import { OutboundDialog } from "@/components/outbound-dialog";
import { PageTitle } from "@/components/page-header";
import { QueryError } from "@/components/query-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useDialog } from "@/hooks/use-dialog";
import { ApiError, api, unwrap } from "@/lib/api";
import {
  type OutboundItem,
  chainReasonLabel,
  formatOutboundInUseError,
  outboundSummary,
  outboundTypeLabel,
  outboundsQuery,
} from "@/lib/outbounds";
import { pageTitle } from "@/lib/title";
import { m } from "@/paraglide/messages.js";

export const Route = createFileRoute("/admin/_app/outbounds")({
  head: () => ({ meta: [{ title: pageTitle(m.nav_outbounds()) }] }),
  component: OutboundsPage,
});

function OutboundsPage() {
  const queryClient = useQueryClient();
  const { data, isPending, isError, refetch } = useQuery(outboundsQuery);
  const [creating, setCreating] = useState(false);
  const editing = useDialog<OutboundItem>();

  const remove = useMutation({
    mutationFn: (id: string) => unwrap(api.admin.outbounds[":id"].$delete({ param: { id } })),
    onSuccess: () => {
      toast.add({ type: "success", title: m.outbound_deleted() });
      return queryClient.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === "outbound_in_use") {
        toast.add({ type: "error", title: formatOutboundInUseError(error) });
        return;
      }
      toast.add({ type: "error", title: m.error_generic() });
    },
  });

  const rotate = useMutation({
    mutationFn: (id: string) => unwrap(api.admin.outbounds[":id"]["rotate-credential"].$post({ param: { id } })),
    onSuccess: () => {
      toast.add({ type: "success", title: m.outbound_rotated() });
      return queryClient.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

  const columns: ColumnDef<OutboundItem>[] = [
    {
      accessorKey: "name",
      header: m.name(),
      cell: ({ row }) => <span className="font-medium">{row.original.name}</span>,
    },
    {
      accessorKey: "type",
      header: m.outbound_type(),
      cell: ({ row }) => <Badge variant="secondary">{outboundTypeLabel(row.original.type)}</Badge>,
    },
    {
      id: "target",
      header: m.outbound_target(),
      cell: ({ row }) => <span className="font-mono text-xs">{outboundSummary(row.original)}</span>,
    },
    {
      id: "status",
      header: m.outbound_status(),
      cell: ({ row }) => {
        const cs = row.original.chainStatus;
        if (!cs) return <span className="text-muted-foreground">—</span>;
        if (cs.status === "ready") return <Badge variant="outline">{m.outbound_chain_ready()}</Badge>;
        return (
          <Tooltip>
            <TooltipTrigger render={<Badge variant="destructive">{m.outbound_chain_unreachable()}</Badge>} />
            <TooltipContent>{chainReasonLabel(cs.reason)}</TooltipContent>
          </Tooltip>
        );
      },
    },
    {
      accessorKey: "referenceCount",
      header: m.outbound_references(),
    },
    {
      id: "actions",
      cell: ({ row }) => (
        <div className="flex justify-end gap-1">
          {row.original.type === "managed_chain" && (
            <ConfirmAction
              trigger={
                <Button variant="ghost" size="icon-sm" aria-label={m.outbound_rotate_credential()}>
                  <KeyRoundIcon />
                </Button>
              }
              title={m.outbound_rotate_title()}
              description={m.outbound_rotate_description({ name: row.original.name })}
              confirmLabel={m.outbound_rotate_credential()}
              onConfirm={() => rotate.mutateAsync(row.original.id)}
            />
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={m.outbound_edit()}
            onClick={() => editing.show(row.original)}
          >
            <PencilIcon />
          </Button>
          <ConfirmAction
            trigger={
              <Button variant="ghost" size="icon-sm" aria-label={m.delete()}>
                <Trash2Icon />
              </Button>
            }
            title={m.outbound_delete_title()}
            description={m.outbound_delete_description({ name: row.original.name })}
            confirmLabel={m.delete()}
            onConfirm={() => remove.mutateAsync(row.original.id)}
          />
        </div>
      ),
    },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageTitle>{m.nav_outbounds()}</PageTitle>
      {data && data.length > 0 && (
        <div className="flex justify-end">
          <Button onClick={() => setCreating(true)}>
            <PlusIcon />
            {m.outbound_add()}
          </Button>
        </div>
      )}
      {isError ? (
        <QueryError onRetry={() => void refetch()} className="border" />
      ) : isPending || !data ? (
        <Skeleton className="h-40 w-full" />
      ) : data.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <WaypointsIcon />
            </EmptyMedia>
            <EmptyTitle>{m.outbound_empty()}</EmptyTitle>
          </EmptyHeader>
          <EmptyContent>
            <Button onClick={() => setCreating(true)}>
              <PlusIcon />
              {m.outbound_add()}
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <DataTable columns={columns} data={data} />
      )}
      <OutboundDialog open={creating} onOpenChange={setCreating} />
      <OutboundDialog outbound={editing.target ?? undefined} open={editing.open} onOpenChange={editing.onOpenChange} />
    </div>
  );
}
