// What counts as "this machine", for the web UI's bind guard and the plain-http warning.

/** Exactly `localhost`, `::1`, or a dotted IPv4 address in 127.0.0.0/8. A name that merely starts with `127.` is not. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "localhost" || h === "::1" || h === "[::1]") return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return m !== null && m.slice(1).every((n) => Number(n) <= 255);
}
