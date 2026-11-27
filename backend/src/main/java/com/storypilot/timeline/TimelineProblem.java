package com.storypilot.timeline;

import java.util.Map;

final class TimelineProblem extends RuntimeException {
    final int status;
    final String code;
    final Map<String, ?> details;

    TimelineProblem(int status, String code, String message, Map<String, ?> details) {
        super(message);
        this.status = status;
        this.code = code;
        this.details = details;
    }

    static TimelineProblem invalid(String objectId, String message) {
        return new TimelineProblem(422, "invalid_timeline", message, Map.of("objectId", objectId));
    }

    static TimelineProblem missing() {
        return new TimelineProblem(404, "timeline_not_found", "Timeline not found", Map.of());
    }
}
