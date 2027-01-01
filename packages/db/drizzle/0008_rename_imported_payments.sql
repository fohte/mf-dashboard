CREATE TABLE `imported_payments` (
	`source_transaction_id` integer PRIMARY KEY NOT NULL,
	`money_forward_transaction_id` text,
	`payment_date` text NOT NULL,
	`payment_description` text NOT NULL,
	`payment_amount` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
INSERT INTO `imported_payments` (
	`source_transaction_id`,
	`money_forward_transaction_id`,
	`payment_date`,
	`payment_description`,
	`payment_amount`,
	`created_at`,
	`updated_at`
)
SELECT
	`crawlers_transaction_id`,
	`money_forward_transaction_id`,
	`payment_date`,
	`payment_description`,
	`payment_amount`,
	`created_at`,
	`updated_at`
FROM `paseli_payments`;
--> statement-breakpoint
DROP TABLE `paseli_payments`;
--> statement-breakpoint
CREATE UNIQUE INDEX `imported_payments_money_forward_transaction_id_unique` ON `imported_payments` (`money_forward_transaction_id`);
