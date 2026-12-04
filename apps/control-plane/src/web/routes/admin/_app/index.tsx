import { createFileRoute } from "@tanstack/react-router";
import { ServerIcon } from "lucide-react";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { m } from "@/paraglide/messages.js";

export const Route = createFileRoute("/admin/_app/")({
  component: OverviewPage,
});

function OverviewPage() {
  return (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <ServerIcon />
        </EmptyMedia>
        <EmptyTitle>{m.overview_empty_title()}</EmptyTitle>{" "}
      </EmptyHeader>
    </Empty>
  );
}
