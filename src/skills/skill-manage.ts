import { lstat, mkdir, readFile, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Type } from "@sinclair/typebox";
import { atomicWriteFile, decodeUtf8Strict, withPathLock, type Tool, type ToolDescription, type ToolResult } from "../core";
import { BodyTooLargeError, readBodyCapped } from "../shared/capped-body";
import { errnoCode, errorMessage } from "../shared/errors";
import {
  checkSkillText,
  findSkill,
  isValidSkillName,
  loadSkill,
  skillApplies,
  SKILL_FILE,
  type DiscoverOptions,
  type Skill,
  type SkillRoot,
} from "./discover";
import { parseFrontmatter } from "../shared/frontmatter";
import { isFile, isSymlink, readHead, resolveInSkill } from "./files";
import { checkImportHost, createGuardedFetch, defaultLookup, type HostLookup, type ImportFetch } from "./netguard";
import { deletionMarker, markPendingDeletion, pendingSkillsDir } from "./pending";
import { errorResult, looksBinary, textResult, validate } from "./util";

export interface SkillManageOptions {
  /** Skill roots, highest precedence first (the project root, then the user root). */
  roots: readonly SkillRoot[];
  /** The ONLY folder this tool writes to. */
  userRoot: string;
  onWarning: (message: string) => void;
  /**
   * Fetch override for `import_url` (tests). Default: a GET over node:http(s) whose connection re-checks
   * every resolved address (no DNS rebinding window between the check and the connect).
   */
  fetch?: typeof fetch | ImportFetch;
  /** Host name resolver for the `import_url` address check (tests). Default: the system resolver. */
  lookup?: HostLookup;
  /** Skip the public-host check of `import_url` (tests with a local server only; never set by the CLI). */
  allowPrivateHosts?: boolean;
  /** Session conditions (`platforms:`/`tools:`): mutating actions act on the skill the session actually sees. */
  condition?: DiscoverOptions;
  /** Set for an unattended caller: every change lands here and waits for the user (see `pending.ts`). */
  pendingRoot?: string;
  /** Time limit of a whole `import_url`. Default 60 s. */
  importDeadlineMs?: number;
}

/** Most redirects `import_url` follows (each hop is checked against the public-host rule). */
const MAX_IMPORT_REDIRECTS = 5;

/** Longest response `import_url` will read, in BYTES (enforced while streaming, not after buffering). */
export const MAX_IMPORT_CHARS = 512 * 1024;
const IMPORT_DEADLINE_MS = 60_000;

/** Longest SKILL.md the tool accepts, in characters. */
export const MAX_SKILL_CONTENT_CHARS = 100_000;
/** Longest supporting file the tool writes, in bytes. */
export const MAX_SUPPORT_FILE_BYTES = 256 * 1024;

const ACTIONS = ["create", "patch", "write_file", "delete", "import_url"] as const;

const schema = Type.Object({
  // `enum` is for the model; the value is checked against ACTIONS in execute (TypeBox does not check it).
  action: Type.String({
    enum: [...ACTIONS],
    description:
      "create: a new skill (content = the whole SKILL.md). patch: replace old_text with new_text in SKILL.md or in file_path. write_file: create or overwrite a supporting file (file_path, content). delete: remove a skill of the user's own folder (never a project skill). import_url: fetch a SKILL.md from url (http/https) and create it as a skill; the name comes from its frontmatter.",
  }),
  name: Type.Optional(Type.String({ description: "Skill name: lowercase letters, digits and hyphens, at most 64. Omit for import_url (the name comes from the fetched frontmatter); if given there it must match." })),
  content: Type.Optional(Type.String({ description: "create: the whole SKILL.md (frontmatter with name and description, then the body). write_file: the file's content." })),
  old_text: Type.Optional(Type.String({ description: "patch: exact text to replace; must occur exactly once." })),
  new_text: Type.Optional(Type.String({ description: "patch: the replacement text." })),
  file_path: Type.Optional(Type.String({ description: "patch: a file in the skill folder instead of SKILL.md. write_file: where to write, for example references/notes.md (never SKILL.md)." })),
  url: Type.Optional(Type.String({ minLength: 1, description: "import_url: the http(s) URL of a SKILL.md file." })),
});

