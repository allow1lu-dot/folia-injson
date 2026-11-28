// G:/第三方音乐源-longming/源码/src/runtime.js
var SOURCE_LIMIT = 2 * 1024 * 1024;
var NETWORK_LIMIT = 8 * 1024 * 1024;
var encoder = new TextEncoder();
function networkUrl(value) {
  const url = new URL(value);
  if (["http:", "https:"].includes(url.protocol) && url.hostname === "m.kuwo.cn" && url.pathname === "/newh5/singles/songinfoandlrc") {
    url.protocol = "https:";
    url.hostname = "www.kuwo.cn";
    url.pathname = "/openapi/v1/www/lyric/getlyric";
    url.searchParams.delete("httpStatus");
    url.searchParams.set("httpsStatus", "1");
    url.searchParams.set("plat", "web_www");
    url.searchParams.set("from", "lrc");
  }
  if (["http:", "https:"].includes(url.protocol) && url.hostname === "c.y.qq.com" && url.pathname === "/lyric/fcgi-bin/fcg_query_lyric_new.fcg") {
    url.protocol = "https:";
    url.hostname = "c.y.qq.com";
  }
  return url;
}
function networkHeaders(url, headers) {
  const result = plainHeaders(headers);
  if (url.protocol === "https:" && url.hostname === "www.kuwo.cn" && url.pathname === "/openapi/v1/www/lyric/getlyric" && !Object.keys(result).some((key) => key.toLowerCase() === "user-agent")) {
    result["User-Agent"] = "Mozilla/5.0";
  }
  if (url.protocol === "https:" && url.hostname === "c.y.qq.com" && url.pathname === "/lyric/fcgi-bin/fcg_query_lyric_new.fcg") {
    if (!Object.keys(result).some((key) => key.toLowerCase() === "user-agent")) result["User-Agent"] = "Mozilla/5.0";
    if (!Object.keys(result).some((key) => key.toLowerCase() === "referer")) result.Referer = "https://y.qq.com/";
  }
  return result;
}
function asError(value) {
  const error = new Error(value?.message || String(value || "Worker error"));
  if (value?.name) error.name = value.name;
  return error;
}
function plainHeaders(input) {
  if (!input) return {};
  if (typeof input.entries === "function") return Object.fromEntries(input.entries());
  if (Array.isArray(input)) return Object.fromEntries(input);
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, String(value)]));
}
async function createRuntime(code, net, options = {}) {
  if (typeof code !== "string" || encoder.encode(code).byteLength > SOURCE_LIMIT) {
    throw new Error("Plugin source must be a string no larger than 2 MiB");
  }
  if (typeof net?.fetch !== "function") throw new Error("folium.net.fetch is required");
  const timeoutMs = Math.min(3e4, Math.max(1, Number(options.timeoutMs) || 3e4));
  const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  const pending = /* @__PURE__ */ new Map();
  const networkTimers = /* @__PURE__ */ new Set();
  let nextId = 0;
  let disposed = false;
  function dispose(reason = new Error("Runtime disposed")) {
    if (disposed) return;
    disposed = true;
    worker.terminate();
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    for (const timer of networkTimers) clearTimeout(timer);
    networkTimers.clear();
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(reason);
    }
    pending.clear();
  }
  function rpc(type, payload) {
    if (disposed) return Promise.reject(new Error("Runtime disposed"));
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => dispose(new Error(`Plugin ${type} timed out after ${timeoutMs}ms`)), timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        worker.postMessage({ type, id, ...payload });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }
  async function network(message) {
    const timer = setTimeout(() => dispose(new Error(`Plugin network timed out after ${timeoutMs}ms`)), timeoutMs);
    networkTimers.add(timer);
    try {
      const url = networkUrl(message.url);
      if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only HTTP(S) network requests are supported");
      const init = message.init || {};
      const response = await net.fetch(url.href, {
        method: String(init.method || "GET").toUpperCase(),
        headers: networkHeaders(url, init.headers),
        ...init.body == null ? {} : { body: init.body },
        timeoutMs
      });
      if (disposed) return;
      const headers = plainHeaders(response.headers);
      const length = Number(headers["content-length"] ?? headers["Content-Length"]);
      if (length > NETWORK_LIMIT) throw new Error("Network response exceeds 8 MiB");
      const text = typeof response.text === "function" ? await response.text() : await response.text;
      if (disposed) return;
      if (typeof text !== "string") throw new Error("net.fetch response must provide text() or text");
      if (encoder.encode(text).byteLength > NETWORK_LIMIT) throw new Error("Network response exceeds 8 MiB");
      worker.postMessage({ type: "network-result", id: message.id, value: {
        text,
        status: Number(response.status) || 200,
        statusText: String(response.statusText || ""),
        headers,
        url: String(response.url || url.href)
      } });
    } catch (error) {
      if (!disposed) worker.postMessage({ type: "network-result", id: message.id, error: { message: error.message, name: error.name } });
    } finally {
      clearTimeout(timer);
      networkTimers.delete(timer);
    }
  }
  worker.onmessage = ({ data }) => {
    if (disposed || !data) return;
    if (data.type === "network") {
      void network(data);
      return;
    }
    if (data.type !== "result") return;
    const task = pending.get(data.id);
    if (!task) return;
    pending.delete(data.id);
    clearTimeout(task.timer);
    if (data.error) task.reject(asError(data.error));
    else task.resolve(data.value);
  };
  worker.onerror = (event) => {
    event.preventDefault?.();
    dispose(new Error(event.message || "Plugin worker failed"));
  };
  worker.onmessageerror = () => dispose(new Error("Plugin worker message could not be deserialized"));
  try {
    const meta = await rpc("init", { code });
    return { meta, call: (method, ...args) => rpc("call", { method, args }), dispose: () => dispose() };
  } catch (error) {
    dispose(error);
    throw error;
  }
}

// G:/第三方音乐源-longming/源码/src/adapter.js
function musicFreeLrc(text) {
  return String(text).replace(/\[(\d+(?:\.\d+)?)\]/g, (tag, value) => {
    const ms = Math.round(Number(value) * 1e3);
    if (!Number.isSafeInteger(ms)) return tag;
    return `[${String(Math.floor(ms / 6e4)).padStart(2, "0")}:${String(Math.floor(ms / 1e3) % 60).padStart(2, "0")}.${String(ms % 1e3).padStart(3, "0")}]`;
  });
}
function createProvider(runtime, id, saved = {}) {
  const rawSongs = new Map(Object.entries(saved));
  const pages = /* @__PURE__ */ new Map();
  let stopped = false;
  const alive = () => {
    if (stopped) throw Error("\u97F3\u4E50\u6E90\u5DF2\u505C\u7528");
  };
  const remember = (raw) => {
    if (raw?.id == null || String(raw.id) === "") throw Error("\u63D2\u4EF6\u6B4C\u66F2\u7F3A\u5C11 id");
    const key = String(raw.id);
    rawSongs.delete(key);
    rawSongs.set(key, raw);
    while (rawSongs.size > 2e3) rawSongs.delete(rawSongs.keys().next().value);
    return normalize(raw);
  };
  const normalize = (raw) => ({
    id: String(raw.id),
    title: String(raw.title ?? raw.name ?? "\u672A\u547D\u540D"),
    artists: Array.isArray(raw.artists) ? raw.artists.map((a) => String(a?.name ?? a)) : [String(raw.artist ?? "")].filter(Boolean),
    album: String(raw.album?.name ?? raw.album ?? ""),
    durationMs: Math.max(0, Number(raw.duration) || 0) * 1e3,
    ...raw.artwork ? { coverUrl: httpUrl(raw.artwork) } : {}
  });
  async function page(q, n) {
    const key = JSON.stringify([q, n]);
    if (pages.has(key)) return pages.get(key);
    const result = await runtime.call("search", q, n, "music");
    alive();
    if (!result || !Array.isArray(result.data)) throw Error("search \u5FC5\u987B\u8FD4\u56DE {data: [], isEnd: boolean}");
    const data = result.data.slice(0, 1e3);
    data.forEach(remember);
    const value = { data, isEnd: result.isEnd !== false || data.length === 0 };
    pages.set(key, value);
    while (pages.size > 25) pages.delete(pages.keys().next().value);
    return value;
  }
  const provider = {
    id,
    displayName: `MusicFree \xB7 ${runtime.meta.platform}`,
    shortName: runtime.meta.platform,
    async search(query, options = {}) {
      alive();
      const q = String(query ?? "").trim();
      if (!q) return { items: [], hasMore: false };
      const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
      const limit = Math.min(100, Math.max(1, Math.floor(Number(options.limit) || 30)));
      if (offset > 5e3) throw Error("\u641C\u7D22\u504F\u79FB\u8D85\u8FC7 5000\uFF0C\u8BF7\u7F29\u5C0F\u5173\u952E\u8BCD\u8303\u56F4");
      let skipped = 0, items = [], hasMore = false;
      for (let n = 1; n <= 200; n++) {
        const r = await page(q, n);
        const start = Math.max(0, offset - skipped);
        if (start < r.data.length) items.push(...r.data.slice(start, start + limit - items.length));
        hasMore = start + Math.min(Math.max(0, r.data.length - start), limit) < r.data.length || !r.isEnd;
        skipped += r.data.length;
        if (items.length >= limit || r.isEnd) return { items: items.map(normalize), hasMore };
      }
      throw Error("\u63D2\u4EF6\u5206\u9875\u8D85\u8FC7 200 \u9875");
    },
    async getSong(value) {
      alive();
      const raw = rawSongs.get(String(value));
      return raw ? normalize(raw) : null;
    },
    async getAudioUrl(song, quality = "standard") {
      alive();
      const raw = rawSongs.get(String(song.id));
      if (!raw) throw Error("\u672A\u4FDD\u5B58\u6B64\u6B4C\u66F2\u7684\u63D2\u4EF6\u6570\u636E\uFF0C\u8BF7\u91CD\u65B0\u641C\u7D22\u540E\u64AD\u653E");
      const result = await runtime.call("getMediaSource", raw, quality === "high" ? "high" : quality === "low" ? "low" : "standard");
      alive();
      const url = typeof result === "string" ? result : result?.url;
      if (!url) throw Error("\u63D2\u4EF6\u6CA1\u6709\u8FD4\u56DE\u53EF\u64AD\u653E\u5730\u5740\uFF08\u53EF\u80FD\u9700\u8981\u767B\u5F55\u6216\u6E90\u5DF2\u5931\u6548\uFF09");
      if (result?.headers && Object.keys(result.headers).length) throw Error("\u6B64\u6E90\u8981\u6C42\u81EA\u5B9A\u4E49\u97F3\u9891\u8BF7\u6C42\u5934\uFF0C\u5F53\u524D\u97F3\u9891\u63A5\u53E3\u4E0D\u4F20\u9012\u8FD9\u4E9B\u8BF7\u6C42\u5934\uFF0C\u65E0\u6CD5\u517C\u5BB9\u64AD\u653E");
      if (result?.isPreview || result?.isTrial) throw Error("\u6B64\u6E90\u4EC5\u8FD4\u56DE\u8BD5\u542C\u97F3\u9891");
      return { url: httpUrl(url) };
    },
    async getLyrics(song) {
      alive();
      if (!runtime.meta.methods.includes("getLyric")) return null;
      const raw = rawSongs.get(String(song.id));
      if (!raw) return null;
      const r = await runtime.call("getLyric", raw);
      alive();
      const text = typeof r === "string" ? r : r?.rawLrc;
      if (!text) return null;
      return { main: { format: "lrc", text: musicFreeLrc(text), ...r?.translation ? { translationText: musicFreeLrc(r.translation) } : {} } };
    }
  };
  const rawIds = (raw) => [raw.id, raw.songid, raw.songId, raw.songmid, raw.songMid, raw.mid, raw.rid, raw.musicrid].filter((x) => x != null).map(String);
  return {
    provider,
    remember,
    getRaw: (key) => rawSongs.get(String(key)),
    async resolveImported(song) {
      alive();
      const wanted = new Set([song.data?.originId, song.data?.publicId, song.data?.original?.songId, song.data?.original?.songMid].filter((x) => x != null).map(String));
      const match = (raw) => rawIds(raw).some((id2) => wanted.has(id2));
      for (const raw of rawSongs.values()) if (match(raw)) return remember(raw);
      const artist = song.artists?.map((a) => a.name).filter(Boolean).join(" ");
      for (const q of [.../* @__PURE__ */ new Set([`${song.title} ${artist}`.trim(), song.title])]) {
        const found = await provider.search(q, { limit: 100, offset: 0 });
        for (const item of found.items) {
          const raw = rawSongs.get(item.id);
          if (raw && match(raw)) return remember(raw);
        }
      }
      throw Error(`\u5F53\u524D\u97F3\u4E50\u6E90\u6CA1\u6709\u627E\u5230\u201C${song.title}\u201D\u7684\u76F8\u540C ID\uFF0C\u672A\u4F7F\u7528\u540C\u540D\u6B4C\u66F2\u66FF\u4EE3\uFF1B\u8BF7\u5207\u6362\u5BF9\u5E94\u5E73\u53F0\u7684\u97F3\u4E50\u6E90`);
    },
    snapshot: () => Object.fromEntries(rawSongs),
    stop() {
      stopped = true;
      pages.clear();
      rawSongs.clear();
      runtime.dispose();
    }
  };
}
function httpUrl(value) {
  const url = new URL(String(value));
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw Error("\u53EA\u5141\u8BB8\u65E0\u5185\u5D4C\u8D26\u53F7\u5BC6\u7801\u7684 HTTP(S) \u5730\u5740");
  return url.href;
}

