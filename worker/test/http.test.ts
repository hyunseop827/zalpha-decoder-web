import { describe, expect, it } from "vitest";
import { originHost, readBodyLimited } from "../http";

const post = (body: BodyInit, headers: Record<string, string> = {}) =>
  new Request("https://zalpha.test/api/decode", { method: "POST", body, headers });

/** A body sent in chunks with no Content-Length, like a chunked upload. */
function streamed(chunks: string[]) {
  const encoder = new TextEncoder();
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[pulled++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(encoder.encode(chunk));
    },
  });
  return { request: post(stream), pulled: () => pulled };
}

describe("readBodyLimited", () => {
  it("returns a body within the limit as text, counting bytes, not characters", async () => {
    expect(await readBodyLimited(post('{"text":"킹받네"}'), 64)).toBe('{"text":"킹받네"}');
    // 3 Hangul syllables are 9 bytes in UTF-8.
    expect(await readBodyLimited(post("킹받네"), 9)).toBe("킹받네");
    expect(await readBodyLimited(post("킹받네"), 8)).toBeNull();
  });

  it("refuses a Content-Length over the limit without reading the body", async () => {
    const { request, pulled } = streamed(["a".repeat(10), "b"]);
    const declared = new Request(request, { headers: { "content-length": "9000" } });
    const before = pulled(); // a stream pulls its first chunk ahead, before anyone reads
    expect(await readBodyLimited(declared, 8192)).toBeNull();
    expect(pulled()).toBe(before);
  });

  it("stops reading a body without Content-Length once it passes the limit", async () => {
    const { request, pulled } = streamed(["a".repeat(6000), "b".repeat(6000), "c".repeat(6000), "d"]);
    expect(await readBodyLimited(request, 8192)).toBeNull();
    expect(pulled()).toBeLessThan(4);
  });

  it("treats a missing body as empty", async () => {
    expect(await readBodyLimited(new Request("https://zalpha.test/"), 10)).toBe("");
  });
});

describe("originHost", () => {
  const from = (origin?: string) => originHost(post("{}", origin === undefined ? {} : { origin }));

  it("keeps only the hostname of the Origin header", () => {
    expect(from("https://evil.example:8443")).toBe("evil.example");
    expect(from("https://user:secret@evil.example/path?q=010-1234-5678")).toBe("evil.example");
    expect(from("null")).toBe("null");
  });

  it("says invalid for anything that isn't a URL with a host", () => {
    expect(from("my phone is 010-1234-5678")).toBe("invalid");
    expect(from("data:text/plain,hello")).toBe("invalid");
    expect(from("")).toBe("invalid");
    expect(from()).toBe("invalid");
  });
});
