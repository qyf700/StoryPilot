package com.storypilot.timeline;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.ResponseEntity;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.web.bind.annotation.*;
import tools.jackson.core.JacksonException;

import java.io.IOException;
import java.security.Principal;
import java.util.Map;
import java.util.UUID;

@RestController
class TimelineController {
    private static final String PATH = "/api/projects/{projectId}/production/episodes/{episodeId}/timeline";
    private static final String INTERNAL = "/internal/timeline/projects/{projectId}/episodes/{episodeId}";
    private static final int MAX_REQUEST_BYTES = 256 * 1024;
    private final TimelineService service;
    private final TimelineSeed seed;

    TimelineController(TimelineService service, TimelineSeed seed) {
        this.service = service;
        this.seed = seed;
    }

    @GetMapping("/api/csrf")
    Map<String, String> csrf(CsrfToken token) {
        return Map.of("headerName", token.getHeaderName(), "token", token.getToken());
    }

    @GetMapping({PATH, INTERNAL})
    TimelineService.Snapshot read(@PathVariable String projectId, @PathVariable String episodeId,
                                  @RequestParam(required = false) UUID revisionId, Principal principal) {
        return service.get(principal.getName(), projectId, episodeId, revisionId);
    }

    @GetMapping(INTERNAL + "/state")
    TimelineService.GatewayState state(@PathVariable String projectId, @PathVariable String episodeId, Principal principal) {
        return service.gatewayState(principal.getName(), projectId, episodeId);
    }

    @PostMapping(path = INTERNAL + "/seed", consumes = "application/json")
    TimelineService.Snapshot seed(@PathVariable String projectId, @PathVariable String episodeId,
                                  @RequestParam(required = false) UUID knownRevision,
                                  @RequestParam(defaultValue = "false") boolean reconcile,
                                  @RequestParam(required = false) String roughCutId,
                                  Principal principal, HttpServletRequest http) throws IOException {
        try {
            var request = TimelineJson.parse(readBody(http, 4 * 1024 * 1024), TimelineSeed.Episode.class);
            if (request == null || !episodeId.equals(request.id()) || request.timeline() == null ||
                request.title() == null || request.media() == null || request.shots() == null) {
                throw TimelineProblem.invalid(episodeId, "Invalid draft seed");
            }
            return seed.install(principal.getName(), projectId, request, true, knownRevision, reconcile, roughCutId);
        } catch (JacksonException error) {
            throw TimelineProblem.invalid(episodeId, "Invalid draft seed");
        }
    }

    @PatchMapping(path = {PATH, INTERNAL}, consumes = "application/json")
    TimelineService.Saved patch(@PathVariable String projectId, @PathVariable String episodeId,
                                @RequestHeader("Idempotency-Key") String batchId,
                                Principal principal, HttpServletRequest http) throws IOException {
        if (!batchId.matches("[A-Za-z0-9_-]{1,128}")) throw TimelineProblem.invalid("commandBatchId", "Invalid batch ID");
        byte[] bytes = readBody(http, MAX_REQUEST_BYTES);
        try {
            var json = TimelineJson.tree(bytes);
            var request = TimelineJson.decode(json, TimelineService.EditRequest.class);
            if (request == null || request.baseEpisodeRevisionId() == null || request.baseEpisodeRevisionId().isBlank() ||
                request.baseTimelineRevisionId() == null || request.commands() == null ||
                request.commands().isEmpty() || request.commands().size() > 100) {
                throw TimelineProblem.invalid("commands", "Both baseline IDs and 1–100 commands are required");
            }
            String productionRevision = null;
            if (http.getRequestURI().startsWith("/internal/timeline/")) {
                productionRevision = TimelineEditor.checkedId(http.getHeader("X-Timeline-Source-Revision"));
            }
            return service.patch(principal.getName(), projectId, episodeId, batchId, TimelineJson.hash(json),
                request, productionRevision);
        } catch (JacksonException error) {
            throw TimelineProblem.invalid("commands", "Invalid timeline request shape");
        }
    }

    private static byte[] readBody(HttpServletRequest http, int limit) throws IOException {
        byte[] bytes = http.getInputStream().readNBytes(limit + 1);
        if (bytes.length > limit) {
            throw new TimelineProblem(413, "request_too_large", "Timeline request too large", Map.of());
        }
        return bytes;
    }

    @ExceptionHandler(TimelineProblem.class)
    ResponseEntity<Map<String, ?>> handle(TimelineProblem problem) {
        return ResponseEntity.status(problem.status)
            .body(Map.of("error", problem.code, "message", problem.getMessage(), "details", problem.details));
    }
}
