// Pure unit tests for room grammar, config validation, JSON payload bounds, presence merging, and topic levels.
import { describe, expect, test } from "bun:test";
import {
  ROOM_LIMITS, jsonPayloadProblem, mergePresence, presencePatchProblem,
  requiredTopicLevel, roomConfigProblem, roomNameProblem, topicProblem,
} from "../src/domain/room/rules";

describe("topic and room name grammar", () => {
  test("accepts valid topic and room names", () => {
    expect(topicProblem("chat")).toBeNull();
    expect(topicProblem("a1_.-z")).toBeNull();
    expect(topicProblem("a".repeat(48))).toBeNull();
    expect(roomNameProblem("game-7")).toBeNull();
    expect(roomNameProblem("0_room.1")).toBeNull();
    expect(roomNameProblem("9".repeat(48))).toBeNull();
  });

  test("rejects invalid topic and room names", () => {
    for (const bad of ["", "1abc", "Chat", "sys:ping", "a b", "a".repeat(49), 42, null]) {
      expect(topicProblem(bad)).not.toBeNull();
    }
    for (const bad of ["", "-game", "Game", "room:1", "a b", "a".repeat(49), 42, null]) {
      expect(roomNameProblem(bad)).not.toBeNull();
    }
  });
});

describe("roomConfigProblem and requiredTopicLevel", () => {
  test("validates room capability configs", () => {
    expect(roomConfigProblem({})).toBeNull();
    expect(roomConfigProblem({ topics: { chat: "interact", reset: "admin" } })).toBeNull();
    const sixteen = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`t${i}`, "interact"]));
    expect(roomConfigProblem({ topics: sixteen })).toBeNull();

    const seventeen = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`t${i}`, "interact"]));
    expect(roomConfigProblem({ topics: seventeen })).not.toBeNull();
    expect(roomConfigProblem({ extra: true })).not.toBeNull();
    expect(roomConfigProblem({ topics: "chat" })).not.toBeNull();
    expect(roomConfigProblem({ topics: { "bad:topic": "interact" } })).not.toBeNull();
    expect(roomConfigProblem({ topics: { chat: "view" } })).not.toBeNull();
  });

  test("unlisted topics default to admin", () => {
    const cfg = { topics: { reaction: "interact", clear: "admin" } };
    expect(requiredTopicLevel(cfg, "reaction")).toBe("interact");
    expect(requiredTopicLevel(cfg, "clear")).toBe("admin");
    expect(requiredTopicLevel(cfg, "other")).toBe("admin");
    expect(requiredTopicLevel(null, "reaction")).toBe("admin");
    expect(requiredTopicLevel(cfg, "toString")).toBe("admin");
  });
});

describe("JSON payload and presence merge bounds", () => {
  test("jsonPayloadProblem validates plain JSON, depth, cycles, forbidden keys, and 4 KiB limit", () => {
    expect(jsonPayloadProblem(undefined, { optional: true })).toBeNull();
    expect(jsonPayloadProblem(undefined, { optional: false })).not.toBeNull();
    expect(jsonPayloadProblem({ x: 1, ok: true, list: ["a", null] })).toBeNull();
    expect(jsonPayloadProblem({ bad: Number.NaN })).not.toBeNull();
    expect(jsonPayloadProblem({ bad: Number.POSITIVE_INFINITY })).not.toBeNull();
    expect(jsonPayloadProblem({ bad: () => {} })).not.toBeNull();
    expect(jsonPayloadProblem(new Date())).not.toBeNull();
    expect(jsonPayloadProblem({ ["__proto__"]: {} })).not.toBeNull();
    expect(jsonPayloadProblem(JSON.parse('{"__proto__": {"a": 1}}'))).not.toBeNull();
    expect(jsonPayloadProblem({ constructor: 1 })).not.toBeNull();

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(jsonPayloadProblem(cyclic)).not.toBeNull();

    let deep: unknown = "leaf";
    for (let i = 0; i < ROOM_LIMITS.maxDepth + 1; i++) deep = { a: deep };
    expect(jsonPayloadProblem(deep)).not.toBeNull();

    expect(jsonPayloadProblem({ s: "a".repeat(ROOM_LIMITS.maxJsonBytes) })).not.toBeNull();
  });

  test("mergePresence merges fields, deletes null keys, and rejects merged objects over 4 KiB", () => {
    expect(presencePatchProblem("nope")).not.toBeNull();
    expect(presencePatchProblem([])).not.toBeNull();
    const r1 = mergePresence({}, { cursor: { x: 10, y: 20 }, mode: "draw" });
    expect(r1).toEqual({ ok: true, next: { cursor: { x: 10, y: 20 }, mode: "draw" } });
    if (!r1.ok) throw new Error("expected ok");

    const r2 = mergePresence(r1.next, { mode: null, tool: "pen" });
    expect(r2).toEqual({ ok: true, next: { cursor: { x: 10, y: 20 }, tool: "pen" } });

    // Cumulative overflow rejected cleanly without mutating base.
    const big1 = mergePresence({}, { a: "x".repeat(3000) });
    if (!big1.ok) throw new Error("expected ok");
    const big2 = mergePresence(big1.next, { b: "y".repeat(2000) });
    expect(big2.ok).toBe(false);
    expect(big1.next).toEqual({ a: "x".repeat(3000) });
  });
});