// G:/第三方音乐源-longming/源码/src/manager.js
var MAX_CODE = 2 * 1024 * 1024;
var SourceManager = class {
  constructor(folium, factory = createRuntime) {
    this.f = folium;
    this.factory = factory;
    this.records = [];
    this.live = /* @__PURE__ */ new Map();
    this.errors = /* @__PURE__ */ new Map();
    this.listeners = /* @__PURE__ */ new Set();
    this.closed = false;
    this.queue = Promise.resolve();
  }
  notify() {
    for (const cb of this.listeners) cb();
  }
  async load() {
    const records = await this.f.storage.get("sources-v1");
    if (Array.isArray(records)) this.records = records;
    for (const r of this.records) if (r.enabled) {
      try {
        await this.start(r);
      } catch (e) {
        this.errors.set(r.id, e.message);
      }
    }
    this.notify();
  }
  async persist() {
    await this.f.storage.set("sources-v1", this.records);
  }
  async start(record) {
    if (this.closed) throw Error("\u6A21\u7EC4\u5DF2\u5173\u95ED");
    const runtime = await this.factory(record.code, this.f.net);
    if (this.closed) {
      runtime.dispose();
      throw Error("\u6A21\u7EC4\u5DF2\u5173\u95ED");
    }
    let adapter;
    try {
      const saved = await this.f.storage.get("songs-" + record.id) || {};
      if (this.closed) throw Error("\u6A21\u7EC4\u5DF2\u5173\u95ED");
      adapter = createProvider(runtime, record.id, saved);
      const handle = this.f.experimental?.["omni.providers"]?.register(adapter.provider) || { unregister() {
      } };
      this.live.set(record.id, { adapter, handle });
      this.errors.delete(record.id);
      return runtime.meta;
    } catch (e) {
      adapter?.stop();
      runtime.dispose();
      throw e;
    }
  }
  serial(fn) {
    const task = this.queue.then(() => {
      if (this.closed) throw Error("\u6A21\u7EC4\u5DF2\u5173\u95ED");
      return fn();
    });
    this.queue = task.catch(() => {
    });
    return task;
  }
  async saveSongs() {
    for (const [id, value] of this.live) await this.f.storage.set("songs-" + id, value.adapter.snapshot());
  }
  async stop(id) {
    const live = this.live.get(id);
    if (!live) return;
    await this.f.storage.set("songs-" + id, live.adapter.snapshot());
    live.adapter.stop();
    live.handle.unregister();
    this.live.delete(id);
  }
  importCode(code, origin = "") {
    return this.serial(async () => {
      if (typeof code !== "string" || new TextEncoder().encode(code).length > MAX_CODE) throw Error("\u63D2\u4EF6\u6587\u4EF6\u8D85\u8FC7 2MB");
      if (!code.trim()) throw Error("\u63D2\u4EF6\u6587\u4EF6\u4E3A\u7A7A");
      if (/^\s*</.test(code)) throw Error("\u94FE\u63A5\u8FD4\u56DE HTML \u9875\u9762\uFF0C\u8BF7\u63D0\u4F9B JavaScript \u539F\u59CB\u6587\u4EF6\u94FE\u63A5");
      if (this.records.length >= 30) throw Error("\u6700\u591A\u5BFC\u5165 30 \u4E2A\u97F3\u4E50\u6E90");
      const id = "source-" + crypto.randomUUID().replaceAll("-", "");
      const r = { id, code, origin, enabled: true, addedAt: Date.now() };
      const meta = await this.start(r);
      r.platform = meta.platform;
      r.version = meta.version;
      const duplicate = this.records.find((x) => x.platform === r.platform);
      if (duplicate) {
        await this.stop(r.id);
        throw Error(`\u5DF2\u5B58\u5728\u540C\u540D\u6E90\u201C${r.platform}\u201D\uFF0C\u8BF7\u5148\u79FB\u9664\u65E7\u7248\u672C\u518D\u5BFC\u5165`);
      }
      this.records.push(r);
      try {
        await this.persist();
      } catch (e) {
        this.records.pop();
        await this.stop(id);
        throw e;
      }
      this.notify();
      return r;
    });
  }
  async readRemote(url) {
    const response = await this.f.net.fetch(httpUrl(url), { method: "GET", timeoutMs: 2e4 });
    if (!response.ok) throw Error(`\u4E0B\u8F7D\u5931\u8D25\uFF1AHTTP ${response.status}`);
    const text = await response.text();
    if (new TextEncoder().encode(text).length > MAX_CODE) throw Error("\u4E0B\u8F7D\u6587\u4EF6\u8D85\u8FC7 2MB");
    return text;
  }
  async importText(text, origin = "") {
    if (new TextEncoder().encode(text).length > MAX_CODE) throw Error("\u6587\u4EF6\u8D85\u8FC7 2MB");
    const clean = text.replace(/^\uFEFF/, "").trim();
    if (!clean.startsWith("{") && !clean.startsWith("[")) return [await this.importCode(clean, origin)];
    let json;
    try {
      json = JSON.parse(clean);
    } catch {
      throw Error("JSON \u8BA2\u9605\u683C\u5F0F\u9519\u8BEF");
    }
    const list = Array.isArray(json) ? json : json.plugins;
    if (!Array.isArray(list) || !list.length || list.length > 30) throw Error("\u8BA2\u9605\u5FC5\u987B\u5305\u542B 1\u201330 \u6761 plugins \u8BB0\u5F55");
    const result = [], failures = [];
    for (const entry of list) {
      try {
        let url = typeof entry === "string" ? entry : entry?.url;
        if (origin) url = new URL(url, origin).href;
        const code = await this.readRemote(url);
        result.push(await this.importCode(code, httpUrl(url)));
      } catch (e) {
        failures.push(`${entry?.name ?? entry?.url ?? entry}: ${e.message}`);
      }
    }
    if (failures.length) throw Error(`\u5BFC\u5165\u6210\u529F ${result.length} \u4E2A\uFF1B\u5931\u8D25 ${failures.length} \u4E2A\uFF1A
${failures.join("\n")}`);
    return result;
  }
  async importUrl(url) {
    const origin = httpUrl(url);
    return this.importText(await this.readRemote(origin), origin);
  }
  enable(id, enabled) {
    return this.serial(async () => {
      const r = this.records.find((r2) => r2.id === id);
      if (!r) return;
      if (enabled) {
        if (!this.live.has(id)) await this.start(r);
      } else await this.stop(id);
      const previous = r.enabled;
      r.enabled = enabled;
      try {
        await this.persist();
      } catch (e) {
        r.enabled = previous;
        if (!previous) await this.stop(id);
        else await this.start(r);
        throw e;
      }
      this.errors.delete(id);
      this.notify();
    });
  }
  remove(id) {
    return this.serial(async () => {
      await this.stop(id);
      const before = this.records;
      this.records = before.filter((r) => r.id !== id);
      try {
        await this.persist();
      } catch (e) {
        this.records = before;
        throw e;
      }
      await this.f.storage.delete("songs-" + id);
      this.errors.delete(id);
      this.notify();
    });
  }
  dispose() {
    this.closed = true;
    for (const { adapter, handle } of this.live.values()) {
      adapter.stop();
      handle.unregister();
    }
    this.live.clear();
    this.listeners.clear();
  }
};

