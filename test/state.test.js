// Run: node --test test/
// Loads background.js and content.js into fake browser environments and checks
// that a tab's saved state reaches every frame, including ones that load late.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
const tick = () => new Promise((r) => setImmediate(r));

function loadBackground(initial = {}) {
  const store = { ...initial };
  const on = {};
  const ev = (name) => ({ addListener: (fn) => { on[name] = fn; } });
  const badge = {};
  const sent = [];
  const chrome = {
    storage: { local: {
      get: async (q) => {
        if (q === null || q === undefined) return { ...store };
        const out = {};
        for (const [k, d] of Object.entries(q)) out[k] = k in store ? store[k] : d;
        return out;
      },
      set: async (o) => { Object.assign(store, o); },
      remove: async (k) => { for (const key of [].concat(k)) delete store[key]; },
    } },
    tabs: {
      onRemoved: ev("removed"), onActivated: ev("activated"), onUpdated: ev("updated"),
      sendMessage: (tabId, msg) => { sent.push({ tabId, msg }); return Promise.reject(new Error("no receiver")); },
      query: async () => [], create: async () => {},
    },
    action: {
      setBadgeText: ({ text, tabId }) => { badge[tabId] = text; },
      setBadgeBackgroundColor() {}, setBadgeTextColor() {},
    },
    contextMenus: { removeAll: (cb) => cb && cb(), create() {}, onClicked: ev("menu") },
    commands: { onCommand: ev("command") },
    runtime: { onMessage: ev("message"), onInstalled: ev("installed"), onStartup: ev("startup"),
      OnInstalledReason: { INSTALL: "install" } },
  };
  vm.runInNewContext(read("background.js"), { chrome, URL, console });
  const frameAsks = (tabId) => new Promise((resolve) =>
    on.message({ action: "getTabState" }, { tab: { id: tabId } }, resolve));
  const navigate = (tabId, url) => on.updated(tabId, { status: "loading", url }, { url });
  return { store, on, badge, sent, frameAsks, navigate };
}

const SAVED = {
  allowedSites: ["net77.cc"],
  "site:net77.cc": { volume: 200, eq: "bass", normalize: true },
};

test("a frame that loads late on a saved site is told the saved volume", async () => {
  const bg = loadBackground(SAVED);
  await bg.navigate(7, "https://net77.cc/home");
  const state = await bg.frameAsks(7);
  assert.equal(state.volume, 200);
  assert.equal(state.eqPreset, "bass");
  assert.equal(state.normalize, true);
  assert.equal(bg.badge[7], "2x");
});

test("leaving for a site that is not turned on resets the tab and clears the badge", async () => {
  const bg = loadBackground(SAVED);
  await bg.navigate(7, "https://net77.cc/home");
  await bg.navigate(7, "https://example.com/");
  const state = await bg.frameAsks(7);
  assert.equal(state.volume, 100);
  assert.equal(state.eqPreset, "default");
  assert.equal(state.normalize, false);
  assert.equal(bg.badge[7], "");
});

test("reloading the same site keeps what the user last set", async () => {
  const bg = loadBackground(SAVED);
  await bg.navigate(7, "https://net77.cc/home");
  bg.store["tab:7"] = 300;
  await bg.navigate(7, "https://net77.cc/watch/1");
  assert.equal((await bg.frameAsks(7)).volume, 300);
});

test("browser start drops tab state left from the last session, keeps saved sites", async () => {
  const bg = loadBackground({ ...SAVED, "tab:7": 400, "host:7": "net77.cc", "mute:7": true, "eq:7": "voice", "norm:7": true });
  await bg.on.startup();
  assert.deepEqual(Object.keys(bg.store).sort(), ["allowedSites", "site:net77.cc"]);
});

test("the badge comes back after the browser clears it on a same-site page load", async () => {
  const bg = loadBackground(SAVED);
  await bg.navigate(7, "https://net77.cc/home");
  assert.equal(bg.badge[7], "2x");
  bg.badge[7] = ""; // what the browser does when the tab loads a page
  await bg.navigate(7, "https://net77.cc/watch/1");
  assert.equal(bg.badge[7], "2x");
  bg.badge[7] = "";
  await bg.on.updated(7, { status: "complete" }, { url: "https://net77.cc/watch/1" });
  assert.equal(bg.badge[7], "2x");
});

