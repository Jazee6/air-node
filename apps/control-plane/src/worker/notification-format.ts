import type { Locale } from "../shared/settings.ts";

/** 聚合邮件单封最多展示的折叠明细条数 */
export const MAX_EMAIL_AGGREGATED_ITEMS = 50;
/** 聚合浏览器推送最多展示的折叠摘要行数 */
export const MAX_PUSH_AGGREGATED_LINES = 5;
/** Web Push 负载安全字节上限（严格低于 RFC 8291 4 KiB 加密后上限） */
export const MAX_PUSH_PAYLOAD_BYTES = 3500;

export type NotificationSeverity = "destructive" | "warning" | "success" | "neutral";

export type NotificationMessage = { title: string; body: string; url: string | null };

export type EmailMessage = { subject: string; text: string; html: string };

export type MessageContext = {
  locale: Locale;
  timezone: string;
  origin: string | null;
  adminPath: string;
  nodeNames: Map<string, string>;
  userNames: Map<string, string>;
};

export type NotificationEventInput = {
  id: string;
  type: string;
  payload: unknown;
  createdAt: number;
};

export type FoldedNotificationItem = {
  key: string;
  severity: NotificationSeverity;
  summary: string;
  detail: string | null;
  count: number;
  url: string | null;
  firstAt: number;
  lastAt: number;
};

export type FoldedWindow =
  | {
      kind: "single";
      severity: NotificationSeverity;
      title: string;
      body: string;
      detail: string | null;
      timeText: string;
      url: string | null;
    }
  | {
      kind: "aggregated";
      severity: NotificationSeverity;
      title: string;
      timeRangeText: string;
      totalCount: number;
      items: FoldedNotificationItem[];
      url: string | null;
    };

type RawPayload = {
  nodeId?: string;
  userId?: string;
  error?: string;
  activeIps?: number;
  limit?: number;
  cooldownSeconds?: number;
};

const TITLES: Record<Locale, Record<string, (node: string) => string>> = {
  zh: {
    "node.offline": (n) => `节点 ${n} 已离线`,
    "node.online": (n) => `节点 ${n} 已恢复在线`,
    "node.over_cap": (n) => `节点 ${n} 已超限，停止服务`,
    "node.cap_restored": (n) => `节点 ${n} 已解除超限`,
    "node.traffic_warning": (n) => `节点 ${n} 的节点流量已达上限的 90%`,
    "certificate.failed": (n) => `节点 ${n} 的证书签发失败`,
  },
  en: {
    "node.offline": (n) => `Node ${n} is offline`,
    "node.online": (n) => `Node ${n} is back online`,
    "node.over_cap": (n) => `Node ${n} reached its traffic cap and stopped serving`,
    "node.cap_restored": (n) => `Node ${n} is no longer over its traffic cap`,
    "node.traffic_warning": (n) => `Node ${n} has used 90% of its traffic cap`,
    "certificate.failed": (n) => `Certificate issuance failed for node ${n}`,
  },
};

const SEVERITY_BY_TYPE: Record<string, NotificationSeverity> = {
  "node.offline": "destructive",
  "node.online": "success",
  "node.over_cap": "destructive",
  "node.cap_restored": "success",
  "node.traffic_warning": "warning",
  "certificate.failed": "destructive",
  "user.ip_limit_exceeded": "warning",
};

const SEVERITY_RANK: Record<NotificationSeverity, number> = {
  destructive: 3,
  warning: 2,
  success: 1,
  neutral: 0,
};

const DOT_COLORS: Record<NotificationSeverity, string> = {
  destructive: "#dc2626",
  warning: "#d97706",
  success: "#16a34a",
  neutral: "#71717a",
};

