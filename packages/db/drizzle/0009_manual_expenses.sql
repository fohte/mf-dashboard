CREATE TABLE `manual_expenses` (
	`request_id` text PRIMARY KEY NOT NULL,
	`input_date` text,
	`date` text NOT NULL,
	`amount` integer NOT NULL,
	`description` text NOT NULL,
	`source` text NOT NULL,
	`category` text,
	`sub_category` text,
	`allow_duplicate` integer NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`candidates` text,
	`previous_mf_ids` text,
	`mf_id` text,
	`category_status` text NOT NULL,
	`sync_status` text NOT NULL,
	`queued_at` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `manual_expenses_mf_id_unique` ON `manual_expenses` (`mf_id`);