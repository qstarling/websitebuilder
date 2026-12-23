-- Audit events by kind and time: each write that may name assets looks up
-- the asset garbage collection's recent marks (assetgc.LostMarks).

-- +goose Up
CREATE INDEX audit_events_kind ON audit_events (kind, created_at);

-- +goose Down
DROP INDEX audit_events_kind;
