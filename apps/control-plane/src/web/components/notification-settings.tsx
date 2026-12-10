import { useForm } from "@tanstack/react-form";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import type { InferResponseType } from "hono/client";
import { BellRingIcon, SendIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useState } from "react";
import * as v from "valibot";
import { ConfirmAction } from "@/components/confirm-action";
import { DataTable } from "@/components/data-table";
import { QueryError } from "@/components/query-error";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { ApiError, api, unwrap } from "@/lib/api";
import { describeUserAgent, formatDateTime } from "@/lib/format";
import { m } from "@/paraglide/messages.js";
import {
  type ChannelFailure,
  NOTIFICATION_EVENT_TYPES,
  type NotificationChannel,
  type NotificationEventType,
} from "../../shared/notifications.ts";

const notificationsQuery = queryOptions({
  queryKey: ["admin", "settings", "notifications"],
  queryFn: () => unwrap(api.admin.settings.notifications.$get()),
});

type NotificationView = InferResponseType<typeof api.admin.settings.notifications.$get, 200>;
type DeviceRow = NotificationView["devices"][number];

const EVENT_LABELS: Record<NotificationEventType, () => string> = {
  "node.offline": m.notify_event_node_offline,
  "node.online": m.notify_event_node_online,
  "node.over_cap": m.notify_event_node_over_cap,
  "node.cap_restored": m.notify_event_node_cap_restored,
  "node.traffic_warning": m.notify_event_node_traffic_warning,
  "certificate.failed": m.notify_event_certificate_failed,
  "user.ip_limit_exceeded": m.notify_event_user_ip_limit_exceeded,
};

/** 本浏览器是否支持推送（iOS 需先添加到主屏幕） */
const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

