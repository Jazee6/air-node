CREATE TABLE `certificate` (
	`id` text PRIMARY KEY NOT NULL,
	`node_id` text NOT NULL,
	`source` text NOT NULL,
	`hostname` text NOT NULL,
	`cert_pem` text NOT NULL,
	`fingerprint_sha256` text NOT NULL,
	`not_after` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `node`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `certificate_node_source_unique` ON `certificate` (`node_id`,`source`);--> statement-breakpoint
DROP INDEX `inbound_node_port_unique`;--> statement-breakpoint
ALTER TABLE `inbound` ADD `network` text DEFAULT 'tcp' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `inbound_node_network_port_unique` ON `inbound` (`node_id`,`network`,`port`);