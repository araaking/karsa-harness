// The SSRF guard itself (moved from skills to shared in F2-10; skill-manage-safety.test.ts still
// covers it through `import_url`). DNS is stubbed; nothing leaves the machine.

import { describe, expect, test } from "bun:test";
import { beforeAbort, checkPublicHost, createGuardedFetch, guardedLookup, isBlockedAddress } from "../../src/shared/netguard";
import { isBlockedAddress as fromSkills } from "../../src/skills/netguard";

const BLOCKED = [
  "0.0.0.0", "10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.0.1",
  "100.64.0.1", "100.100.100.200", "192.0.0.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
  "::", "::1", "[::1]", "::127.0.0.1", "::ffff:127.0.0.1", "::ffff:a9fe:a9fe", "::ffff:0:10.0.0.1",
  "64:ff9b::a9fe:a9fe", "64:ff9b::127.0.0.1", "64:ff9b:1::1", "2002:7f00:1::", "2002:a9fe:a9fe::",
  "2001::1", "fe80::1", "fe80::1%eth0", "fec0::1", "fc00::1", "fd00:ec2::254", "ff02::1", "not-an-ip", "",
];
const OPEN = ["1.1.1.1", "93.184.216.34", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::"];

describe("netguard: addresses", () => {
  test.each(BLOCKED)("%s is blocked", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });
  test.each(OPEN)("%s is public", (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
  test("skills re-exports the same guard", () => {
    expect(fromSkills).toBe(isBlockedAddress);
  });
});

describe("netguard: hosts", () => {
  const check = (url: string, ips: string[] = ["93.184.216.34"]) => checkPublicHost(new URL(url), async () => ips, "web_fetch");

  test("a name is judged by every address it resolves to", async () => {
    expect(await check("http://a.example/")).toBeUndefined();
    expect(await check("http://a.example/", ["93.184.216.34", "::1"])).toContain("private");
    expect(await check("http://a.example/", [])).toContain("Cannot resolve");
    expect(await checkPublicHost(new URL("http://a.example/"), () => Promise.reject(new Error("NXDOMAIN")))).toContain("NXDOMAIN");
  });

  test("localhost names are refused whatever DNS says", async () => {
    for (const url of ["http://localhost/", "http://LOCALHOST./", "http://x.localhost/"]) expect(await check(url)).toContain("private");
  });

  test("the lookup used to connect refuses a blocked address", async () => {
    const resolve = (ips: string[], allow = false) =>
      new Promise<string | undefined>((done) => {
        guardedLookup(async () => ips, allow, "web_fetch")("a.example", {}, (err) => done(err?.code));
      });
    expect(await resolve(["93.184.216.34"])).toBeUndefined();
    expect(await resolve(["93.184.216.34", "10.0.0.1"])).toBe("EACCES");
    expect(await resolve(["10.0.0.1"], true)).toBeUndefined();
  });

  test("an already aborted signal sends nothing", async () => {
    const stop = new AbortController();
    stop.abort();
    const fetch = createGuardedFetch({ lookup: async () => ["93.184.216.34"] });
    await expect(fetch(new URL("http://a.example/"), { signal: stop.signal })).rejects.toThrow("aborted");
  });

  test("beforeAbort rejects with the signal's reason even if the work ignores it", async () => {
    const stop = new AbortController();
    const hung = beforeAbort(new Promise<never>(() => {}), stop.signal);
    stop.abort(new Error("over"));
    await expect(hung).rejects.toThrow("over");
    await expect(beforeAbort(Promise.resolve(1), stop.signal)).rejects.toThrow("over");
    expect(await beforeAbort(Promise.resolve(1), new AbortController().signal)).toBe(1);
  });
});