async function sha256Hex(input: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 本浏览器当前的推送订阅地址哈希（与服务端返回的 endpointHash 比对） */
async function currentEndpointHash(): Promise<string | null> {
  if (!pushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration("/");
  const subscription = await registration?.pushManager.getSubscription();
  return subscription?.endpoint ? sha256Hex(subscription.endpoint) : null;
}

function decodeKey(base64url: string): Uint8Array<ArrayBuffer> {
  const bin = atob(base64url.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export function NotificationSection() {
  const { data, isPending, isError, refetch } = useQuery(notificationsQuery);
  if (isError) return <QueryError onRetry={() => void refetch()} className="rounded-lg border" />;
  if (isPending || !data) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-5 w-32" />
        <Skeleton className="h-48 w-full rounded-xl" />
        <Skeleton className="h-36 w-full rounded-xl" />
      </div>
    );
  }
  return <NotificationForm view={data} />;
}

function NotificationForm({ view }: { view: NotificationView }) {
  const queryClient = useQueryClient();
  const email = v.pipe(
    v.string(),
    v.trim(),
    v.check((s) => s === "" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s), m.notify_email_invalid()),
  );
  const schema = v.pipe(
    v.object({
      events: v.array(v.picklist(NOTIFICATION_EVENT_TYPES)),
      aggregate: v.boolean(),
      email: v.object({ enabled: v.boolean(), to: email, from: email }),
      push: v.object({ enabled: v.boolean() }),
    }),
    v.forward(
      v.check((s) => !s.email.enabled || s.email.to.trim() !== "", m.notify_email_required()),
      ["email", "to"],
    ),
    v.forward(
      v.check((s) => !s.email.enabled || s.email.from.trim() !== "", m.notify_email_required()),
      ["email", "from"],
    ),
  );
  const form = useForm({
    defaultValues: view.settings,
    validators: { onSubmit: schema },
    onSubmit: async ({ value }) => {
      try {
        const json = { ...value, email: { ...value.email, to: value.email.to.trim(), from: value.email.from.trim() } };
        const saved = await unwrap(api.admin.settings.notifications.$put({ json }));
        queryClient.setQueryData(notificationsQuery.queryKey, saved);
        toast.add({ type: "success", title: m.saved() });
      } catch {
        toast.add({ type: "error", title: m.error_generic() });
      }
    },
  });

  return (
    <form
      className="flex min-w-0 flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
      {/* 事件与聚合 */}
      <FieldSet className="min-w-0">
        <FieldLegend>{m.notify_events()}</FieldLegend>
        <FieldGroup>
          <form.Field name="events">
            {(field) => (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {NOTIFICATION_EVENT_TYPES.map((type) => (
                  <Field key={type} orientation="horizontal">
                    <Switch
                      id={`notify-${type}`}
                      checked={field.state.value.includes(type)}
                      onCheckedChange={(checked) =>
                        field.handleChange(
                          checked
                            ? NOTIFICATION_EVENT_TYPES.filter((t) => t === type || field.state.value.includes(t))
                            : field.state.value.filter((t) => t !== type),
                        )
                      }
                    />
                    <FieldLabel htmlFor={`notify-${type}`} className="font-normal">
                      {EVENT_LABELS[type]()}
                    </FieldLabel>
                  </Field>
                ))}
              </div>
            )}
          </form.Field>
          <Separator />
          <form.Field name="aggregate">
            {(field) => (
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldLabel htmlFor="notify-aggregate">{m.notify_aggregate()}</FieldLabel>
                  <FieldDescription>{m.notify_aggregate_description()}</FieldDescription>
                </FieldContent>
                <Switch id="notify-aggregate" checked={field.state.value} onCheckedChange={field.handleChange} />
              </Field>
            )}
          </form.Field>
        </FieldGroup>
      </FieldSet>

      {/* 邮件渠道：开关、配置、最近失败与测试按钮内聚在同一卡片 */}
      <Card>
        <CardHeader>
          <form.Field name="email.enabled">
            {(field) => (
              <Field orientation="horizontal">
                <FieldContent>
                  <CardTitle>
                    <FieldLabel htmlFor="notify-email">{m.notify_channel_email()}</FieldLabel>
                  </CardTitle>
                  <CardDescription>{m.notify_email_description()}</CardDescription>
                </FieldContent>
                <Switch id="notify-email" checked={field.state.value} onCheckedChange={field.handleChange} />
              </Field>
            )}
          </form.Field>
        </CardHeader>
        <form.Subscribe selector={(s) => s.values.email.enabled}>
          {(enabled) =>
            (enabled || view.status.email) && (
              <CardContent className="flex flex-col gap-4 border-t pt-4">
                <FailureAlert failure={view.status.email} />
                {enabled && (
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <form.Field name="email.to">
                      {(field) => {
                        const invalid = !field.state.meta.isValid;
                        return (
                          <Field data-invalid={invalid}>
                            <FieldLabel htmlFor="notify-email-to">{m.notify_email_to()}</FieldLabel>
                            <Input
                              id="notify-email-to"
                              type="email"
                              value={field.state.value}
                              onBlur={field.handleBlur}
                              onChange={(e) => field.handleChange(e.target.value)}
                              aria-invalid={invalid}
                            />
                            <FieldDescription>{m.notify_email_to_description()}</FieldDescription>
                            {invalid && <FieldError errors={field.state.meta.errors} />}
                          </Field>
                        );
                      }}
                    </form.Field>
                    <form.Field name="email.from">
                      {(field) => {
                        const invalid = !field.state.meta.isValid;
                        return (
                          <Field data-invalid={invalid}>
                            <FieldLabel htmlFor="notify-email-from">{m.notify_email_from()}</FieldLabel>
                            <Input
                              id="notify-email-from"
                              type="email"
                              placeholder="airnode@example.com"
                              value={field.state.value}
                              onBlur={field.handleBlur}
                              onChange={(e) => field.handleChange(e.target.value)}
                              aria-invalid={invalid}
                            />
                            <FieldDescription>{m.notify_email_from_description()}</FieldDescription>
                            {invalid && <FieldError errors={field.state.meta.errors} />}
                          </Field>
                        );
                      }}
                    </form.Field>
                  </div>
                )}
                {view.settings.email.enabled && <TestButton channel="email" disabled={!view.settings.email.enabled} />}
              </CardContent>
            )
          }
        </form.Subscribe>
      </Card>

      {/* 浏览器推送渠道：开关、失败提示、推送设备表与操作按钮内聚在同一卡片 */}
      <Card>
        <CardHeader>
          <form.Field name="push.enabled">
            {(field) => (
              <Field orientation="horizontal">
                <FieldContent>
                  <CardTitle>
                    <FieldLabel htmlFor="notify-push">{m.notify_channel_push()}</FieldLabel>
                  </CardTitle>
                  <CardDescription>{m.notify_push_description()}</CardDescription>
                </FieldContent>
                <Switch id="notify-push" checked={field.state.value} onCheckedChange={field.handleChange} />
              </Field>
            )}
          </form.Field>
        </CardHeader>
        <form.Subscribe selector={(s) => s.values.push.enabled}>
          {(enabled) =>
            (enabled || view.devices.length > 0 || view.status.push) && (
              <CardContent className="flex flex-col gap-4 border-t pt-4">
                <PushChannelBody view={view} />
              </CardContent>
            )
          }
        </form.Subscribe>
      </Card>

      <form.Subscribe selector={(s) => s.isSubmitting}>
        {(submitting) => (
          <Button type="submit" className="w-fit" disabled={submitting}>
            {submitting && <Spinner />}
            {m.save()}
          </Button>
        )}
      </form.Subscribe>
    </form>
  );
}

function FailureAlert({ failure }: { failure: ChannelFailure | null }) {
  if (!failure) return null;
  return (
    <Alert variant="destructive">
      <TriangleAlertIcon />
      <AlertTitle>{m.notify_last_failure({ time: formatDateTime(failure.at) })}</AlertTitle>
      <AlertDescription>
        <p className="font-mono text-xs break-all">{failure.error}</p>
      </AlertDescription>
    </Alert>
  );
}

function testErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === "send_failed") return m.notify_test_failed();
  return m.error_generic();
}

