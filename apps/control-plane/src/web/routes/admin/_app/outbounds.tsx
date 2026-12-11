import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import {
  FunnelXIcon,
  KeyRoundIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  SplitIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import { ConfirmAction } from "@/components/confirm-action";
import { DataTable, SortableHeader } from "@/components/data-table";
import { OutboundDialog } from "@/components/outbound-dialog";
import { PageTitle } from "@/components/page-header";
import { QueryError } from "@/components/query-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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
import { OUTBOUND_TYPES, type OutboundType } from "../../../../shared/outbounds.ts";

export const Route = createFileRoute("/admin/_app/outbounds")({
  head: () => ({ meta: [{ title: pageTitle(m.nav_outbounds()) }] }),
  component: OutboundsPage,
});

type TypeFilter = "all" | OutboundType;

function OutboundsPage() {
  const queryClient = useQueryClient();
  const { data, isPending, isError, refetch } = useQuery(outboundsQuery);
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const editing = useDialog<OutboundItem>();
  const rotating = useDialog<OutboundItem>();
  const deleting = useDialog<OutboundItem>();

  const filtered = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    return data.filter((o) => {
      if (typeFilter !== "all" && o.type !== typeFilter) return false;
      if (!q) return true;
      return o.name.toLowerCase().includes(q) || outboundSummary(o).toLowerCase().includes(q);
    });
  }, [data, search, typeFilter]);

  const hasFilters = search.trim() !== "" || typeFilter !== "all";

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
    onError: (error) => {
      if (error instanceof ApiError) {
        if (error.code === "target_node_offline") {
          toast.add({ type: "error", title: m.outbound_rotate_target_offline() });
          return;
        }
        if (error.code === "ack_timeout" || error.code === "apply_failed") {
          toast.add({ type: "error", title: m.outbound_rotate_failed() });
          return;
        }
      }
      toast.add({ type: "error", title: m.error_generic() });
    },
  });

  const typeOptions: { value: TypeFilter; label: string }[] = [
    { value: "all", label: m.filter_all() },
    ...OUTBOUND_TYPES.map((t) => ({ value: t, label: outboundTypeLabel(t) })),
  ];

  const renderStatus = (outbound: OutboundItem) => {
    const cs = outbound.chainStatus;
    if (!cs) return <span className="text-muted-foreground">—</span>;
    if (cs.status === "ready") return <Badge variant="success">{m.outbound_chain_ready()}</Badge>;
    return (
      <Tooltip>
        <TooltipTrigger render={<Badge variant="destructive">{m.outbound_chain_unreachable()}</Badge>} />
        <TooltipContent>{chainReasonLabel(cs.reason)}</TooltipContent>
      </Tooltip>
    );
  };

  const renderRowMenu = (outbound: OutboundItem) => (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="icon-sm" aria-label={m.actions()}>
            <MoreHorizontalIcon />
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => editing.show(outbound)}>
          <PencilIcon />
          {m.outbound_edit()}
        </DropdownMenuItem>
        {outbound.type === "managed_chain" && (
          <DropdownMenuItem onClick={() => rotating.show(outbound)}>
            <KeyRoundIcon />
            {m.outbound_rotate_credential()}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => deleting.show(outbound)}>
          <Trash2Icon />
          {m.delete()}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const columns: ColumnDef<OutboundItem>[] = [
    {
      accessorKey: "name",
      header: ({ column }) => <SortableHeader column={column} label={m.name()} />,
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
      cell: ({ row }) => (
        <span className="block max-w-64 truncate font-mono text-xs text-muted-foreground">
          {outboundSummary(row.original)}
        </span>
      ),
    },
    {
      id: "status",
      header: m.outbound_status(),
      cell: ({ row }) => renderStatus(row.original),
    },
    {
      accessorKey: "referenceCount",
      header: ({ column }) => <SortableHeader column={column} label={m.outbound_references()} />,
      cell: ({ row }) => <span className="tabular-nums">{row.original.referenceCount}</span>,
    },
    {
      id: "actions",
      cell: ({ row }) => <div className="flex justify-end">{renderRowMenu(row.original)}</div>,
    },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageTitle>{m.nav_outbounds()}</PageTitle>

      {data && data.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <InputGroup className="w-full sm:w-64">
            <InputGroupAddon align="inline-start">
              <SearchIcon />
            </InputGroupAddon>
            <InputGroupInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={m.search_placeholder()}
              aria-label={m.search_placeholder()}
            />
            {search && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton size="icon-xs" aria-label={m.clear()} onClick={() => setSearch("")}>
                  <XIcon />
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </InputGroup>
          <Select
            items={typeOptions}
            value={typeFilter}
            onValueChange={(next) => next && setTypeFilter(next as TypeFilter)}
          >
            <SelectTrigger className="w-40" aria-label={m.filter_type()}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {typeOptions.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {hasFilters && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={m.filter_reset()}
                    onClick={() => {
                      setSearch("");
                      setTypeFilter("all");
                    }}
                  >
                    <FunnelXIcon />
                  </Button>
                }
              />
              <TooltipContent>{m.filter_reset()}</TooltipContent>
            </Tooltip>
          )}
          <Button className="ml-auto" onClick={() => setCreating(true)}>
            <PlusIcon />
            {m.outbound_add()}
          </Button>
        </div>
      )}

      {isError ? (
        <QueryError onRetry={() => void refetch()} className="rounded-lg border" />
      ) : isPending || !data ? (
        <Skeleton className="h-44 w-full rounded-lg" />
      ) : data.length === 0 ? (
        <Empty className="rounded-lg border py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <SplitIcon />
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
        <DataTable
          columns={columns}
          data={filtered}
          emptyTitle={m.filter_no_results()}
          emptyAction={
            hasFilters ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setSearch("");
                  setTypeFilter("all");
                }}
              >
                {m.filter_reset()}
              </Button>
            ) : undefined
          }
          renderMobileCard={(outbound) => (
            <Card size="sm">
              <CardContent className="flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-medium">{outbound.name}</span>
                    <Badge variant="secondary">{outboundTypeLabel(outbound.type)}</Badge>
                  </div>
                  {renderRowMenu(outbound)}
                </div>
                <div className="truncate font-mono text-xs text-muted-foreground">{outboundSummary(outbound)}</div>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div>{renderStatus(outbound)}</div>
                  <span className="text-muted-foreground tabular-nums">
                    {m.outbound_references()}: {outbound.referenceCount}
                  </span>
                </div>
              </CardContent>
            </Card>
          )}
        />
      )}

      <OutboundDialog open={creating} onOpenChange={setCreating} />
      <OutboundDialog outbound={editing.target ?? undefined} open={editing.open} onOpenChange={editing.onOpenChange} />
      {rotating.target && (
        <ConfirmAction
          open={rotating.open}
          onOpenChange={rotating.onOpenChange}
          title={m.outbound_rotate_title()}
          description={m.outbound_rotate_description({ name: rotating.target.name })}
          confirmLabel={m.outbound_rotate_credential()}
          onConfirm={() => rotate.mutateAsync(rotating.target!.id)}
        />
      )}
      {deleting.target && (
        <ConfirmAction
          open={deleting.open}
          onOpenChange={deleting.onOpenChange}
          title={m.outbound_delete_title()}
          description={m.outbound_delete_description({ name: deleting.target.name })}
          confirmLabel={m.delete()}
          onConfirm={() => remove.mutateAsync(deleting.target!.id)}
        />
      )}
    </div>
  );
}
