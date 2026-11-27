package com.storypilot.timeline;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;

import java.net.CookieManager;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.*;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {"spring.security.user.name=alice", "spring.security.user.password=timeline-fixture"})
@EnabledIfEnvironmentVariable(named = "STORYPILOT_IT_JDBC_URL", matches = ".+")
class TimelineHttpTest {
    @DynamicPropertySource
    static void database(DynamicPropertyRegistry properties) {
        properties.add("spring.datasource.url", () -> System.getenv("STORYPILOT_IT_JDBC_URL"));
        properties.add("spring.datasource.username", () -> System.getenv().getOrDefault("STORYPILOT_IT_DB_USER", "postgres"));
        properties.add("spring.datasource.password", () -> System.getenv().getOrDefault("STORYPILOT_IT_DB_PASSWORD", ""));
        properties.add("spring.datasource.hikari.maximum-pool-size", () ->
            System.getenv().getOrDefault("STORYPILOT_IT_DB_POOL_SIZE", "4"));
    }

    @Autowired JdbcClient jdbc;
    @Autowired TimelineService service;
    @Autowired TransactionTemplate tx;
    @LocalServerPort int port;
    private final HttpClient http = HttpClient.newBuilder().cookieHandler(new CookieManager()).build();

    @Test
    void storesAndReplaysExactlyOneRevisionWhileRejectingStaleOrUnauthorizedWrites() throws Exception {
        var fixture = TimelineEditorTest.fixture();
        String project = "project-" + UUID.randomUUID();
        String episode = "episode-" + UUID.randomUUID();
        String otherProject = "other-" + UUID.randomUUID();
        String otherEpisode = "other-" + UUID.randomUUID();
        tx.executeWithoutResult(status -> {
            jdbc.sql("INSERT INTO timeline_projects VALUES (?, ?), (?, ?)")
                .params(project, "alice", otherProject, "bob").update();
            jdbc.sql("INSERT INTO timeline_episodes VALUES (?, ?, ?, ?), (?, ?, ?, ?)")
                .params(episode, project, "e1", "Draft", otherEpisode, otherProject, "e1", "Private").update();
            fixture.catalog().shots().forEach(shot ->
                jdbc.sql("INSERT INTO timeline_shot_revisions VALUES (?, ?, ?)").params(episode, shot, shot).update());
            fixture.catalog().media().forEach(media ->
                jdbc.sql("INSERT INTO timeline_media_versions VALUES (?, ?, ?, ?)")
                    .params(episode, media.id(), media.kind(), media.length()).update());
            service.append(episode, "e1", null, "alice", fixture.initial());
            service.append(otherEpisode, "e1", null, "bob", fixture.initial());
        });
        String path = path(project, episode);
        var forbidden = http.send(request(path(otherProject, otherEpisode)).GET().build(), HttpResponse.BodyHandlers.ofString());
        assertThat(forbidden.statusCode()).isEqualTo(404);
        var before = http.send(request(path).GET().build(), HttpResponse.BodyHandlers.ofString());
        assertThat(before.statusCode()).isEqualTo(200);
        String base = json(before).get("timelineRevisionId").asString();
        String body = TimelineJson.serialize(Map.of("baseEpisodeRevisionId", "e1", "baseTimelineRevisionId", base,
            "commands", List.of(Map.of("type", "splitClip", "clipId", "c1", "atFrame", 120, "newClipId", "c3"))));
        assertThat(sendPatch(path, "missing-csrf", body, null).statusCode()).isIn(401, 403);
        var csrfResponse = http.send(request("/api/csrf").GET().build(), HttpResponse.BodyHandlers.ofString());
        assertThat(csrfResponse.statusCode()).isEqualTo(200);
        String csrf = json(csrfResponse).get("token").asString();

        var contender = http.sendAsync(patchRequest(path, "batch-1", body, csrf), HttpResponse.BodyHandlers.ofString());
        var accepted = sendPatch(path, "batch-1", body, csrf);
        assertThat(accepted.statusCode()).withFailMessage(accepted.body()).isEqualTo(200);
        assertThat(contender.get().statusCode()).isEqualTo(200);
        assertThat(json(contender.get())).isEqualTo(json(accepted));
        String next = json(accepted).get("timelineRevisionId").asString();

        assertThat(sendPatch(path, "stale", body, csrf).statusCode()).isEqualTo(409);
        assertThat(sendPatch(path, "batch-1", body.replace("120", "121"), csrf).statusCode()).isEqualTo(409);
        var history = http.send(request(path + "?revisionId=" + base).GET().build(), HttpResponse.BodyHandlers.ofString());
        assertThat(json(history)).isEqualTo(json(before));
        var invalid = sendPatch(path, "invalid", body.replace(base, next).replace("120", "1.3"), csrf);
        assertThat(invalid.statusCode()).isEqualTo(422);
        assertThat(jdbc.sql("SELECT count(*) FROM timeline_revisions WHERE episode_id=?")
            .param(episode).query(Long.class).single()).isEqualTo(2);
    }

    private static String path(String project, String episode) { return "/api/projects/" + project + "/production/episodes/" + episode + "/timeline"; }

    private HttpRequest.Builder request(String path) {
        return HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
            .timeout(Duration.ofSeconds(30))
            .header("Accept", "application/json")
            .header("Authorization", "Basic " + Base64.getEncoder().encodeToString(
                "alice:timeline-fixture".getBytes(StandardCharsets.UTF_8)));
    }

    private HttpRequest patchRequest(String path, String batch, String body, String csrf) {
        var request = request(path).header("Content-Type", "application/json").header("Idempotency-Key", batch);
        if (csrf != null) request.header("X-CSRF-TOKEN", csrf);
        return request.method("PATCH", HttpRequest.BodyPublishers.ofString(body)).build();
    }

    private HttpResponse<String> sendPatch(String path, String batch, String body, String csrf) throws Exception {
        return http.send(patchRequest(path, batch, body, csrf), HttpResponse.BodyHandlers.ofString());
    }

    private static JsonNode json(HttpResponse<String> response) {
        return TimelineJson.parse(response.body(), JsonNode.class);
    }
}
