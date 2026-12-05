import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { type ChartConfig, ChartContainer, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";
import { formatBytes } from "@/lib/format";
import { getLocale } from "@/paraglide/runtime.js";
import { cn } from "@/lib/utils";

export type UsageChartPoint = { at: number; bytes: number };
export type UsageGranularity = "hour" | "day";

function formatTick(at: number, granularity: UsageGranularity, timeZone: string) {
  return new Intl.DateTimeFormat(
    getLocale(),
    granularity === "hour" ? { hour: "2-digit", minute: "2-digit" } : { month: "numeric", day: "numeric", timeZone },
  ).format(at);
}

function formatLabel(at: number, granularity: UsageGranularity, timeZone: string) {
  return new Intl.DateTimeFormat(
    getLocale(),
    granularity === "hour"
      ? { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }
      : { year: "numeric", month: "numeric", day: "numeric", timeZone },
  ).format(at);
}

/**
 * 流量柱状图：单一序列（标题说明含义，不需要图例），悬停显示时刻与流量。
 * 按日的点是实例时区的 00:00，日期按 timeZone 显示；按小时的点是绝对时刻，按浏览器时区显示。
 */
export function UsageChart({
  points,
  granularity,
  label,
  timeZone,
  className,
}: {
  points: UsageChartPoint[];
  granularity: UsageGranularity;
  label: string;
  timeZone: string;
  className?: string;
}) {
  const config = { bytes: { label, color: "var(--chart-2)" } } satisfies ChartConfig;
  return (
    <ChartContainer config={config} className={cn("aspect-auto h-48 w-full", className)}>
      <BarChart data={points} margin={{ left: 0, right: 0, top: 12 }}>
        <CartesianGrid vertical={false} />
        <XAxis
          dataKey="at"
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          minTickGap={24}
          tickFormatter={(v: number) => formatTick(v, granularity, timeZone)}
        />
        <YAxis
          tickLine={false}
          axisLine={false}
          width={80}
          tickFormatter={(v: number) => (v === 0 ? "0" : formatBytes(v))}
        />
        <ChartTooltip
          cursor={false}
          content={
            <ChartTooltipContent
              labelFormatter={(_, payload) => formatLabel(Number(payload[0]?.payload?.at), granularity, timeZone)}
              formatter={(value) => (
                <div className="flex w-full justify-between gap-4">
                  <span className="text-muted-foreground">{label}</span>
                  <span className="font-mono font-medium tabular-nums">{formatBytes(Number(value))}</span>
                </div>
              )}
            />
          }
        />
        <Bar dataKey="bytes" fill="var(--color-bytes)" radius={[4, 4, 0, 0]} />
      </BarChart>
    </ChartContainer>
  );
}
