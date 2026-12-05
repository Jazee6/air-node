CREATE TABLE `node_traffic_daily` (
	`node_id` text NOT NULL,
	`day` integer NOT NULL,
	`rx` integer NOT NULL,
	`tx` integer NOT NULL,
	PRIMARY KEY(`node_id`, `day`),
	FOREIGN KEY (`node_id`) REFERENCES `node`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `node_traffic_period` (
	`node_id` text NOT NULL,
	`period_start` integer NOT NULL,
	`rx` integer NOT NULL,
	`tx` integer NOT NULL,
	`offset` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`node_id`, `period_start`),
	FOREIGN KEY (`node_id`) REFERENCES `node`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `node` ADD `traffic_cap_bytes` integer;--> statement-breakpoint
ALTER TABLE `node` ADD `traffic_direction` text DEFAULT 'out' NOT NULL;--> statement-breakpoint
ALTER TABLE `node` ADD `traffic_reset_cycle` text DEFAULT '{"type":"monthly","day":1}' NOT NULL;--> statement-breakpoint
ALTER TABLE `node` ADD `traffic_period_anchor` integer;--> statement-breakpoint
ALTER TABLE `node` ADD `traffic_calibration` text;