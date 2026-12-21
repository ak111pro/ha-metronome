// Player and card logic in Node with a fake page, connection and server (no HA, no DOM, no sound).
import assert from "node:assert/strict";
import test from "node:test";

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
// A clock the tests move by hand, in 25 ms steps (the player's own scheduling step).
let clock = 0, timerId = 0;
const timers = new Map();
Date.now = performance.now = () => clock;
globalThis.setTimeout = (run, ms = 0) => { timers.set(++timerId, {run, at: clock + ms}); return timerId; };
globalThis.setInterval = (run, every) => { timers.set(++timerId, {run, at: clock + every, every}); return timerId; };
globalThis.clearTimeout = globalThis.clearInterval = id => timers.delete(id);
async function advance(ms) {
  for (const end = clock + ms; clock < end;) {
    clock += 25;
    for (const [id, timer] of timers) if (timer.at <= clock) {
      if (timer.every) timer.at += timer.every; else timers.delete(id);
      timer.run();
    }
    await settle();
  }
}

// Same rules as coordinator.py for clients, owner and sequence.
class Server {
  constructor() { this.loaded = true; this.restart(); }
  restart() { this.instance = {}; this.clients = new Map(); this.owner = null; this.sequence = 0; this.model = {state: "idle", session_id: null}; }
  snapshot(token) {
    return {settings: {bpm: 120, signature: "4/4", volume: 0.5, muted: false, accent: true}, anchor_at: 0, anchor_beat: 0,
      ends_at: null, ...this.model, server_time: Date.now() / 1000, instance_id: this.instance,
      sequence: this.sequence, output_ready: this.owner != null, is_owner: token === this.owner};
  }
  notify() { this.sequence++; for (const [token, send] of this.clients) send(this.snapshot(token)); }
  own(token) { this.owner = token; this.notify(); }
  play(state) { this.model = {state, session_id: "s1", anchor_at: Date.now() / 1000}; this.notify(); }
}

// home-assistant-js-websocket: an answer is a microtask away, "disconnected" drops requests, and
// a reconnect resubscribes once and ignores an error. settles: a subscription in flight
// when the connection closes is rejected, one made offline waits (9.9.0); otherwise both hang (9.7.1).
class Connection extends EventTarget {
  constructor(server, settles = true) { super(); Object.assign(this, {server, settles, connected: true, id: 1, sent: [], subs: [], inFlight: new Set()}); }
  async subscribeMessage(callback, message, options) {
    if (options?.resubscribe !== false) this.subs.push([callback, message]);
    return this.request(callback);
  }
  async request(callback) {
    if (!this.connected) await new Promise(resolve => this.settles && this.addEventListener("socket", resolve, {once: true}));
    const id = ++this.id, {server} = this;
    this.sent.push("subscribe");
    await new Promise((resolve, reject) => {
      const entry = {reject};
      this.inFlight.add(entry);
      queueMicrotask(() => {
        if (this.hold || !this.inFlight.delete(entry)) return;
        if (!server.loaded) return reject({message: "Metronome is unavailable"});
        server.clients.set(id, callback);
        resolve();
        callback({...server.snapshot(id), subscription: id});
      });
    });
  }
  async sendMessagePromise({type, action, subscription}) {
    if (type !== "metronome/control") return;
    this.sent.push(action);
    const {server} = this;
    if (!server.clients.has(subscription)) throw {message: "This connection has no matching metronome subscription"};
    if (action === "claim") server.own(subscription);
    if (action === "release" && server.owner === subscription) server.own(null);
    return server.snapshot(subscription);
  }
  close() {
    this.connected = false;
    this.server.clients.clear();
    this.server.owner = null;
    for (const {reject} of this.inFlight) if (this.settles) reject({error: {message: "Connection lost"}});
    this.inFlight.clear();
    this.dispatchEvent(new Event("disconnected"));
  }
  open() {
    this.connected = true;
    for (const [callback] of this.subs) this.request(callback).catch(() => {});
    this.dispatchEvent(new Event("socket"));
    this.dispatchEvent(new Event("ready"));
  }
}

class AudioContext extends EventTarget {
  static stuck = false;
  state = "suspended"; currentTime = 0; destination = {}; stuck = AudioContext.stuck;
  createGain() { return {connect() {}, disconnect() {}, gain: {setTargetAtTime() {}, setValueAtTime() {}, exponentialRampToValueAtTime() {}}}; }
  createOscillator() { return {connect() {}, disconnect() {}, start() {}, stop() {}, frequency: {}}; }
  set(state) { this.state = state; this.dispatchEvent(new Event("statechange")); }
  resume() { if (this.stuck) return new Promise(() => {}); this.set("running"); return Promise.resolve(); }
  async suspend() { this.set("suspended"); }
  async close() { this.set("closed"); }
}

let load = 0;
async function page({loaded = true, settles, entities = ["media_player.a"]} = {}) {
  clock = 1e6;
  timers.clear();
  AudioContext.stuck = false;
  delete globalThis[Symbol.for("metronome.audio.v1")];
  const server = new Server(), connection = new Connection(server, settles);
  server.loaded = loaded;
  const hass = {connection, states: {}};
  const available = () => { for (const id of entities) hass.states[id] = {attributes: {output: "Current device"}}; };
  if (loaded) available();
  globalThis.window = Object.assign(new EventTarget(), {AudioContext});
  globalThis.document = Object.assign(new EventTarget(), {hidden: false, querySelector: () => ({hass})});
  Object.defineProperty(globalThis, "navigator", {configurable: true, value: {userAgent: "", audioSession: {type: "auto"}}});
  const {getPlayer} = await import(`../custom_components/metronome/frontend/player.js?check=${++load}`);
  const players = entities.map(id => getPlayer(hass, id));
  await settle();
  const show = async visible => { document.hidden = !visible; document.dispatchEvent(new Event("visibilitychange")); await settle(); };
  return {server, connection, hass, available, players, player: players[0], show};
}

