ALTER TABLE `paseli_payments` RENAME TO `imported_payments`;
--> statement-breakpoint
ALTER TABLE `imported_payments` RENAME COLUMN `crawlers_transaction_id` TO `source_transaction_id`;
--> statement-breakpoint
DROP INDEX `paseli_payments_money_forward_transaction_id_unique`;
--> statement-breakpoint
CREATE UNIQUE INDEX `imported_payments_money_forward_transaction_id_unique` ON `imported_payments` (`money_forward_transaction_id`);
