import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";

export function StatCard({
  title,
  value,
  detail,
  to,
  valueClassName,
}: {
  title: string;
  value: string;
  detail?: string | undefined;
  to?: "/admin/nodes" | "/admin/users" | "/admin/node-groups" | "/admin/outbounds";
  valueClassName?: string;
}) {
  const card = (
    <Card size="sm" className={cn("h-full", to && "transition-colors hover:bg-muted/40")}>
      <CardHeader>
        <CardDescription className="flex items-center justify-between gap-2">
          <span className="truncate">{title}</span>
          {to && <ArrowUpRightIcon className="size-3.5 shrink-0 text-muted-foreground/70" />}
        </CardDescription>
        <CardTitle className={cn("text-lg font-semibold tracking-tight tabular-nums", valueClassName)}>
          {value}
        </CardTitle>
      </CardHeader>
      {detail && <CardContent className="text-xs text-muted-foreground tabular-nums">{detail}</CardContent>}
    </Card>
  );

  if (to) {
    return (
      <Link to={to} className="block rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2">
        {card}
      </Link>
    );
  }
  return card;
}
