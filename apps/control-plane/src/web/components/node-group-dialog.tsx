import { useForm } from "@tanstack/react-form";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as v from "valibot";
import { MultiSelect } from "@/components/multi-select";
import { ResponsiveDialog, ResponsiveDialogCancel, ResponsiveDialogFooter } from "@/components/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { api, unwrap } from "@/lib/api";
import { nodesOptionsQuery } from "@/lib/nodes";
import type { NodeGroupItem } from "@/lib/users";
import { m } from "@/paraglide/messages.js";

export function NodeGroupDialog({
  group,
  open,
  onOpenChange,
}: {
  group?: NodeGroupItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange} title={group ? m.node_group_edit() : m.node_group_add()}>
      <NodeGroupForm key={group?.id ?? "new"} group={group} onDone={() => onOpenChange(false)} />
    </ResponsiveDialog>
  );
}

function NodeGroupForm({ group, onDone }: { group?: NodeGroupItem; onDone: () => void }) {
  const queryClient = useQueryClient();
  const nodes = useQuery(nodesOptionsQuery);
  const form = useForm({
    defaultValues: { name: group?.name ?? "", nodeIds: group?.nodeIds ?? [] },
    validators: {
      onSubmit: v.object({
        name: v.pipe(
          v.string(),
          v.trim(),
          v.nonEmpty(m.name_required()),
          v.maxLength(64, m.validation_max_length({ max: "64" })),
        ),
        nodeIds: v.array(v.string()),
      }),
    },
    onSubmit: async ({ value }) => {
      const json = { name: value.name.trim(), nodeIds: value.nodeIds };
      try {
        if (group) await unwrap(api.admin["node-groups"][":id"].$put({ param: { id: group.id }, json }));
        else await unwrap(api.admin["node-groups"].$post({ json }));
        await queryClient.invalidateQueries({ queryKey: ["admin"] });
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
                <FieldLabel htmlFor="group-name">{m.name()}</FieldLabel>
                <Input
                  id="group-name"
                  autoFocus={!group}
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
        <form.Field name="nodeIds">
          {(field) => (
            <Field>
              <FieldLabel htmlFor="group-nodes">{m.nav_nodes()}</FieldLabel>
              <MultiSelect
                id="group-nodes"
                options={(nodes.data ?? []).map((n) => ({ value: n.id, label: n.name }))}
                value={field.state.value}
                onChange={field.handleChange}
                empty={m.node_group_no_nodes()}
              />
            </Field>
          )}
        </form.Field>
      </FieldGroup>
      <ResponsiveDialogFooter>
        <ResponsiveDialogCancel />
        <form.Subscribe selector={(s) => s.isSubmitting}>
          {(submitting) => (
            <Button type="submit" disabled={submitting}>
              {submitting && <Spinner />}
              {group ? m.save() : m.create()}
            </Button>
          )}
        </form.Subscribe>
      </ResponsiveDialogFooter>
    </form>
  );
}
