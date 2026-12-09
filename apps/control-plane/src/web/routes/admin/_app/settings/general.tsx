import { createFileRoute } from "@tanstack/react-router";
import { AdminPathSection, InstanceSection, IpLimitSection, PreferencesSection } from "@/components/settings-sections";
import { Separator } from "@/components/ui/separator";

export const Route = createFileRoute("/admin/_app/settings/general")({
  component: () => (
    <>
      <InstanceSection />
      <Separator />
      <IpLimitSection />
      <Separator />
      <AdminPathSection />
      <Separator />
      <PreferencesSection />
    </>
  ),
});
