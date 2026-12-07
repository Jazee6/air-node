-- v1.0 Schema 优化：
-- 1. 重排 usage_period 主键为 (user_id, period_start, node_id)，使 billedByPeriod 的 (user_id, period_start) 查询走前缀查找
-- 2. 为 node_traffic_period / node_traffic_daily 补充 WITHOUT ROWID，减少 D1 写入行数
-- 3. 为高频过滤与定时清理列补充索引
CREATE TABLE `__new_usage_period` (
	`user_id` text NOT NULL,
	`node_id` text NOT NULL,
	`period_start` integer NOT NULL,
	`ledger_epoch` text NOT NULL,
	`raw_up` integer NOT NULL,
	`raw_down` integer NOT NULL,
	`billed_bytes` integer NOT NULL,
	PRIMARY KEY(`user_id`, `period_start`, `node_id`)
) WITHOUT ROWID;
--> statement-breakpoint
INSERT INTO `__new_usage_period` (`user_id`, `node_id`, `period_start`, `ledger_epoch`, `raw_up`, `raw_down`, `billed_bytes`)
SELECT `user_id`, `node_id`, `period_start`, `ledger_epoch`, `raw_up`, `raw_down`, `billed_bytes` FROM `usage_period`;
--> statement-breakpoint
DROP TABLE `usage_period`;
--> statement-breakpoint
ALTER TABLE `__new_usage_period` RENAME TO `usage_period`;
--> statement-breakpoint
CREATE TABLE `__new_node_traffic_period` (
	`node_id` text NOT NULL,
	`period_start` integer NOT NULL,
	`rx` integer NOT NULL,
	`tx` integer NOT NULL,
	`offset` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`node_id`, `period_start`),
	FOREIGN KEY (`node_id`) REFERENCES `node`(`id`) ON UPDATE no action ON DELETE cascade
) WITHOUT ROWID;
--> statement-breakpoint
INSERT INTO `__new_node_traffic_period` (`node_id`, `period_start`, `rx`, `tx`, `offset`, `updated_at`)
SELECT `node_id`, `period_start`, `rx`, `tx`, `offset`, `updated_at` FROM `node_traffic_period`;
--> statement-breakpoint
DROP TABLE `node_traffic_period`;
--> statement-breakpoint
ALTER TABLE `__new_node_traffic_period` RENAME TO `node_traffic_period`;
--> statement-breakpoint
CREATE TABLE `__new_node_traffic_daily` (
	`node_id` text NOT NULL,
	`day` integer NOT NULL,
	`rx` integer NOT NULL,
	`tx` integer NOT NULL,
	PRIMARY KEY(`node_id`, `day`),
	FOREIGN KEY (`node_id`) REFERENCES `node`(`id`) ON UPDATE no action ON DELETE cascade
) WITHOUT ROWID;
--> statement-breakpoint
INSERT INTO `__new_node_traffic_daily` (`node_id`, `day`, `rx`, `tx`)
SELECT `node_id`, `day`, `rx`, `tx` FROM `node_traffic_daily`;
--> statement-breakpoint
DROP TABLE `node_traffic_daily`;
--> statement-breakpoint
ALTER TABLE `__new_node_traffic_daily` RENAME TO `node_traffic_daily`;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `auth_challenge_expires_idx` ON `auth_challenge` (`expires_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `session_expires_idx` ON `session` (`expires_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `enrollment_token_expires_idx` ON `enrollment_token` (`expires_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `notification_delivery_created_idx` ON `notification_delivery` (`created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `notification_delivery_target_idx` ON `notification_delivery` (`target`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `events_node_idx` ON `events` (json_extract(`payload`, '$.nodeId'), `created_at`);
