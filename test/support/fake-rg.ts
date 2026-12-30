// A stand-in `rg`, for tests only: it understands the flags grep passes, searches exactly the files it is given
// (as the real one does with explicit paths, ignore rules and globs or not) and logs its arguments.
//
// Environment:
//   FAKE_RG_LOG    JSON lines: the arguments of every call
//   FAKE_RG_MODE   "match" searches, "fail" exits 2 (a pattern it refuses), "hang" never ends

import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_RG_LOG!, `${JSON.stringify(args)}\n`);

function search(): void {
  const files = args.slice(args.indexOf("--") + 1);
  const pattern = args[args.indexOf("-e") + 1]!;
  const fold = args.includes("-i");
  const re = args.includes("-F") ? undefined : new RegExp(pattern, fold ? "i" : "");
  const emit = (type: string, data: unknown) => process.stdout.write(`${JSON.stringify({ type, data })}\n`);
  let any = false;
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n");
    if (lines.at(-1) === "") lines.pop();
    lines.forEach((raw, i) => {
      const line = raw.replace(/\r$/, "");
      const literal = () => (fold ? line.toLowerCase().indexOf(pattern.toLowerCase()) : line.indexOf(pattern));
      const at = re ? line.search(re) : literal();
      if (at < 0) return;
      any = true;
      const start = Buffer.byteLength(line.slice(0, at));
      emit("match", { path: { text: file }, lines: { text: `${raw}\n` }, line_number: i + 1, submatches: [{ start, end: start + 1 }] });
    });
  }
  emit("summary", {});
  process.exit(any ? 0 : 1);
}

if (process.env.FAKE_RG_MODE === "fail") process.exit(2);
else if (process.env.FAKE_RG_MODE === "hang") setInterval(() => {}, 1000);
else search();
