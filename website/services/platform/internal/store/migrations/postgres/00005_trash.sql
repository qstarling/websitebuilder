-- The trash: a user's deleted projects, latest deleted first, until they are
-- restored or purged.

-- +goose Up
CREATE INDEX projects_trash ON projects (owner_id, deleted_at, id) WHERE deleted_at IS NOT NULL;

-- +goose Down
DROP INDEX projects_trash;
