import {
  type Column,
  type ColumnDef,
  type OnChangeFn,
  type RowSelectionState,
  type SortingState,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
} from "@tanstack/react-table";
import { ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { m } from "@/paraglide/messages.js";

export type MobileCardMeta = {
  selectable: boolean;
  selected: boolean;
  onToggleSelect: (checked: boolean) => void;
};

export function DataTable<TData, TValue>({
  columns,
  data,
  rowSelection,
  onRowSelectionChange,
  getRowId,
  initialSorting,
  emptyTitle,
  emptyIcon,
  emptyAction,
  renderMobileCard,
}: {
  columns: ColumnDef<TData, TValue>[];
  data: TData[];
  rowSelection?: RowSelectionState;
  onRowSelectionChange?: OnChangeFn<RowSelectionState>;
  getRowId?: (row: TData) => string;
  initialSorting?: SortingState;
  emptyTitle?: string;
  emptyIcon?: ReactNode;
  emptyAction?: ReactNode;
  /** 移动端（< md）渲染的紧凑卡片；未提供时始终展示表格 */
  renderMobileCard?: (row: TData, meta: MobileCardMeta) => ReactNode;
}) {
  const selectable = rowSelection !== undefined && onRowSelectionChange !== undefined;
  const [sorting, setSorting] = useState<SortingState>(initialSorting ?? []);

  const table = useReactTable({
    data,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    onSortingChange: setSorting,
    ...(getRowId ? { getRowId } : {}),
    ...(selectable
      ? {
          enableRowSelection: true,
          onRowSelectionChange,
        }
      : {}),
    state: {
      sorting,
      ...(selectable ? { rowSelection } : {}),
    },
  });

  const rows = table.getRowModel().rows;

  if (rows.length === 0) {
    return (
      <Empty className="rounded-lg border py-10">
        <EmptyHeader>
          {emptyIcon && <EmptyMedia variant="icon">{emptyIcon}</EmptyMedia>}
          <EmptyTitle className="text-sm font-medium text-muted-foreground">{emptyTitle ?? m.no_data()}</EmptyTitle>
        </EmptyHeader>
        {emptyAction && <EmptyContent>{emptyAction}</EmptyContent>}
      </Empty>
    );
  }

  return (
    <>
      {renderMobileCard && (
        <div className="flex flex-col gap-2.5 md:hidden">
          {rows.map((row) => (
            <div key={row.id}>
              {renderMobileCard(row.original, {
                selectable,
                selected: selectable && row.getIsSelected(),
                onToggleSelect: (checked) => row.toggleSelected(checked),
              })}
            </div>
          ))}
        </div>
      )}
      <div className={cn("overflow-hidden rounded-lg border", renderMobileCard && "hidden md:block")}>
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((group) => (
              <TableRow key={group.id}>
                {group.headers.map((header) => {
                  const colClass = (header.column.columnDef.meta as { className?: string } | undefined)?.className;
                  return (
                    <TableHead key={header.id} className={colClass}>
                      {header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
                    </TableHead>
                  );
                })}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.id} data-state={selectable && row.getIsSelected() ? "selected" : undefined}>
                {row.getVisibleCells().map((cell) => {
                  const colClass = (cell.column.columnDef.meta as { className?: string } | undefined)?.className;
                  return (
                    <TableCell key={cell.id} className={colClass}>
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </>
  );
}

/** 可排序表头按钮 */
export function SortableHeader<TData, TValue>({ column, label }: { column: Column<TData, TValue>; label: string }) {
  const sorted = column.getIsSorted();
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="-ml-2 h-8 px-2 font-medium text-foreground"
      onClick={() => column.toggleSorting(sorted === "asc")}
    >
      {label}
      {sorted === "asc" ? (
        <ArrowUpIcon className="size-3.5" />
      ) : sorted === "desc" ? (
        <ArrowDownIcon className="size-3.5" />
      ) : (
        <ArrowUpDownIcon className="size-3.5 opacity-45" />
      )}
    </Button>
  );
}
