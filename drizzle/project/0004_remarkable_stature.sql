CREATE TABLE `todo_backlink` (
	`versionId` text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE `todo` (
	`docId` text PRIMARY KEY NOT NULL,
	`versionId` text NOT NULL,
	`originalVersionId` text NOT NULL,
	`schemaName` text NOT NULL,
	`createdAt` text NOT NULL,
	`updatedAt` text NOT NULL,
	`links` text NOT NULL,
	`deleted` integer NOT NULL,
	`title` text NOT NULL,
	`done` integer NOT NULL,
	`notes` text,
	`dueDate` text,
	`forks` text NOT NULL
);
