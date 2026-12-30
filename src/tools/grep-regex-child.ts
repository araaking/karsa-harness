// The regular expression half of grep, in a process of its own: a pattern can backtrack for hours, and
// nothing inside Bun can interrupt it (not Worker.terminate, not a vm timeout), but a process can be
// killed. It is sent a file's text and answers with the lines that match (for `multiline`, the lines on
// which a match starts), the column of the match on each, and the time taken.
// Run as a script from source; the compiled executable imports it instead (src/cli/main.ts).

export {};

// Last argument either way: after this file's path, or after the executable's child argument.
const parent = Number(process.argv.at(-1));
// A worker's timers run while the regex holds this thread: once the parent is gone, end the process.
const watchdog = `setInterval(() => { try { process.kill(${parent}, 0); } catch { process.kill(${process.pid}, "SIGKILL"); } }, 1000);`;
new Worker(URL.createObjectURL(new Blob([watchdog], { type: "application/javascript" })));

process.on("message", (m: { source: string; flags: string; text: string; multiline?: boolean }) => {
  const started = performance.now();
  const hits: number[] = [];
  const columns: number[] = [];
  if (m.multiline) {
    const re = new RegExp(m.source, `${m.flags}g`);
    let line = 0;
    let lineStart = 0;
    let newline = m.text.indexOf("\n");
    for (let found = re.exec(m.text); found; found = re.exec(m.text)) {
      while (newline !== -1 && newline < found.index) {
        line++;
        lineStart = newline + 1;
        newline = m.text.indexOf("\n", lineStart);
      }
      if (hits[hits.length - 1] !== line) {
        hits.push(line);
        columns.push(found.index - lineStart);
      }
      if (found[0] === "") re.lastIndex++;
    }
  } else {
    const re = new RegExp(m.source, m.flags);
    m.text.split("\n").forEach((line, i) => {
      const found = re.exec(line);
      if (found) {
        hits.push(i);
        columns.push(found.index);
      }
    });
  }
  process.send?.({ hits, columns, ms: performance.now() - started });
});
