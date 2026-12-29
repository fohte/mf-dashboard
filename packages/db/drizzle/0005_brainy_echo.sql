CREATE TABLE `group_cash_flow_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`period_id` integer NOT NULL,
	`mf_id` text NOT NULL,
	`type` text NOT NULL,
	`category` text,
	`sub_category` text,
	`is_transfer` integer NOT NULL,
	`is_excluded_from_calculation` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`period_id`) REFERENCES `group_cash_flow_periods`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mf_id`) REFERENCES `transactions`(`mf_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `group_cash_flow_items_period_mf_idx` ON `group_cash_flow_items` (`period_id`,`mf_id`);--> statement-breakpoint
CREATE INDEX `group_cash_flow_items_mf_id_idx` ON `group_cash_flow_items` (`mf_id`);--> statement-breakpoint
CREATE TABLE `group_cash_flow_periods` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`group_id` text NOT NULL,
	`month` text NOT NULL,
	`period_start` text NOT NULL,
	`period_end` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`group_id`) REFERENCES `groups`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `group_cash_flow_periods_group_month_idx` ON `group_cash_flow_periods` (`group_id`,`month`);