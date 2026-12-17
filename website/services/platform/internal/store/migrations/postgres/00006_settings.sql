-- Settings: values the server keeps for itself, such as the instance id it
-- sends pb-assets with its garbage collection marks.

-- +goose Up
CREATE TABLE settings (
    key   TEXT NOT NULL PRIMARY KEY,
    value TEXT NOT NULL
);

-- +goose Down
DROP TABLE settings;
