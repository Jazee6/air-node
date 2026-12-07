import { createFileRoute } from "@tanstack/react-router";
import { AdminPathSection, InstanceSection, LanguageSection, ThemeSection } from "@/components/settings-sections";

export const Route = createFileRoute("/admin/_app/settings/general")({
  component: () => (
    <>
      <InstanceSection />
      <LanguageSection />
      <ThemeSection />
      <AdminPathSection />
    </>
  ),
});
