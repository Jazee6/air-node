import { useForm } from "@tanstack/react-form";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import * as v from "valibot";
import { CopyField } from "@/components/copy-field";
import { ResponsiveDialog, ResponsiveDialogCancel, ResponsiveDialogFooter } from "@/components/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { api, unwrap } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { installCommand, uninstallCommand } from "@/lib/nodes";
import { m } from "@/paraglide/messages.js";

type Enrollment = { token: string; expiresAt: string | number };

/** 展示一键安装命令（含接入令牌）与卸载命令 */
export function InstallCommand({ enrollment }: { enrollment: Enrollment }) {
  return (
    <FieldGroup>
      <Field>
        <FieldLabel>{m.node_install_command()}</FieldLabel>
        <CopyField value={installCommand(enrollment.token)} label={m.node_install_command()} />
        <FieldDescription>{m.node_install_hint({ expiresAt: formatDateTime(enrollment.expiresAt) })}</FieldDescription>
      </Field>
      <Field>
        <FieldLabel>{m.node_uninstall_command()}</FieldLabel>
        <CopyField value={uninstallCommand()} label={m.node_uninstall_command()} />
      </Field>
    </FieldGroup>
  );
}

const nameSchema = () =>
  v.object({ name: v.pipe(v.string(), v.trim(), v.nonEmpty(m.name_required()), v.maxLength(64)) });

function NameForm({
  initial,
  submitLabel,
  onSubmit,
}: {
  initial: string;
  submitLabel: string;
  onSubmit: (name: string) => Promise<void>;
}) {
  const form = useForm({
    defaultValues: { name: initial },
    validators: { onSubmit: nameSchema() },
    onSubmit: ({ value }) => onSubmit(value.name.trim()),
  });
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
      <FieldGroup>
        <form.Field name="name">
          {(field) => {
            const invalid = !field.state.meta.isValid;
            return (
              <Field data-invalid={invalid}>
                <FieldLabel htmlFor="node-name">{m.name()}</FieldLabel>
                <Input
                  id="node-name"
                  autoFocus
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
      <ResponsiveDialogFooter>
        <ResponsiveDialogCancel />
        <form.Subscribe selector={(s) => s.isSubmitting}>
          {(submitting) => (
            <Button type="submit" disabled={submitting}>
              {submitting && <Spinner />}
              {submitLabel}
            </Button>
          )}
        </form.Subscribe>
      </ResponsiveDialogFooter>
    </form>
  );
}

/** 创建节点：先填名称，成功后在同一个对话框中展示安装命令 */
export function CreateNodeDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const queryClient = useQueryClient();
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(next) => !next && setEnrollment(null)}
      title={enrollment ? m.node_install_title() : m.node_add()}
      footer={
        enrollment && (
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {m.done()}
          </Button>
        )
      }
    >
      {enrollment ? (
        <InstallCommand enrollment={enrollment} />
      ) : (
        <NameForm
          initial=""
          submitLabel={m.create()}
          onSubmit={async (name) => {
            try {
              const res = await unwrap(api.admin.nodes.$post({ json: { name } }));
              setEnrollment(res.enrollment);
              await queryClient.invalidateQueries({ queryKey: ["admin", "nodes"] });
            } catch {
              toast.add({ type: "error", title: m.error_generic() });
            }
          }}
        />
      )}
    </ResponsiveDialog>
  );
}

const editSchema = () =>
  v.object({
    name: v.pipe(v.string(), v.trim(), v.nonEmpty(m.name_required()), v.maxLength(64)),
    trafficMultiplier: v.pipe(
      v.string(),
      v.trim(),
      v.nonEmpty(m.node_multiplier_invalid()),
      v.transform(Number),
      v.number(m.node_multiplier_invalid()),
      v.minValue(0, m.node_multiplier_invalid()),
      v.maxValue(100, m.node_multiplier_invalid()),
    ),
  });

/** 编辑节点：名称与流量倍率（倍率只影响此后的流量） */
export function EditNodeDialog({
  node,
  open,
  onOpenChange,
}: {
  node: { id: string; name: string; trafficMultiplier: number };
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange} title={m.node_edit()}>
      <EditNodeForm key={node.id} node={node} onDone={() => onOpenChange(false)} />
    </ResponsiveDialog>
  );
}

function EditNodeForm({
  node,
  onDone,
}: {
  node: { id: string; name: string; trafficMultiplier: number };
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const form = useForm({
    defaultValues: { name: node.name, trafficMultiplier: String(node.trafficMultiplier) },
    validators: { onSubmit: editSchema() },
    onSubmit: async ({ value }) => {
      const parsed = v.parse(editSchema(), value);
      try {
        await unwrap(api.admin.nodes[":id"].$patch({ param: { id: node.id }, json: parsed }));
        await queryClient.invalidateQueries({ queryKey: ["admin", "nodes"] });
        toast.add({ type: "success", title: m.saved() });
        onDone();
      } catch {
        toast.add({ type: "error", title: m.error_generic() });
      }
    },
  });
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
      <FieldGroup>
        <form.Field name="name">
          {(field) => {
            const invalid = !field.state.meta.isValid;
            return (
              <Field data-invalid={invalid}>
                <FieldLabel htmlFor="node-name">{m.name()}</FieldLabel>
                <Input
                  id="node-name"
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
        <form.Field name="trafficMultiplier">
          {(field) => {
            const invalid = !field.state.meta.isValid;
            return (
              <Field data-invalid={invalid}>
                <FieldLabel htmlFor="node-multiplier">{m.node_traffic_multiplier()}</FieldLabel>
                <Input
                  id="node-multiplier"
                  inputMode="decimal"
                  value={field.state.value}
                  onBlur={field.handleBlur}
                  onChange={(e) => field.handleChange(e.target.value)}
                  aria-invalid={invalid}
                />
                <FieldDescription>{m.node_multiplier_hint()}</FieldDescription>
                {invalid && <FieldError errors={field.state.meta.errors} />}
              </Field>
            );
          }}
        </form.Field>
      </FieldGroup>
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

/** 重新生成接入令牌：令牌过期或节点重装后重新接入 */
export function ReinstallDialog({
  nodeId,
  open,
  onOpenChange,
}: {
  nodeId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const generate = useMutation({
    mutationFn: () => unwrap(api.admin.nodes[":id"]["enrollment-token"].$post({ param: { id: nodeId } })),
    onSuccess: setEnrollment,
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(next) => !next && setEnrollment(null)}
      title={m.node_install_title()}
      description={enrollment ? undefined : m.node_reinstall_description()}
      footer={
        enrollment ? (
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {m.done()}
          </Button>
        ) : (
          <Button disabled={generate.isPending} onClick={() => generate.mutate()}>
            {generate.isPending && <Spinner />}
            {m.node_generate_command()}
          </Button>
        )
      }
    >
      {enrollment && <InstallCommand enrollment={enrollment} />}
    </ResponsiveDialog>
  );
}
