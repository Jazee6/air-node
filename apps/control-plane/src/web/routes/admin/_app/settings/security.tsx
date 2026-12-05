import { createFileRoute } from "@tanstack/react-router";
import { PasskeySection, SessionSection } from "@/components/settings-sections";

export const Route = createFileRoute("/admin/_app/settings/security")({
  component: () => (
    <>
      <PasskeySection />
      <SessionSection />
    </>
  ),
});
