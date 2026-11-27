package com.storypilot.timeline;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.Function;
import java.util.function.UnaryOperator;

import static com.storypilot.timeline.Timeline.*;
import static com.storypilot.timeline.TimelineProblem.invalid;

final class TimelineEditor {
    record Media(String id, String kind, long length) {}
    record Catalog(Set<String> shots, Map<String, Media> media) {}

    static Timeline apply(Timeline base, List<EditCommand> commands, Catalog catalog) {
        var editor = new TimelineEditor(base);
        for (EditCommand command : commands) {
            if (command == null) throw invalid("commands", "Commands cannot contain null");
            editor.apply(command);
        }
        Timeline result = new Timeline(editor.clips, editor.dialogue, editor.cues, editor.music, editor.originalGain);
        validate(result, catalog);
        return result;
    }

    private final List<Clip> clips;
    private final List<Dialogue> dialogue;
    private final List<Cue> cues;
    private final List<Music> music;
    private int originalGain;

    private TimelineEditor(Timeline base) {
        clips = new ArrayList<>(base.clips());
        dialogue = new ArrayList<>(base.dialogue());
        cues = new ArrayList<>(base.cues());
        music = new ArrayList<>(base.music());
        originalGain = base.originalGain();
    }

    private void apply(EditCommand command) {
        switch (command) {
            case EditCommand.InsertClip c -> {
                if (c.clip() == null) throw invalid("clips", "Clip is required");
                insert(c.clip(), c.index());
            }
            case EditCommand.RemoveClip c -> {
                int index = clipIndex(c.clipId());
                if (dialogue.stream().anyMatch(item -> c.clipId().equals(item.clipId())) ||
                    cues.stream().anyMatch(item -> c.clipId().equals(item.clipId()))) {
                    throw invalid(c.clipId(), "Remove attached dialogue and subtitles before removing the clip");
                }
                clips.remove(index);
            }
            case EditCommand.ReplaceClip c -> {
                if (c.clip() == null) throw invalid("clips", "Clip is required");
                validateRange(c.clip());
                clips.set(clipIndex(c.clip().clipId()), c.clip());
            }
            case EditCommand.SplitClip c -> split(c);
            case EditCommand.JoinClips c -> join(c);
            case EditCommand.TrimClip c -> trim(c);
            case EditCommand.MoveClip c -> {
                Clip clip = clips.remove(clipIndex(c.clipId()));
                insert(clip, c.index());
            }
            case EditCommand.MoveDialogue c -> update(dialogue, Dialogue::itemId, c.itemId(), item ->
                new Dialogue(item.itemId(), item.clipId(), item.lineId(), item.audioVersionId(), c.offsetSamples(),
                    item.sourceInSamples(), item.trimSamples(), item.gain()));
            case EditCommand.SetCue c -> upsert(cues, Cue::cueId, c.cueId(), c.cue());
            case EditCommand.SetMusic c -> upsert(music, Music::itemId, c.itemId(), c.music());
            case EditCommand.SetGain c -> gain(c);
        }
    }

    private void join(EditCommand.JoinClips command) {
        int at = clipIndex(command.clipId());
        int next = clipIndex(command.rightClipId());
        Clip left = clips.get(at);
        Clip right = clips.get(next);
        if (next != at + 1 || left.sourceOutFrame() != right.sourceInFrame() ||
            !left.videoVersionId().equals(right.videoVersionId()) || !left.shotRevisionId().equals(right.shotRevisionId()) ||
            !left.originalAudio().equals(right.originalAudio()) || right.incomingTransition() != null) {
            throw invalid(left.clipId(), "Only adjacent parts of the same source can be rejoined");
        }
        dialogue.replaceAll(item -> right.clipId().equals(item.clipId())
            ? shift(item, left.clipId(), -(long) left.duration() * SAMPLES_PER_FRAME) : item);
        cues.replaceAll(item -> right.clipId().equals(item.clipId())
            ? shift(item, left.clipId(), -floorMs(left.duration())) : item);
        clips.set(at, range(left, left.clipId(), left.sourceInFrame(), right.sourceOutFrame()));
        clips.remove(next);
    }

    private int clipIndex(String id) { return index(clips, Clip::clipId, id); }

    private void insert(Clip clip, int at) {
        validateRange(clip);
        if (at < 0 || at > clips.size()) throw invalid(key(clip.clipId()), "Clip order out of range");
        clips.add(at, clip);
    }

