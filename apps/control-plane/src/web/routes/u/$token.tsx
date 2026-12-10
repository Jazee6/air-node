import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { ChevronDownIcon, ChevronUpIcon, QrCodeIcon, ServerIcon, UserIcon, WaypointsIcon } from "lucide-react";
import encodeQR from "qr";
import { useMemo, useState } from "react";
import { CopyField } from "@/components/copy-field";
import { LanguageSwitcher } from "@/components/language-switcher";
import { LazyUsageChart } from "@/components/lazy-usage-chart";
import { NodeStatusBadge } from "@/components/node-status-badge";
import { QueryError } from "@/components/query-error";
import { ResponsiveDialog } from "@/components/responsive-dialog";
import { ThemeSwitcher } from "@/components/theme-switcher";
import { UserStatusBadge } from "@/components/user-status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldLabel } from "@/components/ui/field";
import { Progress, ProgressLabel, ProgressValue } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError, api, unwrap } from "@/lib/api";
import { formatBytes, formatDateTime } from "@/lib/format";
import { pageTitle } from "@/lib/title";
import { importLinks, subscriptionUrl } from "@/lib/users";
import { m } from "@/paraglide/messages.js";

/** 用户门户：凭订阅令牌访问，只读 */
export const Route = createFileRoute("/u/$token")({
  head: () => ({ meta: [{ title: pageTitle(m.portal_title()) }] }),
  component: PortalPage,
});

