import * as v from "valibot";

/** 可以发送通知的事件（只发给管理员，ADR-0009） */
export const NOTIFICATION_EVENT_TYPES = [
  "node.offline",
  "node.online",
  "node.over_cap",
  "node.cap_restored",
  "node.traffic_warning",
  "certificate.failed",
  "user.ip_limit_exceeded",
] as const;
export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number];

export const NOTIFICATION_CHANNELS = ["email", "push"] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const EmailAddress = v.pipe(
  v.string(),
  v.trim(),
  v.maxLength(254),
  v.check((s) => s === "" || EMAIL_PATTERN.test(s), "invalid_email"),
);

export const NotificationSettings = v.pipe(
  v.object({
    /** 所有通知渠道共用的事件选择 */
    events: v.array(v.picklist(NOTIFICATION_EVENT_TYPES)),
    /** 全局聚合通知开关（默认开启）：5 分钟窗口内按渠道折叠合并发送（ADR-0009） */
    aggregate: v.optional(v.boolean(), true),
    email: v.object({ enabled: v.boolean(), to: EmailAddress, from: EmailAddress }),
    push: v.object({ enabled: v.boolean() }),
  }),
  v.forward(
    v.check((s) => !s.email.enabled || (s.email.to !== "" && s.email.from !== ""), "email_required"),
    ["email", "to"],
  ),
);
export type NotificationSettings = v.InferOutput<typeof NotificationSettings>;

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  events: [...NOTIFICATION_EVENT_TYPES],
  aggregate: true,
  email: { enabled: false, to: "", from: "" },
  push: { enabled: false },
};

/** 渠道最近一次投递失败；投递成功后清除 */
export type ChannelFailure = { error: string; at: number };
export type NotificationStatus = Record<NotificationChannel, ChannelFailure | null>;