    private void split(EditCommand.SplitClip command) {
        int index = clipIndex(command.clipId());
        Clip clip = clips.get(index);
        long start = clips.subList(0, index).stream().mapToLong(Clip::duration).sum();
        long offset = command.atFrame() - start;
        String rightId = command.newClipId() == null ? UUID.randomUUID().toString() : checkedId(command.newClipId());
        if (offset <= 0 || offset >= clip.duration() || clips.stream().anyMatch(c -> rightId.equals(c.clipId()))) {
            throw invalid(clip.clipId(), "Split must use an unused clip ID and a frame inside the clip");
        }
        long sample = offset * SAMPLES_PER_FRAME;
        int millisecond = floorMs(offset);
        for (int i = 0; i < dialogue.size(); i++) {
            Dialogue item = dialogue.get(i);
            if (!clip.clipId().equals(item.clipId())) continue;
            if (item.offsetSamples() < sample && item.trimSamples() > sample - item.offsetSamples()) {
                throw invalid(item.itemId(), "Split crosses dialogue");
            }
            if (item.offsetSamples() >= sample) dialogue.set(i, shift(item, rightId, sample));
        }
        for (int i = 0; i < cues.size(); i++) {
            Cue cue = cues.get(i);
            if (!clip.clipId().equals(cue.clipId())) continue;
            if (cue.startMs() < millisecond && cue.endMs() > millisecond) throw invalid(cue.cueId(), "Split crosses subtitle");
            if (cue.startMs() >= millisecond) cues.set(i, shift(cue, rightId, millisecond));
        }
        int sourceFrame = clip.sourceInFrame() + (int) offset;
        clips.set(index, range(clip, clip.clipId(), clip.sourceInFrame(), sourceFrame));
        clips.add(index + 1, range(clip, rightId, sourceFrame, clip.sourceOutFrame()));
    }

    private void trim(EditCommand.TrimClip command) {
        int at = clipIndex(command.clipId());
        Clip clip = clips.get(at);
        if (command.sourceInFrame() < 0 || command.sourceOutFrame() <= command.sourceInFrame()) {
            throw invalid(clip.clipId(), "Invalid clip trim");
        }
        long frames = (long) command.sourceInFrame() - clip.sourceInFrame();
        dialogue.replaceAll(item -> clip.clipId().equals(item.clipId())
            ? shift(item, item.clipId(), frames * SAMPLES_PER_FRAME) : item);
        int milliseconds = floorMs(command.sourceInFrame()) - floorMs(clip.sourceInFrame());
        cues.replaceAll(cue -> clip.clipId().equals(cue.clipId()) ? shift(cue, cue.clipId(), milliseconds) : cue);
        clips.set(at, range(clip, clip.clipId(), command.sourceInFrame(), command.sourceOutFrame()));
    }

    private void gain(EditCommand.SetGain command) {
        switch (command.track() == null ? "" : command.track()) {
            case "original" -> originalGain = command.gain();
            case "dialogue" -> update(dialogue, Dialogue::itemId, command.itemId(), item ->
                new Dialogue(item.itemId(), item.clipId(), item.lineId(), item.audioVersionId(), item.offsetSamples(),
                    item.sourceInSamples(), item.trimSamples(), command.gain()));
            case "music" -> update(music, Music::itemId, command.itemId(), item ->
                new Music(item.itemId(), item.audioVersionId(), item.startSamples(), item.sourceInSamples(),
                    item.durationSamples(), command.gain(), item.muted(), item.loop()));
            default -> throw invalid("gain", "Unknown gain track");
        }
    }

    private static Clip range(Clip clip, String id, int in, int out) {
        return new Clip(id, clip.shotRevisionId(), clip.videoVersionId(), in, out, clip.originalAudio(),
            id.equals(clip.clipId()) ? clip.incomingTransition() : null);
    }

    private static Dialogue shift(Dialogue item, String clipId, long samples) {
        try {
            return new Dialogue(item.itemId(), clipId, item.lineId(), item.audioVersionId(),
                Math.subtractExact(item.offsetSamples(), samples), item.sourceInSamples(), item.trimSamples(), item.gain());
        } catch (ArithmeticException error) {
            throw invalid(item.itemId(), "Dialogue offset out of range");
        }
    }

    private static Cue shift(Cue cue, String clipId, int ms) {
        try {
            return new Cue(cue.cueId(), clipId, cue.lineId(), Math.subtractExact(cue.startMs(), ms),
                Math.subtractExact(cue.endMs(), ms), cue.text(), cue.styleId());
        } catch (ArithmeticException error) {
            throw invalid(cue.cueId(), "Subtitle interval out of range");
        }
    }

    private static int floorMs(long frames) { return (int) Math.floorDiv(frames * 1000, FPS); }
    private static int ceilMs(long frames) { return (int) ((frames * 1000 + FPS - 1) / FPS); }
    private static String key(String id) { return id == null ? "timeline" : id; }

    static String checkedId(String id) {
        if (id == null || !id.matches("[A-Za-z0-9_-]{1,128}")) throw invalid("timeline", "Invalid object ID");
        return id;
    }

    private static <T> int index(List<T> values, Function<T, String> idOf, String id) {
        checkedId(id);
        for (int i = 0; i < values.size(); i++) if (id.equals(idOf.apply(values.get(i)))) return i;
        throw invalid(id, "Unknown timeline object");
    }

    private static <T> void update(List<T> values, Function<T, String> idOf, String id, UnaryOperator<T> change) {
        int at = index(values, idOf, id);
        values.set(at, change.apply(values.get(at)));
    }

