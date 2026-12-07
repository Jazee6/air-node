import { type ComponentProps, Suspense, lazy } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import type { UsageChart as UsageChartComponent } from "./usage-chart.tsx";

const UsageChartImpl = lazy(() => import("./usage-chart.tsx").then((mod) => ({ default: mod.UsageChart })));

/** 按需加载图表（recharts 体积较大），避免未展示图表的页面与门户首次加载受影响 */
export function LazyUsageChart(props: ComponentProps<typeof UsageChartComponent>) {
  return (
    <Suspense fallback={<Skeleton className={props.className ?? "h-48 w-full"} />}>
      <UsageChartImpl {...props} />
    </Suspense>
  );
}
