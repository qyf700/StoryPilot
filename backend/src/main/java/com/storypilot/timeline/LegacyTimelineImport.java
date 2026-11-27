package com.storypilot.timeline;

import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

@Component
@ConditionalOnProperty("storypilot.timeline.import-file")
class LegacyTimelineImport implements ApplicationRunner {
    private final TimelineSeed seed;

    LegacyTimelineImport(TimelineSeed seed) { this.seed = seed; }

    record Batch(int schemaVersion, List<Project> projects) {}
    record Project(String id, String ownerAccount, List<TimelineSeed.Episode> episodes) {}

    @Override
    @Transactional
    public void run(ApplicationArguments args) throws Exception {
        List<String> paths = args.getOptionValues("storypilot.timeline.import-file");
        if (paths == null || paths.size() != 1) throw new IllegalArgumentException("Pass exactly one --storypilot.timeline.import-file");
        if (!List.of("none").equals(args.getOptionValues("spring.main.web-application-type"))) {
            throw new IllegalArgumentException("Run timeline import with --spring.main.web-application-type=none");
        }
        Batch batch = TimelineJson.parse(Files.readAllBytes(Path.of(paths.getFirst())), Batch.class);
        if (batch.schemaVersion() != TimelineService.SCHEMA_VERSION) throw new IllegalArgumentException("Unsupported import schema");
        for (Project project : batch.projects()) {
            for (TimelineSeed.Episode episode : project.episodes()) {
                seed.install(project.ownerAccount(), project.id(), episode, false, null);
            }
        }
    }
}
