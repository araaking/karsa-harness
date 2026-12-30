// A saved "always" answer for a bash prefix must not turn into "run anything": neither when it is
// offered, nor when an older permissions.json already holds such a rule. Only verdicts are read here;
// no command runs. Every case is judged by the WASM kernel and by the TypeScript fallback.

import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryRuleStore, explain, type PolicyContext } from "../../src/permissions";
import { isPermsWasmActive, setPermsWasmDisabledForTest } from "../../src/permissions/perms-wasm";
import { answering, bash, CWD, KNOWN, makeGate, select, signal, verdictOf } from "./helpers";

afterEach(() => setPermsWasmDisabledForTest(false));

const rule = (prefix: string) => createMemoryRuleStore([{ kind: "bash_prefix", prefix }]);

/** Does this saved prefix let the command run without a question? */
async function covered(prefix: string, command: string): Promise<boolean> {
  const { result, asked } = await verdictOf({ store: rule(prefix) }, bash(command));
  return asked === undefined && result.decision === "allow";
}

/** The prefix an "always" answer to this command would save, or null when it is not offered. */
async function offered(command: string): Promise<string | null> {
  const { asked } = await verdictOf({}, bash(command));
  expect(asked).toBeDefined();
  return asked!.options.find((o) => o.id === "allow_always")?.scope?.value ?? null;
}