function TestButton({ channel, disabled }: { channel: NotificationChannel; disabled?: boolean }) {
  const queryClient = useQueryClient();
  const test = useMutation({
    mutationFn: () => unwrap(api.admin.notifications.test.$post({ json: { channel } })),
    onSuccess: () => toast.add({ type: "success", title: m.notify_test_sent() }),
    onError: (error) => toast.add({ type: "error", title: testErrorMessage(error) }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: notificationsQuery.queryKey }),
  });
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="w-fit"
      disabled={disabled || test.isPending}
      onClick={() => test.mutate()}
    >
      {test.isPending ? <Spinner /> : <SendIcon />}
      {m.notify_test()}
    </Button>
  );
}

function PushChannelBody({ view }: { view: NotificationView }) {
  const queryClient = useQueryClient();
  const [endpointHash, setEndpointHash] = useState<string | null>(null);
  const [permission, setPermission] = useState<NotificationPermission | null>(() =>
    pushSupported() ? Notification.permission : null,
  );
  useEffect(() => {
    void currentEndpointHash()
      .then(setEndpointHash)
      .catch(() => setEndpointHash(null));
  }, [view.devices.length]);
  const refresh = () => queryClient.invalidateQueries({ queryKey: notificationsQuery.queryKey });

  const enable = useMutation({
    mutationFn: async () => {
      const nextPerm = await Notification.requestPermission();
      setPermission(nextPerm);
      if (nextPerm !== "granted") throw new Error("permission_denied");
      const { publicKey } = await unwrap(api.admin.notifications.vapid.$post());
      const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;
      const existing = await registration.pushManager.getSubscription();
      // 订阅属于另一组 VAPID 密钥时无法复用
      const key = existing?.options.applicationServerKey;
      const sameKey = key && new Uint8Array(key).join() === decodeKey(publicKey).join();
      if (existing && !sameKey) await existing.unsubscribe();
      const subscription =
        existing && sameKey
          ? existing
          : await registration.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: decodeKey(publicKey),
            });
      const json = subscription.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
      await unwrap(
        api.admin.notifications["push-devices"].$post({ json: { endpoint: json.endpoint, keys: json.keys } }),
      );
      setEndpointHash(await sha256Hex(json.endpoint));
    },
    onSuccess: async () => {
      toast.add({ type: "success", title: m.notify_push_enabled() });
      await refresh();
    },
    onError: (error) =>
      toast.add({
        type: "error",
        title:
          error instanceof Error && error.message === "permission_denied" ? m.notify_push_denied() : m.error_generic(),
      }),
  });

  const remove = useMutation({
    mutationFn: async (row: DeviceRow) => {
      await unwrap(api.admin.notifications["push-devices"][":id"].$delete({ param: { id: row.id } }));
      if (row.endpointHash === endpointHash) {
        const registration = await navigator.serviceWorker.getRegistration("/");
        await (await registration?.pushManager.getSubscription())?.unsubscribe();
        setEndpointHash(null);
      }
    },
    onSuccess: async () => {
      toast.add({ type: "success", title: m.notify_push_device_removed() });
      await refresh();
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

  const supported = pushSupported();
  const blocked = supported && permission === "denied";
  const registered = endpointHash !== null && view.devices.some((d) => d.endpointHash === endpointHash);
  const columns: ColumnDef<DeviceRow>[] = [
    {
      id: "device",
      header: m.session_device(),
      cell: ({ row }) => (
        <div className="flex items-center gap-2">
          {describeUserAgent(row.original.userAgent) ?? m.unknown_device()}
          {row.original.endpointHash === endpointHash && (
            <Badge variant="secondary">{m.notify_push_this_device()}</Badge>
          )}
        </div>
      ),
    },
    {
      accessorKey: "createdAt",
      header: m.notify_push_device_added(),
      cell: ({ row }) => <span className="tabular-nums">{formatDateTime(row.original.createdAt)}</span>,
    },
    {
      id: "actions",
      cell: ({ row }) => (
        <div className="flex justify-end">
          <ConfirmAction
            trigger={
              <Button type="button" variant="ghost" size="icon-sm" aria-label={m.delete()}>
                <Trash2Icon />
              </Button>
            }
            title={m.notify_push_device_remove_title()}
            description={m.notify_push_device_remove_description()}
            confirmLabel={m.delete()}
            onConfirm={() => remove.mutateAsync(row.original)}
          />
        </div>
      ),
    },
  ];

  return (
    <>
      <FailureAlert failure={view.status.push} />
      {view.devices.length > 0 && <DataTable columns={columns} data={view.devices} />}
      <div className="flex flex-wrap gap-2">
        {!registered && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-fit"
            disabled={!supported || blocked || !view.settings.push.enabled || enable.isPending}
            onClick={() => enable.mutate()}
          >
            {enable.isPending ? <Spinner /> : <BellRingIcon />}
            {m.notify_push_enable_here()}
          </Button>
        )}
        <TestButton channel="push" disabled={!view.settings.push.enabled || view.devices.length === 0} />
      </div>
      {!supported && <FieldDescription>{m.notify_push_unsupported()}</FieldDescription>}
      {blocked && <FieldDescription>{m.notify_push_permission_blocked()}</FieldDescription>}
      {supported && !blocked && !registered && !view.settings.push.enabled && (
        <FieldDescription>{m.notify_push_save_first()}</FieldDescription>
      )}
    </>
  );
}
