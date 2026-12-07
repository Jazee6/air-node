-- V2-M1: 自定义出站、分层路由策略与节点默认出站（纯增量迁移，兼容 v1.0.0）
CREATE TABLE `outbound` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`config` text NOT NULL,
	`target_node_id` text,
	`target_inbound_id` text,
	`relay_credential` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`target_node_id`) REFERENCES `node`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`target_inbound_id`) REFERENCES `inbound`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `outbound_target_node_idx` ON `outbound` (`target_node_id`);
--> statement-breakpoint
CREATE INDEX `outbound_target_inbound_idx` ON `outbound` (`target_inbound_id`);
--> statement-breakpoint
CREATE TABLE `routing_rule` (
	`id` text PRIMARY KEY NOT NULL,
	`node_id` text,
	`name` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`priority` integer DEFAULT 100 NOT NULL,
	`match` text NOT NULL,
	`action` text NOT NULL,
	`outbound_id` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `node`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`outbound_id`) REFERENCES `outbound`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `routing_rule_node_priority_idx` ON `routing_rule` (`node_id`, `priority`);
--> statement-breakpoint
CREATE INDEX `routing_rule_outbound_idx` ON `routing_rule` (`outbound_id`);
--> statement-breakpoint
ALTER TABLE `node` ADD COLUMN `default_outbound_id` text REFERENCES `outbound`(`id`) ON UPDATE no action ON DELETE restrict;
--> statement-breakpoint
CREATE INDEX `node_default_outbound_idx` ON `node` (`default_outbound_id`);
