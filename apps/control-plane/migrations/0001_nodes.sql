CREATE TABLE `enrollment_token` (
	`token_hash` text PRIMARY KEY NOT NULL,
	`node_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `node`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `enrollment_token_node_idx` ON `enrollment_token` (`node_id`);--> statement-breakpoint
CREATE TABLE `inbound` (
	`id` text PRIMARY KEY NOT NULL,
	`node_id` text NOT NULL,
	`name` text NOT NULL,
	`protocol` text NOT NULL,
	`port` integer NOT NULL,
	`transport` text NOT NULL,
	`security` text NOT NULL,
	`flow` text NOT NULL,
	`test_credential` text,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `node`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `inbound_node_port_unique` ON `inbound` (`node_id`,`port`);--> statement-breakpoint
CREATE TABLE `node` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`hostname` text,
	`public_ip` text,
	`traffic_multiplier` real DEFAULT 1 NOT NULL,
	`agent_public_key` text,
	`enrolled_at` integer,
	`last_seen_at` integer,
	`agent_version` text,
	`xray_version` text,
	`os` text,
	`arch` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
