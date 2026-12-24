-- Track automatically forwarded copies to prevent forwarding loops.
ALTER TABLE emails ADD COLUMN auto_forwarded INTEGER NOT NULL DEFAULT 0;
