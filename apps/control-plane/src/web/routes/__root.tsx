import type { QueryClient } from "@tanstack/react-query";
import { HeadContent, Link, Outlet, createRootRouteWithContext } from "@tanstack/react-router";
import { FileQuestionIcon } from "lucide-react";
import { QueryError } from "@/components/query-error";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { adminPath } from "@/lib/admin-path";
import { pageTitle } from "@/lib/title";
import { m } from "@/paraglide/messages.js";

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: () => ({ meta: [{ title: pageTitle() }] }),
  component: Root,
  notFoundComponent: NotFound,
  errorComponent: RootError,
});

function RootError({ reset }: { reset: () => void }) {
  return <QueryError onRetry={() => reset()} className="min-h-svh" />;
}

function Root() {
  return (
    <>
      <HeadContent />
      <Outlet />
    </>
  );
}

function NotFound() {
  return (
    <Empty className="min-h-svh">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <FileQuestionIcon />
        </EmptyMedia>
        <EmptyTitle>{m.not_found()}</EmptyTitle>
      </EmptyHeader>
      {adminPath && (
        <EmptyContent>
          <Button variant="outline" nativeButton={false} render={<Link to="/admin" />}>
            {m.back_home()}
          </Button>
        </EmptyContent>
      )}
    </Empty>
  );
}
