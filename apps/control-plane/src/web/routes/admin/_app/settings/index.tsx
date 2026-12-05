import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/admin/_app/settings/")({
  beforeLoad: () => {
    throw redirect({ to: "/admin/settings/general", replace: true });
  },
});
