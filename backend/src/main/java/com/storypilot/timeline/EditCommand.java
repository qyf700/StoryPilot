package com.storypilot.timeline;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.annotation.JsonSubTypes;
import com.fasterxml.jackson.annotation.JsonTypeInfo;
import static com.storypilot.timeline.Timeline.*;

@JsonTypeInfo(use = JsonTypeInfo.Id.NAME, property = "type")
@JsonSubTypes({
    @JsonSubTypes.Type(value = EditCommand.InsertClip.class, name = "insertClip"),
    @JsonSubTypes.Type(value = EditCommand.RemoveClip.class, name = "removeClip"),
    @JsonSubTypes.Type(value = EditCommand.ReplaceClip.class, name = "replaceClip"),
    @JsonSubTypes.Type(value = EditCommand.SplitClip.class, name = "splitClip"),
    @JsonSubTypes.Type(value = EditCommand.JoinClips.class, name = "joinClips"),
    @JsonSubTypes.Type(value = EditCommand.TrimClip.class, name = "trimClip"),
    @JsonSubTypes.Type(value = EditCommand.MoveClip.class, name = "moveClip"),
    @JsonSubTypes.Type(value = EditCommand.MoveDialogue.class, name = "moveDialogue"),
    @JsonSubTypes.Type(value = EditCommand.SetCue.class, name = "setCue"),
    @JsonSubTypes.Type(value = EditCommand.SetMusic.class, name = "setMusic"),
    @JsonSubTypes.Type(value = EditCommand.SetGain.class, name = "setGain")
})
public sealed interface EditCommand {
    record InsertClip(Clip clip, @JsonProperty(required = true) int index) implements EditCommand {}
    record RemoveClip(String clipId) implements EditCommand {}
    record ReplaceClip(Clip clip) implements EditCommand {}
    record SplitClip(String clipId, @JsonProperty(required = true) int atFrame, String newClipId) implements EditCommand {}
    record JoinClips(String clipId, String rightClipId) implements EditCommand {}
    record TrimClip(String clipId, @JsonProperty(required = true) int sourceInFrame,
                    @JsonProperty(required = true) int sourceOutFrame) implements EditCommand {}
    record MoveClip(String clipId, @JsonProperty(required = true) int index) implements EditCommand {}
    record MoveDialogue(String itemId, @JsonProperty(required = true) long offsetSamples) implements EditCommand {}
    record SetCue(String cueId, @JsonProperty(required = true) Cue cue) implements EditCommand {}
    record SetMusic(String itemId, @JsonProperty(required = true) Music music) implements EditCommand {}
    record SetGain(String track, String itemId, @JsonProperty(required = true) int gain) implements EditCommand {}
}