// G:/第三方音乐源-longming/源码/src/manager-styles.js
var managerStyles = `
.mf-sources {
  --mf-text: var(--text-primary, #dedee3);
  --mf-muted: var(--text-secondary, color-mix(in srgb, var(--mf-text) 62%, transparent));
  --mf-accent: var(--text-accent, #6b7bdf);
  --mf-line: color-mix(in srgb, var(--mf-text) 12%, transparent);
  --mf-surface: color-mix(in srgb, var(--mf-text) 3%, transparent);
  box-sizing: border-box; width: 100%; min-width: 0; max-width: 1120px;
  margin: 0 auto; padding: clamp(20px, 4%, 40px);
  color: var(--mf-text); font: inherit; font-size: 14px; line-height: 1.65;
  container: mf-sources / inline-size;
}
.mf-sources *, .mf-sources *::before, .mf-sources *::after { box-sizing: border-box; }
.mf-sources h1, .mf-sources h2, .mf-sources h3, .mf-sources p { margin: 0; }
.mf-sources .mf-header { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 18px; margin-bottom: 28px; }
.mf-sources .mf-heading { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 8px; }
.mf-sources h1 { font-size: clamp(24px, 3.5cqi, 30px); line-height: 1.3; font-weight: 650; letter-spacing: -.03em; }
.mf-sources .mf-byline { color: var(--mf-muted); font-size: 12px; white-space: nowrap; }
.mf-sources .mf-description { color: var(--mf-muted); max-width: 620px; }
.mf-sources .mf-summary { display: flex; align-items: center; gap: 18px; padding: 6px 0; }
.mf-sources .mf-stat { display: flex; flex-direction: column; gap: 1px; min-width: 42px; }
.mf-sources .mf-stat + .mf-stat { border-left: 1px solid var(--mf-line); padding-left: 18px; }
.mf-sources .mf-stat strong { font-size: 24px; line-height: 1.2; font-weight: 600; font-variant-numeric: tabular-nums; }
.mf-sources .mf-stat span { color: var(--mf-muted); font-size: 12px; }
.mf-sources .mf-panel { border: 1px solid var(--mf-line); border-radius: 18px; padding: 24px; background: var(--mf-surface); }
.mf-sources h2 { font-size: 17px; font-weight: 600; letter-spacing: -.015em; }
.mf-sources .mf-caption { color: var(--mf-muted); font-size: 12px; margin-top: 6px; }
.mf-sources .mf-notice { display: flex; align-items: flex-start; gap: 10px; padding: 14px 16px; margin: 20px 0 12px; border-radius: 12px; border: 1px solid color-mix(in srgb, #bd8b39 28%, transparent); background: color-mix(in srgb, #bd8b39 7%, transparent); font-size: 12px; }
.mf-sources .mf-icon { display: inline-block; width: 18px; height: 18px; flex: 0 0 18px; }
.mf-sources .mf-notice > .mf-icon { color: color-mix(in srgb, #bd8b39 80%, var(--mf-text)); margin-top: 2px; }
.mf-sources .mf-consent { display: flex; align-items: flex-start; gap: 9px; cursor: pointer; color: var(--mf-muted); font-size: 12px; }
.mf-sources .mf-consent input { flex: 0 0 auto; width: 15px; height: 15px; margin: 3px 0 0; accent-color: var(--mf-accent); cursor: pointer; }
.mf-sources .mf-import-grid { display: grid; grid-template-columns: minmax(0, .85fr) minmax(0, 1.4fr); gap: 24px; margin-top: 22px; }
.mf-sources .mf-import-option { display: flex; flex-direction: column; align-items: flex-start; min-width: 0; gap: 12px; }
.mf-sources .mf-import-option + .mf-import-option { border-left: 1px solid var(--mf-line); padding-left: 24px; }
.mf-sources h3, .mf-sources .mf-field-label { font-size: 13px; font-weight: 600; }
.mf-sources .mf-option-note { color: var(--mf-muted); font-size: 12px; font-weight: 400; margin-top: 2px; }
.mf-sources .mf-url-row { display: flex; align-items: stretch; flex-wrap: wrap; gap: 8px; width: 100%; }
.mf-sources .mf-url-input { width: 0; min-width: min(100%, 180px); flex: 1 1 180px; min-height: 40px; border: 1px solid var(--mf-line); border-radius: 10px; padding: 9px 12px; background: transparent; color: inherit; font: inherit; font-size: 12px; }
.mf-sources .mf-url-input::placeholder { color: var(--mf-muted); opacity: .75; }
.mf-sources .mf-button { display: inline-flex; align-items: center; justify-content: center; gap: 7px; min-height: 40px; max-width: 100%; padding: 8px 14px; border: 1px solid var(--mf-line); border-radius: 10px; background: transparent; color: inherit; font: inherit; font-size: 12px; font-weight: 500; line-height: 1.4; cursor: pointer; transition: background .15s, border-color .15s; }
.mf-sources .mf-button:hover:not(:disabled) { background: color-mix(in srgb, var(--mf-text) 7%, transparent); border-color: color-mix(in srgb, var(--mf-text) 24%, transparent); }
.mf-sources .mf-button-primary { color: var(--mf-accent); background: color-mix(in srgb, var(--mf-accent) 10%, transparent); border-color: color-mix(in srgb, var(--mf-accent) 24%, transparent); }
.mf-sources .mf-button-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--mf-accent) 18%, transparent); border-color: var(--mf-accent); }
.mf-sources .mf-button-danger { color: color-mix(in srgb, #df6565 80%, var(--mf-text)); }
.mf-sources .mf-button:disabled { opacity: .4; cursor: not-allowed; }
.mf-sources .mf-button:focus-visible, .mf-sources .mf-url-input:focus-visible, .mf-sources .mf-consent input:focus-visible { outline: 2px solid var(--mf-accent); outline-offset: 3px; }
.mf-sources .mf-status { white-space: pre-wrap; overflow-wrap: anywhere; margin: 16px 0 0; padding: 11px 14px; border-radius: 10px; background: color-mix(in srgb, var(--mf-accent) 7%, transparent); color: var(--mf-accent); font: inherit; font-size: 12px; }
.mf-sources .mf-status[data-state="error"], .mf-sources .mf-record-error { color: color-mix(in srgb, #df6565 80%, var(--mf-text)); }
.mf-sources [hidden] { display: none; }
.mf-sources .mf-library { margin-top: 28px; }
.mf-sources .mf-library-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
.mf-sources .mf-count { padding: 1px 8px; border-radius: 6px; background: color-mix(in srgb, var(--mf-text) 6%, transparent); color: var(--mf-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.mf-sources .mf-list { display: grid; gap: 10px; }
.mf-sources .mf-empty { display: flex; align-items: center; flex-direction: column; gap: 7px; padding: 38px 20px; text-align: center; border: 1px dashed var(--mf-line); border-radius: 16px; }
.mf-sources .mf-empty > .mf-icon { width: 28px; height: 28px; flex-basis: 28px; margin-bottom: 5px; color: var(--mf-muted); opacity: .65; }
.mf-sources .mf-empty strong { font-size: 13px; font-weight: 500; }
.mf-sources .mf-empty p { max-width: 390px; color: var(--mf-muted); font-size: 12px; }
.mf-sources .mf-record { display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 14px; border: 1px solid var(--mf-line); border-radius: 14px; padding: 16px 18px; background: var(--mf-surface); }
.mf-sources .mf-record-info { flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere; }
.mf-sources .mf-record-heading { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 4px; }
.mf-sources .mf-record-heading strong { font-size: 14px; font-weight: 600; }
.mf-sources .mf-badge { display: inline-flex; align-items: center; gap: 5px; color: var(--mf-muted); font-size: 11px; }
.mf-sources .mf-badge::before { content: ''; width: 5px; height: 5px; border-radius: 50%; background: currentColor; }
.mf-sources .mf-badge[data-state="enabled"] { color: var(--mf-accent); }
.mf-sources .mf-badge[data-state="error"] { color: color-mix(in srgb, #df6565 80%, var(--mf-text)); }
.mf-sources .mf-record-meta, .mf-sources .mf-record-error { font-size: 12px; }
.mf-sources .mf-record-meta { color: var(--mf-muted); }
.mf-sources .mf-record-error { margin-top: 6px; }
.mf-sources .mf-record-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.mf-sources .mf-record-actions .mf-button { min-height: 34px; padding: 6px 11px; }
.mf-sources .mf-footer { margin-top: 20px; color: var(--mf-muted); font-size: 11px; }
@container mf-sources (max-width: 640px) {
  .mf-sources .mf-import-grid { grid-template-columns: minmax(0, 1fr); gap: 20px; }
  .mf-sources .mf-import-option + .mf-import-option { border-left: 0; border-top: 1px solid var(--mf-line); padding-left: 0; padding-top: 20px; }
  .mf-sources .mf-panel { padding: 18px; }
}
@media (prefers-reduced-motion: reduce) { .mf-sources .mf-button { transition: none; } }
`;

