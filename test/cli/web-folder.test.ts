// A session works in its folder. One that is there but may not be read (a macOS folder permission the
// user denied answers EPERM, file modes answer EACCES) is refused with the stable code `folder_forbidden`,
// so the app can say how to allow it.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { textReply } from "../support/fake-llm";
import { makeSandbox, writeTestConfig, type Sandbox } from "./helpers";
import { startWeb, webHeaders, type Web } from "./web-support";

let sb: Sandbox;
let web: Web;
let locked: string[];

beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
  locked = [];
  web = await startWeb(sb, [textReply("done")]);
});
afterEach(async () => {
  await web.server.close();
  // Or the sandbox cannot be removed.
  for (const dir of locked) await fsp.chmod(dir, 0o700);
  await sb.cleanup();
});

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${web.base}${path}`, {
    method,
    headers: webHeaders(web.server.token),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json() };
}

async function folder(...path: string[]): Promise<string> {
  const dir = join(sb.root, ...path);
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

async function lock(dir: string): Promise<void> {
  await fsp.chmod(dir, 0o000);
  locked.push(dir);
}

const live = async () => (await call("GET", "/api/sessions")).data.sessions as { sessionId: string; state: string }[];

const forbidden = (cwd: string) => ({
  status: 403,
  data: { error: `Karsa is not allowed to read this folder: ${cwd}`, code: "folder_forbidden" },
});

// File modes do not hold root back, and Windows has none.
const modes = process.platform !== "win32" && process.getuid?.() !== 0;

describe("POST /api/sessions for a folder that cannot be read", () => {
  test.if(modes)("its own mode forbids reading it (EACCES): 403 folder_forbidden, and nothing is started", async () => {
    const cwd = await folder("locked");
    await lock(cwd);
    expect(await call("POST", "/api/sessions", { cwd })).toEqual(forbidden(cwd));
    expect(await live()).toEqual([]);
  });

  test.if(modes)("its parent forbids reaching it (EACCES): folder_forbidden, not \"not a folder\"", async () => {
    const cwd = await folder("outer", "inner");
    await lock(join(sb.root, "outer"));
    expect(await call("POST", "/api/sessions", { cwd })).toEqual(forbidden(cwd));
  });

  test("a denied macOS folder permission (EPERM: it can be looked at, not listed): folder_forbidden", async () => {
    const cwd = await folder("Documents", "project");
    const real = fsp.readdir;
    const spy = spyOn(fsp, "readdir").mockImplementation(((path: string, ...rest: []) => {
      if (path !== cwd) return real(path, ...rest);
      return Promise.reject(Object.assign(new Error("EPERM: operation not permitted, scandir"), { code: "EPERM" }));
    }) as typeof fsp.readdir);
    try {
      expect(await call("POST", "/api/sessions", { cwd })).toEqual(forbidden(cwd));
    } finally {
      spy.mockRestore();
    }
  });

  test.if(modes)("resuming a session whose folder may no longer be read: folder_forbidden", async () => {
    const cwd = await folder("later");
    const id = (await call("POST", "/api/sessions", { cwd })).data.sessionId as string;
    expect((await call("POST", `/api/sessions/${id}/prompt`, { text: "go" })).status).toBe(200);
    expect((await call("DELETE", `/api/sessions/${id}`)).status).toBe(200);
    await lock(cwd);
    expect(await call("POST", "/api/sessions", { resumeId: id })).toEqual(forbidden(cwd));
  });

  test("a folder that is not there, and a file, stay a 400 without a code", async () => {
    const file = join(sb.root, "file.txt");
    await Bun.write(file, "x");
    for (const cwd of [join(sb.root, "missing"), file]) {
      expect(await call("POST", "/api/sessions", { cwd })).toEqual({
        status: 400,
        data: { error: `cwd is not an existing folder: ${cwd}` },
      });
    }
  });
});
