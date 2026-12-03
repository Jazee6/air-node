import { type PublicKeyCredentialCreationOptionsJSON, startRegistration } from "@simplewebauthn/browser";
import { useForm } from "@tanstack/react-form";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import * as v from "valibot";
import { AuthLayout } from "@/components/auth-layout";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { ApiError, api, authStateQuery, unwrap } from "@/lib/api";
import { passkeyErrorMessage } from "@/lib/passkey";
import { m } from "@/paraglide/messages.js";

export const Route = createFileRoute("/setup")({
  beforeLoad: async ({ context }) => {
    const state = await context.queryClient.fetchQuery(authStateQuery);
    if (state.initialized) throw redirect({ to: "/admin/login" });
  },
  component: SetupPage,
});

function SetupPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const schema = v.object({
    setupToken: v.pipe(v.string(), v.trim(), v.nonEmpty(m.setup_token_required())),
    name: v.pipe(v.string(), v.trim(), v.nonEmpty(m.passkey_name_required()), v.maxLength(64)),
  });

  const form = useForm({
    defaultValues: { setupToken: "", name: m.passkey_name_default() as string },
    validators: { onSubmit: schema },
    onSubmit: async ({ value, formApi }) => {
      const setupToken = value.setupToken.trim();
      try {
        const { challengeId, options } = await unwrap(api.setup.options.$post({ json: { setupToken } }));
        const response = await startRegistration({ optionsJSON: options as PublicKeyCredentialCreationOptionsJSON });
        await unwrap(
          api.setup.verify.$post({ json: { setupToken, challengeId, name: value.name.trim(), response } }),
        );
        await queryClient.invalidateQueries({ queryKey: authStateQuery.queryKey });
        await navigate({ to: "/admin" });
      } catch (error) {
        if (error instanceof ApiError && error.code === "invalid_setup_token") {
          formApi.setFieldMeta("setupToken", (meta) => ({
            ...meta,
            errorMap: { ...meta.errorMap, onSubmit: { message: m.setup_token_invalid() } },
          }));
          return;
        }
        if (error instanceof ApiError && error.code === "setup_token_not_configured") {
          toast.add({ type: "error", title: m.setup_token_missing() });
          return;
        }
        toast.add({ type: "error", title: passkeyErrorMessage(error) });
      }
    },
  });

  return (
    <AuthLayout title={m.setup_title()}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void form.handleSubmit();
        }}
      >
        <FieldGroup>
          <form.Field name="setupToken">
            {(field) => {
              const invalid = field.state.meta.isTouched && !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor={field.name}>{m.setup_token()}</FieldLabel>
                  <Input
                    id={field.name}
                    type="password"
                    autoComplete="off"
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
          <form.Field name="name">
            {(field) => {
              const invalid = field.state.meta.isTouched && !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor={field.name}>{m.passkey_name()}</FieldLabel>
                  <Input
                    id={field.name}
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
              <Button type="submit" disabled={submitting}>
                {submitting && <Spinner />}
                {m.setup_submit()}
              </Button>
            )}
          </form.Subscribe>
        </FieldGroup>
      </form>
    </AuthLayout>
  );
}