/** One-line excerpt of `text` for a permission prompt: whitespace collapsed, cut at `max` characters. */
function snippet(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  let end = max;
  const last = t.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${t.slice(0, end)}…`;
}

/** `work`, but rejects when `signal` aborts even if the fetch or the body ignores it. */
function beforeAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

function countMatches(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) return count;
    count++;
    from = i + 1;
  }
}

/** Replaces `oldText` when it occurs exactly once (same rules as the `edit` tool; line endings are kept). */
export function replaceOnce(
  content: string,
  oldText: string,
  newText: string,
): { ok: true; updated: string } | { ok: false; error: string } {
  if (oldText === "") return { ok: false, error: "old_text must not be empty." };
  if (oldText === newText) return { ok: false, error: "old_text and new_text are identical; nothing to change." };
  const crlf = (content.match(/\r\n/g) ?? []).length > (content.match(/(?<!\r)\n/g) ?? []).length;
  const adapt = (s: string): string => {
    const lf = s.replace(/\r\n/g, "\n");
    return crlf ? lf.replace(/\n/g, "\r\n") : lf;
  };
  const n = countMatches(content, oldText);
  if (n === 1) {
    const i = content.indexOf(oldText);
    return { ok: true, updated: content.slice(0, i) + adapt(newText) + content.slice(i + oldText.length) };
  }
  if (n > 1) {
    return { ok: false, error: `old_text matches ${n} places; it must match exactly once. Add surrounding context to make it unique.` };
  }
  const lf = content.replace(/\r\n/g, "\n");
  const lfOld = oldText.replace(/\r\n/g, "\n");
  const m = countMatches(lf, lfOld);
  if (m === 0) return { ok: false, error: "old_text was not found (0 matches). Check whitespace and exact wording." };
  if (m > 1) {
    return { ok: false, error: `old_text matches ${m} places (ignoring line endings); it must match exactly once. Add surrounding context to make it unique.` };
  }
  const i = lf.indexOf(lfOld);
  const out = lf.slice(0, i) + newText.replace(/\r\n/g, "\n") + lf.slice(i + lfOld.length);
  return { ok: true, updated: crlf ? out.replace(/\n/g, "\r\n") : out };
}

const builtWith = new WeakMap<Tool, SkillManageOptions>();

/** The same `skill_manage`, keeping every change pending; `undefined` for a tool this module did not build. */
export function stagedSkillManage(tool: Tool): Tool | undefined {
  const options = builtWith.get(tool);
  return options && createSkillManageTool({ ...options, pendingRoot: pendingSkillsDir(options.userRoot) });
}

export function createSkillManageTool(options: SkillManageOptions): Tool {
  const { pendingRoot } = options;
  const userRoot: SkillRoot = { dir: options.userRoot, scope: "user" };
  const projectRoots = options.roots.filter((r) => r.scope === "project");

  /** The skill to change: it must be the one the model gets, and it must live in the user root. */
  async function editable(name: string): Promise<{ ok: true; skill: Skill } | { ok: false; error: string }> {
    if (pendingRoot !== undefined) {
      if (await isFile(deletionMarker(pendingRoot, name))) return { ok: false, error: `Skill "${name}" is already pending deletion.` };
      // A skill that is only pending so far.
      const staged = await loadSkill({ dir: pendingRoot, scope: "user" }, name);
      if (staged.kind === "skill" && !(await isFile(join(userRoot.dir, name, SKILL_FILE)))) return { ok: true, skill: staged.skill };
    }
    const effective = await findSkill(options.roots, name, options.onWarning, options.condition ?? {});
    if (!effective) return { ok: false, error: `Skill "${name}" not found. Use action "create" to make it.` };
    if (effective.scope === "project") {
      return {
        ok: false,
        error: `Skill "${name}" comes from the project (${effective.dir}) and Karsa never writes into the project folder. Create a skill with another name in your own skills instead, or edit the project file by hand.`,
      };
    }
    return { ok: true, skill: effective };
  }

  /** Says in a result that the change is not in force yet. */
  function done(text: string, details: { action: string; name: string; path: string }): ToolResult {
    if (pendingRoot === undefined) return textResult(text, details);
    return textResult(
      `${text} It is pending: it takes effect only after the user runs \`karsa skills accept ${details.name}\`.`,
      details,
    );
  }

  async function create(name: string, content: string | undefined): Promise<ToolResult> {
    if (content === undefined || content.trim() === "") return errorResult('action "create" needs content: the whole SKILL.md.');
    if (content.length > MAX_SKILL_CONTENT_CHARS) {
      return errorResult(`content is ${content.length} characters; the limit is ${MAX_SKILL_CONTENT_CHARS}.`);
    }
    const check = checkSkillText(content, name);
    if (!check.ok) return errorResult(`Invalid SKILL.md: ${check.error}`);
    for (const root of projectRoots) {
      const existing = await loadSkill(root, name);
      // Only an APPLICABLE project skill would hide the new one; a conditional skill that does
      // not apply in this session does not shadow (same rule as discovery).
      if (existing.kind === "skill" && skillApplies(existing.skill, options.condition ?? {})) {
        return errorResult(`A project skill named "${name}" already exists and would hide a new one. Pick another name.`);
      }
    }
    if (pendingRoot !== undefined && (await isFile(join(userRoot.dir, name, SKILL_FILE)))) {
      return errorResult(`Skill "${name}" already exists. Use action "patch" to change it or "write_file" to add a file.`);
    }
    const dir = join(pendingRoot ?? userRoot.dir, name);
    const file = join(dir, SKILL_FILE);
    try {
      await mkdir(dir, { recursive: true });
      // Create-only: the check and the atomic write run under the path lock, so two creates of one name cannot both win.
      const exists = await withPathLock(file, async () => {
        if (await lstat(file).then(() => true, () => false)) return true;
        await atomicWriteFile(file, content);
        return false;
      });
      if (exists) return errorResult(`Skill "${name}" already exists. Use action "patch" to change it or "write_file" to add a file.`);
    } catch (e) {
      return errorResult(`Cannot create the skill: ${errorMessage(e)}`);
    }
    return done(`Created skill "${name}" at ${file}.`, { action: "create", name, path: file });
  }

  async function patch(
    name: string,
    filePath: string | undefined,
    oldText: string | undefined,
    newText: string | undefined,
  ): Promise<ToolResult> {
    if (oldText === undefined || newText === undefined) return errorResult('action "patch" needs old_text and new_text.');
    const target = await editable(name);
    if (!target.ok) return errorResult(target.error);
    const { skill } = target;
    const rel = filePath ?? SKILL_FILE;
    const resolved = await resolveInSkill(skill.dir, rel);
    if (!resolved.ok) return errorResult(resolved.error);
    const abs = pendingRoot === undefined ? resolved.abs : join(pendingRoot, name, resolved.rel);
    const source = async () => ((await isFile(abs)) ? abs : resolved.abs);
    if (!(await isFile(await source()))) return errorResult(`File "${resolved.rel}" not found in skill "${name}".`);
    const head = await readHead(await source(), MAX_SKILL_CONTENT_CHARS * 4);
    if (head.size > head.buf.length) return errorResult(`"${resolved.rel}" is too large to patch.`);
    if (looksBinary(head.buf)) return errorResult(`"${resolved.rel}" looks like a binary file; patch only handles text.`);
    // Read-modify-write under the path lock so two patches to one file both land.
    return withPathLock(abs, async () => {
      const raw = await readFile(await source());
      const decoded = decodeUtf8Strict(raw);
      if (!decoded.ok) {
        return errorResult(`"${resolved.rel}" in skill "${name}" is not valid UTF-8; patch refuses to rewrite it.`);
      }
      const bom = decoded.bom ? "\uFEFF" : "";
      const replaced = replaceOnce(decoded.text, oldText, newText);
      if (!replaced.ok) return errorResult(`${replaced.error} (${resolved.rel} in skill "${name}")`);
      if (resolved.rel === SKILL_FILE) {
        if (replaced.updated.length > MAX_SKILL_CONTENT_CHARS) {
          return errorResult(`The patched SKILL.md would be ${replaced.updated.length} characters; the limit is ${MAX_SKILL_CONTENT_CHARS}.`);
        }
        const check = checkSkillText(bom + replaced.updated, name);
        if (!check.ok) return errorResult(`The patch would leave SKILL.md invalid, so nothing was written: ${check.error}`);
      }
      try {
        await mkdir(dirname(abs), { recursive: true });
        await atomicWriteFile(abs, bom + replaced.updated);
      } catch (e) {
        return errorResult(`Cannot write ${abs}: ${errorMessage(e)}`);
      }
      return done(`Patched ${resolved.rel} in skill "${name}".`, { action: "patch", name, path: abs });
    });
  }

  async function writeSupportFile(name: string, filePath: string | undefined, content: string | undefined): Promise<ToolResult> {
    if (filePath === undefined || filePath.trim() === "") return errorResult('action "write_file" needs file_path.');
    if (content === undefined) return errorResult('action "write_file" needs content.');
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_SUPPORT_FILE_BYTES) {
      return errorResult(`content is ${bytes} bytes; the limit for a supporting file is ${MAX_SUPPORT_FILE_BYTES}.`);
    }
    const target = await editable(name);
    if (!target.ok) return errorResult(target.error);
    const { skill } = target;
    const resolved = await resolveInSkill(skill.dir, filePath);
    if (!resolved.ok) return errorResult(resolved.error);
    if (resolved.rel.toLowerCase() === SKILL_FILE.toLowerCase()) {
      return errorResult('SKILL.md cannot be written with write_file; use action "patch" (or "create" for a new skill) so the frontmatter stays valid.');
    }
    const abs = pendingRoot === undefined ? resolved.abs : join(pendingRoot, name, resolved.rel);
    try {
      await mkdir(dirname(abs), { recursive: true });
      // The folder now exists; make sure it really is inside the skill (a link could have led out).
      const again = await resolveInSkill(pendingRoot === undefined ? skill.dir : join(pendingRoot, name), filePath);
      if (!again.ok) return errorResult(again.error);
      if (await isSymlink(abs)) return errorResult(`"${resolved.rel}" is a symbolic link; Karsa will not write through it.`);
      await withPathLock(abs, () => atomicWriteFile(abs, content));
    } catch (e) {
      return errorResult(`Cannot write ${resolved.rel}: ${errorMessage(e)}`);
    }
    return done(`Wrote ${resolved.rel} (${bytes} bytes) in skill "${name}".`, {
      action: "write_file",
      name,
      path: abs,
    });
  }

  async function removeSkill(name: string): Promise<ToolResult> {
    // A skill that never left the pending folder has nothing to keep for the user to decide.
    if (pendingRoot !== undefined && !(await isFile(join(userRoot.dir, name, SKILL_FILE)))) {
      const staged = join(pendingRoot, name);
      if (await isFile(join(staged, SKILL_FILE))) {
        await rm(staged, { recursive: true, force: true });
        return textResult(`Dropped the pending skill "${name}".`, { action: "delete", name, path: staged });
      }
    }
    const effective = await findSkill(options.roots, name, options.onWarning, options.condition ?? {});
    if (!effective) return errorResult(`Skill "${name}" not found.`);
    if (effective.scope === "project") {
      return errorResult(
        `Skill "${name}" comes from the project (${effective.dir}) and Karsa never deletes project skills. Remove that folder by hand if you really mean it.`,
      );
    }
    const dir = join(userRoot.dir, name);
    try {
      if (pendingRoot !== undefined) {
        const marker = await markPendingDeletion(pendingRoot, name);
        return done(`Marked skill "${name}" for deletion.`, { action: "delete", name, path: marker });
      }
      const st = await lstat(dir);
      // A symlinked skill folder: remove only the link itself, never what it points at.
      if (st.isSymbolicLink()) await unlink(dir);
      else await rm(dir, { recursive: true, force: true });
    } catch (e) {
      if (errnoCode(e) === "ENOENT") return errorResult(`Skill "${name}" not found.`);
      return errorResult(`Cannot delete the skill: ${errorMessage(e)}`);
    }
    return textResult(`Deleted skill "${name}" (${dir}).`, { action: "delete", name, path: dir });
  }

  async function importUrl(url: string | undefined, expectedName: string, signal?: AbortSignal): Promise<ToolResult> {
    if (url === undefined || url.trim() === "") return errorResult('action "import_url" needs url.');
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return errorResult(`"${url}" is not a valid URL.`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return errorResult(`Only http(s) URLs can be imported (got ${parsed.protocol}).`);
    }
    const lookup = options.lookup ?? defaultLookup;
    const doFetch: ImportFetch =
      (options.fetch as ImportFetch | undefined) ??
      createGuardedFetch({ lookup, ...(options.allowPrivateHosts === true ? { allowPrivateHosts: true } : {}) });
    const deadlineMs = options.importDeadlineMs ?? IMPORT_DEADLINE_MS;
    const deadline = AbortSignal.timeout(deadlineMs);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const reason = (e: unknown) => (deadline.aborted ? `it took longer than ${deadlineMs / 1000} s` : errorMessage(e));
    let response: Response;
    let current = parsed;
    // Redirects are followed by hand so EVERY hop is checked: a public host must not bounce the
    // fetch to 169.254.169.254 or a loopback service.
    for (let hop = 0; ; hop++) {
      if (options.allowPrivateHosts !== true) {
        const refused = await beforeAbort(checkImportHost(current, lookup), stop).catch((e) => `Cannot fetch ${url}: ${reason(e)}`);
        if (refused !== undefined) return errorResult(refused);
      }
      try {
        response = await beforeAbort(doFetch(current, { signal: stop, redirect: "manual" }), stop);
      } catch (e) {
        return errorResult(`Cannot fetch ${url}: ${reason(e)}`);
      }
      const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      if (location === null) break;
      await (response as { body?: ReadableStream | null }).body?.cancel().catch(() => {});
      if (hop >= MAX_IMPORT_REDIRECTS) return errorResult(`Fetching ${url} was redirected more than ${MAX_IMPORT_REDIRECTS} times. Nothing was imported.`);
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return errorResult(`The fetch of ${url} redirected somewhere invalid. Nothing was imported.`);
      }
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        return errorResult(`The fetch of ${url} redirected to a non-http(s) URL (${next.protocol}). Nothing was imported.`);
      }
      current = next;
    }
    if (!response.ok) return errorResult(`Fetching ${url} failed with HTTP ${response.status}.`);
    // A redirect may not smuggle the import to a non-http(s) scheme.
    if (response.url !== "") {
      let final: URL;
      try {
        final = new URL(response.url);
      } catch {
        return errorResult(`The fetch of ${url} redirected somewhere invalid. Nothing was imported.`);
      }
      if (final.protocol !== "http:" && final.protocol !== "https:") {
        return errorResult(`The fetch of ${url} redirected to a non-http(s) URL (${final.protocol}). Nothing was imported.`);
      }
    }
    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > MAX_IMPORT_CHARS) {
      return errorResult(`The file at ${url} is ${declared} bytes; the import limit is ${MAX_IMPORT_CHARS} bytes.`);
    }
    let content: string;
    try {
      content = await beforeAbort(readBodyCapped(response, MAX_IMPORT_CHARS), stop);
    } catch (e) {
      if (e instanceof BodyTooLargeError) return errorResult(`The file at ${url} is larger than the import limit (${MAX_IMPORT_CHARS} bytes). Nothing was imported.`);
      return errorResult(`Cannot read ${url}: ${reason(e)}`);
    }
    const fm = parseFrontmatter(content);
    const name = fm?.meta.name;
    if (name === undefined || !isValidSkillName(name)) {
      return errorResult(`The file at ${url} is not a SKILL.md (missing or invalid frontmatter name). Nothing was imported.`);
    }
    if (expectedName.trim() !== "" && expectedName !== name) {
      return errorResult(`The skill at ${url} is named "${name}", not "${expectedName}". Nothing was imported.`);
    }
    const created = await create(name, content);
    if (created.isError) return created;
    return textResult(`Imported skill "${name}" from ${url}.`, { action: "import_url", name, url });
  }

  const tool: Tool = {
    name: "skill_manage",
    description:
      "Create or improve a skill (reusable instructions) in the user's own skills folder. Actions: create (name, content = the whole SKILL.md with name and description in the frontmatter), " +
      "patch (name, old_text, new_text, optional file_path; old_text must match exactly once), write_file (name, file_path such as references/notes.md, content), " +
      "delete (name; only skills of the user's own folder, never project skills), import_url (url of a SKILL.md; the skill name comes from its frontmatter). " +
      "Skills of the project folder are read-only for every action.",
    parameters: schema,
    describe(params): ToolDescription {
      const p = (typeof params === "object" && params !== null ? params : {}) as {
        action?: unknown;
        name?: unknown;
        file_path?: unknown;
        content?: unknown;
        old_text?: unknown;
        new_text?: unknown;
        url?: unknown;
      };
      const action = typeof p.action === "string" ? p.action : "?";
      const name = typeof p.name === "string" ? p.name : "?";
      const file = typeof p.file_path === "string" && p.file_path !== "" ? p.file_path : undefined;
      // What the user approves must show what will happen: the URL for an import, the content for a
      // write, the old and the new text for a patch (the model never shows them in the prompt itself).
      if (action === "import_url") {
        const url = typeof p.url === "string" && p.url.trim() !== "" ? snippet(p.url, 300) : "?";
        return { action: "skill_manage", resource: url, summary: `Skill import_url: ${url}` };
      }
      const resource = file ? `${name}/${file}` : name;
      let detail = "";
      if ((action === "create" || action === "write_file") && typeof p.content === "string") {
        const size = action === "create" ? `${p.content.length} chars` : `${Buffer.byteLength(p.content, "utf8")} bytes`;
        detail = ` (${size}): "${snippet(p.content, 120)}"`;
      } else if (action === "patch" && typeof p.old_text === "string" && typeof p.new_text === "string") {
        detail = `: replace "${snippet(p.old_text, 80)}" with "${snippet(p.new_text, 80)}"`;
      }
      return { action: "skill_manage", resource, summary: `Skill ${action}: ${resource}${detail}` };
    },
    async execute(_id, params, signal): Promise<ToolResult> {
      const v = validate("skill_manage", schema, params);
      if (!v.ok) return errorResult(v.error);
      const a = v.value;
      if (!(ACTIONS as readonly string[]).includes(a.action)) {
        return errorResult(`Unknown action "${a.action}". Use create, patch, write_file, delete or import_url.`);
      }
      try {
        const name = typeof a.name === "string" ? a.name : "";
        if (a.action === "import_url") return await importUrl(a.url, name, signal);
        if (!isValidSkillName(name)) {
          return errorResult(`"${name}" is not a valid skill name (lowercase letters, digits and hyphens, at most 64, starting with a letter or digit).`);
        }
        switch (a.action) {
          case "create":
            return await create(name, a.content);
          case "patch":
            return await patch(name, a.file_path, a.old_text, a.new_text);
          case "delete":
            return await removeSkill(name);
          default:
            return await writeSupportFile(name, a.file_path, a.content);
        }
      } catch (e) {
        return errorResult(`skill_manage failed: ${errorMessage(e)}`);
      }
    },
  };
  builtWith.set(tool, options);
  return tool;
}
