import { useForm } from "@tanstack/react-form";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as v from "valibot";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogCancel,
  ResponsiveDialogFooter,
} from "@/components/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { ApiError, api, unwrap } from "@/lib/api";
import { type InboundItem, certificateSettingsQuery, inboundKindLabel, nodesOptionsQuery } from "@/lib/nodes";
import { m } from "@/paraglide/messages.js";
import { CDN_HTTPS_PORTS } from "../../shared/certificates.ts";
import {
  HOP_PORT_MAX,
  HOP_PORT_MIN,
  HTTP_PATH_PATTERN,
  INBOUND_KINDS,
  type InboundInput,
  type InboundKind,
} from "../../shared/inbounds.ts";

const portSchema = () =>
  v.pipe(
    v.string(),
    v.trim(),
    v.regex(/^\d+$/, m.inbound_port_invalid()),
    v.check((p) => Number(p) >= 1 && Number(p) <= 65535, m.inbound_port_invalid()),
  );

/** "20000-30000" → 范围；空字符串表示不跳跃 */
function parseHopPorts(input: string): { start: number; end: number } | null {
  const match = input.trim().match(/^(\d+)\s*-\s*(\d+)$/);
  if (!match) return null;
  return { start: Number(match[1]), end: Number(match[2]) };
}

const inboundSchema = () => {
  const common = {
    name: v.pipe(v.string(), v.trim(), v.nonEmpty(m.name_required()), v.maxLength(64)),
    port: portSchema(),
  };
  const path = v.pipe(v.string(), v.trim(), v.regex(HTTP_PATH_PATTERN, m.inbound_path_invalid()));
  // 表单同时持有所有类型的字段；不属于当前类型的字段不校验
  const unused = {
    target: v.string(),
    serverNames: v.string(),
    path: v.string(),
    hopPorts: v.string(),
    cdn: v.boolean(),
  };
  const cdnHttpInbound = (kind: "vless-xhttp" | "vless-ws") =>
    v.pipe(
      v.object({ kind: v.literal(kind), ...unused, ...common, path }),
      v.forward(
        v.check(
          (i) => !i.cdn || (CDN_HTTPS_PORTS as readonly number[]).includes(Number(i.port)),
          m.inbound_cdn_port_invalid(),
        ),
        ["port"],
      ),
    );
  return v.variant("kind", [
    v.object({
      kind: v.literal("vless-reality"),
      ...unused,
      ...common,
      target: v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9.-]+:\d{1,5}$/, m.inbound_target_invalid())),
      serverNames: v.pipe(
        v.string(),
        v.trim(),
        v.check(
          (s) => splitNames(s).length > 0 && splitNames(s).every((n) => /^[A-Za-z0-9.-]+$/.test(n)),
          m.inbound_server_names_invalid(),
        ),
      ),
    }),
    cdnHttpInbound("vless-xhttp"),
    cdnHttpInbound("vless-ws"),
    v.object({
      kind: v.literal("hysteria2"),
      ...unused,
      ...common,
      hopPorts: v.pipe(
        v.string(),
        v.check((s) => {
          if (s.trim() === "") return true;
          const r = parseHopPorts(s);
          return (
            r !== null &&
            r.start >= HOP_PORT_MIN &&
            r.end <= HOP_PORT_MAX &&
            r.start < r.end &&
            (r.end < 10085 || r.start > 10085)
          );
        }, m.inbound_hop_ports_invalid()),
      ),
    }),
  ]);
};

