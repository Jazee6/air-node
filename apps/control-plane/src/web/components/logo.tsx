import { WaypointsIcon } from "lucide-react";
import { m } from "@/paraglide/messages.js";

/** AirNode 标志：lucide 的 Waypoints 图标与名称 */
export function Logo() {
  return (
    <span className="flex items-center gap-2 font-heading text-base font-semibold">
      <WaypointsIcon className="size-5" />
      {m.app_name()}
    </span>
  );
}
