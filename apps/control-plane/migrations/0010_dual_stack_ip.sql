ALTER TABLE `node` ADD `public_ipv4` text;--> statement-breakpoint
ALTER TABLE `node` ADD `public_ipv6` text;--> statement-breakpoint
ALTER TABLE `node` ADD `dns_synced_zone` text;--> statement-breakpoint
UPDATE `node` SET `public_ipv4` = `public_ip` WHERE `public_ip` IS NOT NULL AND instr(`public_ip`, ':') = 0;--> statement-breakpoint
UPDATE `node` SET `public_ipv6` = `public_ip` WHERE `public_ip` IS NOT NULL AND instr(`public_ip`, ':') > 0;--> statement-breakpoint
ALTER TABLE `node` DROP COLUMN `public_ip`;