// G:/第三方音乐源-longming/源码/src/playlists.js
var MAX_FILE = 12 * 1024 * 1024;
var MAX_TRACKS = 2e4;
var bytes = (value) => new TextEncoder().encode(value).length;
var copy = (value) => JSON.parse(JSON.stringify(value));
var trackId = (source, id) => JSON.stringify([String(source), String(id)]);
var BRIDGE_ID = "folium.musicfree-source-bridge.musicfree";
function nativeKey(id) {
  for (let depth = 0; depth < 8; depth++) {
    let key;
    try {
      key = JSON.parse(String(id));
    } catch {
      throw Error("\u7B2C\u4E09\u65B9\u97F3\u4E50\u6E90\u6B4C\u66F2\u7684 ID \u683C\u5F0F\u9519\u8BEF");
    }
    if (!Array.isArray(key)) break;
    if (key[0] !== BRIDGE_ID) return key;
    id = key[1];
  }
  throw Error("\u7B2C\u4E09\u65B9\u97F3\u4E50\u6E90\u6B4C\u66F2\u7684 ID \u5D4C\u5957\u683C\u5F0F\u9519\u8BEF");
}
function restoreBridgeSong(song) {
  let data = song.data, id = song.id, changed = false;
  for (let depth = 0; data?.originSource === BRIDGE_ID; depth++) {
    if (depth >= 8 || !data.original || !data.originId) throw Error("\u7B2C\u4E09\u65B9\u97F3\u4E50\u6E90\u6B4C\u66F2\u7F3A\u5C11\u539F\u59CB\u63D2\u4EF6\u6570\u636E\uFF0C\u8BF7\u91CD\u65B0\u5BFC\u5165\u6B4C\u5355");
    id = data.originId;
    data = data.original;
    changed = true;
  }
  if (data?.pluginId) {
    const key = nativeKey(id), outer = nativeKey(song.id);
    if (!data.raw || key[0] !== "mf:" + data.pluginId || String(key[1]) !== String(data.raw.id) || JSON.stringify(outer) !== JSON.stringify(key)) throw Error("\u7B2C\u4E09\u65B9\u97F3\u4E50\u6E90\u6B4C\u66F2 ID \u4E0E\u63D2\u4EF6\u6570\u636E\u4E0D\u4E00\u81F4");
  }
  return changed ? { ...song, data } : song;
}
function safeCover(value) {
  try {
    const u = new URL(value);
    return ["https:", "http:"].includes(u.protocol) ? u.href : void 0;
  } catch {
    return void 0;
  }
}
function importedSong(song, fallbackSource) {
  const ref = song?.sourceRef;
  const source = ref?.providerId || fallbackSource;
  const nativeId = ref?.mediaId ?? song?.id;
  if (!song || ref?.kind !== "online" || !source || nativeId == null || !String(nativeId)) throw Error("\u6B4C\u5355\u5305\u542B\u7F3A\u5C11\u5728\u7EBF\u6765\u6E90\u6216\u6B4C\u66F2 ID \u7684\u6761\u76EE\uFF1B\u672C\u5730\u6587\u4EF6\u6B4C\u66F2\u6682\u4E0D\u652F\u6301\u8DE8\u8BBE\u5907\u5BFC\u5165");
  const original = copy(ref.providerData || {});
  let data = { originSource: String(source), originId: String(nativeId), publicId: String(song.id ?? nativeId), original };
  if (source === BRIDGE_ID) {
    data = restoreBridgeSong({ id: String(nativeId), data: original }).data;
  }
  if (bytes(JSON.stringify(data)) > 14e3) throw Error(`\u6B4C\u66F2\u201C${song.name || song.title || nativeId}\u201D\u7684\u6765\u6E90\u6570\u636E\u8FC7\u5927`);
  return {
    id: source === BRIDGE_ID ? String(nativeId) : trackId(source, nativeId),
    title: String(song.name || song.title || "\u672A\u547D\u540D\u6B4C\u66F2"),
    artists: (Array.isArray(song.artists) ? song.artists : []).map((a) => ({ id: String(a?.id ?? ""), name: String(a?.name ?? a), ref: false })),
    ...song.album ? { album: { id: String(song.album.id ?? ""), name: String(song.album.name ?? ""), ref: false, coverUrl: safeCover(song.album.coverUrl) } } : {},
    durationMs: Math.max(0, Number(song.durationMs) || 0),
    coverUrl: safeCover(song.coverUrl || song.album?.coverUrl),
    data
  };
}
function uniqueTracks(songs) {
  const seen = /* @__PURE__ */ new Set();
  return songs.filter((song) => {
    if (seen.has(song.id)) return false;
    seen.add(song.id);
    return true;
  });
}
function parsePlaylist(text) {
  if (typeof text !== "string" || bytes(text) > MAX_FILE) throw Error("\u6B4C\u5355\u6587\u4EF6\u4E0D\u80FD\u8D85\u8FC7 12MB");
  let doc;
  try {
    doc = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw Error("\u6B4C\u5355 JSON \u683C\u5F0F\u9519\u8BEF");
  }
  if (doc?.format !== "folia-playlist" || doc.version !== 1) throw Error("\u8BF7\u9009\u62E9 Folia \u5BFC\u51FA\u7684 .folia-playlist.json\uFF08format: folia-playlist\uFF0Cversion: 1\uFF09");
  const p = doc.playlist;
  if (!p || typeof p.name !== "string" || !p.name.trim() || !Array.isArray(p.entries)) throw Error("\u6B4C\u5355\u7F3A\u5C11\u540D\u79F0\u6216 entries \u6570\u7EC4");
  if (p.entries.length > MAX_TRACKS) throw Error("\u5355\u5F20\u6B4C\u5355\u6700\u591A\u5BFC\u5165 20000 \u9996\u6B4C\u66F2");
  const songs = uniqueTracks(p.entries.map((entry, i) => {
    try {
      return importedSong(entry?.song, p.origin?.sourceId);
    } catch (e) {
      throw Error(`\u7B2C ${i + 1} \u9996\uFF1A${e.message}`);
    }
  }));
  const origin = p.origin?.sourceId && p.origin?.collectionId ? { sourceId: String(p.origin.sourceId), collectionId: String(p.origin.collectionId) } : void 0;
  return { name: p.name.trim().slice(0, 300), songs, origin, createdAt: Number(p.createdAt) || Date.now(), duplicateCount: p.entries.length - songs.length };
}
function collectionOf(p) {
  return {
    id: p.id,
    type: "playlist",
    name: p.name,
    trackCount: p.songs.length,
    isOwned: true,
    coverUrl: p.songs.find((s) => s.coverUrl || s.album?.coverUrl)?.coverUrl || p.songs.find((s) => s.album?.coverUrl)?.album?.coverUrl,
    description: p.origin?.sourceId === "qq" ? "\u4ECE QQ \u97F3\u4E50\u5BFC\u5165 \xB7 by-longming" : "\u4ECE Folia \u6B4C\u5355\u6587\u4EF6\u5BFC\u5165 \xB7 by-longming",
    updatedAt: p.updatedAt
  };
}
function pageOf(items, limit = 50, offset = 0) {
  offset = Math.max(0, Math.floor(Number(offset) || 0));
  limit = Math.max(1, Math.min(1e3, Math.floor(Number(limit) || 50)));
  const page = items.slice(offset, offset + limit);
  return { items: page, total: items.length, nextOffset: offset + page.length, hasMore: offset + page.length < items.length };
}
var PlaylistStore = class {
  constructor(f) {
    this.f = f;
    this.items = [];
    this.listeners = /* @__PURE__ */ new Set();
    this.queue = Promise.resolve();
  }
  async load() {
    const saved = await this.f.storage.get("playlists-v1");
    if (saved != null && (!Array.isArray(saved) || saved.some((p) => !p?.id || !p.name || !Array.isArray(p.songs)))) throw Error("\u5DF2\u4FDD\u5B58\u7684\u6B4C\u5355\u6570\u636E\u635F\u574F\uFF0C\u672A\u8986\u76D6\u539F\u6570\u636E");
    let changed = false;
    const next = (saved || []).map((p) => ({ ...p, songs: p.songs.map((song) => {
      const restored = restoreBridgeSong(song);
      if (restored !== song) changed = true;
      return restored;
    }) }));
    if (changed) await this.commit(next);
    else {
      this.items = saved || [];
      this.emit();
    }
  }
  emit() {
    for (const fn of this.listeners) fn();
  }
  getSong(id) {
    for (const p of this.items) {
      const s = p.songs.find((s2) => s2.id === id);
      if (s) return s;
    }
    return null;
  }
  async commit(next) {
    if (bytes(JSON.stringify(next)) > MAX_FILE) throw Error("\u6B4C\u5355\u5E93\u8D85\u8FC7 12MB\uFF0C\u8BF7\u5148\u79FB\u9664\u4E0D\u9700\u8981\u7684\u6B4C\u5355");
    await this.f.storage.set("playlists-v1", next);
    this.items = next;
    this.emit();
  }
  serial(fn) {
    const task = this.queue.then(fn);
    this.queue = task.catch(() => {
    });
    return task;
  }
  add(p) {
    return this.serial(async () => {
      const same = this.items.find((x) => p.origin ? x.origin?.sourceId === p.origin.sourceId && x.origin?.collectionId === p.origin.collectionId : !x.origin && x.name === p.name);
      if (!same && this.items.length >= 100) throw Error("\u6700\u591A\u4FDD\u5B58 100 \u5F20\u5BFC\u5165\u6B4C\u5355");
      const saved = { ...p, id: same?.id || "playlist-" + crypto.randomUUID(), updatedAt: Date.now() };
      await this.commit(same ? this.items.map((x) => x === same ? saved : x) : [...this.items, saved]);
      return { playlist: saved, replaced: !!same, duplicateCount: p.duplicateCount || 0 };
    });
  }
  remove(id) {
    return this.serial(() => this.commit(this.items.filter((p) => p.id !== id)));
  }
  importText(text) {
    return this.add(parsePlaylist(text));
  }
};

