CREATE TABLE `paseli_payments` (
	`crawlers_transaction_id` integer PRIMARY KEY NOT NULL,
	`money_forward_transaction_id` text,
	`payment_date` text NOT NULL,
	`payment_description` text NOT NULL,
	`payment_amount` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `paseli_payments_money_forward_transaction_id_unique` ON `paseli_payments` (`money_forward_transaction_id`);
