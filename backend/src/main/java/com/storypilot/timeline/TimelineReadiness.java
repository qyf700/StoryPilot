package com.storypilot.timeline;

import java.util.Map;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
class TimelineReadiness {
    private final JdbcTemplate jdbc;
    TimelineReadiness(JdbcTemplate jdbc) { this.jdbc = jdbc; }

    @GetMapping("/internal/timeline/readiness")
    Map<String, Boolean> readiness() {
        jdbc.queryForList("SELECT id FROM timeline_projects LIMIT 0");
        return Map.of("ready", true);
    }
}
