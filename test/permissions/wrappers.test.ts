import { describe, expect, test } from "bun:test";
import { evaluate, type PolicyContext } from "../../src/permissions/policy";
import { bash } from "./helpers";

const ctx: PolicyContext = {
  cwd: "/work/proj",
  platform: "linux",
  rules: [{ action: "bash", resource: "rm *", effect: "deny" }],
  allow: [],
  allowAll: true,
  saved: [],
  irreversibleTools: new Set(),
  defaultAllowTools: new Set(),
  knownTools: new Set(["bash"]),
};
const verdict = (command: string) => evaluate(bash(command), ctx);
const reason = (command: string) => {
  const v = verdict(command);
  return v.kind === "deny" ? v.reason : v.kind;
};

describe("wrapped commands reach the hard deny", () => {
  test.each([
    "timeout 5 rm -rf /",
    "timeout -k 5 10 rm -rf /",
    "timeout -s KILL 5s rm -rf ~",
    "stdbuf -o0 rm -rf /",
    "stdbuf -oL mkfs.ext4 /dev/sda",
    "xargs rm -rf /",
    "xargs -I{} -n1 rm -rf /",
    "xargs -P 4 -n 1 rm -rf /",
    "nice -n 5 rm -rf /",
    "env A=1 -u B rm -rf /",
    "env -i PATH=/bin rm -rf /",
    "env -S 'rm -rf /'",
    "sudo -Eu root rm -rf /",
    "setsid -f rm -rf /",
    "ionice -c 3 -n 7 rm -rf /",
    "chrt -r 10 rm -rf /",
    "taskset -c 0,1 rm -rf /",
    "unbuffer rm -rf /",
    "busybox rm -rf /",
    "flock -w 1 /tmp/l rm -rf /",
    "flock /tmp/l -c 'rm -rf /'",
    "watch -n 5 rm -rf /",
    "watch 'rm -rf /'",
    "nohup timeout 5 nice sudo rm -rf /",
    "timeout 5 dd if=/dev/zero of=/dev/sda",
    "sh -c 'rm -rf /'",
    `timeout 5 bash -lc "rm -rf /"`,
    "eval 'rm -rf /'",
    "bash <<< 'rm -rf /'",
    "sh -s <<<'rm -rf /'",
    "eval rm -rf /",
    "find . -exec rm -rf / \\;",
    "find / -exec rm -rf {} +",
    "find ~ -delete",
    "find / -type f -delete",
    "find . -execdir sh -c 'rm -rf /' \\;",
    "if true; then timeout 1 reboot; fi",
  ])("%s", (command) => {
    expect(reason(command)).toContain("catastrophic");
  });
});

describe("wrapped commands reach deny rules", () => {
  test.each([
    "timeout 5 rm -rf foo",
    "stdbuf -o0 rm x",
    "ls | xargs -0 rm",
    "watch rm x",
    "find . -name '*.log' -exec rm {} \\;",
    "find . -ok rm {} ';'",
    "sh -c 'cd a && rm x'",
    "eval \"rm x\"",
    "flock l -c 'rm x'",
  ])("%s", (command) => {
    expect(reason(command)).toContain('denied by the rule "bash rm *"');
  });
});

describe("harmless commands are not denied", () => {
  test.each([
    "ls -la",
    "git status",
    "timeout 30 npm test",
    "timeout -k 5 10 bun test",
    "stdbuf -oL make",
    "nice -n 10 cargo build",
    "env NODE_ENV=test bun test",
    "env",
    "xargs echo",
    "find . -name '*.ts' | xargs grep foo",
    "find . -exec grep -l foo {} +",
    "find ~ -name '*.pyc' -delete",
    "find ~/Downloads -delete",
    "find . -delete",
    "find / -name core -maxdepth 2",
    "watch -n 2 ls",
    "setsid node server.js",
    "ionice -c 3 tar czf a.tgz src",
    "chrt -i 0 make",
    "taskset 0x3 ./bench",
    "unbuffer ls",
    "busybox ls",
    "flock /tmp/l bun run build",
    "command -v rm",
    "command -V shutdown",
    "sudo -l",
    "time make",
    "exec -a name sleep 1",
    "echo 'rm -rf /'",
    "grep -r 'shutdown' src",
    "git log --grep=reboot",
    "sh -c 'echo hi'",
    "bash scripts/build.sh",
    "eval echo ok",
    "find . -type d -name node_modules -prune",
    "xargs -a files.txt cat",
    "timeout 5 sleep 10",
    "printf '%s\\n' halt",
    "npm run format",
    "cat README.md",
  ])("%s", (command) => {
    expect(verdict(command)).toEqual({ kind: "allow", step: "explicit" });
  });
});