// G:/第三方音乐源-longming/源码/src/native-source.js
function platformOf(name) {
  if (/qq|企鹅|腾讯/i.test(name)) return "qq";
  if (/kuwo|酷我|(?:^|[^a-z])kw(?:$|[^a-z])/i.test(name)) return "kuwo";
  if (/kugou|酷狗|(?:^|[^a-z])kg(?:$|[^a-z])/i.test(name)) return "kugou";
  if (/netease|网易|云音乐|(?:^|[^a-z])wy(?:$|[^a-z])/i.test(name)) return "netease";
  return "";
}
var canonical = (value) => ({ kw: "kuwo", kg: "kugou", tx: "qq", wy: "netease", netease: "netease" })[value] || value;
function pluginSong(song, pluginId, raw) {
  return {
    id: trackId("mf:" + pluginId, song.id),
    title: song.title,
    artists: song.artists.map((name) => ({ id: "", name, ref: false })),
    album: { id: "", name: song.album, ref: false, coverUrl: song.coverUrl },
    durationMs: song.durationMs,
    coverUrl: song.coverUrl,
    data: { pluginId, raw }
  };
}
var NativeBridge = class {
  constructor(f, manager, playlists, actions) {
    this.f = f;
    this.manager = manager;
    this.playlists = playlists;
    this.actions = actions;
    this.settings = { searchSourceId: "", playbackSources: {} };
    this.handle = null;
    this.ready = Promise.resolve();
    this.settingsQueue = Promise.resolve();
  }
  async loadSettings() {
    const saved = await this.f.storage.get("bridge-settings-v1");
    if (saved && typeof saved === "object") this.settings = { searchSourceId: typeof saved.searchSourceId === "string" ? saved.searchSourceId : "", playbackSources: { ...saved.playbackSources } };
  }
  saveSettings(next) {
    const task = this.settingsQueue.then(async () => {
      await this.f.storage.set("bridge-settings-v1", next);
      this.settings = next;
      this.handle?.changed();
    });
    this.settingsQueue = task.catch(() => {
    });
    return task;
  }
  searchAdapter() {
    const id = this.settings.searchSourceId || this.manager.live.keys().next().value;
    const adapter = this.manager.live.get(id)?.adapter;
    if (!adapter) throw Error("\u8BF7\u5728\u5E73\u53F0\u83DC\u5355 \u2192 \u7B2C\u4E09\u65B9\u97F3\u4E50\u6E90 \u2192 \u97F3\u4E50\u6E90\u7BA1\u7406\u4E2D\u542F\u7528\u641C\u7D22\u6E90");
    return { id, adapter };
  }
  async resolve(song) {
    await this.ready;
    song = restoreBridgeSong(song);
    const own = song.data?.pluginId;
    if (own) {
      const adapter = this.manager.live.get(own)?.adapter;
      if (!adapter) throw Object.assign(Error("\u8FD9\u9996\u6B4C\u66F2\u4F7F\u7528\u7684\u97F3\u4E50\u6E90\u5DF2\u79FB\u9664\u6216\u505C\u7528\uFF0C\u8BF7\u5728\u5E73\u53F0\u83DC\u5355\u4E2D\u68C0\u67E5\u5BF9\u5E94\u63D2\u4EF6"), { bridgeCase: "not-configured" });
      if (song.data.raw) adapter.remember(song.data.raw);
      const known = await adapter.provider.getSong(song.data.raw?.id ?? JSON.parse(song.id)[1]);
      if (!known) throw Error("\u6CA1\u6709\u4FDD\u5B58\u6B64\u6B4C\u7684\u63D2\u4EF6\u6570\u636E\uFF0C\u8BF7\u91CD\u65B0\u641C\u7D22");
      return { adapter, song: known };
    }
    const origin = canonical(song.data?.originSource);
    if (!origin) throw Error("\u6B4C\u66F2\u7F3A\u5C11\u539F\u59CB\u5E73\u53F0\u4FE1\u606F");
    const selected = this.settings.playbackSources[origin];
    const ids = selected ? [selected] : this.manager.records.filter((r) => canonical(platformOf(r.platform)) === origin).map((r) => r.id);
    const active = ids.filter((id) => this.manager.live.has(id));
    if (!active.length) throw Object.assign(Error(`\u8FD9\u9996\u6B4C\u6765\u81EA ${origin}\uFF0C\u8BF7\u5728\u5E73\u53F0\u83DC\u5355 \u2192 \u63D2\u4EF6\u8BBE\u7F6E\u4E2D\u9009\u62E9\u5E76\u542F\u7528\u5BF9\u5E94\u5E73\u53F0\u7684\u97F3\u4E50\u6E90`), { bridgeCase: "not-configured" });
    const errors = [];
    for (const id of active) {
      const adapter = this.manager.live.get(id).adapter;
      try {
        return { adapter, song: await adapter.resolveImported(song) };
      } catch (e) {
        errors.push(e.message);
      }
    }
    throw Error(errors.join("\uFF1B"));
  }
  setup(message) {
    return {
      title: "\u7B2C\u4E09\u65B9\u97F3\u4E50\u6E90 \xB7 by-longming",
      note: "\u9996\u9875\u663E\u793A\u5DF2\u5BFC\u5165\u6B4C\u5355\uFF0C\u4F7F\u7528 Folia \u539F\u751F\u5217\u8868\u548C\u64AD\u653E\u6309\u94AE\u3002\u5BFC\u5165\u3001\u97F3\u4E50\u6E90\u4E0E\u63D2\u4EF6\u8BBE\u7F6E\u96C6\u4E2D\u5728\u8FD9\u91CC\u3002",
      complete: true,
      steps: [
        { id: "playlists", title: "\u5BFC\u5165\u6B4C\u5355", state: "done", detail: `\u5DF2\u4FDD\u5B58 ${this.playlists.items.length} \u5F20\u6B4C\u5355`, actions: [
          { id: "import-file", label: "\u5BFC\u5165 Folia \u6B4C\u5355\u6587\u4EF6", kind: "run", primary: true },
          { id: "import-qq", label: "\u5BFC\u5165 QQ \u97F3\u4E50\u5206\u4EAB\u94FE\u63A5", kind: "run" },
          { id: "manage-playlists", label: "\u7BA1\u7406\u5DF2\u5BFC\u5165\u6B4C\u5355", kind: "run" }
        ] },
        { id: "sources", title: "\u97F3\u4E50\u6E90\u7BA1\u7406", state: this.manager.live.size ? "done" : "todo", detail: `${this.manager.records.length} \u4E2A\u97F3\u4E50\u6E90\uFF0C${this.manager.live.size} \u4E2A\u5DF2\u542F\u7528`, actions: [{ id: "manage-sources", label: "\u7BA1\u7406\u97F3\u4E50\u6E90", kind: "run" }] },
        { id: "settings", title: "\u63D2\u4EF6\u8BBE\u7F6E", state: "done", note: "\u9009\u62E9\u641C\u7D22\u6E90\u548C\u5404\u5E73\u53F0\u6B4C\u5355\u7684\u64AD\u653E\u6E90\u3002\u53EA\u6309\u6B4C\u66F2 ID \u7CBE\u786E\u5BF9\u5E94\u3002", actions: [{ id: "settings", label: "\u63D2\u4EF6\u8BBE\u7F6E", kind: "run" }] }
      ],
      ...message ? { message } : {}
    };
  }
  definition() {
    const bridge = this;
    return {
      id: "musicfree",
      displayName: "\u7B2C\u4E09\u65B9\u97F3\u4E50\u6E90 \xB7 by-longming",
      shortName: "\u7B2C\u4E09\u65B9\u97F3\u4E50\u6E90",
      mark: { letter: "\u6E90", color: "#6b7bdf" },
      describeFailure(operation, error) {
        return { case: error?.bridgeCase || "unknown", message: error?.message || String(error) };
      },
      capabilities: {
        "search@1": { async searchSongs(query, limit, offset) {
          await bridge.ready;
          const { id, adapter } = bridge.searchAdapter();
          const page = await adapter.provider.search(query, { limit, offset });
          return { items: page.items.map((s) => pluginSong(s, id, adapter.getRaw(s.id))), nextOffset: offset + page.items.length, hasMore: page.hasMore };
        } },
        "songs@1": { async getSong(id) {
          await bridge.ready;
          const imported = bridge.playlists.getSong(id);
          if (imported) return imported;
          try {
            const [source, key] = JSON.parse(id);
            if (typeof source !== "string" || !source.startsWith("mf:")) return null;
            const pluginId = source.slice(3), adapter = bridge.manager.live.get(pluginId)?.adapter;
            const s = await adapter?.provider.getSong(key);
            return s ? pluginSong(s, pluginId, adapter.getRaw(s.id)) : null;
          } catch {
            return null;
          }
        } },
        "playback.audio@1": { audioQualityLevels: ["standard", "high"], async getAudioSource(song, quality) {
          try {
            const resolved = await bridge.resolve(song);
            return await resolved.adapter.provider.getAudioUrl(resolved.song, quality);
          } catch (error) {
            bridge.f.log?.warn("\u6B4C\u66F2\u64AD\u653E\u5931\u8D25", song.title, error?.message || String(error));
            throw error;
          }
        } },
        "lyrics@1": { async getLyrics(song) {
          try {
            const resolved = await bridge.resolve(song);
            return await resolved.adapter.provider.getLyrics(resolved.song);
          } catch (error) {
            bridge.f.log?.warn("\u6B4C\u8BCD\u52A0\u8F7D\u5931\u8D25", song.title, error?.message || String(error));
            throw error;
          }
        } },
        "auth@1": {
          async getLoginStatus() {
            await bridge.ready;
            return { id: "local-library", nickname: "\u672C\u673A\u5BFC\u5165\u6B4C\u5355 \xB7 by-longming" };
          },
          async logout() {
          },
          async getSetup() {
            await bridge.ready;
            return bridge.setup();
          },
          async runSetupAction(step, action) {
            await bridge.ready;
            try {
              const text = await bridge.actions(action);
              return bridge.setup(text ? { text, tone: "ok" } : void 0);
            } catch (e) {
              return bridge.setup({ text: e.message || String(e), tone: "error" });
            }
          }
        },
        "library@1": { async getUserPlaylists(user, limit, offset) {
          await bridge.ready;
          return pageOf(bridge.playlists.items.map(collectionOf), limit, offset);
        } },
        "catalog@1": {
          async getPlaylistDetail(id) {
            await bridge.ready;
            const p = bridge.playlists.items.find((p2) => p2.id === id);
            return p ? collectionOf(p) : null;
          },
          async getPlaylistTracks(id, limit, offset) {
            await bridge.ready;
            const p = bridge.playlists.items.find((p2) => p2.id === id);
            if (!p) throw Error("\u6B4C\u5355\u5DF2\u79FB\u9664");
            return pageOf(p.songs, limit, offset);
          }
        }
      }
    };
  }
};

