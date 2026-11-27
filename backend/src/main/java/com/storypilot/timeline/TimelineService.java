package com.storypilot.timeline;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.Function;
import java.util.stream.Collectors;

import static com.storypilot.timeline.TimelineProblem.*;

@Service
class TimelineService {
    static final int SCHEMA_VERSION = 1;
    private final JdbcClient jdbc;

    TimelineService(JdbcClient jdbc) { this.jdbc = jdbc; }

    record EditRequest(String baseEpisodeRevisionId, UUID baseTimelineRevisionId, List<EditCommand> commands) {}

    record Snapshot(int schemaVersion, String episodeId, String episodeRevisionId, UUID timelineRevisionId,
                    UUID parentTimelineRevisionId, String hash, int durationFrames, Timeline timeline) {}

    record Saved(String episodeRevisionId, UUID timelineRevisionId, String ack, Snapshot canonicalRevision) {}
    record GatewayState(Snapshot snapshot, List<TimelineEditor.Media> media, boolean edited, String roughCutId) {}
    private record Receipt(String hash, UUID revisionId) {}

    @Transactional(readOnly = true)
    public Snapshot get(String account, String project, String episode, UUID revision) {
        episode(account, project, episode, false);
        return snapshot(episode, revision == null ? head(episode) : revision);
    }

    @Transactional(readOnly = true)
    public GatewayState gatewayState(String account, String project, String episode) {
        episode(account, project, episode, false);
        return new GatewayState(snapshot(episode, head(episode)), List.copyOf(catalog(episode).media().values()), edited(episode), roughImport(episode));
    }

    String roughImport(String episode) {
        return jdbc.sql("SELECT rough_cut_id FROM timeline_rough_imports WHERE episode_id = ?")
            .param(episode).query(String.class).optional().orElse(null);
    }

    boolean edited(String episode) {
        return jdbc.sql("""
            SELECT EXISTS(SELECT 1 FROM timeline_request_receipts WHERE episode_id = ?)
                OR EXISTS(SELECT 1 FROM timeline_rough_imports WHERE episode_id = ?)
            """).params(episode, episode).query(Boolean.class).single();
    }

    @Transactional
    public Saved patch(String account, String project, String episode, String batch, String bodyHash,
                       EditRequest request, String productionRevision) {
        String episodeBase = episode(account, project, episode, true);
        var receipt = jdbc.sql("""
            SELECT body_hash, result_revision_id FROM timeline_request_receipts
            WHERE account_id = ? AND episode_id = ? AND command_batch_id = ?
            """).params(account, episode, batch).query((rs, row) ->
                new Receipt(rs.getString(1), rs.getObject(2, UUID.class))).optional();
        if (receipt.isPresent()) {
            Receipt prior = receipt.get();
            if (!prior.hash().equals(bodyHash)) {
                throw new TimelineProblem(409, "idempotency_key_reused", "This batch ID belongs to a different request",
                    Map.of("commandBatchId", batch));
            }
            return saved(batch, snapshot(episode, prior.revisionId()));
        }

        UUID head = head(episode);
        if (productionRevision != null && !episodeBase.equals(productionRevision)) {
            throw new TimelineProblem(409, "production_revision_changed", "Production has a newer revision",
                Map.of("episodeRevisionId", productionRevision, "timelineRevisionId", head));
        }
        if (!episodeBase.equals(request.baseEpisodeRevisionId()) || !head.equals(request.baseTimelineRevisionId())) {
            throw new TimelineProblem(409, "timeline_conflict", "The episode or timeline changed",
                Map.of("episodeRevisionId", episodeBase, "timelineRevisionId", head));
        }
        Timeline next = TimelineEditor.apply(snapshot(episode, head).timeline(), request.commands(), catalog(episode));
        Snapshot canonical = append(episode, episodeBase, head, account, next);
        jdbc.sql("""
            INSERT INTO timeline_request_receipts(account_id, episode_id, command_batch_id, body_hash, result_revision_id)
            VALUES (?, ?, ?, ?, ?)
            """).params(account, episode, batch, bodyHash, canonical.timelineRevisionId()).update();
        return saved(batch, canonical);
    }

    private static Saved saved(String batch, Snapshot canonical) {
        return new Saved(canonical.episodeRevisionId(), canonical.timelineRevisionId(), batch, canonical);
    }

    Snapshot append(String episode, String episodeBase, UUID parent, String by, Timeline timeline) {
        UUID revision = UUID.randomUUID();
        String hash = TimelineJson.hash(timeline);
        jdbc.sql("""
            INSERT INTO timeline_revisions(episode_id, revision_id, parent_id, episode_revision_id, created_by,
                                           schema_version, payload, hash)
            VALUES (:episode, :revision, :parent, :base, :account, :schema, CAST(:payload AS jsonb), :hash)
            """).param("episode", episode).param("revision", revision).param("parent", parent)
            .param("base", episodeBase).param("account", by).param("schema", SCHEMA_VERSION)
            .param("payload", TimelineJson.serialize(timeline)).param("hash", hash).update();
        jdbc.sql("""
            INSERT INTO episode_timeline_heads(episode_id, revision_id) VALUES (?, ?)
            ON CONFLICT(episode_id) DO UPDATE SET revision_id = excluded.revision_id
            """).params(episode, revision).update();
        return new Snapshot(SCHEMA_VERSION, episode, episodeBase, revision, parent, hash, timeline.duration(), timeline);
    }

    String episode(String account, String project, String episode, boolean lock) {
        String sql = """
            SELECT e.episode_revision_id FROM timeline_episodes e JOIN timeline_projects p ON p.id = e.project_id
            WHERE e.id = ? AND p.id = ? AND p.owner_account = ?
            """;
        return jdbc.sql(lock ? sql + " FOR UPDATE OF e" : sql).params(episode, project, account)
            .query(String.class).optional().orElseThrow(TimelineProblem::missing);
    }

    private UUID head(String episode) {
        return jdbc.sql("SELECT revision_id FROM episode_timeline_heads WHERE episode_id = ?")
            .param(episode).query(UUID.class).optional().orElseThrow(TimelineProblem::missing);
    }

    private Snapshot snapshot(String episode, UUID revision) {
        return jdbc.sql("""
            SELECT episode_revision_id, parent_id, schema_version, payload, hash FROM timeline_revisions
            WHERE episode_id = ? AND revision_id = ?
            """).params(episode, revision).query((rs, row) -> {
                Timeline timeline = TimelineJson.parse(rs.getString("payload"), Timeline.class);
                return new Snapshot(rs.getInt("schema_version"), episode, rs.getString("episode_revision_id"), revision,
                    rs.getObject("parent_id", UUID.class), rs.getString("hash"), timeline.duration(), timeline);
            }).optional().orElseThrow(TimelineProblem::missing);
    }

    TimelineEditor.Catalog catalog(String episode) {
        Set<String> shots = jdbc.sql("SELECT id FROM timeline_shot_revisions WHERE episode_id = ?")
            .param(episode).query(String.class).set();
        var media = jdbc.sql("SELECT id, kind, length FROM timeline_media_versions WHERE episode_id = ?").param(episode)
            .query((rs, row) -> new TimelineEditor.Media(rs.getString(1), rs.getString(2), rs.getLong(3))).list()
            .stream().collect(Collectors.toUnmodifiableMap(TimelineEditor.Media::id, Function.identity()));
        return new TimelineEditor.Catalog(shots, media);
    }
}
