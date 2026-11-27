package com.storypilot.timeline;

import org.junit.jupiter.api.Test;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.assertj.core.api.Assertions.*;

class TimelineEditorTest {
    record Fixture(CatalogFixture catalog, Timeline initial, List<EditCommand> commands, Timeline expected) {}
    record CatalogFixture(Set<String> shots, List<TimelineEditor.Media> media) {
        TimelineEditor.Catalog grouped() {
            return new TimelineEditor.Catalog(shots, Map.of(
                media.get(0).id(), media.get(0), media.get(1).id(), media.get(1), media.get(2).id(), media.get(2)));
        }
    }

    static Fixture fixture() throws Exception {
        return TimelineJson.parse(Files.readAllBytes(Path.of("../contracts/timeline/edit-v1.json")), Fixture.class);
    }

    @Test
    void sharedFixtureMovesAttachedDialogueAndSubtitlesButKeepsGlobalMusic() throws Exception {
        Fixture fixture = fixture();
        assertThat(TimelineEditor.apply(fixture.initial(), fixture.commands(), fixture.catalog().grouped()))
            .isEqualTo(fixture.expected());
        assertThat(fixture.initial().clips()).hasSize(2);
    }

    @Test
    void cutTransitionPersistsOnTimelineAndIsNotCopiedToANewInternalCut() throws Exception {
        Fixture fixture = fixture();
        assertThat(TimelineJson.serialize(fixture.initial())).doesNotContain("incomingTransition");
        var selected = new Timeline.Clip("c2", "shot-r2", "video1", 0, 60, "source", "fade-black");
        var applied = TimelineEditor.apply(fixture.initial(), List.of(new EditCommand.ReplaceClip(selected),
            new EditCommand.SplitClip("c2", 210, "c3")), fixture.catalog().grouped());
        assertThat(applied.clips().get(1).incomingTransition()).isEqualTo("fade-black");
        assertThat(applied.clips().get(2).incomingTransition()).isNull();
        assertThat(TimelineJson.parse(TimelineJson.serialize(applied), Timeline.class)).isEqualTo(applied);
        var invalid = new Timeline.Clip("c2", "shot-r2", "video1", 0, 60, "source", "invalid");
        assertThatThrownBy(() -> TimelineEditor.apply(fixture.initial(),
            List.of(new EditCommand.ReplaceClip(invalid)), fixture.catalog().grouped()))
            .isInstanceOf(TimelineProblem.class);
    }

    @Test
    void rejectsSplitsAndTrimsThatCrossDialogueAndReportsTheItem() throws Exception {
        Fixture fixture = fixture();
        var split = new EditCommand.SplitClip("c1", 140, "c3");
        var trim = new EditCommand.TrimClip("c1", 140, 195);
        for (var command : List.of(split, trim)) {
            TimelineProblem problem = catchThrowableOfType(TimelineProblem.class,
                () -> TimelineEditor.apply(fixture.initial(), List.of(command), fixture.catalog().grouped()));
            assertThat(problem.details.get("objectId")).isEqualTo("voice1");
        }
    }

    @Test
    void rejectsMusicOverflowAndUnknownMaterial() throws Exception {
        Fixture fixture = fixture();
        var tooLong = new EditCommand.SetMusic("music-item", new Timeline.Music(
            "music-item", "music1", Long.MAX_VALUE, 0, 100, 20, false, true));
        var falseAsset = new EditCommand.InsertClip(new Timeline.Clip("new", "shot-r1", "foreign", 0, 10, "mute"), 0);
        for (var command : List.of(tooLong, falseAsset)) {
            assertThatThrownBy(() -> TimelineEditor.apply(fixture.initial(), List.of(command), fixture.catalog().grouped()))
                .isInstanceOf(TimelineProblem.class);
        }
    }

    @Test
    void theContractRejectsFractionalFramesMissingGainAndDuplicateKeys() {
        for (String json : Arrays.asList(
            "{\"type\":\"splitClip\",\"clipId\":\"c1\",\"atFrame\":1.2}",
            "{\"type\":\"setGain\",\"track\":\"original\"}",
            "{\"type\":\"setGain\",\"track\":\"original\",\"gain\":0,\"gain\":100}")) {
            assertThatThrownBy(() -> TimelineJson.parse(json, EditCommand.class)).isInstanceOf(tools.jackson.core.JacksonException.class);
        }
    }
}
