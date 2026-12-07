import { createFileRoute } from "@tanstack/react-router";
import { RoutingRulesSection } from "@/components/routing-rules-section";
import { RoutingPolicySection } from "@/components/settings-sections";
import { Separator } from "@/components/ui/separator";

export const Route = createFileRoute("/admin/_app/settings/routing")({
  component: () => (
    <div className="flex min-w-0 flex-col gap-6">
      <RoutingPolicySection />
      <Separator />
      <RoutingRulesSection nodeId={null} />
    </div>
  ),
});
