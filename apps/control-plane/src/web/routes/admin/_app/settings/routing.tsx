import { createFileRoute } from "@tanstack/react-router";
import { RoutingPolicySection } from "@/components/settings-sections";

export const Route = createFileRoute("/admin/_app/settings/routing")({
  component: () => (
    <>
      <RoutingPolicySection />
    </>
  ),
});
