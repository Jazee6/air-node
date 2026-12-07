import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import encodeQR from "qr";
import { UserIcon, WaypointsIcon } from "lucide-react";
import { useMemo } from "react";
import { CopyField } from "@/components/copy-field";
import { LanguageSwitcher } from "@/components/language-switcher";
import { LazyUsageChart } from "@/components/lazy-usage-chart";
import { QueryError } from "@/components/query-error";
import { ThemeSwitcher } from "@/components/theme-switcher";
import { UserStatusBadge } from "@/components/user-status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldLabel } from "@/components/ui/field";
import { Progress, ProgressLabel, ProgressValue } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError, api, unwrap } from "@/lib/api";
import { formatBytes, formatDateTime } from "@/lib/format";
import { importLinks, subscriptionUrl } from "@/lib/users";
import { pageTitle } from "@/lib/title";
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
    <div className="mx-auto flex min-h-svh w-full max-w-xl flex-col gap-4 p-4 md:py-10">
      <div className="flex items-center justify-between gap-2">
        <h1 className="flex items-center gap-2 font-heading text-xl font-semibold">
          <WaypointsIcon className="size-5" />
          {m.portal_title()}
        </h1>
        <div className="flex items-center gap-1">
          <LanguageSwitcher />
          <ThemeSwitcher />
        </div>
      </div>
      {isPending || !data ? (
        <>
          <Skeleton className="h-40 w-full" />
          <Skeleton className="h-72 w-full" />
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
              {data.quotaBytes === null ? (
                <Row label={m.user_usage()} value={`${formatBytes(data.usageBytes)} / ${m.user_quota_unlimited()}`} />
              ) : (
                <Progress value={Math.min(100, (data.usageBytes / Math.max(1, data.quotaBytes)) * 100)}>
                  <ProgressLabel>{m.user_usage()}</ProgressLabel>
                  <ProgressValue>
                    {() => `${formatBytes(data.usageBytes)} / ${formatBytes(data.quotaBytes!)}`}
                  </ProgressValue>
                </Progress>
              )}
              <dl className="flex flex-col text-sm">
                <Row label={m.user_expires_at()} value={data.expiresAt ? formatDateTime(data.expiresAt) : m.never()} />
                <Row
                  label={m.portal_next_reset()}
                  value={data.period.end ? formatDateTime(data.period.end) : m.never()}
                />
              </dl>
              {data.trend.length > 1 && (
                <LazyUsageChart
                  points={data.trend}
                  granularity="day"
                  timeZone={data.timezone}
                  label={m.user_usage()}
                  className="h-36"
                />
              )}
              {data.status !== "active" && (
                <Alert variant="destructive">
                  <AlertDescription>{m.portal_unavailable()}</AlertDescription>
                </Alert>
              )}
            </CardContent>
          </Card>
          <SubscriptionCard token={token} />
        </>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4 border-b py-1.5 text-sm last:border-b-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right">{value}</dd>
    </div>
  );
}

function SubscriptionCard({ token }: { token: string }) {
  const url = subscriptionUrl(token);
  const links = importLinks(token);
  const qr = useMemo(() => `data:image/svg+xml;utf8,${encodeURIComponent(encodeQR(url, "svg", { border: 1 }))}`, [url]);
  const clients = [
    { label: "Clash Verge / FlClash / Clash Meta", href: links.mihomo },
    { label: "sing-box", href: links.singBox },
    { label: "v2rayNG", href: links.v2rayNG },
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{m.portal_subscription()}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <Field>
          <FieldLabel>{m.portal_subscription_url()}</FieldLabel>
          <CopyField value={url} label={m.portal_subscription_url()} />
        </Field>
        <img src={qr} alt={m.portal_qr()} className="mx-auto size-48 rounded-md bg-white p-1" />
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
        <Field>
          <FieldLabel>{m.portal_generic_url()}</FieldLabel>
          <CopyField value={links.links} label={m.portal_generic_url()} />
        </Field>
      </CardContent>
    </Card>
  );
}
