-- 手工追加 WITHOUT ROWID（drizzle-kit 不支持）：复合主键即聚簇索引，每次写入只计 1 行
CREATE TABLE `usage_daily` (
	`day` integer NOT NULL,
	`user_id` text NOT NULL,
	`node_id` text NOT NULL,
	`raw_bytes` integer NOT NULL,
	`billed_bytes` integer NOT NULL,
	PRIMARY KEY(`day`, `user_id`, `node_id`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `usage_hourly` (
	`hour` integer NOT NULL,
	`user_id` text NOT NULL,
	`node_id` text NOT NULL,
	`raw_bytes` integer NOT NULL,
	`billed_bytes` integer NOT NULL,
	PRIMARY KEY(`hour`, `user_id`, `node_id`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `usage_period` (
	`user_id` text NOT NULL,
	`node_id` text NOT NULL,
	`period_start` integer NOT NULL,
	`ledger_epoch` text NOT NULL,
	`raw_up` integer NOT NULL,
	`raw_down` integer NOT NULL,
	`billed_bytes` integer NOT NULL,
	PRIMARY KEY(`user_id`, `node_id`, `period_start`)
) WITHOUT ROWID;
