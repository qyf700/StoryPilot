package com.storypilot.timeline;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;
import java.util.UUID;

@Service
class TimelineSeed {
    private final JdbcClient jdbc;
    private final TimelineService service;

    TimelineSeed(JdbcClient jdbc, TimelineService service) {
        this.jdbc = jdbc;
        this.service = service;
    }

    record Episode(String id, String episodeRevisionId, String title, List<Shot> shots,
                   List<TimelineEditor.Media> media, Timeline timeline) {}
    record Shot(String id, String shotId) {}

    @Transactional
    public TimelineService.Snapshot install(String owner, String project, Episode episode, boolean live, UUID knownRevision) {
        return install(owner, project, episode, live, knownRevision, false, null);
    }

    @Transactional
    public TimelineService.Snapshot install(String owner, String project, Episode episode, boolean live, UUID knownRevision, boolean reconcile, String roughCutId) {
        if (owner == null || owner.isBlank() || owner.length() > 100) {
            throw TimelineProblem.invalid("account", "An explicit owner account is required");
        }
        TimelineEditor.checkedId(project);
        TimelineEditor.checkedId(episode.id());
        TimelineEditor.checkedId(episode.episodeRevisionId());
        if (roughCutId != null) TimelineEditor.checkedId(roughCutId);
        jdbc.sql("INSERT INTO timeline_projects(id, owner_account) VALUES (?, ?) ON CONFLICT(id) DO NOTHING")
            .params(project, owner).update();
        jdbc.sql("SELECT id FROM timeline_projects WHERE id = ? AND owner_account = ? FOR UPDATE")
            .params(project, owner).query(String.class).optional().orElseThrow(TimelineProblem::missing);
        int created = jdbc.sql("""
            INSERT INTO timeline_episodes(id, project_id, episode_revision_id, title)
            VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
            """).params(episode.id(), project, episode.episodeRevisionId(), episode.title()).update();
        TimelineService.Snapshot previous = null;
        if (created == 0) {
            service.episode(owner, project, episode.id(), true);
            previous = service.get(owner, project, episode.id(), null);
            if (!live) {
                boolean identical = jdbc.sql("""
                    SELECT 1 FROM timeline_revisions WHERE episode_id = ? AND episode_revision_id = ?
                      AND parent_id IS NULL AND hash = ?
                    """).params(episode.id(), episode.episodeRevisionId(), TimelineJson.hash(episode.timeline()))
                    .query(Integer.class).optional().isPresent();
                if (!identical) throw TimelineProblem.invalid(episode.id(), "Episode has a different initial import");
                return previous;
            }
            if (roughCutId != null) {
                if (roughCutId.equals(service.roughImport(episode.id()))) return previous;
                if (!previous.timelineRevisionId().equals(knownRevision) || service.edited(episode.id())) {
                    throw new TimelineProblem(409, "rough_timeline_already_edited", "Timeline already contains edits", java.util.Map.of());
                }
            } else if (previous.episodeRevisionId().equals(episode.episodeRevisionId())) {
                if (reconcile && !previous.hash().equals(TimelineJson.hash(episode.timeline()))) {
                    throw new TimelineProblem(409, "timeline_conflict", "Another reconciliation completed", java.util.Map.of());
                }
                return previous;
            }
            if (roughCutId == null && !previous.timelineRevisionId().equals(knownRevision)) {
                if (reconcile) throw new TimelineProblem(409, "timeline_conflict", "Timeline changed", java.util.Map.of());
                return previous;
            }
            if (!reconcile && service.edited(episode.id())) return previous;
        }

        for (Shot shot : episode.shots()) {
            jdbc.sql("INSERT INTO timeline_shot_revisions(episode_id, id, shot_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
                .params(episode.id(), shot.id(), shot.shotId()).update();
        }
        for (TimelineEditor.Media media : episode.media()) {
            jdbc.sql("INSERT INTO timeline_media_versions(episode_id, id, kind, length) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
                .params(episode.id(), media.id(), media.kind(), media.length()).update();
        }
        TimelineEditor.validate(episode.timeline(), service.catalog(episode.id()));
        if (previous != null) {
            jdbc.sql("UPDATE timeline_episodes SET episode_revision_id = ?, title = ? WHERE id = ?")
                .params(episode.episodeRevisionId(), episode.title(), episode.id()).update();
        }
        var snapshot = service.append(episode.id(), episode.episodeRevisionId(),
            previous == null ? null : previous.timelineRevisionId(), owner, episode.timeline());
        if (roughCutId != null) {
            jdbc.sql("INSERT INTO timeline_rough_imports (episode_id, rough_cut_id, revision_id) VALUES (?, ?, ?)")
                .params(episode.id(), roughCutId, snapshot.timelineRevisionId()).update();
        }
        return snapshot;
    }
}