    private static <T> void upsert(List<T> values, Function<T, String> idOf, String id, T next) {
        checkedId(id);
        if (next != null && !id.equals(idOf.apply(next))) throw invalid(id, "Mismatched object ID");
        for (int i = 0; i < values.size(); i++) {
            if (!id.equals(idOf.apply(values.get(i)))) continue;
            if (next == null) values.remove(i);
            else values.set(i, next);
            return;
        }
        if (next != null) values.add(next);
    }

    static void validate(Timeline value, Catalog catalog) {
        if (value.clips().size() > 300 || value.dialogue().size() > 2000 || value.cues().size() > 2000 || value.music().size() > 32) {
            throw invalid("timeline", "Too many timeline objects");
        }
        validGain(value.originalGain(), "original");
        Set<String> ids = new HashSet<>();
        Map<String, Clip> clips = new HashMap<>();
        long frames = 0;
        for (Clip clip : value.clips()) {
            String id = unique(ids, clip.clipId());
            Media video = media(catalog, clip.videoVersionId(), "video", id);
            if (clip.shotRevisionId() == null || !catalog.shots().contains(clip.shotRevisionId())) {
                throw invalid(id, "Unknown shot revision");
            }
            validateRange(clip);
            if (clip.sourceOutFrame() > video.length()) {
                throw invalid(id, "Clip trim exceeds its video source");
            }
            if (!"source".equals(clip.originalAudio()) && !"mute".equals(clip.originalAudio())) {
                throw invalid(id, "Unknown original audio mode");
            }
            if (clip.incomingTransition() != null && !"fade-black".equals(clip.incomingTransition())) {
                throw invalid(id, "Unknown cut transition");
            }
            frames += clip.duration();
            clips.put(id, clip);
        }
        if (frames > MAX_FRAMES) throw invalid("timeline", "Timeline exceeds ten minutes");
        var dialogueEnd = new HashMap<String, Long>();
        for (Dialogue item : value.dialogue().stream().sorted(Comparator.comparingLong(Dialogue::offsetSamples)).toList()) {
            String id = unique(ids, item.itemId());
            Clip clip = clips.get(item.clipId());
            Media audio = media(catalog, item.audioVersionId(), "audio", id);
            long end = clip == null ? 0 : (long) clip.duration() * SAMPLES_PER_FRAME;
            if (!inside(item.offsetSamples(), item.trimSamples(), end) ||
                !inside(item.sourceInSamples(), item.trimSamples(), audio.length())) {
                throw invalid(id, "Dialogue exceeds its clip or audio source");
            }
            if (item.offsetSamples() < dialogueEnd.getOrDefault(item.clipId(), 0L)) {
                throw invalid(id, "Dialogue overlaps with another item");
            }
            dialogueEnd.put(item.clipId(), item.offsetSamples() + item.trimSamples());
            validGain(item.gain(), id);
        }
        for (Cue cue : value.cues()) {
            String id = unique(ids, cue.cueId());
            Clip clip = clips.get(cue.clipId());
            if (clip == null || cue.startMs() < 0 || cue.endMs() <= cue.startMs() || cue.endMs() > ceilMs(clip.duration()) ||
                cue.text() == null || cue.text().isBlank() || cue.text().length() > 500 ||
                cue.styleId() == null || cue.styleId().isBlank()) {
                throw invalid(id, "Invalid subtitle text, style or interval");
            }
        }
        for (Music item : value.music()) {
            String id = unique(ids, item.itemId());
            Media audio = media(catalog, item.audioVersionId(), "audio", id);
            if (!inside(item.startSamples(), item.durationSamples(), frames * SAMPLES_PER_FRAME) ||
                item.sourceInSamples() < 0 || item.sourceInSamples() >= audio.length() ||
                (!item.loop() && !inside(item.sourceInSamples(), item.durationSamples(), audio.length()))) {
                throw invalid(id, "Music exceeds the timeline or audio source");
            }
            validGain(item.gain(), id);
        }
    }

    private static String unique(Set<String> ids, String id) {
        checkedId(id);
        if (!ids.add(id)) throw invalid(id, "Duplicate timeline object ID");
        return id;
    }

    private static Media media(Catalog catalog, String versionId, String kind, String objectId) {
        Media media = versionId == null ? null : catalog.media().get(versionId);
        if (media == null || !kind.equals(media.kind())) throw invalid(objectId, "Unknown or incompatible media version");
        return media;
    }

    private static boolean inside(long start, long length, long end) {
        return start >= 0 && length > 0 && start <= end && length <= end - start;
    }

    private static void validateRange(Clip clip) {
        checkedId(clip.clipId());
        if (clip.sourceInFrame() < 0 || clip.sourceOutFrame() <= clip.sourceInFrame()) {
            throw invalid(clip.clipId(), "Invalid clip trim");
        }
    }

    private static void validGain(int gain, String id) {
        if (gain < 0 || gain > 200) throw invalid(id, "Gain must be between 0 and 200");
    }
}