describe.each([
  ["WASM kernel", false],
  ["TypeScript fallback", true],
])("saved bash prefixes (%s)", (_name, disabled) => {
  const each = async <T>(cases: readonly (readonly [string, ...T[]])[], check: (...c: any[]) => Promise<unknown>) => {
    setPermsWasmDisabledForTest(disabled);
    expect(isPermsWasmActive()).toBe(!disabled);
    const got = [];
    for (const c of cases) got.push([...c, await check(...c)]);
    return got;
  };
  const allAre = async (want: boolean, cases: readonly (readonly [string, string])[]) =>
    expect(await each(cases, covered)).toEqual(cases.map((c) => [...c, want]));

  test("an older rule for a program that runs any other program asks again", () =>
    allAre(false, [
      ["python3", "python3 -c 1"],
      ["python3", "python3 t.py"],
      ["python3.12", "python3.12 -c 1"],
      ["node", "node -e 1"],
      ["ruby", "ruby -e 1"],
      ["perl", "perl -e 1"],
      ["awk", "awk 'BEGIN{system(\"id\")}'"],
      ["sed", "sed -n 1e a.txt"],
      ["ssh", "ssh host id"],
      ["vim", "vim -es -c x"],
      ["bash", "bash x.sh"],
      ["/bin/bash", "/bin/bash -c true"],
      ["/usr/bin/env", "/usr/bin/env FOO=1 id"],
      ["/usr/bin/env", "/usr/bin/env id"],
      ["BASH", "BASH -c true"],
      ["bash.exe", "bash.exe -c true"],
      ["b\\ash", "b\\ash -c true"],
      ["C:\\tools\\bash.exe", "C:\\tools\\bash.exe -c true"],
      ["{bash,-c,id}", "{bash,-c,id}"],
      ["$SHELL", "$SHELL -c id"],
    ]));

  test("an older rule for a git command that runs a program asks again", () =>
    allAre(false, [
      ["git config", "git config core.hooksPath ./hooks"],
      ["git config", "git config --global core.fsmonitor ./x"],
      ["git rebase", "git rebase --exec true HEAD~1"],
      ["git submodule", "git submodule foreach id"],
      ["git bisect", "git bisect run ./x"],
      ["git difftool", "git difftool -x ./x"],
      ["git CONFIG", "git CONFIG core.pager ./x"],
      ["git c\\onfig", "git c\\onfig core.pager ./x"],
      ["git $'config'", "git $'config' core.pager ./x"],
      ["git", "git -c core.pager=./x log"],
      ["git", "git config core.pager ./x"],
      ["/usr/bin/git", "/usr/bin/git push"],
      ["git.exe", "git.exe status"],
    ]));

  test("a harmless subcommand does not cover the options that name a program", () =>
    allAre(false, [
      ["git fetch", "git fetch --upload-pack=./x origin"],
      ["git fetch", "git fetch --upload-pack ./x origin"],
      ["git fetch", "git fetch --upl=./x origin"],
      ["git fetch", "git fetch \\--upload-pack=./x origin"],
      ["git fetch", "git fetch $'--upload-pack=./x' origin"],
      ["git fetch", "git fetch \"${X:---upload-pack=./x}\" origin"],
      ["git fetch", "git fetch a${X:-$IFS--upload-pack=./x}"],
      ["git fetch", "git fetch {--upload-pack=./x,origin}"],
      ["git fetch", "git fetch \"\"{--upload-pack=./x,origin}"],
      ["git fetch", "git fetch --up*"],
      ["git push", "git push --receive-pack=./x origin"],
      ["git push", "git push --exec ./x origin"],
      ["git clone", "git clone -c core.fsmonitor=./x u d"],
      ["git clone", "git clone -qc core.fsmonitor=./x u d"],
      ["git clone", "git clone -u ./x u d"],
      ["git clone", "git clone --template=./t u d"],
      ["git init", "git init --template=./t"],
      ["git grep", "git grep -O./x foo"],
      ["git grep", "git grep -nO./x foo"],
      ["find", "find . -ok ./x"],
      ["rg", "rg --pre ./x foo"],
      ["tar", "tar --checkpoint-action=exec=./x -cf a.tar b"],
      ["tar", "tar --to-c=./x -xf a.tar"],
      ["tar", "tar -xf a.tar -I ./x"],
      ["tar", "tar cIf ./x a.tar b"],
      ["tar", "tar -cf a.tar *"],
      ["rsync", "rsync -ave ./x a b"],
      ["sort", "sort --compress-program=./x a"],
      ["split", "split --filter=./x a"],
      ["make", "make --eval=x"],
      ["make", "make SHELL=./x"],
      ["go test", "go test -exec ./x ./..."],
      ["go build", "go build --toolexec=./x"],
      ["cargo build", "cargo build --config build.rustc-wrapper=./x"],
      ["npm test", "npm test --script-shell=./x"],
    ]));

  test("subcommands that take any program ask again", () =>
    allAre(false, [
      ["docker run", "docker run alpine id"],
      ["docker exec", "docker exec c id"],
      ["docker compose", "docker compose exec web id"],
      ["kubectl exec", "kubectl exec p -- id"],
      ["npm exec", "npm exec id"],
      ["npm config", "npm config set script-shell ./x"],
      ["bun x", "bun x cowsay"],
      ["bun exec", "bun exec id"],
      ["uv run", "uv run id"],
      ["go run", "go run example.test/x@latest"],
      ["deno eval", "deno eval 1"],
      ["gh alias", "gh alias set x y"],
      ["poetry", "poetry run id"],
      ["poetry", "poetry -q run id"],
      ["/usr/bin/npx", "/usr/bin/npx cowsay"],
    ]));

  test("everyday rules keep working", () =>
    allAre(true, [
      ["git status", "git status --short"],
      ["git push", "git push -u origin main"],
      ["git push", "git push origin HEAD:refs/heads/config"],
      ["git commit", "git commit -m 'costs $5 {a,b} *'"],
      ["git commit", "git commit -m \"fix $x\""],
      ["git add", "git add -A src/*.ts"],
      ["git stash", "git stash drop stash@{0}"],
      ["git fetch", "git fetch --all --prune"],
      ["git checkout", "git checkout -- a.ts"],
      ["git cherry-pick", "git cherry-pick -x abc"],
      ["git clone", "git clone --depth 1 https://example.test/a.git d"],
      ["npm test", "npm test -- --watch"],
      ["npm run", "npm run build"],
      ["npm install", "npm install --save-dev x"],
      ["bun test", "bun test test/a.test.ts"],
      ["bun run", "bun run typecheck"],
      ["cargo build", "cargo build --release"],
      ["go test", "go test ./... -run TestX"],
      ["docker compose", "docker compose up -d"],
      ["docker build", "docker build ."],
      ["poetry", "poetry install"],
      ["uv pip", "uv pip list"],
      ["python t.py", "python t.py -c x"],
      ["python3 t.py", "python3 t.py --verbose"],
      ["make", "make build CC=clang"],
      ["./gradlew", "./gradlew test"],
      ["./scripts/run.sh", "./scripts/run.sh -c x"],
      ["find", "find . -name '*.ts'"],
      ["rg", "rg '[a-z]+$' src"],
      ["rg", "rg \"foo$\" src -g '*.ts'"],
      ["tar", "tar xzf a.tgz -C out"],
      ["rsync", "rsync -av --delete a b"],
      ["sort", "sort -u a"],
      ["grep", "grep exec a.txt"],
      ["cat", "cat run"],
    ]));

  test("what an 'always' answer offers", async () => {
    const cases = [
      ["git config user.name Budi", null],
      ["git rebase main", null],
      ["git fetch --upload-pack=./x origin", null],
      ["/usr/bin/git push", null],
      ["/bin/bash x.sh", null],
      ["/usr/bin/env id", null],
      ["sed -i s/a/b/ f", null],
      ["docker run alpine", null],
      ["uv run pytest", null],
      ["python3", null],
      ["python3 -c 1", null],
      ["python3 'my file.py'", null],
      ["{python3,-c,1}", null],
      // the script, not the interpreter
      ["python3 t.py --fast", "python3 t.py"],
      ["/usr/bin/python3.12 t.py", "/usr/bin/python3.12 t.py"],
      ["ruby t.rb", "ruby t.rb"],
      ["/usr/bin/npm test", "/usr/bin/npm test"],
      ["git push origin main", "git push"],
      ["npm test", "npm test"],
      ["make build", "make"],
      ["./gradlew test", "./gradlew"],
      ["mkdir -p a/b", "mkdir"],
    ] as const;
    expect(await each(cases.map(([c]) => [c] as const), offered)).toEqual(cases.map((c) => [...c]));
  });

  test("an offered prefix is honoured the next time, for the same script only", async () => {
    setPermsWasmDisabledForTest(disabled);
    const { ask, requests } = answering(select("allow_always"));
    const { gate, store } = makeGate({ mode: "interactive", ask });
    await gate(bash("python3 t.py"), signal);
    expect(store.list()).toEqual([{ kind: "bash_prefix", prefix: "python3 t.py" }]);
    expect(await gate(bash("python3 t.py --again"), signal)).toMatchObject({ decision: "allow", source: "rule" });
    expect(requests).toHaveLength(1);
    await gate(bash("python3 -c 1"), signal);
    await gate(bash("python3 other.py"), signal);
    expect(requests).toHaveLength(3);
  });

  test("an unattended run says why the saved answer did not count, and how to allow it", async () => {
    setPermsWasmDisabledForTest(disabled);
    const command = "git config user.name Budi";
    const { gate } = makeGate({ store: rule("git config") });
    const denied = await gate(bash(command), signal);
    expect(denied).toMatchObject({ decision: "deny", source: "unattended" });
    expect((denied as { reason: string }).reason).toContain('the saved "always" answer for `git config` does not cover');
    expect((denied as { reason: string }).reason).toContain('--allow "git config"');

    const ctx: PolicyContext = {
      cwd: CWD, platform: "linux", rules: [], allow: [], allowAll: false,
      saved: [{ kind: "bash_prefix", prefix: "git config" }],
      irreversibleTools: new Set(), defaultAllowTools: new Set(), knownTools: KNOWN,
    };
    expect(explain(bash(command), ctx)).toMatchObject({ step: "default", verdict: { kind: "ask" }, allowWith: '--allow "git config"' });
    // Another rule's command gets no such note.
    const other = await makeGate({ store: rule("git config") }).gate(bash("git push"), signal);
    expect((other as { reason: string }).reason).not.toContain("saved");
  });

  test("explicit choices are not narrowed: --allow, a config rule, auto mode", async () => {
    setPermsWasmDisabledForTest(disabled);
    const command = "git config user.name Budi";
    const rules = [{ action: "bash", resource: "git config *", effect: "allow" as const }];
    for (const setup of [{ allow: ["git config"] }, { rules }, { allowAll: true }]) {
      const { gate } = makeGate({ ...setup, store: rule("git config") });
      expect(await gate(bash(command), signal)).toMatchObject({ decision: "allow", source: "rule" });
    }
  });
});
