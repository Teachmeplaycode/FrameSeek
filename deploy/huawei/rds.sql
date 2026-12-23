-- Run once as the schema owner in a dedicated UTF-8 database.
CREATE SCHEMA IF NOT EXISTS frameseek;
REVOKE ALL ON SCHEMA frameseek FROM PUBLIC;
CREATE TABLE IF NOT EXISTS frameseek.snapshots (
    owner text NOT NULL CHECK (owner ~ '^[a-f0-9]{32}$'),
    id text NOT NULL CHECK (id ~ '^[a-f0-9]{32}$'),
    name text NOT NULL,
    size integer NOT NULL CHECK (size BETWEEN 1 AND 33554432),
    sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    created bigint NOT NULL,
    mode text NOT NULL DEFAULT 'local',
    target text NOT NULL DEFAULT '',
    PRIMARY KEY (owner, id),
    CHECK ((mode = 'local' AND target = '') OR (mode = 'obs' AND target ~ '^[a-f0-9]{64}$'))
);
GRANT USAGE ON SCHEMA frameseek TO frameseek_app;
GRANT SELECT, INSERT, UPDATE(mode, target), DELETE ON frameseek.snapshots TO frameseek_app;
