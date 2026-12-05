ALTER TABLE `certificate` ADD `dns_names` text;--> statement-breakpoint
ALTER TABLE `certificate` ADD `acme_directory` text;--> statement-breakpoint
ALTER TABLE `certificate` ADD `deployed_at` integer;--> statement-breakpoint
ALTER TABLE `inbound` ADD `cdn` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `node` ADD `dns_label` text;--> statement-breakpoint
ALTER TABLE `node` ADD `certificate_job_id` text;--> statement-breakpoint
ALTER TABLE `node` ADD `certificate_job_at` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `node_dns_label_unique` ON `node` (`dns_label`);--> statement-breakpoint
-- 已有节点补齐随机的 DNS 标识（8 位小写十六进制）
UPDATE `node` SET `dns_label` = lower(hex(randomblob(4))) WHERE `dns_label` IS NULL;