export function formatNotificationTime(at: number, ctx: MessageContext): string {
  return new Intl.DateTimeFormat(ctx.locale === "zh" ? "zh-CN" : "en-US", {
    timeZone: ctx.timezone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(at);
}

function formatShortTime(at: number, ctx: MessageContext): string {
  return new Intl.DateTimeFormat(ctx.locale === "zh" ? "zh-CN" : "en-US", {
    timeZone: ctx.timezone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(at);
}

export function adminUrl(ctx: MessageContext, path: string): string | null {
  return ctx.origin ? `${ctx.origin}${ctx.adminPath}${path}` : null;
}

function parsePayload(payload: unknown): RawPayload {
  return (payload ?? {}) as RawPayload;
}

function nodeName(ctx: MessageContext, nodeId?: string): string {
  return nodeId ? (ctx.nodeNames.get(nodeId) ?? nodeId) : "";
}

function userName(ctx: MessageContext, userId?: string): string {
  return userId ? (ctx.userNames.get(userId) ?? userId) : "";
}

function singleEventContent(type: string, payload: unknown, at: number, ctx: MessageContext) {
  const p = parsePayload(payload);
  const node = nodeName(ctx, p.nodeId);
  const timeText = formatNotificationTime(at, ctx);
  const severity: NotificationSeverity = SEVERITY_BY_TYPE[type] ?? "neutral";
  if (type === "user.ip_limit_exceeded") {
    const user = userName(ctx, p.userId);
    const title =
      ctx.locale === "zh"
        ? `用户 ${user} 在节点 ${node} 触发在线 IP 上限`
        : `User ${user} exceeded online IP limit on node ${node}`;
    const detail =
      ctx.locale === "zh"
        ? `在线 IP ${p.activeIps ?? 0} / 上限 ${p.limit ?? 0}，暂停 ${p.cooldownSeconds ?? 60} 秒`
        : `${p.activeIps ?? 0} online IPs / limit ${p.limit ?? 0}, paused for ${p.cooldownSeconds ?? 60}s`;
    const url = adminUrl(ctx, p.userId ? `/users/${p.userId}` : p.nodeId ? `/nodes/${p.nodeId}` : "");
    return { severity, title, detail, timeText, body: [timeText, detail].join("\n"), url };
  }
  const title = TITLES[ctx.locale][type]?.(node) ?? type;
  const detail = p.error ?? null;
  const lines = detail ? [timeText, detail] : [timeText];
  const url = adminUrl(ctx, p.nodeId ? `/nodes/${p.nodeId}` : "");
  return { severity, title, detail, timeText, body: lines.join("\n"), url };
}

/** 单条事件渲染（保持既有 API 兼容） */
export function renderMessage(type: string, payload: unknown, at: number, ctx: MessageContext): NotificationMessage {
  const { title, body, url } = singleEventContent(type, payload, at, ctx);
  return { title, body, url };
}

/**
 * 推导窗口内主跳转链接（architecture §5.6）：
 * - 全部事件归属同一用户 → 用户详情页；
 * - 全部事件归属同一节点 → 节点详情页；
 * - 跨实体 → 管理总览页。
 */
export function deriveWindowUrl(events: readonly NotificationEventInput[], ctx: MessageContext): string | null {
  if (events.length === 0) return adminUrl(ctx, "");
  const userIds = new Set<string>();
  const nodeIds = new Set<string>();
  let allUserEvents = true;
  let allHaveNode = true;
  for (const e of events) {
    const p = parsePayload(e.payload);
    if (e.type === "user.ip_limit_exceeded" && p.userId) {
      userIds.add(p.userId);
    } else {
      allUserEvents = false;
    }
    if (p.nodeId) nodeIds.add(p.nodeId);
    else allHaveNode = false;
  }
  if (allUserEvents && userIds.size === 1) {
    return adminUrl(ctx, `/users/${[...userIds][0]!}`);
  }
  if (allHaveNode && nodeIds.size === 1) {
    return adminUrl(ctx, `/nodes/${[...nodeIds][0]!}`);
  }
  return adminUrl(ctx, "");
}

/**
 * 事件窗口折叠纯函数（ADR-0009、architecture §5.6）：
 * - 窗口内仅 1 条事件：直接退化为普通单条通知，不包裹聚合外壳；
 * - 多条事件：按实体/类型折叠（同节点离线+恢复、超限+解除等配对翻转汇总保留次数，不静默抵消；
 *   同类重复事件合并计数），推导同实体/跨实体跳转链接。
 */
export function foldNotificationEvents(
  rawEvents: readonly NotificationEventInput[],
  ctx: MessageContext,
): FoldedWindow {
  const events = [...rawEvents].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (events.length === 1) {
    const only = events[0]!;
    const single = singleEventContent(only.type, only.payload, only.createdAt, ctx);
    return {
      kind: "single",
      severity: single.severity,
      title: single.title,
      body: single.body,
      detail: single.detail,
      timeText: single.timeText,
      url: single.url,
    };
  }

  type GroupBucket = {
    key: string;
    kind: "connectivity" | "cap" | "single_type";
    type: string;
    nodeId?: string;
    userId?: string;
    events: NotificationEventInput[];
  };

  const buckets = new Map<string, GroupBucket>();
  const getOrCreate = (key: string, init: Omit<GroupBucket, "events">): GroupBucket => {
    let b = buckets.get(key);
    if (!b) {
      b = { ...init, events: [] };
      buckets.set(key, b);
    }
    return b;
  };

  for (const ev of events) {
    const p = parsePayload(ev.payload);
    if ((ev.type === "node.offline" || ev.type === "node.online") && p.nodeId) {
      getOrCreate(`conn:${p.nodeId}`, {
        key: `conn:${p.nodeId}`,
        kind: "connectivity",
        type: ev.type,
        nodeId: p.nodeId,
      }).events.push(ev);
    } else if ((ev.type === "node.over_cap" || ev.type === "node.cap_restored") && p.nodeId) {
      getOrCreate(`cap:${p.nodeId}`, {
        key: `cap:${p.nodeId}`,
        kind: "cap",
        type: ev.type,
        nodeId: p.nodeId,
      }).events.push(ev);
    } else if (ev.type === "user.ip_limit_exceeded") {
      const k = `iplimit:${p.userId ?? ""}:${p.nodeId ?? ""}`;
      getOrCreate(k, { key: k, kind: "single_type", type: ev.type, nodeId: p.nodeId, userId: p.userId }).events.push(
        ev,
      );
    } else {
      const k = `type:${ev.type}:${p.nodeId ?? ""}:${p.userId ?? ""}`;
      getOrCreate(k, { key: k, kind: "single_type", type: ev.type, nodeId: p.nodeId, userId: p.userId }).events.push(
        ev,
      );
    }
  }

  const items: FoldedNotificationItem[] = [];
  for (const b of buckets.values()) {
    const first = b.events[0]!;
    const last = b.events.at(-1)!;
    const count = b.events.length;
    const node = nodeName(ctx, b.nodeId);

    if (b.kind === "connectivity") {
      const offlineCount = b.events.filter((e) => e.type === "node.offline").length;
      const onlineCount = b.events.filter((e) => e.type === "node.online").length;
      const url = adminUrl(ctx, `/nodes/${b.nodeId}`);
      if (offlineCount > 0 && onlineCount > 0) {
        const endedOnline = last.type === "node.online";
        const summary =
          ctx.locale === "zh"
            ? endedOnline
              ? `节点 ${node} 离线后已恢复（离线 ${offlineCount} 次，恢复 ${onlineCount} 次）`
              : `节点 ${node} 恢复后再次离线（离线 ${offlineCount} 次，恢复 ${onlineCount} 次）`
            : endedOnline
              ? `Node ${node} went offline and recovered (${offlineCount} offline, ${onlineCount} online)`
              : `Node ${node} flapped and is offline (${offlineCount} offline, ${onlineCount} online)`;
        items.push({
          key: b.key,
          severity: endedOnline ? "warning" : "destructive",
          summary,
          detail: null,
          count,
          url,
          firstAt: first.createdAt,
          lastAt: last.createdAt,
        });
      } else {
        const onlyType = offlineCount > 0 ? "node.offline" : "node.online";
        const baseTitle = TITLES[ctx.locale][onlyType]!(node);
        items.push({
          key: b.key,
          severity: SEVERITY_BY_TYPE[onlyType]!,
          summary: count > 1 ? `${baseTitle} ×${count}` : baseTitle,
          detail: null,
          count,
          url,
          firstAt: first.createdAt,
          lastAt: last.createdAt,
        });
      }
      continue;
    }

    if (b.kind === "cap") {
      const overCount = b.events.filter((e) => e.type === "node.over_cap").length;
      const restoredCount = b.events.filter((e) => e.type === "node.cap_restored").length;
      const url = adminUrl(ctx, `/nodes/${b.nodeId}`);
      if (overCount > 0 && restoredCount > 0) {
        const endedRestored = last.type === "node.cap_restored";
        const summary =
          ctx.locale === "zh"
            ? endedRestored
              ? `节点 ${node} 超限后已解除（超限 ${overCount} 次，解除 ${restoredCount} 次）`
              : `节点 ${node} 解除后再次超限（超限 ${overCount} 次，解除 ${restoredCount} 次）`
            : endedRestored
              ? `Node ${node} reached traffic cap and recovered (${overCount} over cap, ${restoredCount} restored)`
              : `Node ${node} recovered and hit traffic cap again (${overCount} over cap, ${restoredCount} restored)`;
        items.push({
          key: b.key,
          severity: endedRestored ? "warning" : "destructive",
          summary,
          detail: null,
          count,
          url,
          firstAt: first.createdAt,
          lastAt: last.createdAt,
        });
      } else {
        const onlyType = overCount > 0 ? "node.over_cap" : "node.cap_restored";
        const baseTitle = TITLES[ctx.locale][onlyType]!(node);
        items.push({
          key: b.key,
          severity: SEVERITY_BY_TYPE[onlyType]!,
          summary: count > 1 ? `${baseTitle} ×${count}` : baseTitle,
          detail: null,
          count,
          url,
          firstAt: first.createdAt,
          lastAt: last.createdAt,
        });
      }
      continue;
    }

    const latest = singleEventContent(b.type, last.payload, last.createdAt, ctx);
    items.push({
      key: b.key,
      severity: latest.severity,
      summary: count > 1 ? `${latest.title} ×${count}` : latest.title,
      detail: latest.detail,
      count,
      url: latest.url,
      firstAt: first.createdAt,
      lastAt: last.createdAt,
    });
  }

  let severity: NotificationSeverity = "neutral";
  for (const item of items) {
    if (SEVERITY_RANK[item.severity] > SEVERITY_RANK[severity]) severity = item.severity;
  }

  const firstAt = events[0]!.createdAt;
  const lastAt = events.at(-1)!.createdAt;
  const timeRangeText =
    firstAt === lastAt
      ? formatNotificationTime(firstAt, ctx)
      : `${formatNotificationTime(firstAt, ctx)} – ${formatShortTime(lastAt, ctx)}`;

  const title =
    ctx.locale === "zh"
      ? `AirNode 聚合通知（${events.length} 条事件）`
      : `AirNode aggregated notification (${events.length} events)`;

  return {
    kind: "aggregated",
    severity,
    title,
    timeRangeText,
    totalCount: events.length,
    items,
    url: deriveWindowUrl(events, ctx),
  };
}

// ---------------- 浏览器推送排版 ----------------

const encoder = new TextEncoder();

function moreLine(remaining: number, locale: Locale): string {
  return locale === "zh" ? `以及其余 ${remaining} 项` : `and ${remaining} more`;
}

/** 渲染浏览器推送负载：聚合时最多 5 行折叠摘要 + 其余计数，严格确保 JSON ≤ 4 KiB */
export function renderPushPayload(events: readonly NotificationEventInput[], ctx: MessageContext): NotificationMessage {
  const folded = foldNotificationEvents(events, ctx);
  if (folded.kind === "single") {
    return fitPushPayload({ title: folded.title, body: folded.body, url: folded.url });
  }
  const visible = folded.items.slice(0, MAX_PUSH_AGGREGATED_LINES);
  const remaining = folded.items.length - visible.length;
  const lines = visible.map((item) => `• ${item.summary}`);
  if (remaining > 0) lines.push(moreLine(remaining, ctx.locale));
  return fitPushPayload({ title: folded.title, body: lines.join("\n"), url: folded.url });
}

function fitPushPayload(message: NotificationMessage): NotificationMessage {
  if (encoder.encode(JSON.stringify(message)).byteLength <= MAX_PUSH_PAYLOAD_BYTES) return message;
  // 按 UTF-8 字节逐字符安全裁剪 body，确保总负载始终低于 4 KiB
  let body = message.body;
  while (
    body.length > 0 &&
    encoder.encode(JSON.stringify({ ...message, body: `${body}…` })).byteLength > MAX_PUSH_PAYLOAD_BYTES
  ) {
    body = body.slice(0, Math.max(0, Math.floor(body.length * 0.8) - 1));
  }
  return { ...message, body: body.length > 0 ? `${body}…` : "" };
}

export function renderTestPushPayload(ctx: MessageContext, now = Date.now()): NotificationMessage {
  return {
    title: ctx.locale === "zh" ? "AirNode 测试通知" : "AirNode test notification",
    body: formatNotificationTime(now, ctx),
    url: adminUrl(ctx, "/settings/notifications"),
  };
}

// ---------------- 卡片式 HTML 邮件模板（与站点极简中性 shadcn 风格一致） ----------------

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function statusDotHtml(severity: NotificationSeverity): string {
  const color = DOT_COLORS[severity];
  return `<span style="display:inline-block;width:8px;height:8px;border-radius:9999px;background-color:${color};vertical-align:middle;margin-right:8px;"></span>`;
}

function renderEmailCard(opts: {
  locale: Locale;
  severity: NotificationSeverity;
  title: string;
  subtitle: string;
  contentHtml: string;
  ctaUrl: string | null;
  ctaLabel: string;
}): string {
  const buttonHtml = opts.ctaUrl
    ? `<div style="margin-top:20px;"><a href="${escapeHtml(opts.ctaUrl)}" style="display:inline-block;background-color:#18181b;color:#fafafa;text-decoration:none;font-size:13px;font-weight:500;line-height:1;padding:10px 16px;border-radius:8px;">${escapeHtml(opts.ctaLabel)}</a></div>`
    : "";
  const footerNote =
    opts.locale === "zh"
      ? "此邮件由 AirNode 自动发送给管理员。"
      : "Sent automatically by AirNode to the administrator.";

  return `<!DOCTYPE html>
<html lang="${opts.locale}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;color:#09090b;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f4f5;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background-color:#ffffff;border:1px solid #e4e4e7;border-radius:12px;">
          <tr>
            <td style="padding:24px;">
              <div style="font-size:12px;font-weight:600;letter-spacing:0.04em;color:#71717a;text-transform:uppercase;margin-bottom:10px;">AirNode</div>
              <h1 style="margin:0 0 6px 0;font-size:18px;line-height:1.4;font-weight:600;color:#09090b;">${statusDotHtml(opts.severity)}${escapeHtml(opts.title)}</h1>
              <div style="font-size:13px;line-height:1.5;color:#71717a;">${escapeHtml(opts.subtitle)}</div>
              ${opts.contentHtml}
              ${buttonHtml}
            </td>
          </tr>
        </table>
        <div style="max-width:560px;margin-top:16px;font-size:12px;color:#71717a;text-align:center;">${escapeHtml(footerNote)}</div>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/** 渲染通知邮件（单条事件与聚合事件共用极简卡片模板，保留纯文本 text 回退） */
export function renderEmailPayload(events: readonly NotificationEventInput[], ctx: MessageContext): EmailMessage {
  const folded = foldNotificationEvents(events, ctx);
  const zh = ctx.locale === "zh";

  if (folded.kind === "single") {
    const contentHtml = folded.detail
      ? `<div style="margin-top:16px;padding:12px 14px;background-color:#fafafa;border:1px solid #e4e4e7;border-radius:8px;font-size:13px;line-height:1.5;color:#27272a;word-break:break-word;">${escapeHtml(folded.detail).replaceAll("\n", "<br>")}</div>`
      : "";
    const text = folded.url ? `${folded.title}\n${folded.body}\n\n${folded.url}` : `${folded.title}\n${folded.body}`;
    const html = renderEmailCard({
      locale: ctx.locale,
      severity: folded.severity,
      title: folded.title,
      subtitle: folded.timeText,
      contentHtml,
      ctaUrl: folded.url,
      ctaLabel: zh ? "查看详情" : "View details",
    });
    return { subject: folded.title, text, html };
  }

  const visible = folded.items.slice(0, MAX_EMAIL_AGGREGATED_ITEMS);
  const remaining = folded.items.length - visible.length;
  const viewLinkText = zh ? "查看" : "View";

  const rowsHtml = visible
    .map((item, idx) => {
      const border = idx > 0 ? "border-top:1px solid #f4f4f5;" : "";
      const detailHtml = item.detail
        ? `<div style="margin-top:4px;font-size:12px;line-height:1.5;color:#71717a;word-break:break-word;">${escapeHtml(item.detail)}</div>`
        : "";
      const linkCell = item.url
        ? `<td align="right" valign="top" style="padding:10px 0 10px 12px;${border}white-space:nowrap;"><a href="${escapeHtml(item.url)}" style="font-size:12px;font-weight:500;color:#18181b;text-decoration:underline;">${escapeHtml(viewLinkText)}</a></td>`
        : `<td style="padding:10px 0;${border}"></td>`;
      return `<tr>
        <td valign="top" style="padding:10px 0;${border}font-size:13px;line-height:1.5;color:#18181b;">
          <div>${statusDotHtml(item.severity)}<span>${escapeHtml(item.summary)}</span></div>
          ${detailHtml}
        </td>
        ${linkCell}
      </tr>`;
    })
    .join("");

  const overflowHtml =
    remaining > 0
      ? `<div style="margin-top:8px;padding-top:10px;border-top:1px solid #f4f4f5;font-size:12px;color:#71717a;">${escapeHtml(moreLine(remaining, ctx.locale))}</div>`
      : "";

  const contentHtml = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px;border-top:1px solid #e4e4e7;">${rowsHtml}</table>${overflowHtml}`;

  const textLines = [
    folded.title,
    folded.timeRangeText,
    "",
    ...visible.map((item) => {
      const base = `- ${item.summary}${item.detail ? ` (${item.detail})` : ""}`;
      return item.url ? `${base}\n  ${item.url}` : base;
    }),
  ];
  if (remaining > 0) textLines.push(`- ${moreLine(remaining, ctx.locale)}`);
  if (folded.url) textLines.push("", folded.url);

  const isOverview = folded.url === adminUrl(ctx, "");
  const ctaLabel = isOverview ? (zh ? "打开管理总览" : "Open overview") : zh ? "查看详情" : "View details";

  const html = renderEmailCard({
    locale: ctx.locale,
    severity: folded.severity,
    title: folded.title,
    subtitle: folded.timeRangeText,
    contentHtml,
    ctaUrl: folded.url,
    ctaLabel,
  });

  return { subject: folded.title, text: textLines.join("\n"), html };
}

/** 渲染测试通知邮件（同样使用卡片式内联 HTML 模板） */
export function renderTestEmailPayload(ctx: MessageContext, now = Date.now()): EmailMessage {
  const zh = ctx.locale === "zh";
  const title = zh ? "AirNode 测试通知" : "AirNode test notification";
  const timeText = formatNotificationTime(now, ctx);
  const bodyNote = zh
    ? "如果您收到此邮件，说明邮件通知渠道配置正常。"
    : "If you received this email, your email notification channel is configured correctly.";
  const url = adminUrl(ctx, "/settings/notifications");
  const contentHtml = `<div style="margin-top:16px;padding:12px 14px;background-color:#fafafa;border:1px solid #e4e4e7;border-radius:8px;font-size:13px;line-height:1.5;color:#27272a;">${escapeHtml(bodyNote)}</div>`;
  const text = url ? `${title}\n${timeText}\n\n${bodyNote}\n\n${url}` : `${title}\n${timeText}\n\n${bodyNote}`;
  const html = renderEmailCard({
    locale: ctx.locale,
    severity: "success",
    title,
    subtitle: timeText,
    contentHtml,
    ctaUrl: url,
    ctaLabel: zh ? "通知设置" : "Notification settings",
  });
  return { subject: title, text, html };
}