// G:/第三方音乐源-longming/源码/src/qq-import.js
var QQ_HOSTS = /* @__PURE__ */ new Set(["y.qq.com", "i.y.qq.com", "c.y.qq.com", "u.y.qq.com", "url.cn", "c6.y.qq.com"]);
function qqShareUrl(text) {
  const match = String(text).match(/https?:\/\/[^\s<>"“”]+/i);
  if (!match) throw Error("\u8BF7\u7C98\u8D34 QQ \u97F3\u4E50\u6B4C\u5355\u5206\u4EAB\u94FE\u63A5\u6216\u5305\u542B\u94FE\u63A5\u7684\u5206\u4EAB\u6587\u5B57");
  const url = new URL(match[0].replace(/[，。；！、）)\]}]+$/, ""));
  if (!QQ_HOSTS.has(url.hostname.toLowerCase()) || url.username || url.password || url.port) throw Error("\u4EC5\u652F\u6301 QQ \u97F3\u4E50\u5B98\u65B9\u5206\u4EAB\u94FE\u63A5");
  return url;
}
function qqPlaylistId(url) {
  const u = url instanceof URL ? url : qqShareUrl(url);
  const ids = ["disstid", "dissid", "tid", "playlistid", "playlistId"].map((key) => u.searchParams.get(key));
  ids.push(u.pathname.match(/\/(?:playlist|taoge)\/(\d+)/i)?.[1]);
  if (u.hash) {
    const h = new URLSearchParams(u.hash.replace(/^#(?:.*?\?)?/, ""));
    for (const k of ["disstid", "dissid", "tid", "id"]) ids.push(h.get(k));
  }
  if (/playlist|taoge|diss/i.test(u.pathname)) ids.push(u.searchParams.get("id"));
  return ids.find((id) => /^\d{1,16}$/.test(id || "") && Number.isSafeInteger(Number(id)) && Number(id) > 0) || null;
}
var readJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    const jsonp = text.match(/^\s*[\w.]+\s*\(([\s\S]*)\)\s*;?\s*$/);
    if (jsonp) try {
      return JSON.parse(jsonp[1]);
    } catch {
    }
    throw Error("QQ \u97F3\u4E50\u63A5\u53E3\u8FD4\u56DE\u4E86\u65E0\u6CD5\u8BC6\u522B\u7684\u5185\u5BB9");
  }
};
function qqSong(raw) {
  raw = raw?.songInfo || raw;
  const id = raw?.songid ?? raw?.id;
  const mid = raw?.songmid || raw?.mid;
  if (id == null && !mid || !(raw.songname || raw.name || raw.title)) throw Error("QQ \u6B4C\u66F2\u7F3A\u5C11\u540D\u79F0\u6216 ID");
  const album = raw.album || {};
  const albumMid = raw.albummid || album.mid;
  const cover = albumMid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg` : void 0;
  return importedSong({
    id: String(id ?? mid),
    name: raw.songname || raw.name || raw.title,
    artists: (raw.singer || []).map((a) => ({ id: String(a.mid || a.id || ""), name: a.name })),
    album: { id: albumMid || String(raw.albumid || album.id || ""), name: raw.albumname || album.name || "", coverUrl: cover },
    durationMs: (Number(raw.interval) || 0) * 1e3,
    sourceRef: { kind: "online", providerId: "qq", mediaId: String(mid || id), providerData: { songId: id, songMid: mid, albumMid, mediaMid: raw.strMediaMid || raw.file?.media_mid } }
  });
}
async function request(f, url, options = {}) {
  const r = await f.net.fetch(url, { ...options, headers: { Referer: "https://y.qq.com/", ...options.headers }, timeoutMs: 2e4 });
  if (!r.ok) throw Error(`QQ \u97F3\u4E50\u8BF7\u6C42\u5931\u8D25\uFF1AHTTP ${r.status}`);
  const text = await r.text();
  if (text.length > 12 * 1024 * 1024) throw Error("QQ \u97F3\u4E50\u8FD4\u56DE\u5185\u5BB9\u8FC7\u5927");
  return readJson(text);
}
async function importQqPlaylist(f, share, onProgress = () => {
}) {
  const url = qqShareUrl(share);
  let id = qqPlaylistId(url);
  if (!id) {
    onProgress("\u6B63\u5728\u89E3\u6790 QQ \u97F3\u4E50\u5206\u4EAB\u94FE\u63A5\u2026");
    if (!f.rpc?.call) throw Error("\u77ED\u94FE\u63A5\u89E3\u6790\u670D\u52A1\u672A\u542F\u52A8\uFF0C\u8BF7\u91CD\u8F7D\u6A21\u7EC4\u6216\u4F7F\u7528\u5B8C\u6574\u6B4C\u5355\u94FE\u63A5");
    const resolved = await f.rpc.call("resolve-qq-share", url.href);
    if (!resolved?.id || !/^\d{1,16}$/.test(resolved.id)) throw Error("\u5206\u4EAB\u94FE\u63A5\u4E2D\u672A\u627E\u5230\u6B4C\u5355 ID\uFF0C\u8BF7\u4ECE QQ \u97F3\u4E50\u7684\u6B4C\u5355\u9875\u9762\u91CD\u65B0\u5206\u4EAB");
    id = resolved.id;
  }
  onProgress("\u6B63\u5728\u8BFB\u53D6 QQ \u97F3\u4E50\u6B4C\u5355\u2026");
  const params = new URLSearchParams({ type: "1", json: "1", utf8: "1", onlysong: "0", format: "json", disstid: id });
  let detail, tracks;
  try {
    const body = await request(f, `https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?${params}`);
    const d = body.cdlist?.[0];
    if (body.code === 0 && d?.dissname?.trim() && Array.isArray(d.songlist)) {
      const total = Number(d.total_song_num ?? d.songnum ?? d.songlist.length);
      if (Number.isSafeInteger(total) && total === d.songlist.length) {
        detail = { name: d.dissname, total };
        tracks = d.songlist;
      }
    }
  } catch (e) {
    onProgress("\u5E38\u89C4\u63A5\u53E3\u672A\u80FD\u8BFB\u5168\u6B4C\u5355\uFF0C\u6B63\u5728\u5C1D\u8BD5\u5206\u9875\u63A5\u53E3\u2026");
  }
  if (!detail) {
    tracks = [];
    const seenPages = /* @__PURE__ */ new Set();
    for (let offset = 0; offset <= 2e4; ) {
      const body = await request(f, "https://u.y.qq.com/cgi-bin/musicu.fcg", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ comm: { ct: 24, cv: 0, format: "json", uin: 0 }, playlist: {
          module: "music.srfDissInfo.aiDissInfo",
          method: "uniform_get_Dissinfo",
          param: { disstid: Number(id), song_begin: offset, song_num: 500, userinfo: 1, tag: 1, orderlist: 1, onlysonglist: 0, enc_host_uin: "" }
        } })
      });
      const packet = body.playlist, data = packet?.data;
      if (body.code !== 0 || packet?.code !== 0 || data?.code !== 0 || data?.subcode !== 0 || String(data?.dirinfo?.id) !== id || !data.dirinfo.title?.trim() || !Array.isArray(data.songlist)) throw Error("QQ \u97F3\u4E50\u672A\u8FD4\u56DE\u5B8C\u6574\u7684\u516C\u5F00\u6B4C\u5355\uFF1B\u6B4C\u5355\u53EF\u80FD\u4E3A\u79C1\u5BC6\u3001\u5DF2\u5220\u9664\u6216\u6682\u65F6\u4E0D\u53EF\u8BBF\u95EE");
      const total = Number(data.total_song_num);
      if (!Number.isSafeInteger(total) || total < 0 || total > 2e4) throw Error("QQ \u6B4C\u5355\u6570\u91CF\u65E0\u6548\u6216\u8D85\u8FC7 20000 \u9996");
      if (detail && total !== detail.total) throw Error("\u8BFB\u53D6\u671F\u95F4\u6B4C\u5355\u6570\u91CF\u53D1\u751F\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u5BFC\u5165");
      detail = { name: data.dirinfo.title, total };
      const page = data.songlist;
      const fingerprint = JSON.stringify(page.map((x) => x?.songid ?? x?.id ?? x?.songmid ?? x?.mid));
      if (page.length && seenPages.has(fingerprint)) throw Error("QQ \u97F3\u4E50\u91CD\u590D\u8FD4\u56DE\u540C\u4E00\u9875\uFF0C\u5BFC\u5165\u5DF2\u505C\u6B62");
      seenPages.add(fingerprint);
      tracks.push(...page);
      offset += page.length;
      onProgress(`\u5DF2\u8BFB\u53D6 ${tracks.length} / ${total} \u9996\u2026`);
      if (offset >= total) break;
      if (!page.length || data.hasmore !== 1) throw Error(`QQ \u6B4C\u5355\u53EA\u8BFB\u53D6\u5230 ${offset} / ${total} \u9996\uFF0C\u672A\u4FDD\u5B58\u4E0D\u5B8C\u6574\u6B4C\u5355`);
    }
  }
  if (tracks.length !== detail.total || tracks.length > 2e4) throw Error("QQ \u6B4C\u5355\u672A\u5B8C\u6574\u8BFB\u53D6\uFF0C\u672A\u4FDD\u5B58");
  const songs = uniqueTracks(tracks.map(qqSong));
  return { name: detail.name, songs, origin: { sourceId: "qq", collectionId: id }, createdAt: Date.now(), duplicateCount: tracks.length - songs.length };
}

// G:/第三方音乐源-longming/源码/src/dialogs.js
var dialogStyles = `
:host {color:var(--text-primary,#dedee3);font-family:inherit}
dialog {color:var(--text-primary,#dedee3);background:var(--bg-color,#202026);border:1px solid color-mix(in srgb,currentColor 15%,transparent);border-radius:20px;width:min(920px,calc(100vw - 32px));max-height:calc(100dvh - 48px);padding:0;box-shadow:0 24px 100px #0006;overflow:auto;font:inherit}
dialog::backdrop {background:#0007;backdrop-filter:blur(6px)}
.dialog-head {display:flex;align-items:center;justify-content:space-between;gap:16px;padding:20px 24px;border-bottom:1px solid color-mix(in srgb,currentColor 12%,transparent)}
.dialog-head h2 {margin:0;font-size:18px}.dialog-head small {margin-left:12px;color:var(--text-secondary,#aaa);font-size:12px;font-weight:400}
.dialog-head button {font-size:14px;padding:6px 12px;color:inherit;background:transparent;border:0;border-radius:8px;cursor:pointer}
.mf-sources {padding:24px;max-width:none}.mf-sources .mf-panel {margin-bottom:20px}
.mf-sources textarea,.mf-sources select {display:block;width:100%;min-width:0;font:inherit;color:inherit;background:var(--bg-color,#202026);border:1px solid var(--mf-line);border-radius:10px;padding:10px 12px;margin:10px 0 16px}
.mf-sources textarea {min-height:110px;resize:vertical}.mf-sources label {display:block;margin:16px 0 0}
.mf-sources .mf-form-actions {display:flex;gap:10px;flex-wrap:wrap}.mf-sources .mf-status {margin-bottom:16px}
.mf-sources .mf-library {margin-top:0}.mf-sources .mf-playlist-list {display:grid;gap:12px}
button:focus-visible,textarea:focus-visible,select:focus-visible {outline:2px solid var(--text-accent,#7b89e4);outline-offset:3px}
`;
var messageOf = (result) => `${result.replaced ? "\u5DF2\u66F4\u65B0" : "\u5DF2\u5BFC\u5165"}\u201C${result.playlist.name}\u201D\uFF1A${result.playlist.songs.length} \u9996${result.duplicateCount ? `\uFF08\u5408\u5E76 ${result.duplicateCount} \u6761\u91CD\u590D\u6B4C\u66F2\uFF09` : ""}`;
async function pickPlaylist(f, playlists) {
  const file = await f.ui.pickFile({ accept: "any", persist: false });
  if (!file) return "\u5DF2\u53D6\u6D88";
  try {
    const response = await fetch(file.url);
    if (!response.ok) throw Error("\u65E0\u6CD5\u8BFB\u53D6\u6240\u9009\u6B4C\u5355\u6587\u4EF6");
    const size = Number(response.headers.get("content-length"));
    if (size > 12 * 1024 * 1024) throw Error("\u6B4C\u5355\u6587\u4EF6\u4E0D\u80FD\u8D85\u8FC7 12MB");
    return messageOf(await playlists.importText(await response.text()));
  } finally {
    if (file.id) await f.ui.releaseFile(file.id).catch(() => {
    });
  }
}
function openBridgeDialog(view, { f, manager, playlists, bridge, mountManager: mountManager2, onOpen }) {
  return new Promise((resolve) => {
    const holder = document.createElement("div");
    const shadow = holder.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = managerStyles + dialogStyles;
    shadow.append(style);
    const dialog = document.createElement("dialog");
    shadow.append(dialog);
    const el = (tag, text = "", parent = dialog, className = "") => {
      const n = document.createElement(tag);
      n.textContent = text;
      if (className) n.className = className;
      parent.append(n);
      return n;
    };
    const head = el("header", "", dialog, "dialog-head");
    const title = el("h2", { qq: "\u5BFC\u5165 QQ \u97F3\u4E50\u6B4C\u5355", sources: "\u97F3\u4E50\u6E90\u7BA1\u7406", settings: "\u63D2\u4EF6\u8BBE\u7F6E", playlists: "\u7BA1\u7406\u5DF2\u5BFC\u5165\u6B4C\u5355" }[view], head);
    el("small", "by-longming", title);
    const close = el("button", "\u5173\u95ED", head);
    close.type = "button";
    close.onclick = () => dialog.close();
    let cleanup, busy = false, disposed = false, lastMessage;
    const teardown = () => {
      if (disposed) return;
      disposed = true;
      cleanup?.();
      holder.remove();
      onOpen?.(null);
      resolve(lastMessage);
    };
    onOpen?.(() => {
      dialog.close();
      teardown();
    });
    dialog.addEventListener("close", teardown, { once: true });
    dialog.addEventListener("cancel", (e) => {
      if (busy) e.preventDefault();
    });
    if (view === "sources") cleanup = mountManager2(dialog, manager, f);
    else {
      const body = el("section", "", dialog, "mf-sources");
      const note = el("p", "", body, "mf-description");
      const content = el("div", "", body);
      const status = el("p", "", body, "mf-status");
      status.hidden = true;
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      const setStatus = (text, state = "busy") => {
        if (disposed) return;
        status.hidden = false;
        status.textContent = text;
        status.dataset.state = state;
      };
      const run = async (fn) => {
        if (busy || disposed) return;
        busy = true;
        close.disabled = true;
        setStatus("\u5904\u7406\u4E2D\u2026");
        const controls = [...content.querySelectorAll("button,input,select,textarea")];
        controls.forEach((n) => n.disabled = true);
        try {
          const result = await fn();
          if (!disposed) {
            lastMessage = result;
            setStatus(result || "\u5DF2\u4FDD\u5B58", "success");
          }
        } catch (e) {
          setStatus(e.message || String(e), "error");
        } finally {
          busy = false;
          close.disabled = false;
          controls.forEach((n) => n.disabled = false);
        }
      };
      const button = (text, action, parent = content, primary = false) => {
        const b = el("button", text, parent, "mf-button" + (primary ? " mf-button-primary" : ""));
        b.type = "button";
        b.onclick = () => run(action);
        return b;
      };
      if (view === "qq") {
        note.textContent = "\u7C98\u8D34 QQ \u97F3\u4E50\u6B4C\u5355\u94FE\u63A5\u6216\u5B8C\u6574\u5206\u4EAB\u6587\u5B57\u3002\u652F\u6301\u5B98\u65B9\u77ED\u94FE\u63A5\u3001\u5B8C\u6574\u6B4C\u5355\u94FE\u63A5\uFF1B\u540C\u4E00\u6B4C\u5355\u518D\u6B21\u5BFC\u5165\u4F1A\u66F4\u65B0\u5185\u5BB9\u3002";
        const form = el("form", "", content);
        const label = el("label", "QQ \u97F3\u4E50\u5206\u4EAB\u94FE\u63A5", form);
        const input = el("textarea", "", label);
        input.required = true;
        input.placeholder = "https://y.qq.com/n/ryqq/playlist/\u2026 \u6216 https://c6.y.qq.com/\u2026";
        input.setAttribute("aria-label", "QQ \u97F3\u4E50\u5206\u4EAB\u94FE\u63A5");
        const submit = button("\u5BFC\u5165\u6B4C\u5355", async () => messageOf(await playlists.add(await importQqPlaylist(f, input.value, setStatus))), form, true);
        submit.type = "submit";
        submit.onclick = null;
        form.onsubmit = (e) => {
          e.preventDefault();
          if (form.reportValidity()) run(async () => messageOf(await playlists.add(await importQqPlaylist(f, input.value, setStatus))));
        };
      } else if (view === "settings") {
        note.textContent = "\u8BBE\u7F6E\u4FDD\u5B58\u5728\u672C\u673A\u3002\u6B4C\u5355\u64AD\u653E\u53EA\u5339\u914D\u540C\u5E73\u53F0\u7684\u76F8\u540C\u6B4C\u66F2 ID\uFF0C\u5207\u6362\u64AD\u653E\u6E90\u540E\u4F1A\u5728\u4E0B\u6B21\u64AD\u653E\u65F6\u751F\u6548\u3002";
        const addSelect = (label, current, options) => {
          const l = el("label", label, content), select = el("select", "", content);
          select.id = "mf-setting-" + crypto.randomUUID();
          l.htmlFor = select.id;
          for (const [value, text] of options) {
            const option = el("option", text, select);
            option.value = value;
          }
          if (current && !options.some(([id]) => id === current)) {
            const o = el("option", "\u539F\u9009\u97F3\u4E50\u6E90\u5DF2\u79FB\u9664", select);
            o.value = current;
          }
          select.value = current || "";
          return select;
        };
        const records = manager.records.map((r) => [r.id, `${r.platform}${manager.live.has(r.id) ? "" : "\uFF08\u5DF2\u505C\u7528\uFF09"}`]);
        const search = addSelect("\u641C\u7D22\u4F7F\u7528\u7684\u97F3\u4E50\u6E90", bridge.settings.searchSourceId, [["", "\u81EA\u52A8\u9009\u62E9\u7B2C\u4E00\u4E2A\u5DF2\u542F\u7528\u97F3\u4E50\u6E90"], ...records]);
        const platforms = /* @__PURE__ */ new Map([["qq", "QQ \u97F3\u4E50"], ["netease", "\u7F51\u6613\u4E91\u97F3\u4E50"], ["kuwo", "\u9177\u6211\u97F3\u4E50"], ["kugou", "\u9177\u72D7\u97F3\u4E50"]]);
        for (const p of playlists.items) for (const song of p.songs) {
          const source = song.data?.originSource;
          if (source && !platforms.has(source)) platforms.set(source, source);
        }
        const selections = /* @__PURE__ */ new Map();
        for (const [id, name] of platforms) selections.set(id, addSelect(`${name} \u6B4C\u5355\u7684\u64AD\u653E\u6E90`, bridge.settings.playbackSources[id], [["", "\u81EA\u52A8\u5339\u914D\u540C\u5E73\u53F0\u97F3\u4E50\u6E90"], ...records]));
        button("\u4FDD\u5B58\u8BBE\u7F6E", async () => {
          await bridge.saveSettings({ searchSourceId: search.value, playbackSources: Object.fromEntries([...selections].map(([id, select]) => [id, select.value])) });
          return "\u63D2\u4EF6\u8BBE\u7F6E\u5DF2\u4FDD\u5B58";
        }, content, true);
      } else {
        note.textContent = "\u5BFC\u5165\u540E\u5728\u201C\u7B2C\u4E09\u65B9\u97F3\u4E50\u6E90\u201D\u5E73\u53F0\u7684\u9996\u9875\u67E5\u770B\u3002\u79FB\u9664\u4EC5\u5220\u9664\u672C\u673A\u5BFC\u5165\u7684\u526F\u672C\u3002";
        button("\u5BFC\u5165 Folia \u6B4C\u5355\u6587\u4EF6", () => pickPlaylist(f, playlists), content, true);
        const list = el("div", "", content, "mf-playlist-list mf-library");
        const render = () => {
          list.replaceChildren();
          if (!playlists.items.length) el("p", "\u6682\u65E0\u5BFC\u5165\u6B4C\u5355", list, "mf-empty");
          for (const p of playlists.items) {
            const row = el("article", "", list, "mf-record"), info = el("div", "", row, "mf-record-info");
            el("strong", p.name, info);
            el("p", `${p.songs.length} \u9996`, info, "mf-record-meta");
            button("\u79FB\u9664", async () => {
              await playlists.remove(p.id);
              return `\u5DF2\u79FB\u9664\u201C${p.name}\u201D\u7684\u672C\u673A\u526F\u672C`;
            }, row);
          }
        };
        playlists.listeners.add(render);
        cleanup = () => playlists.listeners.delete(render);
        render();
      }
    }
    document.body.append(holder);
    try {
      dialog.showModal();
    } catch (e) {
      teardown();
      f.ui.toast(e.message, { type: "error" });
    }
  });
}

// G:/第三方音乐源-longming/源码/src/client.js
function mountManager(container, manager, f) {
  const root = document.createElement("section");
  root.className = "mf-sources";
  root.setAttribute("aria-label", "\u7B2C\u4E09\u65B9\u97F3\u4E50\u6E90\u7BA1\u7406");
  const el = (tag, text, parent = root, className = "") => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    parent.append(node);
    return node;
  };
  el("style", managerStyles);
  const icon = (parent, kind) => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    for (const [name, value] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round", class: "mf-icon", "aria-hidden": "true" })) svg.setAttribute(name, value);
    const paths = {
      shield: ["M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6l-8-3Z", "M12 8v5m0 3h.01"],
      upload: ["M12 15V3m-4 4 4-4 4 4", "M4 15v5h16v-5"],
      link: ["m10 13 4-4", "M8 16H6a4 4 0 0 1 0-8h4", "M14 8h4a4 4 0 0 1 0 8h-4"],
      music: ["M9 17V5l11-2v12", "M9 5v4l11-2", "M9 17c0 1.7-1.6 3-3.5 3S2 19 2 17.5 3.6 15 5.5 15 9 15.6 9 17Z", "M20 15c0 1.7-1.6 3-3.5 3S13 17 13 15.5s1.6-2.5 3.5-2.5 3.5.6 3.5 2Z"]
    };
    for (const d of paths[kind]) {
      const path = document.createElementNS(svg.namespaceURI, "path");
      path.setAttribute("d", d);
      svg.append(path);
    }
    parent.append(svg);
  };
  const header = el("header", "", root, "mf-header");
  const intro = el("div", "", header);
  const heading = el("div", "", intro, "mf-heading");
  el("h1", "\u7B2C\u4E09\u65B9\u97F3\u4E50\u6E90", heading);
  el("span", "by-longming", heading, "mf-byline");
  el("p", "\u5C06 MusicFree \u97F3\u4E50\u6E90\u63A5\u5165 Folia\uFF0C\u5728\u719F\u6089\u7684\u754C\u9762\u4E2D\u641C\u7D22\u3001\u64AD\u653E\u548C\u67E5\u770B\u6B4C\u8BCD\u3002", intro, "mf-description");
  const summary = el("div", "", header, "mf-summary");
  const stat = (label) => {
    const item = el("div", "", summary, "mf-stat");
    const value = el("strong", "0", item);
    el("span", label, item);
    return value;
  };
  const total = stat("\u5DF2\u5BFC\u5165"), enabled = stat("\u5DF2\u542F\u7528");
  const panel = el("section", "", root, "mf-panel");
  el("h2", "\u6DFB\u52A0\u97F3\u4E50\u6E90", panel);
  el("p", "\u5BFC\u5165\u672C\u5730\u63D2\u4EF6\uFF0C\u6216\u7C98\u8D34\u97F3\u4E50\u6E90\u4E0E\u8BA2\u9605\u94FE\u63A5\u3002", panel, "mf-caption");
  const notice = el("div", "", panel, "mf-notice");
  icon(notice, "shield");
  el("p", "\u97F3\u4E50\u6E90\u662F\u53EF\u6267\u884C\u4EE3\u7801\uFF0C\u53EF\u53D1\u8D77\u7F51\u7EDC\u8BF7\u6C42\u3002Worker \u63D0\u4F9B\u72EC\u7ACB\u7EBF\u7A0B\u548C\u8D85\u65F6\u7EC8\u6B62\uFF0C\u4F46\u4E0D\u662F\u5B89\u5168\u6C99\u7BB1\uFF1B\u8BF7\u4EC5\u5BFC\u5165\u4F60\u4FE1\u4EFB\u5E76\u6709\u6743\u4F7F\u7528\u7684\u6E90\uFF0C\u8BA2\u9605\u4E2D\u7684\u6BCF\u4E2A\u63D2\u4EF6\u4E5F\u4F1A\u6267\u884C\u3002", notice);
  const consent = el("label", "", panel, "mf-consent");
  const check = el("input", "", consent);
  check.type = "checkbox";
  el("span", "\u6211\u5DF2\u786E\u8BA4\u4FE1\u4EFB\u6240\u9009\u6587\u4EF6\u6216\u94FE\u63A5\u4E2D\u7684\u6240\u6709\u63D2\u4EF6\uFF0C\u5141\u8BB8\u6267\u884C\u5E76\u8BBF\u95EE\u7F51\u7EDC", consent);
  let busy = false, removed = false;
  const buttons = /* @__PURE__ */ new Set();
  const syncButtons = () => {
    for (const button2 of buttons) button2.disabled = busy || button2.dataset.trust === "true" && !check.checked;
    input.disabled = busy;
    check.disabled = busy;
    root.setAttribute("aria-busy", String(busy));
  };
  const button = (label, run, parent, { primary = false, danger = false, trust = false, glyph } = {}) => {
    const node = el("button", "", parent, `mf-button${primary ? " mf-button-primary" : ""}${danger ? " mf-button-danger" : ""}`);
    node.type = "button";
    node.dataset.trust = String(trust);
    if (glyph) icon(node, glyph);
    el("span", label, node);
    node.onclick = () => execute(run);
    buttons.add(node);
    return node;
  };
  const imports = el("div", "", panel, "mf-import-grid");
  const local = el("div", "", imports, "mf-import-option");
  const localCopy = el("div", "", local);
  el("h3", "\u672C\u5730\u6587\u4EF6", localCopy);
  el("p", "\u652F\u6301 .js \u63D2\u4EF6\u4E0E .json \u8BA2\u9605", localCopy, "mf-option-note");
  button("\u9009\u62E9\u6587\u4EF6", async () => {
    trusted();
    const file = await f.ui.pickFile({ accept: "any", persist: false });
    if (!file) return "\u5DF2\u53D6\u6D88";
    try {
      const response = await fetch(file.url);
      if (!response.ok) throw Error("\u65E0\u6CD5\u8BFB\u53D6\u6240\u9009\u6587\u4EF6");
      const results = await manager.importText(await response.text());
      return `\u6210\u529F\u5BFC\u5165 ${results.length} \u4E2A\u97F3\u4E50\u6E90`;
    } finally {
      if (file.id) await f.ui.releaseFile(file.id).catch(() => {
      });
    }
  }, local, { primary: true, trust: true, glyph: "upload" });
  const remote = el("form", "", imports, "mf-import-option");
  const remoteCopy = el("label", "", remote, "mf-field-label");
  el("span", "\u7F51\u7EDC\u94FE\u63A5", remoteCopy);
  el("p", "\u652F\u6301\u63D2\u4EF6\u76F4\u94FE\u4E0E MusicFree \u8BA2\u9605", remoteCopy, "mf-option-note");
  const urlRow = el("div", "", remote, "mf-url-row");
  const input = el("input", "", urlRow, "mf-url-input");
  input.id = `mf-source-url-${crypto.randomUUID()}`;
  remoteCopy.htmlFor = input.id;
  input.type = "url";
  input.required = true;
  input.placeholder = "https://\u2026/plugin.js \u6216 plugins.json";
  input.setAttribute("aria-label", "\u97F3\u4E50\u6E90\u6216\u8BA2\u9605 URL");
  input.autocomplete = "off";
  input.spellcheck = false;
  const importRemote = async () => {
    trusted();
    const results = await manager.importUrl(input.value.trim());
    return `\u6210\u529F\u5BFC\u5165 ${results.length} \u4E2A\u97F3\u4E50\u6E90`;
  };
  const remoteButton = button("\u5BFC\u5165\u94FE\u63A5", importRemote, urlRow, { primary: true, trust: true, glyph: "link" });
  remoteButton.type = "submit";
  remoteButton.onclick = null;
  remote.onsubmit = (event) => {
    event.preventDefault();
    if (remote.reportValidity()) execute(importRemote);
  };
  const status = el("pre", "", panel, "mf-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  status.setAttribute("aria-atomic", "true");
  status.hidden = true;
  check.onchange = syncButtons;
  async function execute(run) {
    if (busy || removed) return;
    busy = true;
    status.hidden = false;
    status.dataset.state = "busy";
    status.textContent = "\u5904\u7406\u4E2D\u2026";
    syncButtons();
    try {
      const message = await run();
      if (!removed) {
        status.dataset.state = "success";
        status.textContent = message ?? "\u64CD\u4F5C\u5B8C\u6210";
      }
    } catch (error) {
      if (!removed) {
        status.dataset.state = "error";
        status.textContent = "\u64CD\u4F5C\u5931\u8D25\uFF1A" + (error?.message || String(error));
      }
    } finally {
      busy = false;
      if (!removed) render();
    }
  }
  const trusted = () => {
    if (!check.checked) throw Error("\u8BF7\u5148\u52FE\u9009\u4FE1\u4EFB\u786E\u8BA4");
  };
  const library = el("section", "", root, "mf-library");
  const libraryHeading = el("div", "", library, "mf-library-heading");
  el("h2", "\u5DF2\u5BFC\u5165\u7684\u97F3\u4E50\u6E90", libraryHeading);
  const count = el("span", "0 \u4E2A", libraryHeading, "mf-count");
  const list = el("div", "", library, "mf-list");
  function render() {
    if (removed) return;
    for (const node of buttons) if (list.contains(node)) buttons.delete(node);
    list.replaceChildren();
    total.textContent = String(manager.records.length);
    enabled.textContent = String(manager.records.filter((record) => manager.live.has(record.id)).length);
    count.textContent = `${manager.records.length} \u4E2A`;
    if (!manager.records.length) {
      const empty = el("div", "", list, "mf-empty");
      icon(empty, "music");
      el("strong", "\u8FD8\u6CA1\u6709\u6DFB\u52A0\u97F3\u4E50\u6E90", empty);
      el("p", "\u4ECE\u4E0A\u65B9\u5BFC\u5165\u7B2C\u4E00\u4E2A\u97F3\u4E50\u6E90\uFF0C\u968F\u540E\u5373\u53EF\u5728 Folia \u5728\u7EBF\u97F3\u4E50\u641C\u7D22\u4E2D\u9009\u62E9\u5BF9\u5E94\u7684 MusicFree \u97F3\u6E90\u3002", empty);
    }
    for (const record of manager.records) {
      const active = manager.live.has(record.id);
      const card = el("article", "", list, "mf-record");
      const info = el("div", "", card, "mf-record-info");
      const title = el("div", "", info, "mf-record-heading");
      el("strong", record.platform || record.id, title);
      const badge = el("span", active ? "\u5DF2\u542F\u7528" : record.enabled ? "\u542F\u52A8\u5931\u8D25" : "\u5DF2\u505C\u7528", title, "mf-badge");
      badge.dataset.state = active ? "enabled" : record.enabled ? "error" : "disabled";
      el("p", `\u7248\u672C ${record.version || "\u672A\u58F0\u660E"} \xB7 ${record.origin || "\u672C\u5730\u6587\u4EF6"}`, info, "mf-record-meta");
      if (manager.errors.has(record.id)) el("p", "\u9519\u8BEF\uFF1A" + manager.errors.get(record.id), info, "mf-record-error");
      const actions = el("div", "", card, "mf-record-actions");
      button(active ? "\u505C\u7528" : "\u542F\u7528 / \u91CD\u8BD5", () => manager.enable(record.id, !manager.live.has(record.id)), actions);
      button("\u79FB\u9664", () => manager.remove(record.id), actions, { danger: true });
    }
    syncButtons();
  }
  el("p", "\u5DF2\u542F\u7528\u7684\u97F3\u4E50\u6E90\u4F1A\u5728\u91CD\u542F\u540E\u81EA\u52A8\u6062\u590D\u3002\u66F4\u65B0\u63D2\u4EF6\u8BF7\u5148\u79FB\u9664\u65E7\u6E90\u518D\u91CD\u65B0\u5BFC\u5165\uFF1B\u4E0D\u4F1A\u81EA\u52A8\u4E0B\u8F7D\u6216\u6267\u884C\u8FDC\u7A0B\u66F4\u65B0\u3002\u4EC5\u652F\u6301\u6709\u6743\u8BBF\u95EE\u7684\u97F3\u9891\uFF0C\u4E0D\u63D0\u4F9B\u4F1A\u5458\u89E3\u9501\u3002", root, "mf-footer");
  manager.listeners.add(render);
  render();
  container.append(root);
  return () => {
    removed = true;
    manager.listeners.delete(render);
    buttons.clear();
    root.remove();
  };
}
async function activate(f) {
  if (f.env?.context && f.env.context !== "main") return;
  const v = f.host?.folium;
  if (v?.major !== 2 || !f.sources?.register) throw Error("\u9700\u8981\u652F\u6301 Folium v2 \u7684 Folia 0.8.2 \u6216\u66F4\u9AD8\u7248\u672C");
  const manager = new SourceManager(f), playlists = new PlaylistStore(f), handles = [];
  let dismiss = null, open = null;
  const actions = (action) => {
    if (open) return open;
    if (action === "import-file") return open = pickPlaylist(f, playlists).finally(() => {
      open = null;
    });
    const view = { "import-qq": "qq", "manage-sources": "sources", settings: "settings", "manage-playlists": "playlists" }[action];
    if (!view) throw Error("\u672A\u77E5\u64CD\u4F5C");
    open = openBridgeDialog(view, { f, manager, playlists, bridge, mountManager, onOpen: (fn) => {
      dismiss = fn;
    } }).finally(() => {
      open = null;
    });
    return open;
  };
  const bridge = new NativeBridge(f, manager, playlists, actions);
  const handle = f.sources.register(bridge.definition());
  bridge.handle = handle;
  handles.push(handle);
  const changed = () => handle.changed();
  manager.listeners.add(changed);
  playlists.listeners.add(changed);
  try {
    for (const [id, label] of [["import-file", "\u5BFC\u5165 Folia \u6B4C\u5355\u6587\u4EF6"], ["import-qq", "\u5BFC\u5165 QQ \u97F3\u4E50\u6B4C\u5355"], ["manage-sources", "\u7BA1\u7406\u7B2C\u4E09\u65B9\u97F3\u4E50\u6E90"], ["settings", "\u7B2C\u4E09\u65B9\u97F3\u4E50\u6E90\u63D2\u4EF6\u8BBE\u7F6E"]]) {
      handles.push(f.registries.commands.register({ id, label: { "zh-CN": label, en: label }, run: () => actions(id).then((message) => ({ message: message || "\u5DF2\u5173\u95ED" })) }));
    }
    bridge.ready = Promise.all([manager.load(), playlists.load(), bridge.loadSettings()]);
    await bridge.ready;
    handle.changed();
    const interval = setInterval(() => manager.saveSongs().catch((e) => f.log.warn("\u4FDD\u5B58\u6B4C\u66F2\u7F13\u5B58\u5931\u8D25", String(e))), 6e4);
    return () => {
      clearInterval(interval);
      dismiss?.();
      playlists.listeners.clear();
      manager.dispose();
      for (const h of handles) h.unregister();
    };
  } catch (e) {
    dismiss?.();
    playlists.listeners.clear();
    manager.dispose();
    for (const h of handles) h.unregister();
    throw e;
  }
}
export {
  activate as default,
  mountManager
};
