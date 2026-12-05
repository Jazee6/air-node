import { createFileRoute } from "@tanstack/react-router";
import { NotificationSection } from "@/components/notification-settings";

export const Route = createFileRoute("/admin/_app/settings/notifications")({
  component: () => (
    <>
      <NotificationSection />
    </>
  ),
});
