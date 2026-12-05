import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { UsageChart } from "@/components/usage-chart";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { type TrendRange, type TrendScope, trendQuery } from "@/lib/usage";
import { m } from "@/paraglide/messages.js";

/** 流量趋势卡片：用户看计费流量（已用流量），节点与实例看实际流量 */
export function UsageTrendCard({
  title,
  scope,
  metric,
}: {
  title: string;
  scope: TrendScope;
  metric: "billed" | "raw";
}) {
  const [range, setRange] = useState<TrendRange>("30d");
  const { data } = useQuery(trendQuery(scope, range));
  const ranges: [TrendRange, string][] = [
    ["24h", m.usage_range_24h()],
    ["30d", m.usage_range_30d()],
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardAction>
          <ButtonGroup>
            {ranges.map(([value, label]) => (
              <Button
                key={value}
                size="sm"
                variant={range === value ? "secondary" : "outline"}
                aria-pressed={range === value}
                onClick={() => setRange(value)}
              >
                {label}
              </Button>
            ))}
          </ButtonGroup>
        </CardAction>
      </CardHeader>
      <CardContent>
        {data ? (
          <UsageChart
            points={data.points.map((p) => ({ at: p.at, bytes: metric === "billed" ? p.billedBytes : p.rawBytes }))}
            timeZone={data.timezone}
            granularity={range === "24h" ? "hour" : "day"}
            label={metric === "billed" ? m.usage_billed() : m.usage_raw()}
          />
        ) : (
          <Skeleton className="h-48 w-full" />
        )}
      </CardContent>
    </Card>
  );
}
