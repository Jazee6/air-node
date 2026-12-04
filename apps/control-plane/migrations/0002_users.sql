CREATE TABLE `node_group` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `node_group_member` (
	`group_id` text NOT NULL,
	`node_id` text NOT NULL,
	PRIMARY KEY(`group_id`, `node_id`),
	FOREIGN KEY (`group_id`) REFERENCES `node_group`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`node_id`) REFERENCES `node`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `node_group_member_node_idx` ON `node_group_member` (`node_id`);--> statement-breakpoint
CREATE TABLE `subscription_template` (
	`format` text PRIMARY KEY NOT NULL,
	`body` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `user` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`subscription_token` text NOT NULL,
	`proxy_credential` text NOT NULL,
	`quota_bytes` integer,
	`reset_cycle` text NOT NULL,
	`period_anchor` integer NOT NULL,
	`expires_at` integer,
	`disabled` integer DEFAULT false NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_subscription_token_unique` ON `user` (`subscription_token`);--> statement-breakpoint
CREATE UNIQUE INDEX `user_proxy_credential_unique` ON `user` (`proxy_credential`);--> statement-breakpoint
CREATE TABLE `user_node_group` (
	`user_id` text NOT NULL,
	`group_id` text NOT NULL,
	PRIMARY KEY(`user_id`, `group_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`group_id`) REFERENCES `node_group`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `user_node_group_group_idx` ON `user_node_group` (`group_id`);--> statement-breakpoint
ALTER TABLE `inbound` DROP COLUMN `test_credential`;