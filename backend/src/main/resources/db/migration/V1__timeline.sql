CREATE TABLE timeline_projects (
    id text PRIMARY KEY,
    owner_account text NOT NULL
);

CREATE TABLE timeline_episodes (
    id text PRIMARY KEY,
    project_id text NOT NULL REFERENCES timeline_projects(id),
    episode_revision_id text NOT NULL,
    title text NOT NULL
);

CREATE TABLE timeline_shot_revisions (
    episode_id text NOT NULL REFERENCES timeline_episodes(id),
    id text NOT NULL,
    shot_id text NOT NULL,
    PRIMARY KEY (episode_id, id)
);

CREATE TABLE timeline_media_versions (
    episode_id text NOT NULL REFERENCES timeline_episodes(id),
    id text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('video', 'audio')),
    length bigint NOT NULL CHECK (length > 0),
    PRIMARY KEY (episode_id, id)
);

CREATE TABLE timeline_revisions (
    episode_id text NOT NULL REFERENCES timeline_episodes(id),
    revision_id uuid NOT NULL,
    parent_id uuid,
    episode_revision_id text NOT NULL,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    schema_version integer NOT NULL CHECK (schema_version > 0),
    payload jsonb NOT NULL,
    hash char(64) NOT NULL,
    PRIMARY KEY (episode_id, revision_id),
    FOREIGN KEY (episode_id, parent_id) REFERENCES timeline_revisions(episode_id, revision_id)
);

CREATE TABLE episode_timeline_heads (
    episode_id text PRIMARY KEY REFERENCES timeline_episodes(id),
    revision_id uuid NOT NULL,
    FOREIGN KEY (episode_id, revision_id) REFERENCES timeline_revisions(episode_id, revision_id)
);

CREATE TABLE timeline_request_receipts (
    account_id text NOT NULL,
    episode_id text NOT NULL REFERENCES timeline_episodes(id),
    command_batch_id text NOT NULL,
    body_hash char(64) NOT NULL,
    result_revision_id uuid NOT NULL,
    PRIMARY KEY (account_id, episode_id, command_batch_id),
    FOREIGN KEY (episode_id, result_revision_id) REFERENCES timeline_revisions(episode_id, revision_id)
);

CREATE TABLE SPRING_SESSION (
    PRIMARY_ID char(36) NOT NULL PRIMARY KEY,
    SESSION_ID char(36) NOT NULL,
    CREATION_TIME bigint NOT NULL,
    LAST_ACCESS_TIME bigint NOT NULL,
    MAX_INACTIVE_INTERVAL integer NOT NULL,
    EXPIRY_TIME bigint NOT NULL,
    PRINCIPAL_NAME varchar(100)
);
CREATE UNIQUE INDEX SPRING_SESSION_IX1 ON SPRING_SESSION (SESSION_ID);
CREATE INDEX SPRING_SESSION_IX2 ON SPRING_SESSION (EXPIRY_TIME);
CREATE INDEX SPRING_SESSION_IX3 ON SPRING_SESSION (PRINCIPAL_NAME);
CREATE TABLE SPRING_SESSION_ATTRIBUTES (
    SESSION_PRIMARY_ID char(36) NOT NULL REFERENCES SPRING_SESSION(PRIMARY_ID) ON DELETE CASCADE,
    ATTRIBUTE_NAME varchar(200) NOT NULL,
    ATTRIBUTE_BYTES bytea NOT NULL,
    PRIMARY KEY (SESSION_PRIMARY_ID, ATTRIBUTE_NAME)
);
