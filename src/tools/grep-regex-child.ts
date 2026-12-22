// The regular expression half of grep, in a process of its own: a pattern can backtrack for hours, and
// nothing inside Bun can interrupt it (not Worker.terminate, not a vm timeout), but a process can be
// killed. It is sent a file's lines and answers with the indexes of those that match and the time taken.

const parent = Number(process.argv[2]);
// A worker's timers run while the regex holds this thread: once the parent is gone, end the process.
const watchdog = `setInterval(() => { try { process.kill(${parent}, 0); } catch { process.kill(${process.pid}, "SIGKILL"); } }, 1000);`;
new Worker(URL.createObjectURL(new Blob([watchdog], { type: "application/javascript" })));

process.on("message", (m: { source: string; flags: string; text: string }) => {
  const started = performance.now();
  const re = new RegExp(m.source, m.flags);
  const hits: number[] = [];
  m.text.split("\n").forEach((line, i) => {
    if (re.test(line)) hits.push(i);
  });
  process.send?.({ hits, ms: performance.now() - started });
});
