package com.storypilot.timeline;

import tools.jackson.core.StreamReadFeature;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.MapperFeature;
import tools.jackson.databind.SerializationFeature;
import tools.jackson.databind.json.JsonMapper;

import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;

final class TimelineJson {
    private static final JsonMapper MAPPER = JsonMapper.builder()
        .enable(MapperFeature.SORT_PROPERTIES_ALPHABETICALLY)
        .enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS)
        .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
        .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
        .enable(DeserializationFeature.FAIL_ON_NULL_FOR_PRIMITIVES)
        .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
        .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
        .disable(MapperFeature.ALLOW_COERCION_OF_SCALARS)
        .build();

    static <T> T parse(byte[] bytes, Class<T> type) { return MAPPER.readValue(bytes, type); }

    static <T> T parse(String json, Class<T> type) { return MAPPER.readValue(json, type); }

    static JsonNode tree(byte[] bytes) { return MAPPER.readTree(bytes); }

    static <T> T decode(JsonNode node, Class<T> type) { return MAPPER.treeToValue(node, type); }

    static String serialize(Object value) { return MAPPER.writeValueAsString(value); }

    static String hash(Object value) {
        Object canonical = value instanceof JsonNode tree ? MAPPER.treeToValue(tree, Object.class) : value;
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(MAPPER.writeValueAsBytes(canonical)));
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }
}
