import { createFileRoute } from "@tanstack/react-router";
import { UserIcon } from "lucide-react";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { m } from "@/paraglide/messages.js";

/** 用户门户：M2 实现，凭订阅令牌访问 */
export const Route = createFileRoute("/u/$token")({
  component: PortalPage,
});

function PortalPage() {
  return (
    <Empty className="min-h-svh">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <UserIcon />
        </EmptyMedia>
        <EmptyTitle>{m.portal_title()}</EmptyTitle>      </EmptyHeader>
    </Empty>
  );
}
