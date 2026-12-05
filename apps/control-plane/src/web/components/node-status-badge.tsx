import { Badge } from "@/components/ui/badge";
import { type NodeState } from "@/lib/nodes";
import { m } from "@/paraglide/messages.js";

export function NodeStatusBadge({ state }: { state: NodeState }) {
  switch (state) {
    case "online":
      return <Badge variant="success">{m.node_online()}</Badge>;
    case "offline":
      return <Badge variant="destructive">{m.node_offline()}</Badge>;
    case "pending":
      return <Badge variant="warning">{m.node_pending()}</Badge>;
    case "over_cap":
      return <Badge variant="destructive">{m.node_over_cap()}</Badge>;
  }
}