test("the debug log records nothing while off and page loads and badges while on", async () => {
  const off = loadBackground(SAVED);
  await off.navigate(7, "https://net77.cc/home");
  await tick();
  assert.equal(off.store.debugLog, undefined);

  const on = loadBackground({ ...SAVED, debug: true });
  await on.navigate(7, "https://net77.cc/home");
  await tick();
  const events = on.store.debugLog.map((e) => `${e.event}:${e.result || e.volume}`);
  assert.ok(events.includes("nav:saved-profile"), events.join(" "));
  assert.ok(events.includes("badge:200"), events.join(" "));
});

test("a frame's log entry is stored with its tab, frame and site", async () => {
  const bg = loadBackground({ debug: true });
  bg.on.message({ action: "log", event: "hooked", data: { tag: "VIDEO" } },
    { tab: { id: 7 }, frameId: 3, url: "https://player.example/embed/1" }, () => {});
  await tick();
  const e = bg.store.debugLog[0];
  assert.deepEqual([e.src, e.event, e.tab, e.host, e.tag], ["frame3", "hooked", 7, "player.example", "VIDEO"]);
});

// ---- content script ----
function loadContent({ media = [], debug = false, failHook = false, activation } = {}) {
  const gains = [];
  const made = { contexts: 0 };
  const windowHandlers = {};
  const asks = [];
  let onMessage, mutate;
  class Param { constructor(v = 0) { this.value = v; } cancelScheduledValues() {} setValueAtTime(v) { this.value = v; } linearRampToValueAtTime(v) { this.value = v; } }
  class AudioContext {
    constructor() { made.contexts++; this.state = "running"; this.currentTime = 0; this.destination = {}; }
    resume() {}
    createMediaElementSource(el) {
      if (failHook) { const e = new Error("already connected"); e.name = "InvalidStateError"; throw e; }
      el.hooked = true; return { connect() {} };
    }
    createGain() { const n = { gain: new Param(1), connect() {} }; gains.push(n); return n; }
    createBiquadFilter() { return { frequency: new Param(), Q: new Param(), gain: new Param(), connect() {} }; }
    createDynamicsCompressor() { return { threshold: new Param(), knee: new Param(), ratio: new Param(), attack: new Param(), release: new Param(), connect() {} }; }
    createAnalyser() { return { frequencyBinCount: 32, getByteFrequencyData() {}, connect() {} }; }
  }
  const document = {
    querySelectorAll: () => media, querySelector: () => media[0] || null,
    getElementsByTagName: (t) => (t === "video" ? media : []), body: {}, title: "t",
  };
  const chrome = { storage: { local: { get: (q, cb) => cb({ debug }) }, onChanged: { addListener() {} } }, runtime: {
    lastError: undefined,
    sendMessage: (msg, cb) => { asks.push({ msg, reply: cb }); },
    onMessage: { addListener: (fn) => { onMessage = fn; } },
  } };
  const sandbox = { document, chrome, AudioContext, navigator: activation ? { userActivation: activation } : {}, Uint8Array,
    addEventListener: (t, fn) => { windowHandlers[t] = fn; },
    removeEventListener: (t) => { delete windowHandlers[t]; },
    MutationObserver: class { constructor(cb) { mutate = cb; } observe() {} } };
  sandbox.window = sandbox;
  vm.runInNewContext(read("content.js"), sandbox);
  const push = (msg) => onMessage(msg, {}, () => {});
  const logs = () => asks.filter((a) => a.msg.action === "log").map((a) => a.msg);
  const gesture = (type) => windowHandlers[type] && windowHandlers[type]();
  return { media, gains, asks, logs, push, made, gesture, windowHandlers, mutate: () => mutate([]) };
}
const video = () => {
  const handlers = {};
  return {
    paused: true, muted: false,
    addEventListener(type, fn) { (handlers[type] ??= new Set()).add(fn); },
    removeEventListener(type, fn) { handlers[type] && handlers[type].delete(fn); },
    fire(type) { [...(handlers[type] || [])].forEach((fn) => fn()); },
  };
};
const state = (volume) => ({ volume, muted: false, eq: null, normalize: false });

