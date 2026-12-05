import { createFileRoute } from "@tanstack/react-router";
import { TemplateSection } from "@/components/settings-sections";

export const Route = createFileRoute("/admin/_app/settings/templates")({
  component: () => (
    <>
      <TemplateSection />
    </>
  ),
});
