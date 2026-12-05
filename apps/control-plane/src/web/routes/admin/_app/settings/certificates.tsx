import { createFileRoute } from "@tanstack/react-router";
import { CertificateSection } from "@/components/settings-sections";

export const Route = createFileRoute("/admin/_app/settings/certificates")({
  component: () => (
    <>
      <CertificateSection />
    </>
  ),
});
