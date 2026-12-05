import { Badge } from "@/components/ui/badge";
import type { UserStatus } from "@/lib/users";
import { m } from "@/paraglide/messages.js";

export function userStatusLabel(status: UserStatus): string {
  switch (status) {
    case "active":
      return m.user_status_active();
    case "disabled":
      return m.user_status_disabled();
    case "expired":
      return m.user_status_expired();
    case "over_quota":
      return m.user_status_over_quota();
  }
}

export function UserStatusBadge({ status }: { status: UserStatus }) {
  const variant = status === "active" ? "success" : status === "disabled" ? "outline" : "destructive";
  return <Badge variant={variant}>{userStatusLabel(status)}</Badge>;
}
