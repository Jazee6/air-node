import { createFileRoute } from "@tanstack/react-router";
import { PasskeySection, SessionSection } from "@/components/settings-sections";
import { Separator } from "@/components/ui/separator";

export const Route = createFileRoute("/admin/_app/settings/security")({
  component: () => (
    <>
      <PasskeySection />
      <Separator />
      <SessionSection />
    </>
  ),
});
