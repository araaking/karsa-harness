import { describe, expect, test } from "bun:test";
import {
  commandHasPrefix,
  extractPrefix,
  hardDeny,
  isCompound,
  isReadOnlyCommand,
  tokenize,
} from "../../src/permissions/bash-analysis";
import { globMatch, isInsideCwd } from "../../src/permissions/rules";

describe("isCompound", () => {
  test.each([
    "a; b", "a | b", "a && b", "a & b", "a > f", "a < f", "echo $(x)", "echo `x`", "a\nb",
  ])("compound: %j", (cmd) => expect(isCompound(cmd)).toBe(true));
  test.each(["git status", "npm test -- --watch", "echo 'hello'"])("simple: %j", (cmd) =>
    expect(isCompound(cmd)).toBe(false),
  );
});

describe("tokenize and prefix", () => {
  test("respects simple quotes", () => {
    expect(tokenize(`git commit -m "a b" 'c d'`)).toEqual(["git", "commit", "-m", "a b", "c d"]);
    expect(tokenize(`echo "open`)).toBeNull();
  });
  test("two-word commands use two words, others one", () => {
    expect(extractPrefix("git status -s")).toEqual(["git", "status"]);
    expect(extractPrefix("npm test -- --watch")).toEqual(["npm", "test"]);
    expect(extractPrefix("make build")).toEqual(["make"]);
    expect(extractPrefix("python script.py")).toEqual(["python", "script.py"]);
  });
  test("no prefix: env assignment, bare/flag-led two-word commands, blanket commands", () => {
    expect(extractPrefix("FOO=1 git status")).toBeNull();
    expect(extractPrefix("git")).toBeNull();
    expect(extractPrefix("git -C x status")).toBeNull();
    expect(extractPrefix("node -e 1")).toBeNull();
    expect(extractPrefix("bash -c 'x'")).toBeNull();
    expect(extractPrefix("sudo rm x")).toBeNull();
  });
  test("matches whole words only", () => {
    expect(commandHasPrefix("git status", "git status")).toBe(true);
    expect(commandHasPrefix("git status --short", "git status")).toBe(true);
    expect(commandHasPrefix("git statusx", "git status")).toBe(false);
    expect(commandHasPrefix("git stash", "git status")).toBe(false);
    expect(commandHasPrefix("git", "git status")).toBe(false);
    expect(commandHasPrefix("git status; rm x", "git status")).toBe(false);
  });
});

describe("read-only list", () => {
  test.each([
    "ls", "ls -la src", "pwd", "cat README.md", "head -n 5 a.txt", "tail f", "wc -l a", "grep foo src/a.ts",
    "rg foo src/a.ts", "which node", "git status", "git diff", "git diff HEAD~1", "git log --oneline -5", "git show HEAD",
    "tail -n 5 x", "ls ./src",
  ])("allowed: %j", (cmd) => expect(isReadOnlyCommand(cmd)).toBe(true));

  test.each([
    "cat ../x", "cat C:\\Windows\\win.ini", "cat C:/Windows/win.ini", "cat /etc/passwd", "cat /c/Users/x",
    "ls ~", "ls ~/x", "rg --pre sh x", "rg --pre=sh x", "git diff --ext-diff", "git log --output=out.txt",
    "git status; rm x", "cat a | sh", "cat a > b", "cat $(x)", "FOO=1 git status", "git push", "git stash",
    "git statusx", "lsx", "cat --file=/etc/passwd", "cat \\.\\./x", "cat .[.]/x", "ls .*", "cat {.,.}./x", "cat $HOME/x",
    "cat \"../x\"", "echo hi", "cat 'unclosed",
  ])("asks: %j", (cmd) => expect(isReadOnlyCommand(cmd)).toBe(false));
});

