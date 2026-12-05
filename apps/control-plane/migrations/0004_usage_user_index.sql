CREATE INDEX `usage_daily_user_idx` ON `usage_daily` (`user_id`,`day`);--> statement-breakpoint
CREATE INDEX `usage_hourly_user_idx` ON `usage_hourly` (`user_id`,`hour`);