test("late frame with a player asks for the tab state and boosts to it", () => {
  const f = loadContent({ media: [video()] });
  assert.equal(f.asks.length, 1);
  assert.equal(f.asks[0].msg.action, "getTabState");
  f.asks[0].reply(state(200));
  assert.equal(f.media[0].hooked, true);
  assert.equal(f.gains[0].gain.value, 2);
});

test("at 100% the frame leaves the player untouched", () => {
  const f = loadContent({ media: [video()] });
  f.asks[0].reply(state(100));
  assert.equal(f.media[0].hooked, undefined);
});

test("a frame with no player stays silent until a player appears", () => {
  const f = loadContent();
  assert.equal(f.asks.length, 0);
  f.media.push(video());
  f.mutate();
  assert.equal(f.asks.length, 1);
  f.asks[0].reply(state(400));
  assert.equal(f.gains[0].gain.value, 4);
});

test("a change that arrives while the frame is asking wins over the older answer", () => {
  const f = loadContent({ media: [video()] });
  f.push({ action: "setVolume", value: 300 });
  f.asks[0].reply(state(100));
  assert.equal(f.asks.length, 2, "asks again instead of applying the stale answer");
  f.asks[1].reply(state(300));
  assert.equal(f.gains[0].gain.value, 3);
});

test("with the debug log on, a frame reports that it hooked the player", () => {
  const f = loadContent({ media: [video()], debug: true });
  f.asks.find((a) => a.msg.action === "getTabState").reply(state(200));
  assert.deepEqual(f.logs().map((m) => m.event), ["ask", "state", "hooked"]);
});

test("a player that cannot be hooked is reported instead of failing silently", () => {
  const f = loadContent({ media: [video()], debug: true, failHook: true });
  f.asks.find((a) => a.msg.action === "getTabState").reply(state(200));
  const failed = f.logs().find((m) => m.event === "hook-failed");
  assert.equal(failed.data.error, "InvalidStateError: already connected");
});

test("with the debug log off, a frame sends no log messages", () => {
  const f = loadContent({ media: [video()] });
  f.asks[0].reply(state(200));
  assert.equal(f.logs().length, 0);
});

test("on an untouched page nothing is started until the user clicks", () => {
  const activation = { hasBeenActive: false };
  const f = loadContent({ media: [video()], activation });
  f.asks[0].reply(state(200));
  assert.equal(f.made.contexts, 0, "no audio processing before a click");
  assert.equal(f.media[0].hooked, undefined);

  activation.hasBeenActive = true;
  f.gesture("mousedown");
  assert.equal(f.media[0].hooked, true);
  assert.equal(f.gains[0].gain.value, 2);
  assert.deepEqual(Object.keys(f.windowHandlers), [], "stops listening for clicks once hooked");
});

test("a player that starts playing with sound is boosted without a click in its frame", () => {
  const f = loadContent({ media: [video()], activation: { hasBeenActive: false } });
  f.asks[0].reply(state(300));
  f.media[0].fire("play");
  assert.equal(f.made.contexts, 0, "still paused, still waiting");
  f.media[0].paused = false;
  f.media[0].fire("play");
  assert.equal(f.gains[0].gain.value, 3);
});

test("a muted autoplaying player is left alone until it is unmuted", () => {
  const f = loadContent({ media: [video()], activation: { hasBeenActive: false } });
  f.media[0].paused = false;
  f.media[0].muted = true;
  f.asks[0].reply(state(200));
  assert.equal(f.made.contexts, 0);
  f.media[0].muted = false;
  f.media[0].fire("volumechange");
  assert.equal(f.media[0].hooked, true);
});