function PortalPage() {
  const { token } = Route.useParams();
  const { data, isPending, isError, error, refetch } = useQuery({
    queryKey: ["portal", token],
    queryFn: () => unwrap(api.portal[":token"].$get({ param: { token } })),
    retry: false,
  });

  if (isError) {
    if (error instanceof ApiError && error.status === 404) {
      return (
        <Empty className="min-h-svh">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <UserIcon />
            </EmptyMedia>
            <EmptyTitle>{m.portal_not_found()}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      );
    }
    return <QueryError onRetry={() => void refetch()} className="min-h-svh" />;
  }

  return (
    <div className="mx-auto flex min-h-svh w-full max-w-xl flex-col gap-5 p-4 md:py-10">
      <header className="flex items-center justify-between gap-2">
        <h1 className="flex items-center gap-2 font-heading text-lg font-semibold tracking-tight">
          <WaypointsIcon className="size-5" />
          {m.portal_title()}
        </h1>
        <div className="flex items-center gap-1">
          <LanguageSwitcher />
          <ThemeSwitcher />
        </div>
      </header>
      {isPending || !data ? (
        <>
          <Skeleton className="h-44 w-full rounded-xl" />
          <Skeleton className="h-56 w-full rounded-xl" />
          <Skeleton className="h-36 w-full rounded-xl" />
        </>
      ) : (
        <>
          <Card>
            <CardHeader>
              <CardTitle>{data.name}</CardTitle>
              <CardAction>
                <UserStatusBadge status={data.status} />
              </CardAction>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              {data.quotaBytes !== null && (
                <Progress
                  value={data.quotaBytes === 0 ? 100 : Math.min(100, (data.usageBytes / data.quotaBytes) * 100)}
                >
                  <ProgressLabel>{m.user_usage()}</ProgressLabel>
                  <ProgressValue className="tabular-nums">
                    {() => `${formatBytes(data.usageBytes)} / ${formatBytes(data.quotaBytes!)}`}
                  </ProgressValue>
                </Progress>
              )}
              <dl className="flex flex-col text-sm">
                {data.quotaBytes === null && (
                  <Row label={m.user_usage()} value={`${formatBytes(data.usageBytes)} / ${m.user_quota_unlimited()}`} />
                )}
                <Row label={m.user_expires_at()} value={data.expiresAt ? formatDateTime(data.expiresAt) : m.never()} />
                <Row
                  label={m.portal_next_reset()}
                  value={data.period.end ? formatDateTime(data.period.end) : m.never()}
                />
              </dl>
              {data.status !== "active" && (
                <Alert variant="destructive">
                  <AlertDescription>{m.portal_unavailable()}</AlertDescription>
                </Alert>
              )}
              {data.trend.length > 1 && (
                <div className="flex flex-col gap-2 border-t pt-4">
                  <span className="text-xs font-medium text-muted-foreground">{m.portal_usage_trend()}</span>
                  <LazyUsageChart
                    points={data.trend}
                    granularity="day"
                    timeZone={data.timezone}
                    label={m.user_usage()}
                    className="h-36"
                  />
                </div>
              )}
            </CardContent>
          </Card>

          <SubscriptionCard token={token} />

          <PortalNodesCard nodes={data.nodes} />
        </>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4 border-b border-border/60 py-2 text-sm last:border-b-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right tabular-nums">{value}</dd>
    </div>
  );
}

function SubscriptionCard({ token }: { token: string }) {
  const [qrOpen, setQrOpen] = useState(false);
  const [showOther, setShowOther] = useState(false);
  const url = subscriptionUrl(token);
  const links = importLinks(token);
  const qr = useMemo(() => `data:image/svg+xml;utf8,${encodeURIComponent(encodeQR(url, "svg", { border: 1 }))}`, [url]);
  const clients = [
    { label: "Clash Verge / FlClash / Clash Meta", href: links.mihomo },
    { label: "sing-box", href: links.singBox },
    { label: "v2rayNG", href: links.v2rayNG },
  ];
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>{m.portal_subscription()}</CardTitle>
          <CardAction>
            <Button variant="outline" size="sm" onClick={() => setQrOpen(true)}>
              <QrCodeIcon />
              {m.portal_qr_show()}
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Field>
            <FieldLabel>{m.portal_subscription_url()}</FieldLabel>
            <CopyField value={url} label={m.portal_subscription_url()} />
          </Field>
          <Field>
            <FieldLabel>{m.portal_import()}</FieldLabel>
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              {clients.map((c) => (
                <Button key={c.label} variant="outline" nativeButton={false} render={<a href={c.href} />}>
                  {c.label}
                </Button>
              ))}
            </div>
          </Field>
          <div className="flex flex-col gap-3 border-t pt-3">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-fit px-0 text-muted-foreground hover:bg-transparent hover:text-foreground"
              onClick={() => setShowOther((v) => !v)}
            >
              {showOther ? <ChevronUpIcon /> : <ChevronDownIcon />}
              {m.portal_other_clients()}
            </Button>
            {showOther && (
              <Field>
                <FieldLabel className="sr-only">{m.portal_generic_url()}</FieldLabel>
                <CopyField value={links.links} label={m.portal_generic_url()} />
              </Field>
            )}
          </div>
        </CardContent>
      </Card>
      <ResponsiveDialog open={qrOpen} onOpenChange={setQrOpen} title={m.portal_qr()}>
        <div className="flex flex-col items-center gap-3 py-2">
          <img src={qr} alt={m.portal_qr()} className="size-56 rounded-lg border bg-white p-2 shadow-xs" />
          <CopyField value={url} label={m.portal_subscription_url()} />
        </div>
      </ResponsiveDialog>
    </>
  );
}

function PortalNodesCard({
  nodes,
}: {
  nodes: Array<{ name: string; status: "online" | "offline" | "over_cap"; trafficMultiplier: number }>;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          {m.portal_nodes()}
          {nodes.length > 0 && (
            <Badge variant="secondary" className="tabular-nums">
              {nodes.length}
            </Badge>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {nodes.length === 0 ? (
          <Empty className="py-6">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ServerIcon />
              </EmptyMedia>
              <EmptyTitle className="text-sm font-normal text-muted-foreground">{m.portal_nodes_empty()}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          <ul className="flex flex-col text-sm">
            {nodes.map((node, index) => (
              <li
                key={`${node.name}-${index}`}
                className="flex items-center justify-between gap-3 border-b border-border/60 py-2.5 first:pt-0 last:border-b-0 last:pb-0"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium">{node.name}</span>
                  {node.trafficMultiplier !== 1 && (
                    <Badge variant="outline" className="tabular-nums">
                      ×{node.trafficMultiplier}
                    </Badge>
                  )}
                </div>
                <NodeStatusBadge state={node.status} />
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