test("first load before the integration is ready: retried, no error left", async () => {
  const {server, connection, player, available} = await page({loaded: false});
  assert.equal(player.error, "Metronome is unavailable");
  await advance(9000);
  assert.equal(connection.sent.length, 1, "no retry for an entity that is not available");
  available();
  await advance(9000);
  assert.equal(connection.sent.length, 4, "one attempt per 3 s");
  server.loaded = true;
  await advance(3000);
  assert.equal(player.error, "");
  assert.equal(server.clients.size, 1);
  await player.start();
  assert.ok(player.state.is_owner && player.readyForAudio);
  const attempts = connection.sent.filter(x => x === "subscribe").length;
  await advance(9000);
  assert.equal(connection.sent.filter(x => x === "subscribe").length, attempts, "no retry after success");
});

for (const settles of [true, false]) test(`HA restart with an open page (in-flight requests ${settles ? "reject" : "hang"})`, async () => {
  const {server, connection, player} = await page({settles});
  await player.claim();
  connection.close();
  await advance(3000);
  server.restart();
  server.loaded = false;
  connection.open();
  await settle();
  assert.equal(player.errorKind, "notice", "no red error on a card that worked");
  // The connection drops once more while the subscription is unanswered.
  connection.hold = true;
  await advance(3000);
  connection.close();
  await advance(3000);
  connection.hold = false;
  connection.open();
  await settle();
  server.loaded = true;
  await advance(3000);
  assert.equal(server.clients.size, 1, "exactly one subscription");
  assert.equal(player.error, "");
  assert.ok(player.state.is_owner && player.readyForAudio, "selected again after the restart");
  await player.start();
});

test("plain reconnect: one subscription, selected again", async () => {
  const {server, connection, player} = await page();
  await player.claim();
  connection.close();
  await advance(4000);
  connection.open();
  await settle();
  assert.equal(server.clients.size, 1);
  assert.ok(player.state.is_owner && player.readyForAudio);
  assert.equal(player.error, "");
});

test("native Play after hide/show uses the playback session", async () => {
  const {server, player, show} = await page();
  await player.claim();
  await show(false);
  await advance(3000);
  await show(true);
  assert.ok(player.readyForAudio);
  assert.equal(navigator.audioSession.type, "auto", "showing the page alone does not pause other apps");
  server.play("playing");
  assert.equal(navigator.audioSession.type, "playback");
});

test("another device takes the output: this page goes quiet and does not take it back", async () => {
  const {server, connection, player} = await page();
  server.clients.set("other", () => {});
  await player.claim();
  server.own("other");
  await settle();
  assert.equal(player.readyForAudio, false);
  connection.sent = [];
  await advance(12000);
  assert.deepEqual(connection.sent, []);
  assert.equal(navigator.audioSession.type, "auto");
  assert.equal(player.audio.state, "suspended");
  server.own(null);
  await advance(6000);
  assert.deepEqual(connection.sent, []);
  assert.equal(server.owner, null);
  await player.start();  // a new tap selects it as before
  assert.ok(player.state.is_owner && player.readyForAudio);
});

test("expired lease on a visible page: selected again", async () => {
  const {server, player} = await page();
  await player.claim();
  await advance(3000);
  server.own(null);
  await settle();
  assert.ok(player.state.is_owner && player.readyForAudio);
});

test("losing one output keeps the playback session of another metronome on the page", async () => {
  const {server, players: [a, b]} = await page({entities: ["media_player.a", "media_player.b"]});
  await a.claim();
  b.armed = b.readyForAudio = true;  // b plays from its own coordinator, not modelled here
  server.own(null);
  server.own("other");
  await advance(12000);
  assert.equal(navigator.audioSession.type, "playback");
  assert.equal(a.audio.state, "running");
});

test("a stuck context replaced at Start is replaced for every metronome", async () => {
  const {players: [a, b]} = await page({entities: ["media_player.a", "media_player.b"]});
  AudioContext.stuck = true;
  b.attachAudio();
  AudioContext.stuck = false;
  const claim = a.claim();
  await advance(1500);
  await claim;
  assert.equal(a.audio.state, "running");
  assert.equal(b.audio, a.audio);
});

test("an empty BPM field is not a tempo", async () => {
  await page();
  globalThis.HTMLElement = class {};
  globalThis.customElements = {get() {}, define() {}};
  const {MetronomeCard} = await import(`../custom_components/metronome/frontend/metronome-card.js?check=${load}`);
  const change = value => {
    const patches = [];
    const target = {value, dataset: {}, matches: selector => selector.split(",").includes(".bpm")};
    MetronomeCard.prototype.handleChange.call({patch: patch => patches.push(patch)}, {target});
    return patches;
  };
  assert.deepEqual(change(""), []);
  assert.deepEqual(change("0"), [{bpm: 1}]);
  assert.deepEqual(change("600"), [{bpm: 200}]);
  assert.deepEqual(change("96"), [{bpm: 96}]);
});
