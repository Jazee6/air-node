import { type PublicKeyCredentialRequestOptionsJSON, startAuthentication } from "@simplewebauthn/browser";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { KeyRoundIcon } from "lucide-react";
import { AuthLayout } from "@/components/auth-layout";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { api, authStateQuery, unwrap } from "@/lib/api";
import { passkeyErrorMessage } from "@/lib/passkey";
import { m } from "@/paraglide/messages.js";

export const Route = createFileRoute("/admin/login")({
  head: () => ({ meta: [{ title: m.login_title() }] }),
  beforeLoad: async ({ context }) => {
    const state = await context.queryClient.fetchQuery(authStateQuery);
    if (!state.initialized) throw redirect({ to: "/setup" });
    if (state.authenticated) throw redirect({ to: "/admin" });
  },
  component: LoginPage,
});

function LoginPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const login = useMutation({
    mutationFn: async () => {
      const { challengeId, options } = await unwrap(api.auth.login.options.$post());
      const response = await startAuthentication({ optionsJSON: options as PublicKeyCredentialRequestOptionsJSON });
      await unwrap(api.auth.login.verify.$post({ json: { challengeId, response } }));
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: authStateQuery.queryKey });
      await navigate({ to: "/admin" });
    },
    onError: (error) => toast.add({ type: "error", title: passkeyErrorMessage(error) }),
  });

  return (
    <AuthLayout title={m.login_title()}>
      <Button className="w-full" disabled={login.isPending} onClick={() => login.mutate()}>
        {login.isPending ? <Spinner /> : <KeyRoundIcon />}
        {m.login_submit()}
      </Button>
    </AuthLayout>
  );
}
