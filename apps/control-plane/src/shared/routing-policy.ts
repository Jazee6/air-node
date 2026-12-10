import {
  isValidRoutingDomain,
  isValidRoutingIp,
  MAX_MATCH_ITEMS,
  ROUTING_PROTOCOLS,
  ROUTING_RULE_ACTIONS,
} from "@airnode/domain";
import * as v from "valibot";

export const RoutingPolicyInput = v.object({
  blockPrivate: v.boolean(),
  blockBittorrent: v.boolean(),
});
export type RoutingPolicyInput = v.InferOutput<typeof RoutingPolicyInput>;

/** 默认屏蔽内网与回环地址（architecture §8），BT 可选 */
export const DEFAULT_ROUTING_POLICY: RoutingPolicyInput = { blockPrivate: true, blockBittorrent: false };

const Id = v.pipe(v.string(), v.minLength(1), v.maxLength(64));
const Name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64), v.regex(/^[^\r\n]+$/));
const DomainMatchToken = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(256),
  v.check((s) => isValidRoutingDomain(s), "invalid_domain_match"),
);
const IpMatchToken = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(256),
  v.check((s) => isValidRoutingIp(s), "invalid_ip_match"),
);

/** 端口或端口范围列表，如 "80,443,1000-2000" */
const PortSpec = v.pipe(
  v.string(),
  v.trim(),
  v.maxLength(256),
  v.check((s) => {
    if (!s) return true;
    for (const part of s.split(",")) {
      const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(part.trim());
      if (!m) return false;
      const a = Number(m[1]);
      const b = m[2] ? Number(m[2]) : a;
      if (a < 1 || a > 65535 || b < 1 || b > 65535 || a > b) return false;
    }
    return true;
  }, "invalid_port_spec"),
);

export const RoutingRuleMatchInput = v.pipe(
  v.object({
    domains: v.optional(v.pipe(v.array(DomainMatchToken), v.maxLength(MAX_MATCH_ITEMS))),
    ips: v.optional(v.pipe(v.array(IpMatchToken), v.maxLength(MAX_MATCH_ITEMS))),
    ports: v.optional(PortSpec),
    protocols: v.optional(v.pipe(v.array(v.picklist(ROUTING_PROTOCOLS)), v.maxLength(16))),
    inboundIds: v.optional(v.pipe(v.array(Id), v.maxLength(64))),
  }),
  v.check(
    (m) =>
      (m.domains?.length ?? 0) > 0 ||
      (m.ips?.length ?? 0) > 0 ||
      Boolean(m.ports && m.ports.length > 0) ||
      (m.protocols?.length ?? 0) > 0 ||
      (m.inboundIds?.length ?? 0) > 0,
    "empty_match",
  ),
);
export type RoutingRuleMatchInput = v.InferOutput<typeof RoutingRuleMatchInput>;

const RoutingRuleBase = {
  /** null 或省略表示全局自定义规则；非空表示归属于该节点的节点级规则 */
  nodeId: v.optional(v.nullable(Id)),
  name: Name,
  enabled: v.optional(v.boolean(), true),
  priority: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(100000)), 100),
  match: RoutingRuleMatchInput,
  action: v.picklist(ROUTING_RULE_ACTIONS),
  outboundId: v.optional(v.nullable(Id)),
};

export const RoutingRuleInput = v.pipe(
  v.object(RoutingRuleBase),
  v.check((r) => (r.action === "outbound" ? Boolean(r.outboundId) : true), "outbound_required"),
  v.check((r) => (r.nodeId ? true : (r.match.inboundIds?.length ?? 0) === 0), "global_rule_no_inbound_match"),
);
export type RoutingRuleInput = v.InferOutput<typeof RoutingRuleInput>;

/** 更新路由规则输入：归属（global / nodeId）以现有记录为准，在路由处理器中校验 inboundIds */
export const RoutingRulePatchInput = v.pipe(
  v.object(RoutingRuleBase),
  v.check((r) => (r.action === "outbound" ? Boolean(r.outboundId) : true), "outbound_required"),
);
export type RoutingRulePatchInput = v.InferOutput<typeof RoutingRulePatchInput>;

export const RoutingRuleReorderInput = v.object({
  nodeId: v.nullable(Id),
  ids: v.pipe(v.array(Id), v.minLength(1), v.maxLength(200)),
});
export type RoutingRuleReorderInput = v.InferOutput<typeof RoutingRuleReorderInput>;

export const NodeDefaultOutboundInput = v.object({
  defaultOutboundId: v.nullable(Id),
});
export type NodeDefaultOutboundInput = v.InferOutput<typeof NodeDefaultOutboundInput>;
