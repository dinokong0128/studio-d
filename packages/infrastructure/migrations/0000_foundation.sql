CREATE TABLE foundation (id integer PRIMARY KEY CHECK (id = 1));
--> statement-breakpoint
INSERT INTO foundation (id) VALUES (1);
