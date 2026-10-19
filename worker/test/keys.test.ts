import { describe, expect, it } from "vitest";
import { dailyIpHash, expressionKey, expressionSeenHash, ipIdentity } from "../keys";

describe("ipIdentity", () => {
  it("keeps IPv4 as is", () => {
    expect(ipIdentity("203.0.113.7")).toBe("203.0.113.7");
    expect(ipIdentity("unknown")).toBe("unknown");
  });

  it.each([
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:db8:1:2::a", "2001:db8:1:2::/64"],
    ["2001:0DB8:0001:0002:ffff::1", "2001:db8:1:2::/64"],
    ["2001:db8:1:2::", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["2001:db8::1:2:3:4", "2001:db8:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["fe80::1%eth0", "fe80:0:0:0::/64"],
    ["::ffff:203.0.113.7", "203.0.113.7"],
  ])("cuts %s to %s", (ip, expected) => {
    expect(ipIdentity(ip)).toBe(expected);
  });

  it("tells different /64s apart", () => {
    expect(ipIdentity("2001:db8:1:2::1")).not.toBe(ipIdentity("2001:db8:1:3::1"));
  });

  it("returns unparsable input unchanged", () => {
    expect(ipIdentity("2001:db8::1::2")).toBe("2001:db8::1::2");
    expect(ipIdentity("1:2:3")).toBe("1:2:3");
  });
});

describe("hashes", () => {
  it("rotates the IP hash by day", async () => {
    const a = await dailyIpHash("s", "2026-10-18", "203.0.113.7");
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(await dailyIpHash("s", "2026-10-19", "203.0.113.7")).not.toBe(a);
  });

  it("gives each (day, person, expression) its own seen hash", async () => {
    const a = await expressionSeenHash("s", "2026-10-18", "203.0.113.7", "en-ko:abc");
    expect(await expressionSeenHash("s", "2026-10-18", "203.0.113.7", "en-ko:def")).not.toBe(a);
    expect(await expressionSeenHash("s", "2026-10-18", "198.51.100.1", "en-ko:abc")).not.toBe(a);
    expect(await expressionSeenHash("s", "2026-10-19", "203.0.113.7", "en-ko:abc")).not.toBe(a);
  });

  it("keys expressions by direction and normalized term", async () => {
    const key = await expressionKey("en-ko", "No Cap!");
    expect(key).toMatch(/^en-ko:[0-9a-f]{32}$/);
    expect(await expressionKey("en-ko", "no cap")).toBe(key);
    expect(await expressionKey("ko-en", "no cap")).not.toBe(key);
    expect(await expressionKey("en-ko", "!!!")).toBeNull();
  });
});
