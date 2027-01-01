import { describe, expect, it } from "vitest";
import { joinSseData, replaceSseFrameData, sseDataValue, sseFrameData } from "../common/sse.js";

describe("sseDataValue", () => {
  it("reads a data field written with the conventional space", () => {
    expect(sseDataValue('data: {"type":"ping"}')).toBe('{"type":"ping"}');
  });

  // Previously the SSE parsers matched only `"data: "`, so a conforming
  // upstream that omitted the optional space had its frames skipped — and the
  // thinking-fix stream exists precisely for upstreams that do not conform.
  it("reads a data field written without the optional space", () => {
    expect(sseDataValue('data:{"type":"ping"}')).toBe('{"type":"ping"}');
  });

  it("strips only the single framing space", () => {
    expect(sseDataValue("data:  padded")).toBe(" padded");
  });

  it("reads an empty data field either way", () => {
    expect(sseDataValue("data:")).toBe("");
    expect(sseDataValue("data: ")).toBe("");
  });

  it("ignores lines that are not data fields", () => {
    expect(sseDataValue("event: message")).toBeNull();
    expect(sseDataValue(": keep-alive")).toBeNull();
    expect(sseDataValue("")).toBeNull();
  });

  it("does not treat a longer field name as data", () => {
    expect(sseDataValue("database: value")).toBeNull();
  });

  it("distinguishes a missing data field from an empty one", () => {
    // `null` means the line is not a data field; an empty string is a
    // real, empty one.
    expect(sseDataValue("data:")).not.toBeNull();
    expect(sseDataValue("id: 1")).toBeNull();
  });
});

describe("joinSseData", () => {
  it("joins every data line of a block with a newline", () => {
    expect(joinSseData('event: x\ndata: {"a":\ndata:1}\nid: 7')).toBe('{"a":\n1}');
  });

  it("accepts CRLF line ends", () => {
    expect(joinSseData('event: x\r\ndata:{"a":1}\r\nid: 7')).toBe('{"a":1}');
  });

  it("returns null for a block without a data line", () => {
    expect(joinSseData(": keep-alive")).toBeNull();
    expect(sseFrameData(["event: ping"])).toBeNull();
  });

  it("keeps a trailing empty data line as an empty value", () => {
    expect(sseFrameData(["data: {}", "data:"])).toBe("{}\n");
  });
});

describe("replaceSseFrameData", () => {
  it("writes one data line where the first was and keeps other fields", () => {
    expect(replaceSseFrameData(["event: x", "data: a", "id: 1", "data:b"], "{}")).toEqual([
      "event: x",
      "data: {}",
      "id: 1",
    ]);
  });
});
