CREATE TABLE timeline_rough_imports (
    episode_id text PRIMARY KEY REFERENCES timeline_episodes(id),
    rough_cut_id text NOT NULL,
    revision_id uuid NOT NULL,
    FOREIGN KEY (episode_id, revision_id) REFERENCES timeline_revisions(episode_id, revision_id)
);
