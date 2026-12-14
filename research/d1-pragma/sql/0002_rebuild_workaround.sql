-- void:allow-destructive
-- circle-ledger で使った回避策の形：parent を指す child を先に写して消し、parent を作り直してから child を戻す
CREATE TABLE `__old_child` AS SELECT * FROM `child`;--> statement-breakpoint
DROP TABLE `child`;--> statement-breakpoint
CREATE TABLE `__new_parent` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`note` text
);
--> statement-breakpoint
INSERT INTO `__new_parent`("id", "name") SELECT "id", "name" FROM `parent`;--> statement-breakpoint
DROP TABLE `parent`;--> statement-breakpoint
ALTER TABLE `__new_parent` RENAME TO `parent`;--> statement-breakpoint
CREATE TABLE `child` (
	`id` text PRIMARY KEY NOT NULL,
	`parent_id` text NOT NULL,
	FOREIGN KEY (`parent_id`) REFERENCES `parent`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `child`("id", "parent_id") SELECT "id", "parent_id" FROM `__old_child`;--> statement-breakpoint
DROP TABLE `__old_child`;
