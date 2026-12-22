-- Add board-level Google Drive location hints and searchable entry attachments.

ALTER TABLE boards ADD COLUMN drive_url TEXT NOT NULL DEFAULT '';
ALTER TABLE boards ADD COLUMN drive_folder_hint TEXT NOT NULL DEFAULT '';

ALTER TABLE entries ADD COLUMN attachments_text TEXT NOT NULL DEFAULT '';

DROP TRIGGER IF EXISTS trg_entries_ai;
DROP TRIGGER IF EXISTS trg_entries_au;
DROP TRIGGER IF EXISTS trg_entries_ad;
DROP TABLE IF EXISTS entries_fts;

CREATE VIRTUAL TABLE entries_fts USING fts5(
	entry_id UNINDEXED,
	board_id UNINDEXED,
	kind UNINDEXED,
	title,
	body,
	attachments,
	tokenize = 'porter unicode61'
);

INSERT INTO entries_fts(entry_id, board_id, kind, title, body, attachments)
SELECT id, board_id, kind, title, body, attachments_text
FROM entries
WHERE status NOT IN ('draft', 'deleted');

CREATE TRIGGER trg_entries_ai
AFTER INSERT ON entries
WHEN NEW.status NOT IN ('draft', 'deleted')
BEGIN
	INSERT INTO entries_fts(entry_id, board_id, kind, title, body, attachments)
	VALUES (NEW.id, NEW.board_id, NEW.kind, NEW.title, NEW.body, NEW.attachments_text);
END;

CREATE TRIGGER trg_entries_au
AFTER UPDATE ON entries
BEGIN
	DELETE FROM entries_fts WHERE entry_id = OLD.id;
	INSERT INTO entries_fts(entry_id, board_id, kind, title, body, attachments)
	SELECT NEW.id, NEW.board_id, NEW.kind, NEW.title, NEW.body, NEW.attachments_text
	WHERE NEW.status NOT IN ('draft', 'deleted');
END;

CREATE TRIGGER trg_entries_ad
AFTER DELETE ON entries
BEGIN
	DELETE FROM entries_fts WHERE entry_id = OLD.id;
END;