// Table from the audit repro lists (perm1): each of these used to be a silent read of secrets or an endless command.
describe("read-only list, hardened (BUG-08, tail -f)", () => {
  test.each([
    // recursion / directory search reaches .env and keys under the working folder
    "grep -r KEY .", "grep -rn password .", "grep -R x .", "grep --recursive x .", "grep -nr x src", "grep -d recurse x .",
    "grep --directories=recurse x .", "grep -ri x .", "grep -dRecurse x .",
    // rg walks directories and hides files; these flags reveal everything
    "rg foo", "rg foo .", "rg foo src", "rg foo src/", "rg --hidden KEY", "rg --hidden KEY a.ts", "rg -uu x", "rg -u x a.ts",
    "rg --no-ignore x a.ts", "rg --no-ignore-vcs x a.ts", "rg --unrestricted x a.ts", "rg --files", "rg -e foo", "rg -g '*.ts' foo",
    "rg -tts foo", "rg foo Makefile",
    // globs expand to file names the text does not show
    "cat id_*", "cat secrets*", "cat cred*", "cat server.k*", "cat .e?v", "ls *.ts", "cat a?.txt", "grep foo src/*.ts",
    // objects out of history
    "git show HEAD:.env", "git show :.env", "git show HEAD:config/.env", "git show :0:.env", "git log -p HEAD:server.key",
    "git diff HEAD~1:id_rsa HEAD:id_rsa", "git show HEAD:.git/config", "git show HEAD:.karsa/permissions.json",
    // never ends
    "tail -f x", "tail -F x", "tail --follow x", "tail --follow=name x", "tail -fn5 x", "tail -n5 -f x", "tail --retry x",
    "watch ls", "watch -n1 git status",
  ])("asks: %j", (cmd) => expect(isReadOnlyCommand(cmd)).toBe(false));

  test.each([
    "cat README.md", "git status", "grep foo src/a.ts", "grep -n foo src/a.ts src/b.ts", "grep -in 'a.*b' src/a.ts",
    "grep -e foo src/a.ts", "rg foo src/a.ts", "rg -n -i foo src/a.ts README.md", "rg -g '*.ts' foo src/a.ts", "rg -e foo a.ts",
    "rg -A 3 foo a.ts", "rg --max-count=2 foo a.ts", "tail -n 5 x", "tail -c 100 x", "head -n 3 a.txt",
    "git show HEAD:src/a.ts", "git show HEAD~2:README.md", "git diff HEAD~1 -- src/a.ts",
    "git show HEAD", "git log --oneline",
  ])("still allowed: %j", (cmd) => expect(isReadOnlyCommand(cmd)).toBe(true));

  test("cat .env keeps asking", () => {
    expect(isReadOnlyCommand("cat .env")).toBe(false);
    expect(isReadOnlyCommand("cat ./.env.local")).toBe(false);
  });

  test("a quoted star is a literal pattern, an unquoted one is a glob", () => {
    expect(isReadOnlyCommand(`grep "a*b" src/a.ts`)).toBe(true);
    expect(isReadOnlyCommand(`grep 'a?b' src/a.ts`)).toBe(true);
    expect(isReadOnlyCommand("grep a*b src/a.ts")).toBe(false);
  });
});

describe("hard deny: fires", () => {
  test.each([
    "rm -rf /", "rm -rf /*", "rm -rf ~", "rm -rf ~/", "rm -rf $HOME", "rm -fr /", "rm -r -f /", "RM -RF /",
    "rm --recursive --force /", "rm -rf -- /", "rm -rf '/'", "sudo rm -rf /", "FOO=1 rm -rf ~", "/bin/rm -rf /",
    "echo hi; rm -rf /", "echo hi && rm -rf ~", "true | rm -rf /", "ls\nrm -rf /", "bash -c 'rm -rf /'",
    "mkfs /dev/sda1", "mkfs.ext4 /dev/sda1", "MKFS.NTFS x", "dd if=/dev/zero of=/dev/sda", "dd if=x of=y",
    "format c:", "FORMAT D:", "diskpart", "shutdown -h now", "shutdown /s", "reboot", "poweroff", "halt",
    "ls && shutdown", "echo x | sudo reboot", ":(){ :|:& };:", ":(){:|:&};:", "echo x > /dev/sda",
    "cat x >/dev/nvme0n1", "echo \"$(rm -rf /)\"", "cmd /c format c:",
  ])("deny: %j", (cmd) => expect(hardDeny(cmd)).not.toBeNull());
});

describe("hard deny: harmless look-alikes", () => {
  test.each([
    "rm -rf ./build", "rm -rf build", "rm -rf ~/proj/build", "rm -rf /tmp/x", "rm file", "rm -r /", "rm -f /",
    "git format-patch HEAD~1", "echo shutdown", "echo 'x; shutdown'", "prettier --format", "ls format",
    "cat mkfs.txt", "git log --format=%H", "grep reboot notes.txt", "npm run format", "dd --help",
    "echo \"a; rm -rf /\"", "format", "echo x > /dev/null", "ls /dev/sda", "halting-problem.sh",
  ])("not denied: %j", (cmd) => expect(hardDeny(cmd)).toBeNull());
});

