import { useForm } from "@tanstack/react-form";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as v from "valibot";
import { ResponsiveDialog } from "@/components/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { ApiError, api, unwrap } from "@/lib/api";
import { type InboundItem, nodesQuery } from "@/lib/nodes";
import { m } from "@/paraglide/messages.js";

const portSchema = () =>
  v.pipe(
    v.string(),
    v.trim(),
    v.regex(/^\d+$/, m.inbound_port_invalid()),
    v.check((p) => Number(p) >= 1 && Number(p) <= 65535, m.inbound_port_invalid()),
  );

const inboundSchema = () =>
  v.object({
    name: v.pipe(v.string(), v.trim(), v.nonEmpty(m.name_required()), v.maxLength(64)),
    port: portSchema(),
    target: v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9.-]+:\d{1,5}$/, m.inbound_target_invalid())),
    serverNames: v.pipe(
      v.string(),
      v.trim(),
      v.check(
        (s) => splitNames(s).length > 0 && splitNames(s).every((n) => /^[A-Za-z0-9.-]+$/.test(n)),
        m.inbound_server_names_invalid(),
      ),
    ),
  });

function splitNames(input: string): string[] {
  return input
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

type FieldName = "name" | "port" | "target" | "serverNames";

/** 创建或编辑 VLESS + Reality 入站 */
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
      description={m.inbound_protocol_reality()}
    >
      <InboundForm nodeId={nodeId} inbound={inbound} onDone={() => onOpenChange(false)} />
    </ResponsiveDialog>
  );
}

function InboundForm({ nodeId, inbound, onDone }: { nodeId: string; inbound?: InboundItem; onDone: () => void }) {
  const queryClient = useQueryClient();
  const form = useForm({
    defaultValues: {
      name: inbound?.name ?? "Reality",
      port: String(inbound?.port ?? 443),
      target: inbound?.security.target ?? "",
      serverNames: inbound?.security.serverNames.join(", ") ?? "",
    },
    validators: { onSubmit: inboundSchema() },
    onSubmit: async ({ value, formApi }) => {
      const json = {
        name: value.name.trim(),
        port: Number(value.port),
        target: value.target.trim(),
        serverNames: splitNames(value.serverNames),
      };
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
        if (error instanceof ApiError && (error.code === "port_conflict" || error.code === "port_reserved")) {
          const message = error.code === "port_reserved" ? m.inbound_port_reserved() : m.inbound_port_conflict();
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

  const text = (name: FieldName, label: string, props: React.ComponentProps<typeof Input> = {}) => (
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
            {invalid && <FieldError errors={field.state.meta.errors} />}
          </Field>
        );
      }}
    </form.Field>
  );

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
      <FieldGroup>
        {text("name", m.name())}
        {text("port", m.inbound_port(), { inputMode: "numeric" })}
        {text("target", m.inbound_target(), { placeholder: "www.example.com:443" })}
        {text("serverNames", m.inbound_server_names(), { placeholder: "www.example.com" })}
        <form.Subscribe selector={(s) => s.isSubmitting}>
          {(submitting) => (
            <Button type="submit" className="w-fit" disabled={submitting}>
              {submitting && <Spinner />}
              {m.save()}
            </Button>
          )}
        </form.Subscribe>
      </FieldGroup>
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
  const { data: nodes } = useQuery(nodesQuery);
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
        if (error instanceof ApiError && (error.code === "port_conflict" || error.code === "port_reserved")) {
          const message = error.code === "port_reserved" ? m.inbound_port_reserved() : m.inbound_port_conflict();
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
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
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
        <form.Subscribe selector={(s) => s.isSubmitting}>
          {(submitting) => (
            <Button type="submit" className="w-fit" disabled={submitting}>
              {submitting && <Spinner />}
              {m.inbound_clone()}
            </Button>
          )}
        </form.Subscribe>
      </FieldGroup>
    </form>
  );
}
