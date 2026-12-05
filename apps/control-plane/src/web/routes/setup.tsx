import { type PublicKeyCredentialCreationOptionsJSON, startRegistration } from "@simplewebauthn/browser";
import { useForm } from "@tanstack/react-form";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import * as v from "valibot";
import { AuthLayout } from "@/components/auth-layout";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { ApiError, api, authStateQuery, unwrap } from "@/lib/api";
import { passkeyErrorMessage } from "@/lib/passkey";
import { DEFAULT_ADMIN_PATH } from "../../shared/admin-path.ts";
import { m } from "@/paraglide/messages.js";

export const Route = createFileRoute("/setup")({
  head: () => ({ meta: [{ title: m.setup_title() }] }),
  beforeLoad: async ({ context }) => ({
    initialized: (await context.queryClient.fetchQuery(authStateQuery)).initialized,
  }),
  component: SetupRoute,
});

/** 初始化完成后，/setup 用于凭初始化令牌找回管理路径（ADR-0008） */
function SetupRoute() {
  const { initialized } = Route.useRouteContext();
  return initialized ? <RecoverPage /> : <SetupPage />;
}

function tokenError(error: unknown): string | null {
  if (error instanceof ApiError && error.code === "invalid_setup_token") return m.setup_token_invalid();
  return null;
}

function RecoverPage() {
  const [found, setFound] = useState<string | null>(null);
  const schema = v.object({
    setupToken: v.pipe(v.string(), v.trim(), v.nonEmpty(m.setup_token_required())),
    reset: v.boolean(),
  });
  const form = useForm({
    defaultValues: { setupToken: "", reset: false },
    validators: { onSubmit: schema },
    onSubmit: async ({ value, formApi }) => {
      try {
        const { adminPath } = await unwrap(
          api.setup.recover.$post({ json: { setupToken: value.setupToken.trim(), reset: value.reset } }),
        );
        setFound(adminPath);
      } catch (error) {
        const message = tokenError(error);
        if (message) {
          formApi.setFieldMeta("setupToken", (meta) => ({
            ...meta,
            errorMap: { ...meta.errorMap, onSubmit: { message } },
          }));
          return;
        }
        toast.add({ type: "error", title: m.error_generic() });
      }
    },
  });

  if (found) {
    return (
      <AuthLayout title={m.recover_title()}>
        <div className="flex flex-col gap-4">
          <Alert>
            <AlertTitle>{m.recover_found()}</AlertTitle>
            <AlertDescription>
              <p className="font-mono break-all">{found}</p>
            </AlertDescription>
          </Alert>
          <Button nativeButton={false} render={<a href={found} />}>
            {m.recover_open()}
          </Button>
        </div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout title={m.recover_title()}>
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
          <form.Field name="reset">
            {(field) => (
              <Field orientation="horizontal">
                <Switch id="recover-reset" checked={field.state.value} onCheckedChange={field.handleChange} />
                <FieldLabel htmlFor="recover-reset" className="font-normal">
                  {m.recover_reset({ path: DEFAULT_ADMIN_PATH })}
                </FieldLabel>
              </Field>
            )}
          </form.Field>
          <form.Subscribe selector={(s) => s.isSubmitting}>
            {(submitting) => (
              <Button type="submit" disabled={submitting}>
                {submitting && <Spinner />}
                {m.recover_submit()}
              </Button>
            )}
          </form.Subscribe>
        </FieldGroup>
      </form>
    </AuthLayout>
  );
}

function SetupPage() {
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
        await unwrap(api.setup.verify.$post({ json: { setupToken, challengeId, name: value.name.trim(), response } }));
        await queryClient.invalidateQueries({ queryKey: authStateQuery.queryKey });
        // 管理页面由 Worker 带上管理路径返回：整页跳转
        window.location.assign(DEFAULT_ADMIN_PATH);
      } catch (error) {
        const message = tokenError(error);
        if (message) {
          formApi.setFieldMeta("setupToken", (meta) => ({
            ...meta,
            errorMap: { ...meta.errorMap, onSubmit: { message } },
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