describe("glob and paths", () => {
  test("wildcards", () => {
    expect(globMatch("git *", "git status")).toBe(true);
    expect(globMatch("git *", "gitx")).toBe(false);
    expect(globMatch("a.b", "axb")).toBe(false);
    expect(globMatch("*", "")).toBe(true);
  });
  test("inside cwd, posix", () => {
    expect(isInsideCwd("/work/proj", "/work/proj", "linux")).toBe(true);
    expect(isInsideCwd("/work/proj/a/b.ts", "/work/proj", "linux")).toBe(true);
    expect(isInsideCwd("src/a.ts", "/work/proj", "linux")).toBe(true);
    expect(isInsideCwd("/work/proj/../other", "/work/proj", "linux")).toBe(false);
    expect(isInsideCwd("/work/project", "/work/proj", "linux")).toBe(false);
    expect(isInsideCwd("/work/Proj/a", "/work/proj", "linux")).toBe(false);
    expect(isInsideCwd("..", "/work/proj", "linux")).toBe(false);
    expect(isInsideCwd("..x/y", "/work/proj", "linux")).toBe(true);
    expect(isInsideCwd("", "/work/proj", "linux")).toBe(false);
  });
  test("inside cwd, windows: case, slashes, dotdot, other drive", () => {
    const cwd = "C:\\Work\\Proj";
    expect(isInsideCwd("c:\\work\\proj\\SRC\\a.ts", cwd, "win32")).toBe(true);
    expect(isInsideCwd("C:/Work/Proj/src/a.ts", cwd, "win32")).toBe(true);
    expect(isInsideCwd("C:\\WORK\\PROJ", cwd, "win32")).toBe(true);
    expect(isInsideCwd("C:\\Work\\Proj\\..\\Other\\a.ts", cwd, "win32")).toBe(false);
    expect(isInsideCwd("C:\\Work\\Project\\a.ts", cwd, "win32")).toBe(false);
    expect(isInsideCwd("D:\\Work\\Proj\\a.ts", cwd, "win32")).toBe(false);
    expect(isInsideCwd("\\\\server\\share\\a", cwd, "win32")).toBe(false);
  });
});

import { isSecretPath } from "../../src/permissions/bash-analysis";

describe("drive-relative paths and secret files in the read-only list", () => {
  test.each(["cat C:secret.txt", "ls d:", "cat c:x"])("asks: %j", (cmd) => expect(isReadOnlyCommand(cmd)).toBe(false));
  test.each(["cat .env", "cat src/.ENV.local", "head id_rsa", "cat key.pem", "cat a\\b\\credentials.json", "grep x --file=.npmrc", "cat secrets.yml"])(
    "asks on secret arg: %j",
    (cmd) => expect(isReadOnlyCommand(cmd)).toBe(false),
  );
  test.each(["cat .env.example", "cat README.md", "cat monkey.txt", "cat credentials-doc.md"])("still allowed: %j", (cmd) =>
    expect(isReadOnlyCommand(cmd)).toBe(true),
  );
  test("isSecretPath", () => {
    for (const p of [
      ".env", "/a/b/.env", ".env.local", ".ENV.production", "a.pem", "A.KEY", "x.p12", "x.pfx", "x.jks", "x.keystore",
      "id_rsa", "id_rsa.pub", "id_dsa", "id_ecdsa", "id_ed25519", ".npmrc", ".netrc", ".pypirc", ".git-credentials",
      "credentials", "credentials.json", "secrets.yaml", "db.secret", "C:\\u\\.env",
    ]) expect(isSecretPath(p)).toBe(true);
    for (const p of [
      ".env.example", ".env.sample", ".env.template", ".env.dist", "environment.ts", "env", "src/a.ts", "keys.md",
      "credentialsx", "secret.ts", "", "dir/",
    ]) expect(isSecretPath(p)).toBe(false);
  });
});

describe("hard deny: Windows and MSYS roots", () => {
  test.each([
    "rm -rf /c", "rm -rf /c/", "rm -rf /c/*", "rm -rf /d", "rm -rf C:", "rm -rf C:\\", "rm -rf C:/", "rm -rf C:\*",
    "rm -rf C:/*", "rm -rf $USERPROFILE", "rm -rf ${USERPROFILE}", "rm -rf %USERPROFILE%", "rm -rf $USERPROFILE/",
    "rm -rf $USERPROFILE/*", "rm -rf ~/*",
    "rd /s C:\\", "rd /s /q C:\\", "rmdir /s /q c:/", "RD /S \\", "cmd /c rd /s /q C:\\", "cmd /c \"rd /s /q C:\\\"",
    "del /s /q C:\*", "erase /s D:\\", "Remove-Item -Recurse C:\\", "Remove-Item -Recurse -Force $HOME",
    "powershell -c \"Remove-Item -Recurse -Force $env:USERPROFILE\"", "ri -r C:\\", "powershell -Command \"rm -Recurse -Force C:\\\"",
    "echo x; rd /s C:\\",
  ])("deny: %j", (cmd) => expect(hardDeny(cmd)).not.toBeNull());
  test.each([
    "rm -rf /c/project/build", "rm -rf C:\proj\build", "rm -rf /cc", "rd /s build", "rd build", "rmdir /s /q .\dist",
    "del /s *.tmp", "del C:\\", "Remove-Item -Recurse .\dist", "Remove-Item C:\\", "Remove-Item -Recurse $HOME\proj",
    "rm -r /c", "powershell -c \"Remove-Item -Recurse .\dist\"", "rd /q C:\\",
  ])("not denied: %j", (cmd) => expect(hardDeny(cmd)).toBeNull());
});