function splitNames(input: string): string[] {
  return input
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function randomPath(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return "/" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const DEFAULT_NAMES: Record<InboundKind, string> = {
  "vless-reality": "Reality",
  "vless-xhttp": "XHTTP",
  "vless-ws": "WS",
  hysteria2: "Hysteria2",
};

type FormValues = {
  kind: InboundKind;
  name: string;
  port: string;
  target: string;
  serverNames: string;
  path: string;
  hopPorts: string;
  cdn: boolean;
};

function initialValues(inbound?: InboundItem): FormValues {
  const kind = inbound?.kind ?? "vless-reality";
  const security = inbound?.security;
  const transport = inbound?.transport;
  const hop = transport?.type === "hysteria" ? transport.hopPorts : null;
  return {
    kind,
    name: inbound?.name ?? DEFAULT_NAMES[kind],
    port: String(inbound?.port ?? 443),
    target: security?.type === "reality" ? security.target : "",
    serverNames: security?.type === "reality" ? security.serverNames.join(", ") : "",
    path: transport?.type === "xhttp" || transport?.type === "ws" ? transport.path : randomPath(),
    hopPorts: hop ? `${hop.start}-${hop.end}` : "",
    cdn: inbound?.cdn ?? false,
  };
}

function toInput(value: FormValues): InboundInput {
  const common = { name: value.name.trim(), port: Number(value.port) };
  switch (value.kind) {
    case "vless-reality":
      return { kind: value.kind, ...common, target: value.target.trim(), serverNames: splitNames(value.serverNames) };
    case "vless-xhttp":
    case "vless-ws":
      return { kind: value.kind, ...common, path: value.path.trim(), cdn: value.cdn };
    case "hysteria2":
      return { kind: value.kind, ...common, hopPorts: parseHopPorts(value.hopPorts) };
  }
}

type TextFieldName = "name" | "port" | "target" | "serverNames" | "path" | "hopPorts";

/** 创建或编辑入站；类型只能在创建时选择 */
export function InboundDialog({
  nodeId,
  inbound,
  open,
  onOpenChange,
}: {
  nodeId: string;
  inbound?: InboundItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={inbound ? m.inbound_edit() : m.inbound_add()}
      {...(inbound ? { description: inboundKindLabel(inbound.kind) } : {})}
    >
      <InboundForm key={inbound?.id ?? "new"} nodeId={nodeId} inbound={inbound} onDone={() => onOpenChange(false)} />
    </ResponsiveDialog>
  );
}

function InboundForm({ nodeId, inbound, onDone }: { nodeId: string; inbound?: InboundItem; onDone: () => void }) {
  const queryClient = useQueryClient();
  const form = useForm({
    defaultValues: initialValues(inbound),
    validators: { onSubmit: inboundSchema() },
    onSubmit: async ({ value, formApi }) => {
      const json = toInput(value);
      try {
        if (inbound) {
          await unwrap(api.admin.inbounds[":id"].$patch({ param: { id: inbound.id }, json }));
        } else {
          await unwrap(api.admin.nodes[":id"].inbounds.$post({ param: { id: nodeId }, json }));
        }
        await queryClient.invalidateQueries({ queryKey: ["admin", "nodes"] });
        toast.add({ type: "success", title: m.saved() });
        onDone();
      } catch (error) {
        const portMessage =
          error instanceof ApiError
            ? (
                {
                  port_conflict: m.inbound_port_conflict(),
                  port_reserved: m.inbound_port_reserved(),
                  cdn_port: m.inbound_cdn_port_invalid(),
                } as Record<string, string>
              )[error.code]
            : undefined;
        if (portMessage) {
          formApi.setFieldMeta("port", (meta) => ({
            ...meta,
            errorMap: { ...meta.errorMap, onSubmit: { message: portMessage } },
          }));
          return;
        }
        const zoneMissing = error instanceof ApiError && error.code === "zone_required";
        toast.add({ type: "error", title: zoneMissing ? m.inbound_cdn_zone_required() : m.error_generic() });
      }
    },
  });
  const { data: certificateSettings } = useQuery(certificateSettingsQuery);
  const hasZone = Boolean(certificateSettings?.zone);

  const text = (
    name: TextFieldName,
    label: string,
    props: React.ComponentProps<typeof Input> = {},
    description?: string,
  ) => (
    <form.Field name={name}>
      {(field) => {
        const invalid = !field.state.meta.isValid;
        const id = `inbound-${name}`;
        return (
          <Field data-invalid={invalid}>
            <FieldLabel htmlFor={id}>{label}</FieldLabel>
            <Input
              id={id}
              value={field.state.value}
              onBlur={field.handleBlur}
              onChange={(e) => field.handleChange(e.target.value)}
              aria-invalid={invalid}
              {...props}
            />
            {description && <FieldDescription>{description}</FieldDescription>}
            {invalid && <FieldError errors={field.state.meta.errors} />}
          </Field>
        );
      }}
    </form.Field>
  );

  const kinds = INBOUND_KINDS.map((k) => ({ value: k, label: inboundKindLabel(k) }));

  return (
    <form
      className="flex min-h-0 flex-1 flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
      <ResponsiveDialogBody>
        <FieldGroup>
          {!inbound && (
            <form.Field
              name="kind"
              listeners={{
                onChange: ({ value }) => {
                  // 名称仍是上一个类型的默认值时，跟随类型更新
                  const name = form.getFieldValue("name");
                  if (Object.values(DEFAULT_NAMES).includes(name)) form.setFieldValue("name", DEFAULT_NAMES[value]);
                },
              }}
            >
              {(field) => (
                <Field>
                  <FieldLabel htmlFor="inbound-kind">{m.inbound_type()}</FieldLabel>
                  <Select
                    items={kinds}
                    value={field.state.value}
                    onValueChange={(value) => value && field.handleChange(value as InboundKind)}
                  >
                    <SelectTrigger id="inbound-kind" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {kinds.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              )}
            </form.Field>
          )}
          {text("name", m.name())}
          {text("port", m.inbound_port(), { inputMode: "numeric" })}
          <form.Subscribe selector={(s) => s.values.kind}>
            {(kind) =>
              kind === "vless-reality" ? (
                <>
                  {text("target", m.inbound_target(), { placeholder: "www.example.com:443" })}
                  {text("serverNames", m.inbound_server_names(), { placeholder: "www.example.com" })}
                </>
              ) : kind === "hysteria2" ? (
                text("hopPorts", m.inbound_hop_ports(), { placeholder: "20000-30000" }, m.inbound_hop_ports_hint())
              ) : (
                <>
                  {text("path", m.inbound_path(), { placeholder: "/path" })}
                  <form.Field name="cdn">
                    {(field) => (
                      <Field orientation="horizontal" data-disabled={!hasZone && !field.state.value}>
                        <FieldContent>
                          <FieldLabel htmlFor="inbound-cdn">{m.inbound_cdn()}</FieldLabel>
                          <FieldDescription>
                            {hasZone || field.state.value ? m.inbound_cdn_description() : m.inbound_cdn_zone_required()}
                          </FieldDescription>
                        </FieldContent>
                        <Switch
                          id="inbound-cdn"
                          checked={field.state.value}
                          disabled={!hasZone && !field.state.value}
                          onCheckedChange={(checked) => field.handleChange(checked)}
                        />
                      </Field>
                    )}
                  </form.Field>
                </>
              )
            }
          </form.Subscribe>
        </FieldGroup>
      </ResponsiveDialogBody>
      <ResponsiveDialogFooter>
        <ResponsiveDialogCancel />
        <form.Subscribe selector={(s) => s.isSubmitting}>
          {(submitting) => (
            <Button type="submit" disabled={submitting}>
              {submitting && <Spinner />}
              {m.save()}
            </Button>
          )}
        </form.Subscribe>
      </ResponsiveDialogFooter>
    </form>
  );
}

/** 克隆入站到某个节点（重新生成密钥与测试凭据） */
export function CloneInboundDialog({
  inbound,
  open,
  onOpenChange,
}: {
  inbound: InboundItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange} title={m.inbound_clone_title({ name: inbound.name })}>
      <CloneInboundForm inbound={inbound} onDone={() => onOpenChange(false)} />
    </ResponsiveDialog>
  );
}

function CloneInboundForm({ inbound, onDone }: { inbound: InboundItem; onDone: () => void }) {
  const queryClient = useQueryClient();
  const { data: nodes } = useQuery(nodesOptionsQuery);
  const form = useForm({
    defaultValues: { nodeId: inbound.nodeId, port: String(inbound.port) },
    validators: {
      onSubmit: v.object({ nodeId: v.pipe(v.string(), v.nonEmpty()), port: portSchema() }),
    },
    onSubmit: async ({ value, formApi }) => {
      try {
        await unwrap(
          api.admin.inbounds[":id"].clone.$post({
            param: { id: inbound.id },
            json: { nodeId: value.nodeId, port: Number(value.port) },
          }),
        );
        await queryClient.invalidateQueries({ queryKey: ["admin", "nodes"] });
        toast.add({ type: "success", title: m.inbound_cloned() });
        onDone();
      } catch (error) {
        if (
          error instanceof ApiError &&
          (error.code === "port_conflict" || error.code === "port_reserved" || error.code === "cdn_port")
        ) {
          const message =
            error.code === "port_reserved"
              ? m.inbound_port_reserved()
              : error.code === "cdn_port"
                ? m.inbound_cdn_port_invalid()
                : m.inbound_port_conflict();
          formApi.setFieldMeta("port", (meta) => ({
            ...meta,
            errorMap: { ...meta.errorMap, onSubmit: { message } },
          }));
          return;
        }
        toast.add({ type: "error", title: m.error_generic() });
      }
    },
  });

  const items = (nodes ?? []).map((n) => ({ value: n.id, label: n.name }));

  return (
    <form
      className="flex min-h-0 flex-1 flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
      <ResponsiveDialogBody>
        <FieldGroup>
          <form.Field name="nodeId">
            {(field) => (
              <Field>
                <FieldLabel htmlFor="clone-node">{m.inbound_clone_target()}</FieldLabel>
                <Select
                  items={items}
                  value={field.state.value}
                  onValueChange={(value) => value && field.handleChange(value)}
                >
                  <SelectTrigger id="clone-node" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {items.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
          </form.Field>
          <form.Field name="port">
            {(field) => {
              const invalid = !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor="clone-port">{m.inbound_port()}</FieldLabel>
                  <Input
                    id="clone-port"
                    inputMode="numeric"
                    value={field.state.value}
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(e.target.value)}
                    aria-invalid={invalid}
                  />
                  {invalid && <FieldError errors={field.state.meta.errors} />}
                </Field>
              );
            }}
          </form.Field>
        </FieldGroup>
      </ResponsiveDialogBody>
      <ResponsiveDialogFooter>
        <ResponsiveDialogCancel />
        <form.Subscribe selector={(s) => s.isSubmitting}>
          {(submitting) => (
            <Button type="submit" disabled={submitting}>
              {submitting && <Spinner />}
              {m.inbound_clone()}
            </Button>
          )}
        </form.Subscribe>
      </ResponsiveDialogFooter>
    </form>
  );
}
