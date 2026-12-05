ALTER TABLE `node` ADD `tuning` text DEFAULT '{"network":false,"resources":false,"timeSync":false,"firewall":false}' NOT NULL;--> statement-breakpoint
ALTER TABLE `node` ADD `tuning_generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `node` ADD `active_hops` text DEFAULT '[]' NOT NULL;