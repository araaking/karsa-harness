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
    "ls", "ls -la src", "pwd", "cat README.md", "head -n 5 a.txt", "tail f", "wc -l a", "grep -rn foo src",
    "rg foo", "which node", "git status", "git diff", "git diff HEAD~1", "git log --oneline -5", "git show HEAD",
    "ls *.ts",
  ])("allowed: %j", (cmd) => expect(isReadOnlyCommand(cmd)).toBe(true));

  test.each([
    "cat ../x", "cat C:\\Windows\\win.ini", "cat C:/Windows/win.ini", "cat /etc/passwd", "cat /c/Users/x",
    "ls ~", "ls ~/x", "rg --pre sh x", "rg --pre=sh x", "git diff --ext-diff", "git log --output=out.txt",
    "git status; rm x", "cat a | sh", "cat a > b", "cat $(x)", "FOO=1 git status", "git push", "git stash",
    "git statusx", "lsx", "cat --file=/etc/passwd", "cat \\.\\./x", "cat .[.]/x", "ls .*", "cat {.,.}./x", "cat $HOME/x",
    "cat \"../x\"", "echo hi", "cat 'unclosed",
  ])("asks: %j", (cmd) => expect(isReadOnlyCommand(cmd)).toBe(false));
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
