package com.storypilot.timeline;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.List;

public record Timeline(List<Clip> clips, List<Dialogue> dialogue, List<Cue> cues, List<Music> music,
                       int originalGain) {
    public static final int FPS = 30;
    public static final int SAMPLE_RATE = 48_000;
    public static final int SAMPLES_PER_FRAME = SAMPLE_RATE / FPS;
    public static final int MAX_FRAMES = FPS * 600;

    public Timeline {
        clips = List.copyOf(clips);
        dialogue = List.copyOf(dialogue);
        cues = List.copyOf(cues);
        music = List.copyOf(music);
    }

    public record Clip(String clipId, String shotRevisionId, String videoVersionId,
                       int sourceInFrame, int sourceOutFrame, String originalAudio,
                       @JsonInclude(JsonInclude.Include.NON_NULL) String incomingTransition) {
        public Clip(String clipId, String shotRevisionId, String videoVersionId,
                    int sourceInFrame, int sourceOutFrame, String originalAudio) {
            this(clipId, shotRevisionId, videoVersionId, sourceInFrame, sourceOutFrame, originalAudio, null);
        }
        int duration() { return sourceOutFrame - sourceInFrame; }
    }

    public record Dialogue(String itemId, String clipId, String lineId, String audioVersionId,
                           long offsetSamples, long sourceInSamples, long trimSamples, int gain) {}

    public record Cue(String cueId, String clipId, String lineId, int startMs, int endMs, String text,
                      String styleId) {}

    public record Music(String itemId, String audioVersionId, long startSamples, long sourceInSamples,
                        long durationSamples, int gain, boolean muted, boolean loop) {}

    int duration() { return clips.stream().mapToInt(Clip::duration).sum(); }
}
