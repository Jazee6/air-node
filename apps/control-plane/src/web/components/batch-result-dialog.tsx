import { ResponsiveDialog, ResponsiveDialogFooter } from "@/components/responsive-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatBatchReason } from "@/lib/batch";
import { m } from "@/paraglide/messages.js";
import type { BatchResult } from "../../shared/batch.ts";

/** 存在部分或全部失败时，展示逐项失败明细 */
export function BatchResultDialog({
  result,
  names,
  onClose,
}: {
  result: BatchResult | null;
  names: ReadonlyMap<string, string>;
  onClose: () => void;
}) {
  return (
    <ResponsiveDialog
      open={result !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={m.batch_result_title()}
    >
      {result && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">{m.batch_result_succeeded({ count: String(result.succeeded.length) })}</Badge>
            <Badge variant="destructive">{m.batch_result_failed({ count: String(result.failed.length) })}</Badge>
          </div>
          {result.failed.length > 0 && (
            <ul className="flex max-h-72 flex-col gap-2 overflow-y-auto rounded-lg border p-3 text-sm">
              {result.failed.map((item) => (
                <li
                  key={item.id}
                  className="flex items-start justify-between gap-3 border-b pb-2 last:border-b-0 last:pb-0"
                >
                  <span className="truncate font-medium">{names.get(item.id) ?? item.id}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{formatBatchReason(item.reason)}</span>
                </li>
              ))}
            </ul>
          )}
          <ResponsiveDialogFooter>
            <Button onClick={onClose}>{m.done()}</Button>
          </ResponsiveDialogFooter>
        </div>
      )}
    </ResponsiveDialog>
  );
}
