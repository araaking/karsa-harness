// A small fake DOM, fetch and EventSource to run the web UI's inline script without a browser.

export interface FakeElement {
  tag: string;
  textContent: string;
  className: string;
  value: string;
  children: FakeElement[];
  style: Record<string, string>;
  onclick?: () => unknown;
  onkeydown?: (e: { key: string }) => unknown;
  onsubmit?: (e: { preventDefault(): void }) => unknown;
  appendChild(child: FakeElement): FakeElement;
  remove(): void;
  innerHTML: string;
}

export interface PageCall {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

export class FakeSource {
  private listeners = new Map<string, ((e: { data: string }) => void)[]>();
  closed = false;
  constructor(readonly url: string) {}
  addEventListener(name: string, fn: (e: { data: string }) => void): void {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
    if (name === "open") queueMicrotask(() => fn({ data: "" }));
  }
  emit(name: string, data: unknown): void {
    for (const fn of this.listeners.get(name) ?? []) fn({ data: JSON.stringify(data) });
  }
  close(): void {
    this.closed = true;
  }
}

function element(tag: string): FakeElement {
  let parent: FakeElement | undefined;
  const el: FakeElement & { setParent(p: FakeElement): void } = {
    tag,
    textContent: "",
    className: "",
    value: "",
    children: [],
    style: {},
    setParent: (p) => void (parent = p),
    appendChild(child) {
      (child as typeof el).setParent?.(el);
      el.children.push(child);
      return child;
    },
    remove() {
      if (parent) parent.children = parent.children.filter((c) => c !== el);
    },
    set innerHTML(_v: string) {
      el.children = [];
    },
    get innerHTML() {
      return "";
    },
  };
  return el;
}

/** Every text in an element and below it. */
export function textOf(el: FakeElement): string {
  return [el.textContent, ...el.children.map(textOf)].join("\n");
}

export function openPageScript(
  html: string,
  o: {
    stored?: { sessionId: string; title?: string }[];
    search?: string;
    /** The reply to a prompt POST. */
    prompt?: () => unknown;
    /** The tab's session storage; pass the same map again to simulate a reload. */
    storage?: Map<string, string>;
  } = {},
) {
  const script = /<script nonce="[^"]+">([\s\S]*)<\/script>/.exec(html)![1]!;
  const calls: PageCall[] = [];
  const sources: FakeSource[] = [];
  const replaced: string[] = [];
  const els = new Map<string, FakeElement>();
  const el = (id: string): FakeElement => {
    if (!els.has(id)) els.set(id, element("div"));
    return els.get(id)!;
  };
  const document = {
    getElementById: el,
    createElement: element,
    createTextNode: (t: string) => Object.assign(element("#text"), { textContent: t }),
  };
  const fetchStub = async (path: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
    const method = init?.method ?? "GET";
    const body = init?.body !== undefined ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body, headers: init?.headers ?? {} });
    let data: unknown = { ok: true };
    let ok = true;
    if (path === "/api/sessions") data = method === "POST" ? { sessionId: "live-id-123" } : { sessions: o.stored ?? [] };
    else if (path.endsWith("/prompt")) data = o.prompt?.() ?? { stopReason: "end_turn" };
    else if (method === "GET") ok = false;
    return { ok, json: async () => data, text: async () => JSON.stringify(data) };
  };
  const EventSource = function (url: string) {
    const source = new FakeSource(url);
    sources.push(source);
    return source;
  };
  const run = new Function("document", "fetch", "EventSource", "location", "history", "sessionStorage", script);
  const stored = o.storage ?? new Map<string, string>();
  run(document, fetchStub, EventSource, { search: o.search ?? "?token=tok", pathname: "/" }, {
    replaceState: (_s: unknown, _t: string, url: string) => replaced.push(url),
  }, {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
  return {
    el,
    calls,
    sources,
    replaced,
    log: () => textOf(el("log")),
    async submit(text: string): Promise<void> {
      el("text").value = text;
      await el("bar").onsubmit!({ preventDefault() {} });
    },
  };
}
