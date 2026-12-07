-- Retention: an old autosave keeps its revision row, but its document may be
-- pruned, leaving the blob row empty with pruned_at set. Revisions are not
-- changed: their table and its append-only trigger stay as they are.

-- +goose Up
ALTER TABLE document_blobs ADD COLUMN pruned_at TIMESTAMPTZ;
CREATE INDEX revisions_kind ON revisions (kind, created_at);

-- +goose Down
DROP INDEX revisions_kind;
ALTER TABLE document_blobs DROP COLUMN pruned_at;
