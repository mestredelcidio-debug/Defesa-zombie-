// src/main.ts
import * as THREE7 from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

// ../opt/pillowfort/web-kit/platform.ts
var HOST_STORAGE_TIMEOUT_MS = 2e3;
var timedOutStorages = /* @__PURE__ */ new WeakSet();
function getPillowfort() {
  return globalThis.pillowfort;
}
function callHostStorage(storage, fn) {
  if (timedOutStorages.has(storage)) {
    return Promise.reject(new Error("Host storage timed out"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      timedOutStorages.add(storage);
      console.warn(
        "[web-kit] host storage timed out; falling back to localStorage for this session."
      );
      reject(new Error("Host storage timed out"));
    }, HOST_STORAGE_TIMEOUT_MS);
    Promise.resolve().then(fn).then(
      (value) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve(value);
        }
      },
      (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    );
  });
}
function readLocalStorage(key, defaultValue) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw === null || raw === void 0) return defaultValue;
    return JSON.parse(raw);
  } catch {
    return defaultValue;
  }
}
function writeLocalStorage(key, value) {
  try {
    if (value === void 0) {
      globalThis.localStorage?.removeItem(key);
      return;
    }
    const serialized = JSON.stringify(value);
    if (serialized !== void 0) {
      globalThis.localStorage?.setItem(key, serialized);
    }
  } catch {
  }
}
async function loadState(key, defaultValue) {
  const storage = getPillowfort()?.storage;
  if (storage?.get) {
    try {
      const value = await callHostStorage(
        storage,
        () => storage.get(key, defaultValue)
      );
      return value === null || value === void 0 ? defaultValue : value;
    } catch {
    }
  }
  return readLocalStorage(key, defaultValue);
}
async function saveState(key, value) {
  const storage = getPillowfort()?.storage;
  if (storage?.set) {
    try {
      return await callHostStorage(storage, () => storage.set(key, value));
    } catch {
    }
  }
  writeLocalStorage(key, value);
  return value;
}
function mirrorAutoSaveToLocalStorage(data, options) {
  if (data === void 0 || data === null) return;
  if (options.key) {
    writeLocalStorage(options.key, data);
  } else if (typeof data === "object" && !Array.isArray(data)) {
    for (const [k, v] of Object.entries(data)) {
      if (v !== void 0) writeLocalStorage(k, v);
    }
  }
}
async function persistAutoSaveResult(data, options) {
  if (data === void 0 || data === null) return;
  if (options.key) {
    await saveState(options.key, data);
  } else if (typeof data === "object" && !Array.isArray(data)) {
    await Promise.all(
      Object.entries(data).filter(([, v]) => v !== void 0).map(([k, v]) => saveState(k, v))
    );
  }
}
function registerAutoSave(callback, options = {}) {
  const storage = getPillowfort()?.storage;
  if (storage?.onAutoSave && !timedOutStorages.has(storage)) {
    return storage.onAutoSave(async (reason) => {
      const data = await callback(reason);
      if (timedOutStorages.has(storage)) {
        await persistAutoSaveResult(data, options);
        return void 0;
      }
      mirrorAutoSaveToLocalStorage(data, options);
      return data;
    }, options);
  }
  let disposed = false;
  const run = async (reason) => {
    if (disposed) return;
    try {
      const data = await callback(reason);
      await persistAutoSaveResult(data, options);
    } catch (error) {
      console.error("[web-kit] auto-save:", error);
    }
  };
  const abort = new AbortController();
  const listenerOpts = { signal: abort.signal };
  const doc = globalThis.document;
  const win = globalThis.window;
  doc?.addEventListener(
    "visibilitychange",
    () => {
      if (doc?.visibilityState === "hidden") void run("visibilitychange");
    },
    listenerOpts
  );
  win?.addEventListener("pagehide", () => void run("pagehide"), listenerOpts);
  const rawInterval = options.intervalMs ?? 1e4;
  let timer = null;
  if (Number.isFinite(rawInterval) && rawInterval > 0) {
    const clampedMs = Math.max(1e3, rawInterval);
    timer = setInterval(() => void run("interval"), clampedMs);
  }
  return () => {
    disposed = true;
    abort.abort();
    if (timer !== null) clearInterval(timer);
  };
}

// ../opt/pillowfort/web-kit/audio.ts
function clamp01(v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}
async function readSavedMute(key) {
  const val = await loadState(key, null);
  return typeof val === "boolean" ? val : null;
}
function writeSavedMute(key, muted) {
  void saveState(key, muted);
}
function createAudio(options = {}) {
  let bgmVolume = clamp01(options.bgmVolume ?? 0.5);
  let sfxVolume = clamp01(options.sfxVolume ?? 0.8);
  let muted = Boolean(options.muted ?? false);
  const muteStorageKey = options.muteStorageKey;
  const defaultSfxMinGapMs = Math.max(0, options.defaultSfxMinGapMs ?? 40);
  const now = options.now ?? (() => performance.now());
  let ctx = null;
  let masterGain = null;
  let bgmGain = null;
  let sfxGain = null;
  let disposed = false;
  let muteExplicitlySet = false;
  const rawBytes = /* @__PURE__ */ new Map();
  const decoded = /* @__PURE__ */ new Map();
  const pendingLoads = /* @__PURE__ */ new Map();
  const registeredKeys = /* @__PURE__ */ new Set();
  const pendingDecodes = /* @__PURE__ */ new Map();
  const lastSfxAt = /* @__PURE__ */ new Map();
  let currentBgm = null;
  let pendingBgm = null;
  let loadingBgmKey = null;
  let bgmGeneration = 0;
  if (muteStorageKey) {
    void readSavedMute(muteStorageKey).then((saved) => {
      if (!disposed && !muteExplicitlySet && saved !== null) {
        muted = saved;
        syncGains();
      }
    });
  }
  function syncGains() {
    if (masterGain) masterGain.gain.value = muted ? 0 : 1;
    if (bgmGain) bgmGain.gain.value = bgmVolume;
    if (sfxGain) sfxGain.gain.value = sfxVolume;
  }
  function ensureContext() {
    if (disposed) return null;
    if (ctx) return ctx;
    const ctor = options.createContext ?? (() => {
      const AudioCtx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
      if (!AudioCtx) throw new Error("AudioContext unavailable");
      return new AudioCtx();
    });
    try {
      ctx = ctor();
      masterGain = ctx.createGain();
      bgmGain = ctx.createGain();
      sfxGain = ctx.createGain();
      bgmGain.connect(masterGain);
      sfxGain.connect(masterGain);
      masterGain.connect(ctx.destination);
      syncGains();
      return ctx;
    } catch {
      ctx = null;
      return null;
    }
  }
  async function fetchBytes(url) {
    try {
      const res = await fetch(String(url));
      if (!res.ok) return null;
      return await res.arrayBuffer();
    } catch {
      return null;
    }
  }
  async function resolveBuffer(keyOrUrl) {
    if (disposed) return null;
    const cached = decoded.get(keyOrUrl);
    if (cached) return cached;
    const inflight = pendingDecodes.get(keyOrUrl);
    if (inflight) return inflight;
    const task = (async () => {
      try {
        const pendingLoad = pendingLoads.get(keyOrUrl);
        if (pendingLoad) {
          await pendingLoad;
          if (disposed) return null;
          const afterLoad = decoded.get(keyOrUrl);
          if (afterLoad) return afterLoad;
        }
        const audioCtx = ensureContext();
        if (!audioCtx) return null;
        let bytes = rawBytes.get(keyOrUrl);
        if (!bytes) {
          if (registeredKeys.has(keyOrUrl)) return null;
          const fetched = await fetchBytes(keyOrUrl);
          if (!fetched || disposed) return null;
          bytes = fetched;
        }
        const buf = await audioCtx.decodeAudioData(bytes.slice(0));
        if (disposed) return null;
        rawBytes.delete(keyOrUrl);
        decoded.set(keyOrUrl, buf);
        return buf;
      } catch {
        rawBytes.delete(keyOrUrl);
        return null;
      } finally {
        pendingDecodes.delete(keyOrUrl);
      }
    })();
    pendingDecodes.set(keyOrUrl, task);
    return task;
  }
  function stopBgm(fadeMs = 0) {
    bgmGeneration++;
    pendingBgm = null;
    loadingBgmKey = null;
    if (!currentBgm) return;
    const active = currentBgm;
    currentBgm = null;
    try {
      if (fadeMs > 0 && ctx && active.gain.gain.linearRampToValueAtTime) {
        const t = ctx.currentTime;
        active.gain.gain.cancelScheduledValues?.(t);
        active.gain.gain.setValueAtTime?.(active.gain.gain.value, t);
        active.gain.gain.linearRampToValueAtTime(0, t + fadeMs / 1e3);
        active.source.stop(t + fadeMs / 1e3);
      } else {
        active.source.stop();
      }
    } catch {
    }
  }
  function startBgmNow(key, opts, gen) {
    loadingBgmKey = key;
    void resolveBuffer(key).then((buffer) => {
      if (gen === bgmGeneration && loadingBgmKey === key) {
        loadingBgmKey = null;
      }
      if (disposed || gen !== bgmGeneration || !buffer || !ctx || !bgmGain) {
        return;
      }
      if (ctx.state === "suspended") {
        pendingBgm = { key, opts };
        return;
      }
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      const targetVol = clamp01(opts.volume ?? 1);
      source.buffer = buffer;
      source.loop = opts.loop ?? true;
      source.connect(gain);
      gain.connect(bgmGain);
      const fadeMs = Math.max(0, opts.fadeMs ?? 0);
      if (fadeMs > 0 && gain.gain.linearRampToValueAtTime) {
        const t = ctx.currentTime;
        gain.gain.setValueAtTime?.(0, t);
        gain.gain.linearRampToValueAtTime(targetVol, t + fadeMs / 1e3);
      } else {
        gain.gain.value = targetVol;
      }
      source.onended = () => {
        if (currentBgm?.source === source) {
          currentBgm = null;
        }
      };
      source.start();
      currentBgm = { key, source, gain };
    });
  }
  function playBgm(keyOrUrl, opts = {}) {
    if (disposed) return;
    if (currentBgm?.key === keyOrUrl || loadingBgmKey === keyOrUrl) return;
    stopBgm(opts.fadeMs ?? 0);
    const gen = ++bgmGeneration;
    const audioCtx = ensureContext();
    if (!audioCtx || audioCtx.state === "suspended") {
      pendingBgm = { key: keyOrUrl, opts };
      return;
    }
    startBgmNow(keyOrUrl, opts, gen);
  }
  async function unlock() {
    if (disposed) return;
    const audioCtx = ensureContext();
    if (!audioCtx) return;
    if (audioCtx.state === "suspended") {
      try {
        await audioCtx.resume();
      } catch {
        return;
      }
    }
    if (audioCtx.state === "running") {
      abort.abort();
      if (pendingBgm && !disposed) {
        const { key, opts } = pendingBgm;
        pendingBgm = null;
        startBgmNow(key, opts, bgmGeneration);
      }
    }
  }
  const abort = new AbortController();
  const win = globalThis.window;
  if (win?.addEventListener) {
    const onGesture = () => {
      void unlock();
    };
    win.addEventListener("pointerdown", onGesture, { signal: abort.signal });
    win.addEventListener("keydown", onGesture, { signal: abort.signal });
  }
  return {
    get context() {
      return ctx;
    },
    get bgmGain() {
      return bgmGain;
    },
    get sfxGain() {
      return sfxGain;
    },
    unlock,
    async load(tracks) {
      if (disposed) return { loaded: [], failed: Object.keys(tracks) };
      const loaded = [];
      const failed = [];
      await Promise.all(
        Object.entries(tracks).map(([key, url]) => {
          registeredKeys.add(key);
          const task = (async () => {
            const bytes = await fetchBytes(url);
            if (!bytes || disposed) {
              failed.push(key);
              return;
            }
            if (ctx) {
              try {
                const buf = await ctx.decodeAudioData(bytes.slice(0));
                if (disposed) {
                  failed.push(key);
                  return;
                }
                decoded.set(key, buf);
                loaded.push(key);
                return;
              } catch {
                failed.push(key);
                return;
              }
            }
            rawBytes.set(key, bytes);
            loaded.push(key);
          })();
          const tracked = task.finally(() => {
            if (pendingLoads.get(key) === tracked) {
              pendingLoads.delete(key);
            }
          });
          pendingLoads.set(key, tracked);
          return tracked;
        })
      );
      return { loaded, failed };
    },
    playBgm,
    stopBgm,
    playSfx(keyOrUrl, opts = {}) {
      if (disposed || muted) return;
      const audioCtx = ensureContext();
      if (!audioCtx || audioCtx.state === "suspended" || !sfxGain) return;
      const minGap = opts.minGapMs ?? defaultSfxMinGapMs;
      const t = now();
      const prev = lastSfxAt.get(keyOrUrl);
      if (minGap > 0 && prev !== void 0 && t - prev < minGap) return;
      lastSfxAt.set(keyOrUrl, t);
      void resolveBuffer(keyOrUrl).then((buffer) => {
        if (disposed || muted || !buffer || !ctx || !sfxGain) return;
        const source = ctx.createBufferSource();
        const gain = ctx.createGain();
        source.buffer = buffer;
        const baseRate = opts.rate ?? 1;
        const jitter = opts.jitter ?? 0;
        if (source.playbackRate) {
          source.playbackRate.value = jitter > 0 ? Math.max(0.25, baseRate + (Math.random() * 2 - 1) * jitter) : baseRate;
        }
        gain.gain.value = clamp01(opts.volume ?? 1);
        source.connect(gain);
        gain.connect(sfxGain);
        source.start();
      });
    },
    setMuted(next) {
      muteExplicitlySet = true;
      muted = Boolean(next);
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
    },
    toggleMute() {
      muteExplicitlySet = true;
      muted = !muted;
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
      return muted;
    },
    isMuted: () => muted,
    setBgmVolume(volume) {
      bgmVolume = clamp01(volume);
      syncGains();
    },
    setSfxVolume(volume) {
      sfxVolume = clamp01(volume);
      syncGains();
    },
    dispose() {
      disposed = true;
      stopBgm();
      abort.abort();
      const toClose = ctx;
      ctx = null;
      masterGain = null;
      bgmGain = null;
      sfxGain = null;
      void toClose?.close?.().catch(() => {
      });
    }
  };
}

// src/audio.ts
var SFX_TRACKS = {
  bgm: "assets/audio/bgm.mp3",
  shoot_rifle: "assets/audio/shoot_rifle.wav",
  shoot_shotgun: "assets/audio/shoot_shotgun.wav",
  shoot_flame: "assets/audio/shoot_flame.wav",
  shoot_rocket: "assets/audio/shoot_rocket.wav",
  explosion: "assets/audio/explosion.wav",
  hit: "assets/audio/hit.wav",
  coin: "assets/audio/coin.wav",
  gem: "assets/audio/gem.wav",
  build: "assets/audio/build.wav",
  gate_hit: "assets/audio/gate_hit.wav",
  gate_break: "assets/audio/gate_break.wav",
  level_up: "assets/audio/level_up.wav",
  hurt: "assets/audio/hurt.wav",
  ui_click: "assets/audio/ui_click.wav"
};
var GameAudio = class {
  mgr;
  loaded = false;
  bgmStarted = false;
  constructor() {
    this.mgr = createAudio({
      bgmVolume: 0.34,
      sfxVolume: 0.65,
      muteStorageKey: "bastiao_azul_muted",
      defaultSfxMinGapMs: 40
    });
  }
  async preload() {
    if (this.loaded) return;
    await this.mgr.load(SFX_TRACKS);
    this.loaded = true;
  }
  unlockAndStartBgm() {
    this.mgr.unlock();
    if (!this.bgmStarted && this.loaded) {
      this.bgmStarted = true;
      this.mgr.playBgm("bgm", { loop: true, volume: 0.32, fadeMs: 450 });
    }
  }
  ensureBgm() {
    if (!this.bgmStarted && this.loaded) {
      this.bgmStarted = true;
      this.mgr.playBgm("bgm", { loop: true, volume: 0.32, fadeMs: 450 });
    }
  }
  play(key, opts) {
    if (!this.loaded) return;
    this.mgr.playSfx(key, opts);
  }
  toggleMute() {
    const muted = this.mgr.toggleMute();
    if (!muted) this.ensureBgm();
    return muted;
  }
  isMuted() {
    return this.mgr.isMuted();
  }
};

// src/entities.ts
import * as THREE2 from "three";

// src/types.ts
var WEAPONS = [
  {
    id: "rifle",
    name: "Rifle T\xE1tico",
    desc: "Equilibrado, preciso e confi\xE1vel contra ondas iniciais.",
    damage: 16,
    fireRate: 5.4,
    range: 14,
    pellets: 1,
    spread: 0.04,
    projectileSpeed: 38,
    splashRadius: 0,
    currency: "coins",
    cost: 0,
    modelName: "weapon_rifle",
    sfx: "shoot_rifle",
    color: "#8e6bc7"
  },
  {
    id: "shotgun",
    name: "Escopeta",
    desc: "Dispara 5 proj\xE9teis em leque com alto impacto e empurr\xE3o.",
    damage: 13,
    fireRate: 1.9,
    range: 11,
    pellets: 5,
    spread: 0.28,
    projectileSpeed: 32,
    splashRadius: 0,
    currency: "coins",
    cost: 65,
    modelName: "weapon_shotgun",
    sfx: "shoot_shotgun",
    color: "#ad5c29"
  },
  {
    id: "smg",
    name: "Metralhadora",
    desc: "Cad\xEAncia extrema para varrer grandes grupos rapidamente.",
    damage: 11,
    fireRate: 10.8,
    range: 13.5,
    pellets: 1,
    spread: 0.11,
    projectileSpeed: 40,
    splashRadius: 0,
    currency: "coins",
    cost: 160,
    modelName: "weapon_smg",
    sfx: "shoot_rifle",
    color: "#f5701f"
  },
  {
    id: "flamethrower",
    name: "Lan\xE7a-Chamas",
    desc: "Jato cont\xEDnuo de fogo que queima v\xE1rios inimigos \xE0 frente.",
    damage: 10,
    fireRate: 12,
    range: 9.2,
    pellets: 2,
    spread: 0.22,
    projectileSpeed: 16,
    splashRadius: 1.5,
    currency: "gems",
    cost: 12,
    modelName: "weapon_flamethrower",
    sfx: "shoot_flame",
    color: "#ff6619"
  },
  {
    id: "rocket",
    name: "Lan\xE7a-Foguetes",
    desc: "Explos\xF5es poderosas que dizimam hordas inteiras no port\xE3o.",
    damage: 64,
    fireRate: 1.3,
    range: 16,
    pellets: 1,
    spread: 0.02,
    projectileSpeed: 24,
    splashRadius: 3.6,
    currency: "gems",
    cost: 24,
    modelName: "weapon_rocket",
    sfx: "shoot_rocket",
    color: "#f2c829"
  }
];

// src/textures.ts
import * as THREE from "three";
function createConcreteTexture() {
  const size = 512;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#d8d2c0";
  ctx.fillRect(0, 0, size, size);
  const tiles = 4;
  const step = size / tiles;
  for (let ty = 0; ty < tiles; ty++) {
    for (let tx = 0; tx < tiles; tx++) {
      const shade = ((tx * 7 + ty * 13) % 3 - 1) * 5;
      ctx.fillStyle = `rgb(${216 + shade}, ${210 + shade}, ${192 + shade})`;
      ctx.fillRect(tx * step + 2, ty * step + 2, step - 4, step - 4);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
      ctx.lineWidth = 2;
      ctx.strokeRect(tx * step + 4, ty * step + 4, step - 8, step - 8);
    }
  }
  for (let i = 0; i < 2600; i++) {
    const x = (Math.sin(i * 12.9898) * 43758.5453 % 1 + 1) % 1 * size;
    const y = (Math.sin(i * 78.233) * 43758.5453 % 1 + 1) % 1 * size;
    ctx.fillStyle = i % 2 === 0 ? "rgba(255,255,255,0.16)" : "rgba(98,92,78,0.13)";
    ctx.fillRect(x, y, 3, 3);
  }
  ctx.strokeStyle = "rgba(98, 92, 76, 0.36)";
  ctx.lineWidth = 3;
  for (let i = 0; i <= tiles; i++) {
    const p = i * step;
    ctx.beginPath();
    ctx.moveTo(p, 0);
    ctx.lineTo(p, size);
    ctx.moveTo(0, p);
    ctx.lineTo(size, p);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3.2, 3);
  return tex;
}
function createArsenalFloorTexture() {
  const size = 512;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#364659";
  ctx.fillRect(0, 0, size, size);
  const tiles = 4;
  const step = size / tiles;
  for (let ty = 0; ty < tiles; ty++) {
    for (let tx = 0; tx < tiles; tx++) {
      const alt = (tx + ty) % 2 === 0;
      ctx.fillStyle = alt ? "#3d4f64" : "#334254";
      ctx.fillRect(tx * step + 3, ty * step + 3, step - 6, step - 6);
      ctx.fillStyle = "rgba(130, 185, 235, 0.16)";
      for (let dy = 18; dy < step - 12; dy += 26) {
        for (let dx = 18; dx < step - 12; dx += 26) {
          ctx.fillRect(tx * step + dx, ty * step + dy, 6, 3);
        }
      }
      ctx.fillStyle = "rgba(180, 215, 250, 0.25)";
      ctx.fillRect(tx * step + 8, ty * step + 8, 5, 5);
      ctx.fillRect((tx + 1) * step - 13, ty * step + 8, 5, 5);
      ctx.fillRect(tx * step + 8, (ty + 1) * step - 13, 5, 5);
      ctx.fillRect((tx + 1) * step - 13, (ty + 1) * step - 13, 5, 5);
    }
  }
  ctx.strokeStyle = "rgba(18, 28, 40, 0.65)";
  ctx.lineWidth = 4;
  for (let i = 0; i <= tiles; i++) {
    const p = i * step;
    ctx.beginPath();
    ctx.moveTo(p, 0);
    ctx.lineTo(p, size);
    ctx.moveTo(0, p);
    ctx.lineTo(size, p);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2.8, 3);
  return tex;
}
function createAsphaltTexture() {
  const size = 512;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#4c525c";
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 3200; i++) {
    const x = (Math.sin(i * 17.31) * 43758.5453 % 1 + 1) % 1 * size;
    const y = (Math.sin(i * 67.19) * 43758.5453 % 1 + 1) % 1 * size;
    ctx.fillStyle = i % 2 === 0 ? "rgba(255,255,255,0.08)" : "rgba(15,18,24,0.16)";
    ctx.fillRect(x, y, 3, 3);
  }
  ctx.fillStyle = "rgba(235, 240, 245, 0.72)";
  ctx.fillRect(22, 0, 12, size);
  ctx.fillRect(size - 34, 0, 12, size);
  ctx.fillStyle = "#f2c12e";
  for (let y = 24; y < size; y += 128) {
    ctx.fillRect(size * 0.5 - 8, y, 16, 72);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 2.4);
  return tex;
}
function createCrateTexture() {
  const size = 256;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#b87638";
  ctx.fillRect(0, 0, size, size);
  ctx.strokeStyle = "#6e4118";
  ctx.lineWidth = 5;
  for (let y = 42; y < size; y += 42) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(size, y);
    ctx.stroke();
  }
  ctx.fillStyle = "#cf8c46";
  ctx.save();
  ctx.translate(size / 2, size / 2);
  ctx.rotate(Math.PI / 4);
  ctx.fillRect(-size * 0.55, -18, size * 1.1, 36);
  ctx.strokeRect(-size * 0.55, -18, size * 1.1, 36);
  ctx.restore();
  ctx.fillStyle = "#d99850";
  const b = 26;
  ctx.fillRect(0, 0, size, b);
  ctx.fillRect(0, size - b, size, b);
  ctx.fillRect(0, 0, b, size);
  ctx.fillRect(size - b, 0, b, size);
  ctx.strokeStyle = "#5a3210";
  ctx.lineWidth = 6;
  ctx.strokeRect(3, 3, size - 6, size - 6);
  ctx.strokeRect(b, b, size - b * 2, size - b * 2);
  ctx.fillStyle = "#38404a";
  for (const [nx, ny] of [
    [13, 13],
    [size - 13, 13],
    [13, size - 13],
    [size - 13, size - 13]
  ]) {
    ctx.beginPath();
    ctx.arc(nx, ny, 5, 0, Math.PI * 2);
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
function createBarrelTexture() {
  const size = 256;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#d92b2b";
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = "#8a1a1a";
  ctx.fillRect(0, 20, size, 16);
  ctx.fillRect(0, size - 36, size, 16);
  ctx.fillStyle = "#ffd230";
  ctx.fillRect(0, size * 0.38, size, size * 0.24);
  ctx.fillStyle = "#1b1f26";
  for (let x = -size; x < size * 2; x += 40) {
    ctx.beginPath();
    ctx.moveTo(x, size * 0.38);
    ctx.lineTo(x + 20, size * 0.38);
    ctx.lineTo(x + 4, size * 0.62);
    ctx.lineTo(x - 16, size * 0.62);
    ctx.closePath();
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
function createTerrainTexture(biome) {
  const size = 512;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  if (biome === "grass") {
    ctx.fillStyle = "#73cc33";
    ctx.fillRect(0, 0, size, size);
    for (let i = 0; i < 48; i++) {
      const x = (Math.sin(i * 45.164) * 43758.5453 % 1 + 1) % 1 * size;
      const y = (Math.sin(i * 93.712) * 43758.5453 % 1 + 1) % 1 * size;
      const r = 24 + i % 5 * 14;
      ctx.fillStyle = i % 2 === 0 ? "rgba(148, 228, 72, 0.32)" : "rgba(82, 168, 30, 0.24)";
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.strokeStyle = "rgba(64, 148, 24, 0.45)";
    ctx.lineWidth = 2.5;
    for (let i = 0; i < 180; i++) {
      const x = (Math.sin(i * 19.31) * 43758.5453 % 1 + 1) % 1 * size;
      const y = (Math.sin(i * 63.17) * 43758.5453 % 1 + 1) % 1 * size;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x - 4, y - 9);
      ctx.moveTo(x, y);
      ctx.lineTo(x + 4, y - 8);
      ctx.stroke();
    }
  } else {
    ctx.fillStyle = "#e5c973";
    ctx.fillRect(0, 0, size, size);
    for (let y = 0; y < size; y += 32) {
      ctx.fillStyle = "rgba(208, 172, 88, 0.26)";
      ctx.beginPath();
      ctx.ellipse(size * 0.5, y, size * 0.6, 8, 0.08, 0, Math.PI * 2);
      ctx.fill();
    }
    for (let i = 0; i < 180; i++) {
      const x = (Math.sin(i * 29.31) * 43758.5453 % 1 + 1) % 1 * size;
      const y = (Math.sin(i * 81.17) * 43758.5453 % 1 + 1) % 1 * size;
      ctx.fillStyle = i % 2 === 0 ? "rgba(255, 244, 198, 0.35)" : "rgba(182, 146, 72, 0.25)";
      ctx.fillRect(x, y, 4, 4);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(12, 12);
  return tex;
}
function createChainLinkTexture() {
  const size = 128;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  ctx.clearRect(0, 0, size, size);
  ctx.strokeStyle = "rgba(225, 232, 240, 0.92)";
  ctx.lineWidth = 4;
  const step = 32;
  for (let i = -size; i <= size * 2; i += step) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + size, size);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(i, size);
    ctx.lineTo(i + size, 0);
    ctx.stroke();
  }
  ctx.fillStyle = "rgba(205, 215, 226, 0.95)";
  ctx.fillRect(0, 0, size, 6);
  ctx.fillRect(0, size - 6, size, 6);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}
function createHazardStripeTexture() {
  const size = 128;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#f5be18";
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = "#1b2028";
  for (let i = -size; i < size * 2; i += 32) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + 16, 0);
    ctx.lineTo(i + 16 - size, size);
    ctx.lineTo(i - size, size);
    ctx.closePath();
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}
function drawPadCanvas(canvas, opts) {
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  const isGreen = opts.kind === "bench" || opts.kind === "heal";
  const isCyan = opts.kind === "arsenal";
  const isGold = opts.kind === "unlock_room";
  const borderCol = opts.maxed ? "#9fb0c7" : isGold ? opts.affordable ? "#ffe047" : "rgba(255, 224, 71, 0.7)" : isCyan ? "#3cd4ff" : isGreen ? "#44e85c" : opts.affordable ? "#ffffff" : "rgba(255, 255, 255, 0.65)";
  const pad = 12;
  const r = 34;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(pad, pad, w - pad * 2, h - pad * 2, r);
  ctx.fillStyle = isGold ? "rgba(255, 196, 28, 0.28)" : isCyan ? "rgba(38, 186, 255, 0.28)" : isGreen ? "rgba(42, 185, 68, 0.26)" : "rgba(255, 255, 255, 0.22)";
  ctx.fill();
  if (opts.progress > 0.01 && !opts.maxed) {
    ctx.save();
    ctx.clip();
    const fillH = (h - pad * 2) * Math.min(1, opts.progress);
    ctx.fillStyle = isCyan ? "rgba(60, 212, 255, 0.55)" : isGreen ? "rgba(68, 232, 92, 0.55)" : "rgba(255, 214, 54, 0.62)";
    ctx.fillRect(pad, h - pad - fillH, w - pad * 2, fillH);
    ctx.restore();
  }
  ctx.lineWidth = 12;
  ctx.strokeStyle = borderCol;
  ctx.stroke();
  ctx.restore();
  const cx = w * 0.5;
  if (opts.kind === "tower") {
    ctx.save();
    ctx.fillStyle = "#4c8055";
    ctx.strokeStyle = "#18241c";
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.roundRect(cx - 54, 108, 108, 42, 20);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, 88, 38, Math.PI, 0);
    ctx.lineTo(cx + 46, 98);
    ctx.lineTo(cx - 46, 98);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  } else if (opts.kind === "heal") {
    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#1d2b3a";
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.roundRect(cx - 42, 46, 84, 72, 14);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#e82e3c";
    ctx.fillRect(cx - 10, 58, 20, 48);
    ctx.fillRect(cx - 24, 72, 48, 20);
  } else if (opts.kind === "gate") {
    ctx.fillStyle = "#f08c1c";
    ctx.strokeStyle = "#24180d";
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.roundRect(cx - 46, 52, 92, 62, 10);
    ctx.fill();
    ctx.stroke();
    ctx.strokeStyle = "#24180d";
    ctx.beginPath();
    ctx.moveTo(cx - 46, 74);
    ctx.lineTo(cx + 46, 74);
    ctx.moveTo(cx - 46, 94);
    ctx.lineTo(cx + 46, 94);
    ctx.stroke();
  } else if (opts.kind === "upgrade_tower") {
    ctx.fillStyle = "#33b5ff";
    ctx.strokeStyle = "#10243b";
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(cx, 44);
    ctx.lineTo(cx + 42, 92);
    ctx.lineTo(cx + 18, 92);
    ctx.lineTo(cx + 18, 126);
    ctx.lineTo(cx - 18, 126);
    ctx.lineTo(cx - 18, 92);
    ctx.lineTo(cx - 42, 92);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else if (opts.kind === "unlock_room") {
    ctx.strokeStyle = "#141c28";
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.arc(cx, 66, 22, Math.PI, 0);
    ctx.strokeStyle = "#ffd83b";
    ctx.lineWidth = 10;
    ctx.stroke();
    ctx.fillStyle = "#ffbd2e";
    ctx.strokeStyle = "#141c28";
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.roundRect(cx - 34, 68, 68, 52, 10);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#141c28";
    ctx.beginPath();
    ctx.arc(cx, 91, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillRect(cx - 4, 94, 8, 14);
  } else if (opts.kind === "arsenal") {
    ctx.fillStyle = "#4ad4ff";
    ctx.strokeStyle = "#0d2238";
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.roundRect(cx - 56, 68, 98, 26, 6);
    ctx.fill();
    ctx.stroke();
    ctx.fillRect(cx - 34, 92, 18, 28);
    ctx.strokeRect(cx - 34, 92, 18, 28);
    ctx.fillStyle = "#ffe047";
    ctx.fillRect(cx + 38, 74, 22, 14);
    ctx.strokeRect(cx + 38, 74, 22, 14);
  }
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = "bold 34px LilitaOne, sans-serif";
  ctx.lineWidth = 7;
  ctx.strokeStyle = "#141c28";
  if (opts.kind === "bench" || opts.kind === "arsenal") {
    ctx.font = "bold 38px LilitaOne, sans-serif";
    const yPos = opts.kind === "arsenal" ? 172 : h * 0.5;
    ctx.strokeText(opts.label, cx, yPos);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(opts.label, cx, yPos);
    return;
  }
  if (opts.maxed) {
    ctx.strokeText("M\xC1X", cx, 198);
    ctx.fillStyle = "#d4e2f4";
    ctx.fillText("M\xC1X", cx, 198);
    return;
  }
  const yCost = 198;
  ctx.beginPath();
  ctx.arc(cx - 40, yCost, 17, 0, Math.PI * 2);
  ctx.fillStyle = "#ffd633";
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = "#8f5900";
  ctx.stroke();
  ctx.font = "bold 38px LilitaOne, sans-serif";
  ctx.lineWidth = 7;
  ctx.strokeStyle = "#141c28";
  const txt = `${opts.cost}`;
  ctx.strokeText(txt, cx + 16, yCost + 2);
  ctx.fillStyle = opts.affordable ? "#ffffff" : "#ffb8b8";
  ctx.fillText(txt, cx + 16, yCost + 2);
  if (opts.label) {
    ctx.font = "bold 22px VarelaRound, sans-serif";
    ctx.lineWidth = 5;
    ctx.strokeText(opts.label, cx, 150);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(opts.label, cx, 150);
  }
}
function createContactShadowMaterial() {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    uniforms: { uOpacity: { value: 0.46 } },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uOpacity;
      varying vec2 vUv;
      void main() {
        float d = length(vUv - 0.5) * 2.0;
        float alpha = (1.0 - smoothstep(0.18, 1.0, d)) * uOpacity;
        gl_FragColor = vec4(0.04, 0.06, 0.10, alpha);
      }
    `
  });
}
function createWaterMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uDeep: { value: new THREE.Color("#1c9ee0") },
      uShallow: { value: new THREE.Color("#5ce1ff") }
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform vec3 uDeep;
      uniform vec3 uShallow;
      varying vec2 vUv;
      void main() {
        float w1 = sin(vUv.x * 26.0 + uTime * 2.2 + sin(vUv.y * 8.0)) * 0.5 + 0.5;
        float w2 = sin(vUv.x * 14.0 - uTime * 1.4 + vUv.y * 12.0) * 0.5 + 0.5;
        float foam = smoothstep(0.78, 0.96, w1 * 0.6 + w2 * 0.4);
        float edge = smoothstep(0.35, 0.5, abs(vUv.y - 0.5));
        vec3 col = mix(uDeep, uShallow, foam * 0.45 + edge * 0.35);
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `
  });
}
function createSkyDomeMaterial() {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uZenith: { value: new THREE.Color("#2d8fd8") },
      uHorizon: { value: new THREE.Color("#bfe9ff") },
      uGround: { value: new THREE.Color("#73cc33") }
    },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uZenith;
      uniform vec3 uHorizon;
      uniform vec3 uGround;
      varying vec3 vDir;
      void main() {
        float h = clamp(vDir.y, -1.0, 1.0);
        vec3 col = h >= 0.0
          ? mix(uHorizon, uZenith, pow(max(h, 0.0001), 0.6))
          : mix(uHorizon, uGround, pow(max(-h, 0.0001), 0.4));
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `
  });
}

// src/entities.ts
var EntityManager = class {
  constructor(templates, towerPositions) {
    this.templates = templates;
    this.shadowGeo.rotateX(-Math.PI / 2);
    this.rocketGeo.rotateX(Math.PI / 2);
    this.muzzleGeo.rotateX(-Math.PI / 2);
    this.coinRingGeo.rotateX(-Math.PI / 2);
    const pModel = templates.player.clone(true);
    pModel.traverse((o) => {
      if (o instanceof THREE2.Mesh) {
        o.castShadow = true;
        o.receiveShadow = true;
        const m = o.material.clone();
        m.roughness = Math.min(0.45, m.roughness);
        o.material = m;
        this.playerMats.push(m);
      }
    });
    this.playerModel = pModel;
    this.playerLegL = pModel.getObjectByName("leg_l") ?? null;
    this.playerLegR = pModel.getObjectByName("leg_r") ?? null;
    this.playerTorso = pModel.getObjectByName("torso") ?? null;
    this.playerWeaponMount = pModel.getObjectByName("weapon_mount") ?? null;
    const pShadow = new THREE2.Mesh(this.shadowGeo, this.shadowMat);
    pShadow.position.y = 0.02;
    this.playerGroup.add(pModel, pShadow);
    this.playerMuzzleFlash = new THREE2.Mesh(this.muzzleGeo, this.muzzleMat);
    this.playerMuzzleFlash.visible = false;
    if (this.playerWeaponMount) {
      this.playerMuzzleFlash.position.set(0, 0.04, -1);
      this.playerWeaponMount.add(this.playerMuzzleFlash);
    }
    this.muzzleLight = new THREE2.PointLight(16763735, 0, 10, 1.8);
    this.muzzleLight.position.set(0, 1.2, 0);
    this.group.add(this.muzzleLight);
    this.playerGroup.position.set(this.playerX, 0, this.playerZ);
    this.group.add(this.playerGroup);
    this.equipWeapon("rifle");
    towerPositions.forEach((pos, idx) => {
      this.towers.push({
        slotIndex: idx,
        x: pos.x,
        z: pos.z,
        built: false,
        level: 0,
        root: null,
        gunnerPivot: null,
        muzzleFlash: null,
        fireCooldown: 0,
        muzzleTimer: 0,
        popScale: 1
      });
    });
  }
  templates;
  group = new THREE2.Group();
  enemies = [];
  towers = [];
  projectiles = [];
  pickups = [];
  particles = [];
  playerGroup = new THREE2.Group();
  playerModel;
  playerX = 0;
  playerZ = 16;
  playerAngle = 0;
  playerHp = 100;
  playerMaxHp = 100;
  playerFireCooldown = 0;
  playerHurtFlash = 0;
  playerWalkPhase = 0;
  playerLeanX = 0;
  playerLeanZ = 0;
  playerSquash = 0;
  playerLegL = null;
  playerLegR = null;
  playerTorso = null;
  playerWeaponMount = null;
  playerActiveWeaponObj = null;
  playerMuzzleFlash;
  muzzleLight;
  playerMuzzleTimer = 0;
  playerRecoil = 0;
  playerMats = [];
  nextEnemyId = 1;
  shadowGeo = new THREE2.PlaneGeometry(1.32, 1.32);
  shadowMat = createContactShadowMaterial();
  // Shared VFX geometries & materials
  bulletGeo = new THREE2.BoxGeometry(0.12, 0.12, 1.15);
  bulletMat = new THREE2.MeshBasicMaterial({ color: 16774538 });
  flameGeo = new THREE2.SphereGeometry(0.3, 8, 6);
  flameMat = new THREE2.MeshBasicMaterial({ color: 16739098 });
  rocketGeo = new THREE2.CylinderGeometry(0.09, 0.11, 0.72, 8);
  rocketMat = new THREE2.MeshBasicMaterial({ color: 16766515 });
  casingGeo = new THREE2.BoxGeometry(0.06, 0.06, 0.16);
  casingMat = new THREE2.MeshStandardMaterial({ color: 16768059, roughness: 0.25, metalness: 0.7 });
  sparkGeo = new THREE2.BoxGeometry(0.16, 0.16, 0.16);
  sparkOrangeMat = new THREE2.MeshBasicMaterial({ color: 16749092 });
  sparkGreenMat = new THREE2.MeshBasicMaterial({ color: 4124751 });
  sparkSmokeMat = new THREE2.MeshBasicMaterial({ color: 14674162, transparent: true, opacity: 0.55 });
  plankGeo = new THREE2.BoxGeometry(0.75, 0.1, 0.18);
  plankMat = new THREE2.MeshStandardMaterial({ color: 15108900, roughness: 0.6 });
  muzzleGeo = new THREE2.ConeGeometry(0.28, 0.85, 7);
  muzzleMat = new THREE2.MeshBasicMaterial({ color: 16771435, transparent: true, opacity: 0.94 });
  explosionGeo = new THREE2.SphereGeometry(0.62, 12, 8);
  explosionMat = new THREE2.MeshBasicMaterial({ color: 16742431, transparent: true, opacity: 0.88 });
  coinRingGeo = new THREE2.RingGeometry(0.24, 0.38, 14);
  coinRingMat = new THREE2.MeshBasicMaterial({
    color: 16770140,
    transparent: true,
    opacity: 0.55,
    side: THREE2.DoubleSide,
    depthWrite: false
  });
  equipWeapon(weaponId) {
    const def = WEAPONS.find((w) => w.id === weaponId) ?? WEAPONS[0];
    if (!this.playerWeaponMount) return;
    if (this.playerActiveWeaponObj) {
      this.playerWeaponMount.remove(this.playerActiveWeaponObj);
      this.playerActiveWeaponObj = null;
    }
    const tpl = this.templates.weapons[def.modelName];
    if (tpl) {
      const clone = tpl.clone(true);
      clone.traverse((o) => {
        if (o instanceof THREE2.Mesh) {
          o.castShadow = true;
        }
      });
      this.playerWeaponMount.add(clone);
      this.playerActiveWeaponObj = clone;
    }
  }
  buildOrUpgradeTower(slotIndex) {
    const t = this.towers[slotIndex];
    if (!t.built) {
      t.built = true;
      t.level = 1;
      t.popScale = 0.1;
      const root = new THREE2.Group();
      root.position.set(t.x, 0, t.z);
      const model = this.templates.sentry.clone(true);
      model.traverse((o) => {
        if (o instanceof THREE2.Mesh) {
          o.castShadow = true;
          o.receiveShadow = true;
        }
      });
      const shadow = new THREE2.Mesh(this.shadowGeo, this.shadowMat);
      shadow.scale.setScalar(1.55);
      shadow.position.y = 0.02;
      root.add(model, shadow);
      const pivot = model.getObjectByName("gunner_pivot") ?? null;
      const flash = new THREE2.Mesh(this.muzzleGeo, this.muzzleMat);
      flash.visible = false;
      flash.position.set(0.1, 0.86, -1.05);
      if (pivot) pivot.add(flash);
      this.group.add(root);
      t.root = root;
      t.gunnerPivot = pivot;
      t.muzzleFlash = flash;
    } else {
      t.level = Math.min(4, t.level + 1);
      t.popScale = 0.72;
    }
    return t;
  }
  spawnEnemy(kind, x, z, targetGateIdx, level, isChaser = false) {
    const root = new THREE2.Group();
    const model = this.templates.enemy.clone(true);
    const mats = [];
    const colorHex = kind === "brute" ? 1472552 : kind === "runner" ? 8120359 : 2673720;
    const scale = kind === "brute" ? 1.48 : kind === "runner" ? 0.88 : 1;
    model.traverse((o) => {
      if (o instanceof THREE2.Mesh) {
        o.castShadow = true;
        o.receiveShadow = true;
        const m = o.material.clone();
        m.color.setHex(colorHex);
        m.roughness = 0.48;
        o.material = m;
        mats.push(m);
      }
    });
    model.scale.setScalar(scale);
    const shadow = new THREE2.Mesh(this.shadowGeo, this.shadowMat);
    shadow.scale.setScalar(scale * 0.92);
    shadow.position.y = 0.02;
    root.add(model, shadow);
    root.position.set(x, 0, z);
    this.group.add(root);
    const hpScale = 1 + (level - 1) * 0.24;
    const baseHp = kind === "brute" ? 135 : kind === "runner" ? 24 : 34;
    const maxHp = Math.round(baseHp * hpScale);
    const speed = isChaser ? 4.4 : kind === "brute" ? 2.15 : kind === "runner" ? 4.45 : 3.15;
    const damage = kind === "brute" ? 22 : kind === "runner" ? 9 : 11;
    const e = {
      id: this.nextEnemyId++,
      kind,
      root,
      model,
      legL: model.getObjectByName("leg_l") ?? null,
      legR: model.getObjectByName("leg_r") ?? null,
      armL: model.getObjectByName("arm_l") ?? null,
      armR: model.getObjectByName("arm_r") ?? null,
      materials: mats,
      x,
      z,
      vx: 0,
      vz: 0,
      staggerTilt: 0,
      radius: 0.42 * scale,
      hp: maxHp,
      maxHp,
      speed: speed + Math.min(1.2, (level - 1) * 0.08),
      damage,
      targetGateIdx,
      phase: Math.random() * Math.PI * 2,
      hitFlash: 0,
      attackCooldown: 0,
      coinDrop: kind === "brute" ? 22 : level === 1 ? 10 : kind === "runner" ? 7 : 6,
      gemChance: kind === "brute" ? 1 : 0.12,
      isChaser
    };
    this.enemies.push(e);
    return e;
  }
  removeEnemy(index) {
    const e = this.enemies[index];
    this.group.remove(e.root);
    for (const m of e.materials) m.dispose();
    this.enemies.splice(index, 1);
  }
  spawnProjectile(x, y, z, angle, weapon, damage) {
    const isFlame = weapon.id === "flamethrower";
    const isRocket = weapon.id === "rocket";
    const geo = isFlame ? this.flameGeo : isRocket ? this.rocketGeo : this.bulletGeo;
    const mat = isFlame ? this.flameMat : isRocket ? this.rocketMat : this.bulletMat;
    const mesh = new THREE2.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    mesh.rotation.y = angle;
    this.group.add(mesh);
    const dirX = -Math.sin(angle);
    const dirZ = -Math.cos(angle);
    this.projectiles.push({
      mesh,
      x,
      y,
      z,
      vx: dirX * weapon.projectileSpeed,
      vy: 0,
      vz: dirZ * weapon.projectileSpeed,
      damage,
      splashRadius: weapon.splashRadius,
      life: weapon.range / weapon.projectileSpeed + 0.08,
      isFlame,
      isRocket
    });
  }
  triggerPlayerMuzzle(angle) {
    this.playerMuzzleTimer = 0.065;
    this.playerRecoil = 0.18;
    this.playerSquash = Math.min(0.18, this.playerSquash + 0.09);
    this.playerMuzzleFlash.visible = true;
    this.playerMuzzleFlash.rotation.z = Math.random() * Math.PI * 2;
    this.playerMuzzleFlash.scale.setScalar(0.9 + Math.random() * 0.35);
    const bx = this.playerX - Math.sin(angle) * 0.9;
    const bz = this.playerZ - Math.cos(angle) * 0.9;
    this.muzzleLight.position.set(bx, 1.15, bz);
    this.muzzleLight.color.setHex(16765530);
    this.muzzleLight.intensity = 9;
    this.spawnShellCasing(this.playerX, 0.96, this.playerZ, angle);
    this.spawnSmokePuff(bx, 0.96, bz);
  }
  triggerHurtSquash() {
    this.playerHurtFlash = 1;
    this.playerSquash = 0.28;
  }
  spawnSmokePuff(x, y, z) {
    if (this.particles.length > 95) return;
    const mesh = new THREE2.Mesh(this.sparkGeo, this.sparkSmokeMat);
    mesh.position.set(x, y, z);
    mesh.scale.setScalar(0.9);
    this.group.add(mesh);
    this.particles.push({
      mesh,
      x,
      y,
      z,
      vx: (Math.random() - 0.5) * 1.1,
      vy: 1.4 + Math.random() * 0.8,
      vz: (Math.random() - 0.5) * 1.1,
      rx: 2,
      ry: 2,
      rz: 2,
      gravity: -0.5,
      age: 0,
      maxAge: 0.28,
      bounces: false,
      shrink: true
    });
  }
  spawnShellCasing(x, y, z, angle) {
    if (this.particles.length > 95) return;
    const mesh = new THREE2.Mesh(this.casingGeo, this.casingMat);
    mesh.position.set(x, y, z);
    this.group.add(mesh);
    const rightX = Math.cos(angle);
    const rightZ = -Math.sin(angle);
    const spd = 2.6 + Math.random() * 1.8;
    this.particles.push({
      mesh,
      x,
      y,
      z,
      vx: rightX * spd + (Math.random() - 0.5) * 1.2,
      vy: 3 + Math.random() * 1.6,
      vz: rightZ * spd + (Math.random() - 0.5) * 1.2,
      rx: 12,
      ry: 15,
      rz: 8,
      gravity: 16,
      age: 0,
      maxAge: 1.4,
      bounces: true,
      shrink: false
    });
  }
  spawnHitSparks(x, y, z, count, green = true) {
    for (let i = 0; i < count; i++) {
      if (this.particles.length > 120) break;
      const mesh = new THREE2.Mesh(this.sparkGeo, green ? this.sparkGreenMat : this.sparkOrangeMat);
      mesh.position.set(x, y, z);
      this.group.add(mesh);
      const a = Math.random() * Math.PI * 2;
      const spd = 2.6 + Math.random() * 4.6;
      this.particles.push({
        mesh,
        x,
        y,
        z,
        vx: Math.cos(a) * spd,
        vy: 2.5 + Math.random() * 3.5,
        vz: Math.sin(a) * spd,
        rx: 10,
        ry: 10,
        rz: 10,
        gravity: 15,
        age: 0,
        maxAge: 0.36 + Math.random() * 0.24,
        bounces: true,
        shrink: true
      });
    }
  }
  spawnWoodSplinters(x, z, dirX, dirZ, count) {
    for (let i = 0; i < count; i++) {
      const mesh = new THREE2.Mesh(this.plankGeo, this.plankMat);
      mesh.position.set(x + (Math.random() - 0.5) * 1.6, 0.8 + Math.random() * 0.8, z + (Math.random() - 0.5) * 1.6);
      mesh.castShadow = true;
      this.group.add(mesh);
      this.particles.push({
        mesh,
        x: mesh.position.x,
        y: mesh.position.y,
        z: mesh.position.z,
        vx: -dirX * (3.5 + Math.random() * 3.5) + (Math.random() - 0.5) * 3.5,
        vy: 3.5 + Math.random() * 3,
        vz: -dirZ * (3.5 + Math.random() * 3.5) + (Math.random() - 0.5) * 3.5,
        rx: (Math.random() - 0.5) * 12,
        ry: (Math.random() - 0.5) * 12,
        rz: (Math.random() - 0.5) * 12,
        gravity: 16,
        age: 0,
        maxAge: 2,
        bounces: true,
        shrink: false
      });
    }
  }
  spawnExplosion(x, z, radius) {
    const mesh = new THREE2.Mesh(this.explosionGeo, this.explosionMat);
    mesh.position.set(x, 0.72, z);
    mesh.scale.setScalar(Math.max(1.2, radius * 0.6));
    this.group.add(mesh);
    this.particles.push({
      mesh,
      x,
      y: 0.72,
      z,
      vx: 0,
      vy: 1.4,
      vz: 0,
      rx: 0,
      ry: 5,
      rz: 0,
      gravity: 0,
      age: 0,
      maxAge: 0.36,
      bounces: false,
      shrink: true
    });
    this.muzzleLight.position.set(x, 1.8, z);
    this.muzzleLight.color.setHex(16742178);
    this.muzzleLight.intensity = 18;
    this.spawnHitSparks(x, 0.85, z, 12, false);
  }
  spawnPickup(kind, x, z, value, biasTowardX, biasTowardZ) {
    const tpl = kind === "gem" ? this.templates.gem : this.templates.coin;
    const holder = new THREE2.Group();
    const model = tpl.clone(true);
    holder.add(model);
    if (kind === "coin") {
      const ring = new THREE2.Mesh(this.coinRingGeo, this.coinRingMat);
      ring.position.y = -0.28;
      holder.add(ring);
    }
    holder.position.set(x, 0.55, z);
    this.group.add(holder);
    const a = Math.random() * Math.PI * 2;
    const spd = 2.2 + Math.random() * 2.2;
    let vx = Math.cos(a) * spd;
    let vz = Math.sin(a) * spd;
    if (biasTowardX !== void 0 && biasTowardZ !== void 0) {
      const dx = biasTowardX - x;
      const dz = biasTowardZ - z;
      const d = Math.hypot(dx, dz) || 1;
      vx += dx / d * 2.2;
      vz += dz / d * 2.2;
    }
    this.pickups.push({
      kind,
      mesh: holder,
      x,
      y: 0.55,
      z,
      vx,
      vy: 5.4 + Math.random() * 2.2,
      vz,
      rotSpeed: 4.5 + Math.random() * 3.5,
      value,
      age: 0,
      forceMagnet: false
    });
  }
  magnetizeAllPickups() {
    for (const pk of this.pickups) {
      pk.forceMagnet = true;
    }
  }
  updatePlayerAnimation(dt, moveSpeed, moveDirX = 0, moveDirZ = 0) {
    this.playerGroup.position.set(this.playerX, 0, this.playerZ);
    this.playerGroup.rotation.y = this.playerAngle;
    const targetLeanX = moveDirZ * 0.14;
    const targetLeanZ = -moveDirX * 0.14;
    this.playerLeanX += (targetLeanX - this.playerLeanX) * Math.min(1, dt * 10);
    this.playerLeanZ += (targetLeanZ - this.playerLeanZ) * Math.min(1, dt * 10);
    this.playerSquash = Math.max(0, this.playerSquash - dt * 1.8);
    const sx = 1 + this.playerSquash * 0.35;
    const sy = 1 - this.playerSquash * 0.28;
    const sz = 1 + this.playerSquash * 0.35;
    this.playerModel.scale.set(sx, sy, sz);
    const cosA = Math.cos(this.playerAngle);
    const sinA = Math.sin(this.playerAngle);
    this.playerModel.rotation.x = this.playerLeanX * cosA + this.playerLeanZ * sinA;
    this.playerModel.rotation.z = -this.playerLeanX * sinA + this.playerLeanZ * cosA;
    if (moveSpeed > 0.15) {
      this.playerWalkPhase += dt * 14;
      const swing = Math.sin(this.playerWalkPhase) * 0.74;
      if (this.playerLegL) this.playerLegL.rotation.x = swing;
      if (this.playerLegR) this.playerLegR.rotation.x = -swing;
      if (this.playerTorso) this.playerTorso.position.y = 0.88 + Math.abs(Math.sin(this.playerWalkPhase)) * 0.06;
    } else {
      if (this.playerLegL) this.playerLegL.rotation.x *= 0.82;
      if (this.playerLegR) this.playerLegR.rotation.x *= 0.82;
      if (this.playerTorso) this.playerTorso.position.y = 0.88;
    }
    if (this.playerMuzzleTimer > 0) {
      this.playerMuzzleTimer -= dt;
      if (this.playerMuzzleTimer <= 0) this.playerMuzzleFlash.visible = false;
    }
    if (this.muzzleLight.intensity > 0.05) {
      this.muzzleLight.intensity *= Math.pow(5e-4, dt);
    } else {
      this.muzzleLight.intensity = 0;
    }
    if (this.playerRecoil > 0 && this.playerActiveWeaponObj) {
      this.playerRecoil = Math.max(0, this.playerRecoil - dt * 1.5);
      this.playerActiveWeaponObj.position.z = this.playerRecoil;
    }
    if (this.playerHurtFlash > 0) {
      this.playerHurtFlash = Math.max(0, this.playerHurtFlash - dt * 4.5);
      for (const m of this.playerMats) {
        m.emissive.setHex(16722746);
        m.emissiveIntensity = this.playerHurtFlash * 0.85;
      }
    }
  }
  updateParticles(dt) {
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.age += dt;
      if (p.age >= p.maxAge) {
        this.group.remove(p.mesh);
        this.particles.splice(i, 1);
        continue;
      }
      p.vy -= p.gravity * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      if (p.y < 0.06) {
        p.y = 0.06;
        if (p.bounces) {
          p.vy = -p.vy * 0.38;
          p.vx *= 0.68;
          p.vz *= 0.68;
        } else {
          p.vx *= 0.5;
          p.vz *= 0.5;
        }
      }
      p.mesh.position.set(p.x, p.y, p.z);
      p.mesh.rotation.x += p.rx * dt;
      p.mesh.rotation.y += p.ry * dt;
      p.mesh.rotation.z += p.rz * dt;
      if (p.shrink) {
        const s = Math.max(0.05, 1 - p.age / p.maxAge);
        p.mesh.scale.setScalar(s);
      }
    }
  }
  resetAll() {
    for (let i = this.enemies.length - 1; i >= 0; i--) this.removeEnemy(i);
    for (const p of this.projectiles) this.group.remove(p.mesh);
    this.projectiles.length = 0;
    for (const pk of this.pickups) this.group.remove(pk.mesh);
    this.pickups.length = 0;
    for (const pt of this.particles) this.group.remove(pt.mesh);
    this.particles.length = 0;
    for (const t of this.towers) {
      if (t.root) this.group.remove(t.root);
      t.root = null;
      t.gunnerPivot = null;
      t.muzzleFlash = null;
      t.built = false;
      t.level = 0;
      t.fireCooldown = 0;
    }
    this.playerX = 0;
    this.playerZ = 16;
    this.playerAngle = 0;
    this.playerHp = this.playerMaxHp;
    this.playerFireCooldown = 0;
    this.playerHurtFlash = 0;
    this.playerSquash = 0;
    this.playerLeanX = 0;
    this.playerLeanZ = 0;
    this.muzzleLight.intensity = 0;
    this.playerGroup.position.set(this.playerX, 0, this.playerZ);
    this.playerGroup.rotation.y = 0;
  }
};

// src/physics.ts
import * as THREE3 from "three";
import RAPIER from "@dimforge/rapier3d-compat";
var FIXED_DT = 1 / 60;
var MAX_DEBRIS = 42;
var PhysicsWorld = class {
  group = new THREE3.Group();
  props = [];
  world;
  debris = [];
  staticWallColliders = [];
  dynamicGateColliders = /* @__PURE__ */ new Map();
  accumulator = 0;
  nextPropId = 1;
  // Shared geometries & materials
  crateGeo = new THREE3.BoxGeometry(0.92, 0.92, 0.92);
  barrelGeo = new THREE3.CylinderGeometry(0.42, 0.44, 1.08, 14);
  debrisGeo = new THREE3.BoxGeometry(0.32, 0.32, 0.32);
  crateTex;
  barrelTex;
  debrisGreenMat = new THREE3.MeshStandardMaterial({ color: 2541366, roughness: 0.55 });
  debrisDarkGreenMat = new THREE3.MeshStandardMaterial({ color: 1407528, roughness: 0.6 });
  debrisWoodMat = new THREE3.MeshStandardMaterial({ color: 13206590, roughness: 0.65 });
  debrisSteelMat = new THREE3.MeshStandardMaterial({ color: 14234923, roughness: 0.4, metalness: 0.35 });
  async init() {
    await RAPIER.init();
    this.world = new RAPIER.World({ x: 0, y: -18.5, z: 0 });
    this.crateTex = createCrateTexture();
    this.barrelTex = createBarrelTexture();
    const groundDesc = RAPIER.ColliderDesc.cuboid(90, 0.5, 90).setTranslation(0, -0.5, 0);
    groundDesc.setFriction(0.75);
    groundDesc.setRestitution(0.25);
    this.world.createCollider(groundDesc);
  }
  syncStaticWalls(walls) {
    for (const c of this.staticWallColliders) {
      this.world.removeCollider(c, false);
    }
    this.staticWallColliders.length = 0;
    for (const w of walls) {
      const hx = Math.max(0.1, (w.maxX - w.minX) * 0.5);
      const hz = Math.max(0.1, (w.maxZ - w.minZ) * 0.5);
      const cx = (w.minX + w.maxX) * 0.5;
      const cz = (w.minZ + w.maxZ) * 0.5;
      const col = this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(hx, 1.4, hz).setTranslation(cx, 1.4, cz).setRestitution(0.3)
      );
      this.staticWallColliders.push(col);
    }
  }
  setDynamicBarrier(key, aabb) {
    const existing = this.dynamicGateColliders.get(key);
    if (existing) {
      this.world.removeCollider(existing, false);
      this.dynamicGateColliders.delete(key);
    }
    if (aabb) {
      const hx = Math.max(0.1, (aabb.maxX - aabb.minX) * 0.5);
      const hz = Math.max(0.1, (aabb.maxZ - aabb.minZ) * 0.5);
      const cx = (aabb.minX + aabb.maxX) * 0.5;
      const cz = (aabb.minZ + aabb.maxZ) * 0.5;
      const col = this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(hx, 1.4, hz).setTranslation(cx, 1.4, cz).setRestitution(0.3)
      );
      this.dynamicGateColliders.set(key, col);
    }
  }
  spawnProp(kind, x, z) {
    const isBarrel = kind === "barrel";
    const y = isBarrel ? 0.55 : 0.47;
    const mat = new THREE3.MeshStandardMaterial({
      map: isBarrel ? this.barrelTex : this.crateTex,
      roughness: isBarrel ? 0.42 : 0.72,
      metalness: isBarrel ? 0.35 : 0.04
    });
    const mesh = new THREE3.Mesh(isBarrel ? this.barrelGeo : this.crateGeo, mat);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.group.add(mesh);
    const bodyDesc = RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y, z).setLinearDamping(2.6).setAngularDamping(2.8);
    const body = this.world.createRigidBody(bodyDesc);
    const colDesc = isBarrel ? RAPIER.ColliderDesc.cylinder(0.54, 0.43).setDensity(1.4).setFriction(0.65).setRestitution(0.22) : RAPIER.ColliderDesc.cuboid(0.46, 0.46, 0.46).setDensity(1.1).setFriction(0.7).setRestitution(0.2);
    const collider = this.world.createCollider(colDesc, body);
    const prop = {
      id: this.nextPropId++,
      kind,
      mesh,
      mat,
      body,
      collider,
      hp: isBarrel ? 28 : 34,
      maxHp: isBarrel ? 28 : 34,
      radius: isBarrel ? 0.48 : 0.56,
      hitFlash: 0,
      destroyed: false
    };
    this.props.push(prop);
    return prop;
  }
  spawnInitialProps() {
    this.clearProps();
    this.spawnProp("crate", -2.6, 13.5);
    this.spawnProp("crate", 2.8, 11.2);
    this.spawnProp("barrel", -2.5, 9.2);
    this.spawnProp("crate", -4.8, 3.6);
    this.spawnProp("crate", -4.6, 2.5);
    this.spawnProp("barrel", 3.4, -3.2);
    this.spawnProp("crate", -2.4, -1.2);
    this.spawnProp("crate", 8.2, -1.6);
    this.spawnProp("barrel", 15.2, -1.8);
    this.spawnProp("crate", 15.4, 1.8);
    this.spawnProp("barrel", 12.2, -1.4);
  }
  pushPropsFromCircle(cx, cz, radius, pushStrength) {
    for (const p of this.props) {
      if (p.destroyed) continue;
      const t = p.body.translation();
      const dx = t.x - cx;
      const dz = t.z - cz;
      const minD = radius + p.radius;
      const dSq = dx * dx + dz * dz;
      if (dSq > 1e-4 && dSq < minD * minD) {
        const d = Math.sqrt(dSq);
        const nx = dx / d;
        const nz = dz / d;
        const overlap = minD - d;
        p.body.applyImpulse({ x: nx * pushStrength * (0.4 + overlap * 2.2), y: 0.3, z: nz * pushStrength * (0.4 + overlap * 2.2) }, true);
      }
    }
  }
  damageProp(prop, dmg, impulseX, impulseZ) {
    if (prop.destroyed) return { destroyed: false, x: 0, z: 0, kind: prop.kind };
    prop.hp -= dmg;
    prop.hitFlash = 1;
    prop.body.applyImpulse({ x: impulseX, y: 1.2, z: impulseZ }, true);
    prop.body.applyTorqueImpulse(
      { x: (Math.random() - 0.5) * 1.4, y: (Math.random() - 0.5) * 1.4, z: (Math.random() - 0.5) * 1.4 },
      true
    );
    if (prop.hp <= 0) {
      prop.destroyed = true;
      const t = prop.body.translation();
      this.spawnDebrisBurst(
        t.x,
        t.y,
        t.z,
        prop.kind === "barrel" ? "steel" : "wood",
        prop.kind === "barrel" ? 6 : 5,
        impulseX * 0.5,
        impulseZ * 0.5
      );
      this.group.remove(prop.mesh);
      prop.mat.dispose();
      this.world.removeRigidBody(prop.body);
      return { destroyed: true, x: t.x, z: t.z, kind: prop.kind };
    }
    return { destroyed: false, x: 0, z: 0, kind: prop.kind };
  }
  applyExplosionImpulse(x, z, radius, strength) {
    for (const p of this.props) {
      if (p.destroyed) continue;
      const t = p.body.translation();
      const dx = t.x - x;
      const dz = t.z - z;
      const d = Math.hypot(dx, dz);
      if (d < radius && d > 0.05) {
        const falloff = 1 - d / radius;
        p.body.applyImpulse(
          { x: dx / d * strength * falloff, y: 4.5 * falloff, z: dz / d * strength * falloff },
          true
        );
      }
    }
  }
  spawnDebrisBurst(x, y, z, style, count, dirX = 0, dirZ = 0) {
    const mat = style === "brute" ? this.debrisDarkGreenMat : style === "zombie" ? this.debrisGreenMat : style === "wood" ? this.debrisWoodMat : this.debrisSteelMat;
    for (let i = 0; i < count; i++) {
      if (this.debris.length >= MAX_DEBRIS) {
        const oldest = this.debris.shift();
        this.group.remove(oldest.mesh);
        this.world.removeRigidBody(oldest.body);
      }
      const scale = (style === "brute" ? 1.25 : 0.85) * (0.72 + Math.random() * 0.55);
      const mesh = new THREE3.Mesh(this.debrisGeo, mat);
      mesh.scale.setScalar(scale);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      const ox = x + (Math.random() - 0.5) * 0.55;
      const oy = Math.max(0.3, y + Math.random() * 0.75);
      const oz = z + (Math.random() - 0.5) * 0.55;
      mesh.position.set(ox, oy, oz);
      this.group.add(mesh);
      const body = this.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(ox, oy, oz).setLinearDamping(0.55).setAngularDamping(0.6)
      );
      const half = 0.16 * scale;
      const collider = this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(half, half, half).setDensity(0.9).setRestitution(0.45).setFriction(0.6),
        body
      );
      const ang = Math.random() * Math.PI * 2;
      const spd = 2.5 + Math.random() * 4.5;
      body.setLinvel(
        {
          x: Math.cos(ang) * spd + dirX * 1.4,
          y: 3.8 + Math.random() * 4.4,
          z: Math.sin(ang) * spd + dirZ * 1.4
        },
        true
      );
      body.setAngvel(
        {
          x: (Math.random() - 0.5) * 14,
          y: (Math.random() - 0.5) * 14,
          z: (Math.random() - 0.5) * 14
        },
        true
      );
      this.debris.push({
        mesh,
        body,
        collider,
        age: 0,
        maxAge: 2 + Math.random() * 0.9,
        baseScale: scale
      });
    }
  }
  step(dt) {
    this.accumulator = Math.min(this.accumulator + dt, FIXED_DT * 4);
    while (this.accumulator >= FIXED_DT) {
      this.world.step();
      this.accumulator -= FIXED_DT;
    }
    for (let i = this.props.length - 1; i >= 0; i--) {
      const p = this.props[i];
      if (p.destroyed) {
        this.props.splice(i, 1);
        continue;
      }
      const t = p.body.translation();
      const q = p.body.rotation();
      p.mesh.position.set(t.x, t.y, t.z);
      p.mesh.quaternion.set(q.x, q.y, q.z, q.w);
      if (p.hitFlash > 0) {
        p.hitFlash = Math.max(0, p.hitFlash - dt * 6);
        p.mat.emissive.setHex(16777215);
        p.mat.emissiveIntensity = p.hitFlash * 0.7;
      }
    }
    for (let i = this.debris.length - 1; i >= 0; i--) {
      const d = this.debris[i];
      d.age += dt;
      if (d.age >= d.maxAge) {
        this.group.remove(d.mesh);
        this.world.removeRigidBody(d.body);
        this.debris.splice(i, 1);
        continue;
      }
      const t = d.body.translation();
      const q = d.body.rotation();
      d.mesh.position.set(t.x, t.y, t.z);
      d.mesh.quaternion.set(q.x, q.y, q.z, q.w);
      if (d.age > d.maxAge - 0.5) {
        const k = Math.max(0.05, (d.maxAge - d.age) / 0.5);
        d.mesh.scale.setScalar(d.baseScale * k);
      }
    }
  }
  clearProps() {
    for (const p of this.props) {
      if (!p.destroyed) {
        this.group.remove(p.mesh);
        p.mat.dispose();
        this.world.removeRigidBody(p.body);
      }
    }
    this.props.length = 0;
    for (const d of this.debris) {
      this.group.remove(d.mesh);
      this.world.removeRigidBody(d.body);
    }
    this.debris.length = 0;
  }
};

// src/shaderWarmup.ts
import * as THREE4 from "three";
async function warmupShaders({
  renderer,
  scene,
  camera,
  deferredObjects = [],
  textures = []
}) {
  const savedState = [];
  const liveVisibleLights = /* @__PURE__ */ new Set();
  scene.traverseVisible((obj) => {
    if (obj instanceof THREE4.Light) liveVisibleLights.add(obj);
  });
  const stagingGroup = new THREE4.Group();
  stagingGroup.name = "_ShaderWarmupStaging";
  for (const obj of deferredObjects) {
    if (!obj.parent) stagingGroup.add(obj);
  }
  if (stagingGroup.children.length > 0) scene.add(stagingGroup);
  try {
    scene.traverse((obj) => {
      if (obj instanceof THREE4.Light) {
        if (obj.visible && !liveVisibleLights.has(obj)) {
          savedState.push({ obj, visible: obj.visible, frustumCulled: obj.frustumCulled });
          obj.visible = false;
        }
        return;
      }
      if (obj instanceof THREE4.Camera) return;
      if (!obj.visible || obj.frustumCulled) {
        savedState.push({ obj, visible: obj.visible, frustumCulled: obj.frustumCulled });
        obj.visible = true;
        obj.frustumCulled = false;
      }
    });
    for (const tex of textures) renderer.initTexture(tex);
    await renderer.compileAsync(scene, camera);
    renderer.render(scene, camera);
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  } finally {
    for (const entry of savedState) {
      entry.obj.visible = entry.visible;
      entry.obj.frustumCulled = entry.frustumCulled;
    }
    if (stagingGroup.parent) {
      for (const child of [...stagingGroup.children]) stagingGroup.remove(child);
      scene.remove(stagingGroup);
    }
  }
}

// src/ui.ts
import * as THREE6 from "three";

// src/world.ts
import * as THREE5 from "three";
var ROOM1_MIN_X = -6.5;
var ROOM1_MAX_X = 6.5;
var ROOM1_MIN_Z = -5.5;
var ROOM1_MAX_Z = 6.5;
var ROOM2_MIN_X = 6.5;
var ROOM2_MAX_X = 17.5;
var ROOM2_MIN_Z = -5.5;
var ROOM2_MAX_Z = 6.5;
var ARSENAL_UNLOCK_COST = 60;
var GameWorld = class {
  group = new THREE5.Group();
  walls = [];
  gates = [];
  pads = [];
  towerPositions = [
    { x: -4.2, z: -3.8, requiresArsenal: false },
    { x: 9, z: -3.8, requiresArsenal: true },
    { x: 15, z: -3.8, requiresArsenal: true }
  ];
  // Dynamic sliding security doors
  entranceGateClosed = false;
  arsenalUnlocked = false;
  entranceGateAABB = { minX: -2.2, maxX: 2.2, minZ: 6.15, maxZ: 6.85 };
  arsenalDoorAABB = { minX: 6.15, maxX: 6.85, minZ: -1.2, maxZ: 2.6 };
  entranceDoorPanel;
  entranceBeaconMat;
  entranceCloseAnim = 0;
  // 0 = open, 1 = closed
  arsenalDoorPanel;
  arsenalBeaconMat;
  arsenalVeilMesh;
  arsenalOpenAnim = 0;
  // 0 = locked, 1 = open
  guideArrows = [];
  arsenalLight;
  grassTex;
  desertTex;
  terrainMat;
  waterMat;
  skyMat;
  grassProps = new THREE5.Group();
  desertProps = new THREE5.Group();
  riverMesh;
  oasisMesh;
  currentBiome = "grass";
  constructor(templates) {
    this.grassTex = createTerrainTexture("grass");
    this.desertTex = createTerrainTexture("desert");
    this.waterMat = createWaterMaterial();
    this.skyMat = createSkyDomeMaterial();
    const sky = new THREE5.Mesh(new THREE5.SphereGeometry(130, 24, 16), this.skyMat);
    this.group.add(sky);
    this.terrainMat = new THREE5.MeshStandardMaterial({
      map: this.grassTex,
      roughness: 0.88,
      metalness: 0
    });
    const terrain = new THREE5.Mesh(new THREE5.PlaneGeometry(180, 180), this.terrainMat);
    terrain.rotation.x = -Math.PI / 2;
    terrain.position.y = -0.03;
    terrain.receiveShadow = true;
    this.group.add(terrain);
    this.riverMesh = new THREE5.Mesh(new THREE5.PlaneGeometry(160, 6.2), this.waterMat);
    this.riverMesh.rotation.x = -Math.PI / 2;
    this.riverMesh.position.set(5, 0, -23.5);
    this.group.add(this.riverMesh);
    const oasisGeo = new THREE5.CircleGeometry(6.5, 24);
    oasisGeo.scale(1.6, 0.85, 1);
    this.oasisMesh = new THREE5.Mesh(oasisGeo, this.waterMat);
    this.oasisMesh.rotation.x = -Math.PI / 2;
    this.oasisMesh.position.set(-14, 0.01, -21);
    this.oasisMesh.visible = false;
    this.group.add(this.oasisMesh);
    this.buildEscapeStreet();
    const concreteTex = createConcreteTexture();
    const slab1Mat = new THREE5.MeshStandardMaterial({
      map: concreteTex,
      roughness: 0.76,
      metalness: 0.04
    });
    const slab1 = new THREE5.Mesh(new THREE5.BoxGeometry(13, 0.16, 12), slab1Mat);
    slab1.position.set(0, -0.08, 0.5);
    slab1.receiveShadow = true;
    this.group.add(slab1);
    const arsenalTex = createArsenalFloorTexture();
    const slab2Mat = new THREE5.MeshStandardMaterial({
      map: arsenalTex,
      roughness: 0.52,
      metalness: 0.28
    });
    const slab2 = new THREE5.Mesh(new THREE5.BoxGeometry(11, 0.16, 12), slab2Mat);
    slab2.position.set(12, -0.08, 0.5);
    slab2.receiveShadow = true;
    this.group.add(slab2);
    this.buildCompoundWallsAndDoors();
    this.buildArsenalInterior(templates);
    this.buildFloorPads();
    this.buildBiomeProps(templates);
  }
  buildEscapeStreet() {
    const asphaltTex = createAsphaltTexture();
    const roadMat = new THREE5.MeshStandardMaterial({
      map: asphaltTex,
      roughness: 0.85,
      metalness: 0.05
    });
    const road = new THREE5.Mesh(new THREE5.BoxGeometry(7.8, 0.1, 21), roadMat);
    road.position.set(0, -0.05, 17);
    road.receiveShadow = true;
    this.group.add(road);
    const curbMat = new THREE5.MeshStandardMaterial({ color: 12170923, roughness: 0.8 });
    for (const sx of [-4.15, 4.15]) {
      const curb = new THREE5.Mesh(new THREE5.BoxGeometry(0.5, 0.24, 21), curbMat);
      curb.position.set(sx, 0.12, 17);
      curb.castShadow = true;
      curb.receiveShadow = true;
      this.group.add(curb);
    }
    const poleMat = new THREE5.MeshStandardMaterial({ color: 3884628, roughness: 0.4, metalness: 0.65 });
    const bulbMat = new THREE5.MeshStandardMaterial({
      color: 16773299,
      emissive: 16765530,
      emissiveIntensity: 1.6
    });
    for (const [lx, lz] of [
      [-4.6, 10.5],
      [4.6, 10.5],
      [-4.6, 18.5],
      [4.6, 18.5]
    ]) {
      const lampGroup = new THREE5.Group();
      lampGroup.position.set(lx, 0, lz);
      const pole = new THREE5.Mesh(new THREE5.CylinderGeometry(0.09, 0.12, 3.8, 8), poleMat);
      pole.position.y = 1.9;
      pole.castShadow = true;
      const arm = new THREE5.Mesh(new THREE5.BoxGeometry(1.1, 0.1, 0.1), poleMat);
      arm.position.set(lx < 0 ? 0.5 : -0.5, 3.7, 0);
      const head = new THREE5.Mesh(new THREE5.BoxGeometry(0.5, 0.16, 0.28), bulbMat);
      head.position.set(lx < 0 ? 0.95 : -0.95, 3.62, 0);
      lampGroup.add(pole, arm, head);
      this.group.add(lampGroup);
    }
    const arrowShape = new THREE5.Shape();
    arrowShape.moveTo(0, 0.9);
    arrowShape.lineTo(0.85, -0.35);
    arrowShape.lineTo(0.45, -0.35);
    arrowShape.lineTo(0, 0.3);
    arrowShape.lineTo(-0.45, -0.35);
    arrowShape.lineTo(-0.85, -0.35);
    arrowShape.closePath();
    const arrowGeo = new THREE5.ShapeGeometry(arrowShape);
    arrowGeo.rotateX(-Math.PI / 2);
    for (const az of [14.2, 11.4, 8.6]) {
      const mat = new THREE5.MeshBasicMaterial({
        color: 4063098,
        transparent: true,
        opacity: 0.78,
        depthWrite: false
      });
      const m = new THREE5.Mesh(arrowGeo, mat);
      m.position.set(0, 0.03, az);
      this.group.add(m);
      this.guideArrows.push(m);
    }
  }
  buildCompoundWallsAndDoors() {
    const wallMat = new THREE5.MeshStandardMaterial({ color: 13157040, roughness: 0.72, metalness: 0.04 });
    const capMat = new THREE5.MeshStandardMaterial({ color: 9279397, roughness: 0.5, metalness: 0.35 });
    const postMat = new THREE5.MeshStandardMaterial({ color: 8161174, roughness: 0.42, metalness: 0.55 });
    const fenceTex = createChainLinkTexture();
    const fenceMat = new THREE5.MeshStandardMaterial({
      map: fenceTex,
      transparent: true,
      alphaTest: 0.15,
      side: THREE5.DoubleSide,
      roughness: 0.38,
      metalness: 0.5
    });
    const hazardTex = createHazardStripeTexture();
    const hazardMat = new THREE5.MeshStandardMaterial({ map: hazardTex, roughness: 0.6 });
    const addWallSegment = (cx, cz, sx, sz, withFence = true) => {
      const h = 0.82;
      const wall = new THREE5.Mesh(new THREE5.BoxGeometry(sx, h, sz), wallMat);
      wall.position.set(cx, h * 0.5, cz);
      wall.castShadow = true;
      wall.receiveShadow = true;
      this.group.add(wall);
      const cap = new THREE5.Mesh(new THREE5.BoxGeometry(sx + 0.08, 0.1, sz + 0.08), capMat);
      cap.position.set(cx, h + 0.05, cz);
      cap.castShadow = true;
      this.group.add(cap);
      if (withFence) {
        const len = Math.max(sx, sz);
        const fenceH = 1.25;
        const fTex = fenceTex.clone();
        fTex.needsUpdate = true;
        fTex.repeat.set(Math.max(1, Math.round(len * 0.9)), 1);
        const fMat = fenceMat.clone();
        fMat.map = fTex;
        const fence = new THREE5.Mesh(new THREE5.PlaneGeometry(len, fenceH), fMat);
        fence.position.set(cx, h + 0.1 + fenceH * 0.5, cz);
        if (sz > sx) fence.rotation.y = Math.PI * 0.5;
        this.group.add(fence);
        const pGeo = new THREE5.CylinderGeometry(0.11, 0.12, h + fenceH + 0.25, 8);
        const dx = sx > sz ? sx * 0.5 : 0;
        const dz = sz > sx ? sz * 0.5 : 0;
        for (const s of [-1, 1]) {
          const post = new THREE5.Mesh(pGeo, postMat);
          post.position.set(cx + dx * s, (h + fenceH + 0.1) * 0.5, cz + dz * s);
          post.castShadow = true;
          this.group.add(post);
        }
      }
      this.walls.push({
        minX: cx - sx * 0.5,
        maxX: cx + sx * 0.5,
        minZ: cz - sz * 0.5,
        maxZ: cz + sz * 0.5
      });
    };
    const t = 0.55;
    addWallSegment(-4.3, -5.5, 4.4, t);
    addWallSegment(4.3, -5.5, 4.4, t);
    addWallSegment(-6.5, 0.5, t, 12.5);
    addWallSegment(-4.35, 6.5, 4.3, t);
    addWallSegment(4.35, 6.5, 4.3, t);
    addWallSegment(6.5, -3.35, t, 4.3);
    addWallSegment(6.5, 4.55, t, 3.9);
    addWallSegment(8.2, -5.5, 3.4, t);
    addWallSegment(15.8, -5.5, 3.4, t);
    addWallSegment(12, 6.5, 11.5, t);
    addWallSegment(17.5, -3.45, t, 4.1);
    addWallSegment(17.5, 4.45, t, 4.1);
    const hStrip1 = new THREE5.Mesh(new THREE5.PlaneGeometry(4.4, 0.65), hazardMat);
    hStrip1.rotation.x = -Math.PI / 2;
    hStrip1.position.set(0, 0.02, 6.5);
    this.group.add(hStrip1);
    const hStrip2 = new THREE5.Mesh(new THREE5.PlaneGeometry(3.8, 0.65), hazardMat);
    hStrip2.rotation.x = -Math.PI / 2;
    hStrip2.rotation.z = Math.PI * 0.5;
    hStrip2.position.set(6.5, 0.02, 0.7);
    this.group.add(hStrip2);
    const entFrame = new THREE5.Group();
    entFrame.position.set(0, 0, 6.5);
    const steelMat = new THREE5.MeshStandardMaterial({ color: 3688023, roughness: 0.4, metalness: 0.65 });
    const entPostL = new THREE5.Mesh(new THREE5.BoxGeometry(0.32, 2.4, 0.42), steelMat);
    entPostL.position.set(-2.2, 1.2, 0);
    entPostL.castShadow = true;
    const entPostR = new THREE5.Mesh(new THREE5.BoxGeometry(0.32, 2.4, 0.42), steelMat);
    entPostR.position.set(2.2, 1.2, 0);
    entPostR.castShadow = true;
    const entBeam = new THREE5.Mesh(new THREE5.BoxGeometry(4.8, 0.28, 0.46), steelMat);
    entBeam.position.set(0, 2.38, 0);
    entBeam.castShadow = true;
    this.entranceBeaconMat = new THREE5.MeshStandardMaterial({
      color: 4063098,
      emissive: 2549856,
      emissiveIntensity: 1.8
    });
    const entBeacon = new THREE5.Mesh(new THREE5.BoxGeometry(1.4, 0.18, 0.28), this.entranceBeaconMat);
    entBeacon.position.set(0, 2.6, 0);
    entFrame.add(entPostL, entPostR, entBeam, entBeacon);
    this.group.add(entFrame);
    this.entranceDoorPanel = new THREE5.Group();
    const doorSlab = new THREE5.Mesh(
      new THREE5.BoxGeometry(4.15, 2.1, 0.22),
      new THREE5.MeshStandardMaterial({ color: 4938864, roughness: 0.45, metalness: 0.55 })
    );
    doorSlab.position.y = 1.05;
    doorSlab.castShadow = true;
    doorSlab.receiveShadow = true;
    const doorStripe = new THREE5.Mesh(new THREE5.BoxGeometry(4.18, 0.34, 0.26), hazardMat);
    doorStripe.position.y = 0.42;
    this.entranceDoorPanel.add(doorSlab, doorStripe);
    this.entranceDoorPanel.position.set(-4.1, 0, 6.5);
    this.group.add(this.entranceDoorPanel);
    const arsFrame = new THREE5.Group();
    arsFrame.position.set(6.5, 0, 0.7);
    const arsPostN = new THREE5.Mesh(new THREE5.BoxGeometry(0.42, 2.45, 0.32), steelMat);
    arsPostN.position.set(0, 1.22, -1.9);
    arsPostN.castShadow = true;
    const arsPostS = new THREE5.Mesh(new THREE5.BoxGeometry(0.42, 2.45, 0.32), steelMat);
    arsPostS.position.set(0, 1.22, 1.9);
    arsPostS.castShadow = true;
    const arsBeam = new THREE5.Mesh(new THREE5.BoxGeometry(0.46, 0.3, 4.2), steelMat);
    arsBeam.position.set(0, 2.4, 0);
    arsBeam.castShadow = true;
    this.arsenalBeaconMat = new THREE5.MeshStandardMaterial({
      color: 16762926,
      emissive: 16752410,
      emissiveIntensity: 1.8
    });
    const arsBeacon = new THREE5.Mesh(new THREE5.BoxGeometry(0.28, 0.2, 1.5), this.arsenalBeaconMat);
    arsBeacon.position.set(0, 2.62, 0);
    arsFrame.add(arsPostN, arsPostS, arsBeam, arsBeacon);
    this.group.add(arsFrame);
    this.arsenalDoorPanel = new THREE5.Group();
    const arsSlab = new THREE5.Mesh(
      new THREE5.BoxGeometry(0.24, 2.15, 3.65),
      new THREE5.MeshStandardMaterial({ color: 3097434, roughness: 0.4, metalness: 0.6 })
    );
    arsSlab.position.y = 1.075;
    arsSlab.castShadow = true;
    const arsStripe = new THREE5.Mesh(new THREE5.BoxGeometry(0.28, 0.38, 3.68), hazardMat);
    arsStripe.position.y = 1.05;
    this.arsenalDoorPanel.add(arsSlab, arsStripe);
    this.arsenalDoorPanel.position.set(6.5, 0, 0.7);
    this.group.add(this.arsenalDoorPanel);
    this.arsenalVeilMesh = new THREE5.Mesh(
      new THREE5.PlaneGeometry(10.6, 11.6),
      new THREE5.MeshBasicMaterial({
        color: 726566,
        transparent: true,
        opacity: 0.38,
        depthWrite: false
      })
    );
    this.arsenalVeilMesh.rotation.x = -Math.PI / 2;
    this.arsenalVeilMesh.position.set(12, 0.05, 0.5);
    this.group.add(this.arsenalVeilMesh);
    this.createGate("gate_north_1", 0, -5.5, 0, 4.2, 0, -1, false);
    this.createGate("gate_north_2", 12, -5.5, 0, 4.2, 0, -1, true);
    this.createGate("gate_east_2", 17.5, 0.5, Math.PI * 0.5, 3.8, 1, 0, true);
  }
  buildArsenalInterior(templates) {
    const rack = new THREE5.Group();
    rack.position.set(11.8, 0, 5.15);
    const baseMat = new THREE5.MeshStandardMaterial({ color: 2241092, roughness: 0.42, metalness: 0.58 });
    const trimMat = new THREE5.MeshStandardMaterial({ color: 3716863, emissive: 1476832, emissiveIntensity: 1.4 });
    const table = new THREE5.Mesh(new THREE5.BoxGeometry(3.2, 0.88, 1.15), baseMat);
    table.position.y = 0.44;
    table.castShadow = true;
    table.receiveShadow = true;
    const neonBar = new THREE5.Mesh(new THREE5.BoxGeometry(3.1, 0.1, 1.05), trimMat);
    neonBar.position.set(0, 0.91, 0);
    const gunBodyMat = new THREE5.MeshStandardMaterial({ color: 16754724, roughness: 0.32, metalness: 0.45 });
    const gunBarrelMat = new THREE5.MeshStandardMaterial({ color: 1975859, roughness: 0.28, metalness: 0.72 });
    for (const [gx, gz] of [
      [-0.78, -0.1],
      [0.78, -0.1]
    ]) {
      const gBody = new THREE5.Mesh(new THREE5.BoxGeometry(0.95, 0.16, 0.24), gunBodyMat);
      gBody.position.set(gx, 1.06, gz);
      gBody.castShadow = true;
      const gBarrel = new THREE5.Mesh(new THREE5.BoxGeometry(0.48, 0.1, 0.1), gunBarrelMat);
      gBarrel.position.set(gx + 0.62, 1.06, gz - 0.04);
      rack.add(gBody, gBarrel);
    }
    rack.add(table, neonBar);
    this.group.add(rack);
    this.walls.push({ minX: 10.1, maxX: 13.5, minZ: 4.5, maxZ: 5.8 });
    const bench = templates.bench.clone(true);
    bench.position.set(15.2, 0, 5.1);
    bench.rotation.y = Math.PI;
    bench.traverse((o) => {
      if (o instanceof THREE5.Mesh) {
        o.castShadow = true;
        o.receiveShadow = true;
      }
    });
    this.group.add(bench);
    this.walls.push({ minX: 13.8, maxX: 16.6, minZ: 4.4, maxZ: 5.9 });
    this.arsenalLight = new THREE5.PointLight(5231359, 0, 14, 1.6);
    this.arsenalLight.position.set(12, 3.4, 2.2);
    this.group.add(this.arsenalLight);
  }
  createGate(id, x, z, rotY, width, spawnDirX, spawnDirZ, requiresArsenal) {
    const g = new THREE5.Group();
    g.position.set(x, 0, z);
    g.rotation.y = rotY;
    const frameMat = new THREE5.MeshStandardMaterial({ color: 10373906, roughness: 0.55 });
    const plankMat = new THREE5.MeshStandardMaterial({ color: 15895838, roughness: 0.5 });
    const postGeo = new THREE5.BoxGeometry(0.26, 2.1, 0.3);
    const pL = new THREE5.Mesh(postGeo, frameMat);
    pL.position.set(-width * 0.5 + 0.13, 1.05, 0);
    pL.castShadow = true;
    const pR = new THREE5.Mesh(postGeo, frameMat);
    pR.position.set(width * 0.5 - 0.13, 1.05, 0);
    pR.castShadow = true;
    const topBeam = new THREE5.Mesh(new THREE5.BoxGeometry(width, 0.24, 0.3), frameMat);
    topBeam.position.set(0, 2.02, 0);
    topBeam.castShadow = true;
    g.add(pL, pR, topBeam);
    const planks = [];
    for (const py of [0.46, 0.96, 1.46]) {
      const plank = new THREE5.Mesh(new THREE5.BoxGeometry(width - 0.32, 0.32, 0.18), plankMat.clone());
      plank.position.set(0, py, 0);
      plank.castShadow = true;
      plank.receiveShadow = true;
      g.add(plank);
      planks.push(plank);
    }
    this.group.add(g);
    const isHorizontal = Math.abs(rotY) < 0.2;
    const halfX = isHorizontal ? width * 0.5 : 0.35;
    const halfZ = isHorizontal ? 0.35 : width * 0.5;
    this.gates.push({
      id,
      x,
      z,
      rotationY: rotY,
      width,
      hp: 180,
      maxHp: 180,
      level: 1,
      broken: false,
      group: g,
      planks,
      hitFlash: 0,
      spawnDirX,
      spawnDirZ,
      requiresArsenal,
      aabb: {
        minX: x - halfX,
        maxX: x + halfX,
        minZ: z - halfZ,
        maxZ: z + halfZ
      }
    });
  }
  buildFloorPads() {
    this.createPad({
      id: "pad_unlock_arsenal",
      kind: "unlock_room",
      x: 4.5,
      z: 0.7,
      radius: 1.55,
      cost: ARSENAL_UNLOCK_COST,
      label: "ARSENAL",
      targetIndex: -1,
      requiresArsenal: false
    });
    const towerCosts = [45, 65, 95];
    this.towerPositions.forEach((pos, idx) => {
      this.createPad({
        id: `pad_tower_${idx}`,
        kind: "tower",
        x: pos.x,
        z: pos.z + 1.55,
        radius: 1.38,
        cost: towerCosts[idx],
        label: "Torre",
        targetIndex: idx,
        requiresArsenal: pos.requiresArsenal
      });
    });
    const gatePadCoords = [
      { x: 0, z: -3.7, requiresArsenal: false },
      { x: 12, z: -3.7, requiresArsenal: true },
      { x: 15.8, z: 0.5, requiresArsenal: true }
    ];
    gatePadCoords.forEach((p, idx) => {
      this.createPad({
        id: `pad_gate_${idx}`,
        kind: "gate",
        x: p.x,
        z: p.z,
        radius: 1.32,
        cost: 35,
        label: "Port\xE3o",
        targetIndex: idx,
        requiresArsenal: p.requiresArsenal
      });
    });
    this.createPad({
      id: "pad_arsenal",
      kind: "arsenal",
      x: 11.8,
      z: 3.1,
      radius: 1.6,
      cost: 0,
      label: "ARSENAL",
      targetIndex: -1,
      requiresArsenal: true
    });
    this.createPad({
      id: "pad_bench",
      kind: "bench",
      x: 15.2,
      z: 3.1,
      radius: 1.5,
      cost: 0,
      label: "MELHORAR",
      targetIndex: -1,
      requiresArsenal: true
    });
    this.createPad({
      id: "pad_heal",
      kind: "heal",
      x: 8.6,
      z: 4.5,
      radius: 1.38,
      cost: 25,
      label: "Curar",
      targetIndex: -1,
      requiresArsenal: true
    });
  }
  createPad(cfg) {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 256;
    const texture = new THREE5.CanvasTexture(canvas);
    texture.colorSpace = THREE5.SRGBColorSpace;
    const mat = new THREE5.MeshBasicMaterial({
      map: texture,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2
    });
    const size = cfg.radius * 1.85;
    const mesh = new THREE5.Mesh(new THREE5.PlaneGeometry(size, size), mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(cfg.x, 0.03, cfg.z);
    this.group.add(mesh);
    const pad = {
      id: cfg.id,
      kind: cfg.kind,
      x: cfg.x,
      z: cfg.z,
      radius: cfg.radius,
      cost: cfg.cost,
      label: cfg.label,
      progress: 0,
      maxed: false,
      hidden: false,
      requiresArsenal: cfg.requiresArsenal,
      targetIndex: cfg.targetIndex,
      mesh,
      canvas,
      texture,
      lastKey: ""
    };
    this.refreshPadVisual(pad, false);
    this.pads.push(pad);
  }
  refreshPadVisual(pad, affordable) {
    pad.mesh.visible = !pad.hidden;
    if (pad.hidden) return;
    const progBucket = Math.round(pad.progress * 20);
    const key = `${pad.kind}|${pad.label}|${pad.cost}|${progBucket}|${affordable}|${pad.maxed}`;
    if (key === pad.lastKey) return;
    pad.lastKey = key;
    const opts = {
      kind: pad.kind,
      label: pad.label,
      cost: pad.cost,
      progress: pad.progress,
      affordable,
      maxed: pad.maxed
    };
    drawPadCanvas(pad.canvas, opts);
    pad.texture.needsUpdate = true;
  }
  closeEntranceGate() {
    if (this.entranceGateClosed) return;
    this.entranceGateClosed = true;
    this.entranceBeaconMat.color.setHex(16732741);
    this.entranceBeaconMat.emissive.setHex(15213594);
    for (const a of this.guideArrows) a.visible = false;
  }
  unlockArsenalRoom() {
    if (this.arsenalUnlocked) return;
    this.arsenalUnlocked = true;
    this.arsenalBeaconMat.color.setHex(4063098);
    this.arsenalBeaconMat.emissive.setHex(2549856);
    this.arsenalVeilMesh.visible = false;
    this.arsenalLight.intensity = 10;
    const unlockPad = this.pads.find((p) => p.id === "pad_unlock_arsenal");
    if (unlockPad) {
      unlockPad.hidden = true;
      unlockPad.mesh.visible = false;
    }
  }
  buildBiomeProps(templates) {
    const treeCoords = [
      [-13, -12, 1.15],
      [-9, -15, 0.95],
      [6, -14, 1.1],
      [18, -13, 1.25],
      [23, -8, 1.15],
      [-14, -2, 1.1],
      [-15, 7, 1.3],
      [-11, 14, 1.05],
      [-10, 21, 1.15],
      [10, 13, 1.1],
      [12, 20, 1.2],
      [23, 2, 1.2],
      [22, 10, 1.15],
      [-7, -29, 1.25],
      [6, -30, 1.3],
      [19, -28, 1.1]
    ];
    const rockCoords = [
      [-11, -8, 0.9],
      [15, -10, 1.1],
      [-11, 4, 1.2],
      [21, 6, 1],
      [2, -16.5, 0.85],
      [-7, 15, 0.95],
      [8, 16, 1.1]
    ];
    for (const [x, z, s] of treeCoords) {
      const pine = templates.pine.clone(true);
      pine.position.set(x, 0, z);
      pine.scale.setScalar(s);
      pine.rotation.y = (x * 1.7 + z) % 6.28;
      pine.traverse((o) => {
        if (o instanceof THREE5.Mesh) {
          o.castShadow = true;
          o.receiveShadow = true;
        }
      });
      this.grassProps.add(pine);
      const cactus = templates.cactus.clone(true);
      cactus.position.set(x, 0, z);
      cactus.scale.setScalar(s * 0.95);
      cactus.rotation.y = (x * 2.1 + z) % 6.28;
      cactus.traverse((o) => {
        if (o instanceof THREE5.Mesh) {
          o.castShadow = true;
          o.receiveShadow = true;
        }
      });
      this.desertProps.add(cactus);
    }
    for (const [x, z, s] of rockCoords) {
      const r1 = templates.rock.clone(true);
      r1.position.set(x, 0, z);
      r1.scale.setScalar(s);
      r1.rotation.y = x + z;
      r1.traverse((o) => {
        if (o instanceof THREE5.Mesh) {
          o.castShadow = true;
          o.receiveShadow = true;
        }
      });
      this.grassProps.add(r1);
      const r2 = templates.rock.clone(true);
      r2.position.set(x, 0, z);
      r2.scale.setScalar(s * 1.1);
      r2.rotation.y = x - z;
      r2.traverse((o) => {
        if (o instanceof THREE5.Mesh) {
          o.castShadow = true;
          o.receiveShadow = true;
        }
      });
      this.desertProps.add(r2);
    }
    this.desertProps.visible = false;
    this.group.add(this.grassProps, this.desertProps);
  }
  setBiome(biome, sceneFog) {
    if (this.currentBiome === biome) return;
    this.currentBiome = biome;
    const isDesert = biome === "desert";
    this.terrainMat.map = isDesert ? this.desertTex : this.grassTex;
    this.terrainMat.needsUpdate = true;
    this.grassProps.visible = !isDesert;
    this.desertProps.visible = isDesert;
    this.riverMesh.visible = !isDesert;
    this.oasisMesh.visible = isDesert;
    if (isDesert) {
      this.skyMat.uniforms.uZenith.value.set("#4aaef0");
      this.skyMat.uniforms.uHorizon.value.set("#ffe4a8");
      this.skyMat.uniforms.uGround.value.set("#e5c973");
      sceneFog.color.set("#f5e2b5");
    } else {
      this.skyMat.uniforms.uZenith.value.set("#2d8fd8");
      this.skyMat.uniforms.uHorizon.value.set("#bfe9ff");
      this.skyMat.uniforms.uGround.value.set("#73cc33");
      sceneFog.color.set("#bfe9ff");
    }
  }
  update(dt, elapsed) {
    this.waterMat.uniforms.uTime.value = elapsed;
    const targetClose = this.entranceGateClosed ? 1 : 0;
    this.entranceCloseAnim += (targetClose - this.entranceCloseAnim) * Math.min(1, dt * 11);
    this.entranceDoorPanel.position.x = THREE5.MathUtils.lerp(-4.15, 0, this.entranceCloseAnim);
    const targetOpen = this.arsenalUnlocked ? 1 : 0;
    this.arsenalOpenAnim += (targetOpen - this.arsenalOpenAnim) * Math.min(1, dt * 8);
    this.arsenalDoorPanel.position.z = THREE5.MathUtils.lerp(0.7, -3.15, this.arsenalOpenAnim);
    if (!this.entranceGateClosed) {
      this.guideArrows.forEach((m, idx) => {
        m.visible = true;
        const mat = m.material;
        mat.opacity = 0.45 + 0.45 * Math.sin(elapsed * 6 - idx * 1.1);
      });
    }
    for (const gate of this.gates) {
      if (gate.hitFlash > 0) {
        gate.hitFlash = Math.max(0, gate.hitFlash - dt * 5);
        for (const plank of gate.planks) {
          const mat = plank.material;
          mat.emissive.setHex(16777215);
          mat.emissiveIntensity = gate.hitFlash * 0.65;
        }
      }
      const ratio = gate.hp / gate.maxHp;
      gate.planks[0].visible = !gate.broken && ratio > 0;
      gate.planks[1].visible = !gate.broken && ratio > 0.34;
      gate.planks[2].visible = !gate.broken && ratio > 0.67;
    }
  }
  resolveCircleCollisions(x, z, radius, includeIntactGates) {
    let rx = x;
    let rz = z;
    const pushOut = (box) => {
      const closestX = Math.max(box.minX, Math.min(rx, box.maxX));
      const closestZ = Math.max(box.minZ, Math.min(rz, box.maxZ));
      const dx = rx - closestX;
      const dz = rz - closestZ;
      const distSq = dx * dx + dz * dz;
      if (distSq < radius * radius) {
        const dist = Math.sqrt(distSq);
        if (dist > 1e-4) {
          const push = radius - dist;
          rx += dx / dist * push;
          rz += dz / dist * push;
        } else {
          const dLeft = Math.abs(rx - box.minX);
          const dRight = Math.abs(box.maxX - rx);
          const dTop = Math.abs(rz - box.minZ);
          const dBot = Math.abs(box.maxZ - rz);
          const m = Math.min(dLeft, dRight, dTop, dBot);
          if (m === dLeft) rx = box.minX - radius;
          else if (m === dRight) rx = box.maxX + radius;
          else if (m === dTop) rz = box.minZ - radius;
          else rz = box.maxZ + radius;
        }
      }
    };
    for (const w of this.walls) pushOut(w);
    if (this.entranceGateClosed) pushOut(this.entranceGateAABB);
    if (!this.arsenalUnlocked) pushOut(this.arsenalDoorAABB);
    if (includeIntactGates) {
      for (const g of this.gates) {
        if (!g.broken) pushOut(g.aabb);
      }
    }
    return { x: rx, z: rz };
  }
  isInsideActiveCompound(x, z) {
    const inRoom1 = x > ROOM1_MIN_X + 0.4 && x < ROOM1_MAX_X - 0.4 && z > ROOM1_MIN_Z + 0.4 && z < ROOM1_MAX_Z - 0.4;
    if (inRoom1) return true;
    if (this.arsenalUnlocked) {
      const inRoom2 = x > ROOM2_MIN_X - 0.3 && x < ROOM2_MAX_X - 0.4 && z > ROOM2_MIN_Z + 0.4 && z < ROOM2_MAX_Z - 0.4;
      if (inRoom2) return true;
    }
    return false;
  }
  resetWorld() {
    this.entranceGateClosed = false;
    this.entranceCloseAnim = 0;
    this.entranceDoorPanel.position.x = -4.15;
    this.entranceBeaconMat.color.setHex(4063098);
    this.entranceBeaconMat.emissive.setHex(2549856);
    for (const a of this.guideArrows) a.visible = true;
    this.arsenalUnlocked = false;
    this.arsenalOpenAnim = 0;
    this.arsenalDoorPanel.position.z = 0.7;
    this.arsenalBeaconMat.color.setHex(16762926);
    this.arsenalBeaconMat.emissive.setHex(16752410);
    this.arsenalVeilMesh.visible = true;
    this.arsenalLight.intensity = 0;
    const unlockPad = this.pads.find((p) => p.id === "pad_unlock_arsenal");
    if (unlockPad) {
      unlockPad.hidden = false;
      unlockPad.mesh.visible = true;
      unlockPad.progress = 0;
      unlockPad.lastKey = "";
    }
    for (const g of this.gates) {
      g.level = 1;
      g.maxHp = 180;
      g.hp = 180;
      g.broken = false;
      g.hitFlash = 0;
    }
  }
};

// src/ui.ts
var GameUI = class {
  constructor(cb) {
    this.cb = cb;
    const isCoarse = window.matchMedia?.("(pointer: coarse)").matches;
    if (isCoarse) {
      const note = document.getElementById("title-controls-note");
      const hint = document.getElementById("hud-hint");
      if (note) note.textContent = "Arraste na tela para mover \u2022 Tiro autom\xE1tico";
      if (hint) hint.textContent = "Arraste para mover \u2022 Tiro autom\xE1tico";
    }
    this.playerHpEl = document.createElement("div");
    this.playerHpEl.className = "world-hp";
    this.playerHpFill = document.createElement("div");
    this.playerHpFill.className = "world-hp-fill";
    this.playerHpEl.appendChild(this.playerHpFill);
    this.playerHpEl.style.display = "none";
    this.worldUiEl.appendChild(this.playerHpEl);
    for (let i = 0; i < 3; i++) {
      const root = document.createElement("div");
      root.className = "world-hp gate";
      const fill = document.createElement("div");
      fill.className = "world-hp-fill";
      root.appendChild(fill);
      root.style.display = "none";
      this.worldUiEl.appendChild(root);
      this.gateHpEls.push({ root, fill });
    }
    for (let i = 0; i < 3; i++) {
      const badge = document.createElement("div");
      badge.className = "tower-badge";
      badge.style.display = "none";
      this.worldUiEl.appendChild(badge);
      this.towerBadges.push(badge);
    }
    this.startBtn.addEventListener("click", () => {
      if (this.startBtn.getAttribute("data-gate") !== "ready") return;
      this.cb.onStart();
    });
    document.getElementById("btn-restart").addEventListener("click", () => this.cb.onRestart());
    document.getElementById("btn-mute").addEventListener("click", () => {
      const muted = this.cb.onToggleMute();
      this.setMutedIcon(muted);
    });
    document.getElementById("btn-armory").addEventListener("click", () => this.cb.onOpenArmory());
    document.getElementById("btn-close-armory").addEventListener("click", () => this.cb.onCloseArmory());
    this.armoryActionBtn.addEventListener("click", () => this.cb.onSelectOrBuyWeapon(this.selectedWeaponId));
    this.dmgCardBtn.addEventListener("click", () => this.cb.onUpgradeDamage());
    this.frCardBtn.addEventListener("click", () => this.cb.onUpgradeFireRate());
  }
  cb;
  hudEl = document.getElementById("hud");
  worldUiEl = document.getElementById("world-ui");
  coinsEl = document.getElementById("hud-coins");
  gemsEl = document.getElementById("hud-gems");
  biomeEl = document.getElementById("hud-biome");
  waveCurEl = document.getElementById("hud-wave-cur");
  waveNextEl = document.getElementById("hud-wave-next");
  waveFillEl = document.getElementById("hud-wave-fill");
  waveLabelEl = document.getElementById("hud-wave-label");
  missionPillEl = document.getElementById("hud-mission-pill");
  waveBannerEl = document.getElementById("wave-banner");
  armoryWrapEl = document.getElementById("hud-armory-wrap");
  armoryDotEl = document.getElementById("armory-dot");
  benchPanelEl = document.getElementById("upgrade-bench-panel");
  dmgCardBtn = document.getElementById("btn-upg-damage");
  frCardBtn = document.getElementById("btn-upg-firerate");
  dmgLvlEl = document.getElementById("upg-dmg-lvl");
  dmgCostEl = document.getElementById("upg-dmg-cost");
  frLvlEl = document.getElementById("upg-fr-lvl");
  frCostEl = document.getElementById("upg-fr-cost");
  titleOverlay = document.getElementById("title-overlay");
  startBtn = document.getElementById("btn-start");
  armoryOverlay = document.getElementById("armory-overlay");
  armoryGrid = document.getElementById("armory-grid");
  armoryPreview = document.getElementById("armory-preview");
  armoryWName = document.getElementById("armory-w-name");
  armoryWDmg = document.getElementById("armory-w-dmg");
  armoryWFr = document.getElementById("armory-w-fr");
  armoryWDesc = document.getElementById("armory-w-desc");
  armoryActionBtn = document.getElementById("btn-armory-action");
  gameoverOverlay = document.getElementById("gameover-overlay");
  goLevelEl = document.getElementById("go-level");
  goKillsEl = document.getElementById("go-kills");
  goCoinsEl = document.getElementById("go-coins");
  soundOnIcon = document.getElementById("icon-sound-on");
  soundOffIcon = document.getElementById("icon-sound-off");
  joyRing = document.getElementById("joystick-ring");
  joyKnob = document.getElementById("joystick-knob");
  playerHpEl;
  playerHpFill;
  gateHpEls = [];
  towerBadges = [];
  popups = [];
  bannerTimer = 0;
  selectedWeaponId = "rifle";
  tmpVec = new THREE6.Vector3();
  markReady() {
    this.startBtn.setAttribute("data-gate", "ready");
    this.startBtn.textContent = "JOGAR";
  }
  setMutedIcon(muted) {
    this.soundOnIcon.style.display = muted ? "none" : "block";
    this.soundOffIcon.style.display = muted ? "block" : "none";
  }
  showTitle() {
    this.titleOverlay.classList.remove("hidden");
    this.gameoverOverlay.classList.add("hidden");
    this.armoryOverlay.classList.add("hidden");
    this.hudEl.classList.remove("visible");
    this.playerHpEl.style.display = "none";
    for (const g of this.gateHpEls) g.root.style.display = "none";
    for (const b of this.towerBadges) b.style.display = "none";
  }
  showPlaying() {
    this.titleOverlay.classList.add("hidden");
    this.gameoverOverlay.classList.add("hidden");
    this.hudEl.classList.add("visible");
    this.playerHpEl.style.display = "block";
  }
  showGameOver(level, kills, totalCoins) {
    this.goLevelEl.textContent = String(level);
    this.goKillsEl.textContent = String(kills);
    this.goCoinsEl.textContent = String(totalCoins);
    this.armoryOverlay.classList.add("hidden");
    this.benchPanelEl.classList.remove("show");
    this.gameoverOverlay.classList.remove("hidden");
  }
  showWaveBanner(text) {
    this.waveBannerEl.textContent = text;
    this.waveBannerEl.classList.add("show");
    this.bannerTimer = 2.4;
  }
  setJoystickVisual(active, ox, oy, dx, dy) {
    if (!active) {
      this.joyRing.style.display = "none";
      return;
    }
    this.joyRing.style.display = "block";
    this.joyRing.style.left = `${ox}px`;
    this.joyRing.style.top = `${oy}px`;
    this.joyKnob.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
  }
  updateHud(snap, unlockedWeapons, dmgCost, dmgMax, frCost, frMax, showBench) {
    this.coinsEl.textContent = String(snap.coins);
    this.gemsEl.textContent = String(snap.gems);
    this.biomeEl.textContent = snap.biome === "desert" ? "Deserto" : "Plan\xEDcie";
    this.biomeEl.classList.toggle("desert", snap.biome === "desert");
    this.waveCurEl.textContent = String(snap.level);
    this.waveNextEl.textContent = String(snap.level + 1);
    this.waveLabelEl.textContent = snap.missionPhase === "escape" ? "Fuga!" : `Onda ${snap.level}`;
    const pct = snap.waveTotal > 0 ? Math.min(100, snap.waveKilled / snap.waveTotal * 100) : 0;
    this.waveFillEl.style.width = `${pct.toFixed(1)}%`;
    this.missionPillEl.classList.remove("escape", "ready", "arsenal");
    if (snap.missionPhase === "escape") {
      this.missionPillEl.textContent = "Fuja dos zumbis e entre no abrigo!";
      this.missionPillEl.classList.add("escape");
    } else if (snap.missionPhase === "defend_room") {
      if (snap.coins >= ARSENAL_UNLOCK_COST) {
        this.missionPillEl.textContent = "Pise no painel \xE0 direita para abrir o Arsenal!";
        this.missionPillEl.classList.add("ready");
      } else {
        this.missionPillEl.textContent = `Mate zumbis e junte moedas (${snap.coins}/${ARSENAL_UNLOCK_COST})`;
      }
    } else {
      this.missionPillEl.textContent = "Arsenal liberado! Compre armas e defenda a base!";
      this.missionPillEl.classList.add("arsenal");
    }
    this.armoryWrapEl.style.display = snap.arsenalUnlocked ? "flex" : "none";
    const canBuyAny = WEAPONS.some(
      (w) => !unlockedWeapons.includes(w.id) && (w.currency === "coins" ? snap.coins >= w.cost : snap.gems >= w.cost)
    );
    this.armoryDotEl.classList.toggle("show", canBuyAny);
    this.benchPanelEl.classList.toggle("show", showBench && snap.screen === "playing" && !snap.armoryOpen);
    if (showBench) {
      this.dmgLvlEl.textContent = `N\xEDvel ${snap.damageLevel}`;
      this.dmgCostEl.textContent = dmgMax ? "M\xC1XIMO" : `\u{1FA99} ${dmgCost}`;
      this.dmgCostEl.classList.toggle("max", dmgMax);
      this.dmgCardBtn.classList.toggle("disabled", dmgMax || snap.coins < dmgCost);
      this.frLvlEl.textContent = `N\xEDvel ${snap.fireRateLevel}`;
      this.frCostEl.textContent = frMax ? "M\xC1XIMO" : `\u{1FA99} ${frCost}`;
      this.frCostEl.classList.toggle("max", frMax);
      this.frCardBtn.classList.toggle("disabled", frMax || snap.coins < frCost);
    }
  }
  openArmory(snap, unlocked) {
    this.selectedWeaponId = snap.equippedWeapon;
    this.armoryOverlay.classList.remove("hidden");
    this.renderArmory(snap, unlocked);
  }
  closeArmory() {
    this.armoryOverlay.classList.add("hidden");
  }
  renderArmory(snap, unlocked) {
    const def = WEAPONS.find((w) => w.id === this.selectedWeaponId) ?? WEAPONS[0];
    this.armoryWName.textContent = def.name;
    this.armoryWDmg.textContent = String(Math.round(def.damage * (1 + (snap.damageLevel - 1) * 0.22)));
    this.armoryWFr.textContent = `${(def.fireRate * (1 + (snap.fireRateLevel - 1) * 0.14)).toFixed(1)}/s`;
    this.armoryWDesc.textContent = def.desc;
    const isOwned = unlocked.includes(def.id);
    const isEquipped = snap.equippedWeapon === def.id;
    const canAfford = def.currency === "coins" ? snap.coins >= def.cost : snap.gems >= def.cost;
    this.armoryActionBtn.className = "weapon-action-btn";
    if (isEquipped) {
      this.armoryActionBtn.classList.add("equipped");
      this.armoryActionBtn.textContent = "EQUIPADA";
    } else if (isOwned) {
      this.armoryActionBtn.classList.add("equip");
      this.armoryActionBtn.textContent = "EQUIPAR";
    } else if (canAfford) {
      this.armoryActionBtn.classList.add(def.currency === "gems" ? "buy-gem" : "buy");
      this.armoryActionBtn.textContent = `DESBLOQUEAR (${def.currency === "gems" ? "\u{1F48E}" : "\u{1FA99}"} ${def.cost})`;
    } else {
      this.armoryActionBtn.classList.add("locked");
      this.armoryActionBtn.textContent = `PRECISA ${def.currency === "gems" ? "\u{1F48E}" : "\u{1FA99}"} ${def.cost}`;
    }
    this.drawArmoryCharacterPreview(def);
    this.armoryGrid.innerHTML = "";
    for (const w of WEAPONS) {
      const owned = unlocked.includes(w.id);
      const eq = snap.equippedWeapon === w.id;
      const btn = document.createElement("button");
      btn.className = "weapon-slot";
      if (w.id === this.selectedWeaponId) btn.classList.add("selected");
      if (eq) btn.classList.add("equipped-mark");
      const iconEmoji = w.id === "rifle" ? "\u{1F52B}" : w.id === "shotgun" ? "\u{1F4A5}" : w.id === "smg" ? "\u26A1" : w.id === "flamethrower" ? "\u{1F525}" : "\u{1F680}";
      btn.innerHTML = `
        <div style="font-size:28px;line-height:1">${owned ? iconEmoji : "\u{1F512}"}</div>
        <div class="weapon-slot-name">${w.name}</div>
        <div class="weapon-slot-tag ${owned ? "owned" : ""}">${eq ? "Em uso" : owned ? "Liberada" : (w.currency === "gems" ? "\u{1F48E} " : "\u{1FA99} ") + w.cost}</div>
      `;
      btn.addEventListener("click", () => {
        this.selectedWeaponId = w.id;
        this.renderArmory(snap, unlocked);
      });
      this.armoryGrid.appendChild(btn);
    }
  }
  drawArmoryCharacterPreview(weapon) {
    const ctx = this.armoryPreview.getContext("2d");
    const w = this.armoryPreview.width;
    const h = this.armoryPreview.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "rgba(0,0,0,0.22)";
    ctx.beginPath();
    ctx.ellipse(w * 0.45, h * 0.85, 42, 12, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#149eff";
    ctx.strokeStyle = "#0a5ca8";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.roundRect(74, 134, 18, 48, 9);
    ctx.roundRect(102, 134, 18, 48, 9);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.roundRect(72, 82, 50, 62, 22);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(97, 56, 24, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "rgba(255,255,255,0.38)";
    ctx.beginPath();
    ctx.ellipse(90, 48, 8, 5, -0.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.save();
    ctx.translate(105, 108);
    ctx.fillStyle = weapon.color;
    ctx.strokeStyle = "#18202c";
    ctx.lineWidth = 3.5;
    if (weapon.id === "rocket") {
      ctx.beginPath();
      ctx.roundRect(-18, -14, 90, 22, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#ffe047";
      ctx.fillRect(62, -16, 14, 26);
    } else if (weapon.id === "flamethrower") {
      ctx.beginPath();
      ctx.roundRect(-10, -8, 76, 14, 5);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#4aa642";
      ctx.beginPath();
      ctx.roundRect(8, 4, 34, 16, 6);
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.roundRect(-12, -10, 68, 16, 5);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#2d3748";
      ctx.fillRect(46, -7, 32, 8);
      ctx.fillRect(16, 4, 12, 18);
    }
    ctx.restore();
    ctx.fillStyle = "#149eff";
    ctx.strokeStyle = "#0a5ca8";
    ctx.beginPath();
    ctx.roundRect(84, 96, 36, 15, 7);
    ctx.fill();
    ctx.stroke();
  }
  spawnPopup(wx, wy, wz, text, variant = "coin") {
    if (variant === "coin" || variant === "gem") {
      const m = text.match(/^\+(\d+)/);
      if (m) {
        const addVal = parseInt(m[1], 10);
        const existing = this.popups.find((p) => p.el.classList.contains(variant) && p.age < 0.55);
        if (existing) {
          const prevMatch = existing.el.textContent?.match(/^\+(\d+)/);
          const total = (prevMatch ? parseInt(prevMatch[1], 10) : 0) + addVal;
          existing.el.textContent = variant === "gem" ? `+${total} \u{1F48E}` : `+${total}`;
          existing.wx = wx;
          existing.wz = wz;
          existing.age = 0;
          return;
        }
      }
    }
    if (this.popups.length > 18) {
      const oldest = this.popups.shift();
      oldest.el.remove();
    }
    const offsetX = variant === "coin" ? -0.9 : variant === "gem" ? 1.15 : 0;
    let adjustedY = wy;
    for (const p of this.popups) {
      if (Math.hypot(p.wx - (wx + offsetX), p.wz - wz) < 2.2) {
        adjustedY = Math.max(adjustedY, p.wy + 1.35);
      }
    }
    const el = document.createElement("div");
    el.className = `float-popup ${variant}`;
    el.textContent = text;
    this.worldUiEl.appendChild(el);
    this.popups.push({ el, wx: wx + offsetX, wy: adjustedY, wz, age: 0, maxAge: 0.78 });
  }
  updateWorldOverlays(dt, camera, playerPos, playerHp, playerMaxHp, gates, towers) {
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (this.bannerTimer > 0) {
      this.bannerTimer -= dt;
      if (this.bannerTimer <= 0) this.waveBannerEl.classList.remove("show");
    }
    const project = (x, y, z) => {
      this.tmpVec.set(x, y, z).project(camera);
      return {
        sx: (this.tmpVec.x * 0.5 + 0.5) * w,
        sy: (-this.tmpVec.y * 0.5 + 0.5) * h,
        inFront: this.tmpVec.z < 1
      };
    };
    const pProj = project(playerPos.x, 2.25, playerPos.z);
    if (pProj.inFront && this.hudEl.classList.contains("visible")) {
      this.playerHpEl.style.display = "block";
      this.playerHpEl.style.left = `${pProj.sx}px`;
      this.playerHpEl.style.top = `${pProj.sy}px`;
      this.playerHpFill.style.width = `${Math.max(0, Math.min(100, playerHp / playerMaxHp * 100))}%`;
    } else {
      this.playerHpEl.style.display = "none";
    }
    gates.forEach((g, idx) => {
      const el = this.gateHpEls[idx];
      if (!el) return;
      if (!g.broken && g.hp < g.maxHp && this.hudEl.classList.contains("visible")) {
        const gp = project(g.x, 2.45, g.z);
        el.root.style.display = gp.inFront ? "block" : "none";
        el.root.style.left = `${gp.sx}px`;
        el.root.style.top = `${gp.sy}px`;
        el.fill.style.width = `${Math.max(0, g.hp / g.maxHp * 100)}%`;
      } else {
        el.root.style.display = "none";
      }
    });
    towers.forEach((t, idx) => {
      const badge = this.towerBadges[idx];
      if (!badge) return;
      if (t.built && this.hudEl.classList.contains("visible")) {
        const tp = project(t.x, 3.35, t.z);
        badge.style.display = tp.inFront ? "block" : "none";
        badge.style.left = `${tp.sx}px`;
        badge.style.top = `${tp.sy}px`;
        badge.textContent = String(t.level);
      } else {
        badge.style.display = "none";
      }
    });
    const minPopupTop = this.bannerTimer > 0 ? h < 450 ? 164 : 185 : 115;
    for (let i = this.popups.length - 1; i >= 0; i--) {
      const p = this.popups[i];
      p.age += dt;
      if (p.age >= p.maxAge) {
        p.el.remove();
        this.popups.splice(i, 1);
        continue;
      }
      const t = p.age / p.maxAge;
      const proj = project(p.wx, p.wy + t * 1.1, p.wz);
      p.el.style.left = `${proj.sx}px`;
      p.el.style.top = `${Math.max(minPopupTop, proj.sy)}px`;
      p.el.style.opacity = String(1 - t * t);
    }
  }
};

// src/main.ts
var SAVE_KEY = "bastiao_azul_v2";
var DEFAULT_SAVE = {
  bestLevel: 1,
  unlockedWeapons: ["rifle"],
  equippedWeapon: "rifle",
  gems: 4
};
var MAX_STAT_LEVEL = 8;
async function main() {
  const canvas = document.getElementById("game-canvas");
  const renderer = new THREE7.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.outputColorSpace = THREE7.SRGBColorSpace;
  renderer.toneMapping = THREE7.AgXToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE7.PCFShadowMap;
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
  });
  const scene = new THREE7.Scene();
  const sceneFog = new THREE7.Fog("#bfe9ff", 42, 105);
  scene.fog = sceneFog;
  const pmrem = new THREE7.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = envTex;
  scene.environmentIntensity = 0.52;
  pmrem.dispose();
  const camera = new THREE7.PerspectiveCamera(46, window.innerWidth / window.innerHeight, 0.5, 190);
  camera.position.set(0, 17.5, 29.5);
  camera.lookAt(0, 0.5, 12);
  const hemiLight = new THREE7.HemisphereLight(15792639, 6063426, 1.32);
  scene.add(hemiLight);
  const sunLight = new THREE7.DirectionalLight(16774358, 2.45);
  sunLight.position.set(14, 26, 28);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.camera.near = 4;
  sunLight.shadow.camera.far = 75;
  const shadowSpan = 22;
  sunLight.shadow.camera.left = -shadowSpan;
  sunLight.shadow.camera.right = shadowSpan;
  sunLight.shadow.camera.top = shadowSpan;
  sunLight.shadow.camera.bottom = -shadowSpan;
  sunLight.shadow.bias = -6e-4;
  sunLight.shadow.normalBias = 0.02;
  scene.add(sunLight);
  scene.add(sunLight.target);
  const rimLight = new THREE7.DirectionalLight(10213119, 0.62);
  rimLight.position.set(-16, 14, -14);
  scene.add(rimLight);
  const audio = new GameAudio();
  const physics = new PhysicsWorld();
  const loader = new GLTFLoader();
  const loadGlb = (url) => loader.loadAsync(url);
  const [saved, , , playerGltf, enemyGltf, sentryGltf, benchGltf, weaponsGltf, propsGltf] = await Promise.all([
    loadState(SAVE_KEY, DEFAULT_SAVE),
    audio.preload(),
    physics.init(),
    loadGlb("assets/models/player.glb"),
    loadGlb("assets/models/enemy.glb"),
    loadGlb("assets/models/sentry_tower.glb"),
    loadGlb("assets/models/upgrade_bench.glb"),
    loadGlb("assets/models/weapons.glb"),
    loadGlb("assets/models/env_props.glb")
  ]);
  const weaponMap = {};
  for (const w of WEAPONS) {
    const obj = weaponsGltf.scene.getObjectByName(w.modelName);
    if (obj) weaponMap[w.modelName] = obj;
  }
  const envTemplates = {
    pine: propsGltf.scene.getObjectByName("pine_tree"),
    rock: propsGltf.scene.getObjectByName("rock_prop"),
    cactus: propsGltf.scene.getObjectByName("cactus_prop"),
    bench: benchGltf.scene
  };
  const entityTemplates = {
    player: playerGltf.scene,
    enemy: enemyGltf.scene,
    sentry: sentryGltf.scene,
    weapons: weaponMap,
    coin: propsGltf.scene.getObjectByName("coin_prop"),
    gem: propsGltf.scene.getObjectByName("gem_prop")
  };
  const world = new GameWorld(envTemplates);
  scene.add(world.group);
  const entities = new EntityManager(entityTemplates, world.towerPositions);
  scene.add(entities.group);
  scene.add(physics.group);
  physics.syncStaticWalls(world.walls);
  physics.setDynamicBarrier("arsenal_door", world.arsenalDoorAABB);
  for (const g of world.gates) {
    physics.setDynamicBarrier(g.id, g.aabb);
  }
  physics.spawnInitialProps();
  let screen = "title";
  let missionPhase = "escape";
  let paused = false;
  let armoryOpen = false;
  let armoryPadCooldown = 0;
  let level = 1;
  let biome = "grass";
  let coins = 10;
  let totalCoinsEarned = 10;
  let gems = saved.gems ?? 4;
  let kills = 0;
  let score = 0;
  let damageLevel = 1;
  let fireRateLevel = 1;
  let unlockedWeapons = Array.isArray(saved.unlockedWeapons) && saved.unlockedWeapons.length > 0 ? [...saved.unlockedWeapons] : ["rifle"];
  let equippedWeapon = unlockedWeapons.includes(saved.equippedWeapon) ? saved.equippedWeapon : "rifle";
  entities.equipWeapon(equippedWeapon);
  let waveTotal = 8;
  let waveSpawned = 0;
  let waveKilled = 0;
  let spawnTimer = 0.6;
  let waveClearPause = 0;
  let screenShake = 0;
  let onBenchPad = false;
  let elapsed = 0;
  const getDmgCost = () => 35 + (damageLevel - 1) * 30;
  const getFrCost = () => 35 + (fireRateLevel - 1) * 30;
  const getActiveWeapon = () => WEAPONS.find((w) => w.id === equippedWeapon) ?? WEAPONS[0];
  const buildSnapshot = () => ({
    screen,
    missionPhase,
    entranceGateClosed: world.entranceGateClosed,
    arsenalUnlocked: world.arsenalUnlocked,
    score,
    lives: entities.playerHp > 0 ? 1 : 0,
    level,
    biome,
    coins,
    gems,
    kills,
    waveKilled,
    waveTotal,
    damageLevel,
    fireRateLevel,
    towersBuilt: entities.towers.filter((t) => t.built).length,
    equippedWeapon,
    armoryOpen,
    player: {
      x: Number(entities.playerX.toFixed(2)),
      z: Number(entities.playerZ.toFixed(2)),
      hp: Math.round(entities.playerHp),
      maxHp: entities.playerMaxHp
    }
  });
  const persistProgress = () => {
    void saveState(SAVE_KEY, {
      bestLevel: Math.max(saved.bestLevel ?? 1, level),
      unlockedWeapons,
      equippedWeapon,
      gems
    });
  };
  registerAutoSave(
    () => ({
      bestLevel: Math.max(saved.bestLevel ?? 1, level),
      unlockedWeapons,
      equippedWeapon,
      gems
    }),
    { key: SAVE_KEY }
  );
  const ui = new GameUI({
    onStart: () => startGame(),
    onRestart: () => restartGame(),
    onToggleMute: () => {
      audio.unlockAndStartBgm();
      return audio.toggleMute();
    },
    onOpenArmory: () => {
      if (screen !== "playing" || !world.arsenalUnlocked) return;
      audio.play("ui_click");
      armoryOpen = true;
      ui.openArmory(buildSnapshot(), unlockedWeapons);
    },
    onCloseArmory: () => {
      audio.play("ui_click");
      armoryOpen = false;
      armoryPadCooldown = 1.6;
      ui.closeArmory();
    },
    onSelectOrBuyWeapon: (id) => {
      const def = WEAPONS.find((w) => w.id === id);
      if (!def) return;
      if (unlockedWeapons.includes(id)) {
        equippedWeapon = id;
        entities.equipWeapon(id);
        audio.play("ui_click");
        persistProgress();
        ui.renderArmory(buildSnapshot(), unlockedWeapons);
        return;
      }
      if (def.currency === "coins" && coins >= def.cost) {
        coins -= def.cost;
        unlockedWeapons.push(id);
        equippedWeapon = id;
        entities.equipWeapon(id);
        audio.play("build");
        persistProgress();
        ui.renderArmory(buildSnapshot(), unlockedWeapons);
      } else if (def.currency === "gems" && gems >= def.cost) {
        gems -= def.cost;
        unlockedWeapons.push(id);
        equippedWeapon = id;
        entities.equipWeapon(id);
        audio.play("gem");
        persistProgress();
        ui.renderArmory(buildSnapshot(), unlockedWeapons);
      }
    },
    onUpgradeDamage: () => {
      if (damageLevel >= MAX_STAT_LEVEL) return;
      const cost = getDmgCost();
      if (coins < cost) return;
      coins -= cost;
      damageLevel++;
      audio.play("build");
      ui.spawnPopup(entities.playerX, 2.3, entities.playerZ, "DANO +1!", "info");
    },
    onUpgradeFireRate: () => {
      if (fireRateLevel >= MAX_STAT_LEVEL) return;
      const cost = getFrCost();
      if (coins < cost) return;
      coins -= cost;
      fireRateLevel++;
      audio.play("build");
      ui.spawnPopup(entities.playerX, 2.3, entities.playerZ, "CAD\xCANCIA +1!", "info");
    }
  });
  ui.setMutedIcon(audio.isMuted());
  const keys = /* @__PURE__ */ new Set();
  window.addEventListener("keydown", (e) => {
    keys.add(e.code);
    if (e.code === "KeyB" && screen === "playing" && world.arsenalUnlocked) {
      if (armoryOpen) {
        armoryOpen = false;
        armoryPadCooldown = 1;
        ui.closeArmory();
      } else {
        armoryOpen = true;
        ui.openArmory(buildSnapshot(), unlockedWeapons);
      }
    }
    if (e.code === "Escape" && armoryOpen) {
      armoryOpen = false;
      armoryPadCooldown = 1;
      ui.closeArmory();
    }
  });
  window.addEventListener("keyup", (e) => keys.delete(e.code));
  let joyActive = false;
  let joyPointerId = -1;
  let joyOriginX = 0;
  let joyOriginY = 0;
  let joyVecX = 0;
  let joyVecZ = 0;
  const JOY_MAX_R = 46;
  canvas.addEventListener("pointerdown", (e) => {
    if (screen !== "playing" || armoryOpen) return;
    audio.unlockAndStartBgm();
    joyActive = true;
    joyPointerId = e.pointerId;
    joyOriginX = e.clientX;
    joyOriginY = e.clientY;
    joyVecX = 0;
    joyVecZ = 0;
    ui.setJoystickVisual(true, joyOriginX, joyOriginY, 0, 0);
  });
  window.addEventListener("pointermove", (e) => {
    if (!joyActive || e.pointerId !== joyPointerId) return;
    const dx = e.clientX - joyOriginX;
    const dy = e.clientY - joyOriginY;
    const len = Math.hypot(dx, dy);
    const clamped = Math.min(len, JOY_MAX_R);
    const nx = len > 4 ? dx / len * (clamped / JOY_MAX_R) : 0;
    const ny = len > 4 ? dy / len * (clamped / JOY_MAX_R) : 0;
    joyVecX = nx;
    joyVecZ = ny;
    ui.setJoystickVisual(true, joyOriginX, joyOriginY, nx * JOY_MAX_R, ny * JOY_MAX_R);
  });
  const endJoy = (e) => {
    if (!joyActive || e.pointerId !== joyPointerId) return;
    joyActive = false;
    joyPointerId = -1;
    joyVecX = 0;
    joyVecZ = 0;
    ui.setJoystickVisual(false, 0, 0, 0, 0);
  };
  window.addEventListener("pointerup", endJoy);
  window.addEventListener("pointercancel", endJoy);
  function getMoveInput() {
    let ix = joyVecX;
    let iz = joyVecZ;
    if (keys.has("KeyW") || keys.has("ArrowUp")) iz -= 1;
    if (keys.has("KeyS") || keys.has("ArrowDown")) iz += 1;
    if (keys.has("KeyA") || keys.has("ArrowLeft")) ix -= 1;
    if (keys.has("KeyD") || keys.has("ArrowRight")) ix += 1;
    const pads = navigator.getGamepads?.();
    if (pads) {
      for (const gp of pads) {
        if (!gp) continue;
        const ax = gp.axes[0] ?? 0;
        const ay = gp.axes[1] ?? 0;
        if (Math.hypot(ax, ay) > 0.18) {
          ix += ax;
          iz += ay;
          break;
        }
      }
    }
    const len = Math.hypot(ix, iz);
    if (len > 1) {
      ix /= len;
      iz /= len;
    }
    return { x: ix, z: iz };
  }
  function startEscapePhase() {
    missionPhase = "escape";
    level = 1;
    biome = "grass";
    world.setBiome("grass", sceneFog);
    entities.playerX = 0;
    entities.playerZ = 16;
    entities.playerAngle = 0;
    waveTotal = 8;
    waveSpawned = 0;
    waveKilled = 0;
    const chaserCoords = [
      [-1.8, 21],
      [0.2, 22],
      [2.1, 21.2],
      [-0.9, 23.8],
      [1.4, 24]
    ];
    for (const [cx, cz] of chaserCoords) {
      entities.spawnEnemy("normal", cx, cz, 0, 1, true);
    }
    ui.showWaveBanner("CORRA PARA O ABRIGO!");
  }
  function triggerEnterSafeRoom() {
    if (missionPhase !== "escape") return;
    missionPhase = "defend_room";
    world.closeEntranceGate();
    physics.setDynamicBarrier("entrance_gate", world.entranceGateAABB);
    audio.play("gate_break", { volume: 0.6, rate: 0.72 });
    screenShake = Math.max(screenShake, 0.34);
    ui.showWaveBanner("PORT\xC3O FECHADO! DERROTE OS ZUMBIS!");
    ui.spawnPopup(0, 2.6, 5.6, "PORT\xC3O TRANCADO!", "info");
    for (let i = entities.enemies.length - 1; i >= 0; i--) {
      const e = entities.enemies[i];
      if (e.isChaser && e.z > ROOM1_MAX_Z - 0.2) {
        entities.removeEnemy(i);
      } else {
        e.isChaser = false;
      }
    }
    level = 1;
    waveTotal = 8;
    waveSpawned = 0;
    waveKilled = 0;
    spawnTimer = 0.4;
  }
  function configureWave(lvl) {
    level = lvl;
    const nextBiome = Math.floor((lvl - 1) / 3) % 2 === 1 ? "desert" : "grass";
    biome = nextBiome;
    world.setBiome(biome, sceneFog);
    waveTotal = 9 + lvl * 4;
    waveSpawned = 0;
    waveKilled = 0;
    spawnTimer = 0.65;
    ui.showWaveBanner(biome === "desert" && lvl % 3 === 1 ? `DESERTO \u2022 ONDA ${lvl}` : `ONDA ${lvl}`);
  }
  function startGame() {
    audio.unlockAndStartBgm();
    audio.play("ui_click");
    screen = "playing";
    armoryOpen = false;
    ui.showPlaying();
    startEscapePhase();
    syncWindowGame();
  }
  function restartGame() {
    audio.unlockAndStartBgm();
    audio.play("ui_click");
    entities.resetAll();
    world.resetWorld();
    physics.setDynamicBarrier("entrance_gate", null);
    physics.setDynamicBarrier("arsenal_door", world.arsenalDoorAABB);
    for (const g of world.gates) {
      physics.setDynamicBarrier(g.id, g.aabb);
    }
    physics.spawnInitialProps();
    const towerCosts = [45, 65, 95];
    for (const pad of world.pads) {
      pad.progress = 0;
      pad.maxed = false;
      if (pad.id.startsWith("pad_tower_")) {
        pad.kind = "tower";
        pad.label = "Torre";
        pad.cost = towerCosts[pad.targetIndex] ?? 80;
      } else if (pad.id.startsWith("pad_gate_")) {
        pad.cost = 35;
        pad.label = "Port\xE3o";
      } else if (pad.id === "pad_unlock_arsenal") {
        pad.hidden = false;
        pad.cost = ARSENAL_UNLOCK_COST;
      }
      pad.lastKey = "";
    }
    coins = 10;
    totalCoinsEarned = 10;
    kills = 0;
    score = 0;
    damageLevel = 1;
    fireRateLevel = 1;
    waveClearPause = 0;
    screen = "playing";
    armoryOpen = false;
    ui.showPlaying();
    startEscapePhase();
    syncWindowGame();
  }
  function spawnWaveEnemy() {
    const availableGates = world.arsenalUnlocked ? [0, 1, 2] : [0];
    const gateIdx = availableGates[waveSpawned % availableGates.length];
    const gate = world.gates[gateIdx];
    const dist = 4.5 + Math.random() * 4;
    const spread = (Math.random() - 0.5) * 3.2;
    const sx = gate.x + gate.spawnDirX * dist + (gate.spawnDirZ !== 0 ? spread : 0);
    const sz = gate.z + gate.spawnDirZ * dist + (gate.spawnDirX !== 0 ? spread : 0);
    let kind = "normal";
    if (waveSpawned === waveTotal - 1 && level >= 2) {
      kind = "brute";
    } else if (level >= 3 && waveSpawned % 6 === 5) {
      kind = "brute";
    } else if (level >= 2 && waveSpawned % 4 === 2) {
      kind = "runner";
    }
    entities.spawnEnemy(kind, sx, sz, gateIdx, level, false);
    waveSpawned++;
  }
  function damageEnemy(idx, dmg, knockX, knockZ) {
    const e = entities.enemies[idx];
    if (!e) return;
    e.hp -= dmg;
    e.hitFlash = 1;
    e.vx += knockX;
    e.vz += knockZ;
    e.staggerTilt = Math.min(0.55, e.staggerTilt + 0.32);
    entities.spawnHitSparks(e.x, 1, e.z, 4, true);
    audio.play("hit", { volume: 0.4, jitter: 0.15, minGapMs: 55 });
    if (e.hp <= 0) {
      const ex = e.x;
      const ez = e.z;
      const dropCoins = e.coinDrop;
      const dropGem = Math.random() < e.gemChance;
      const isBrute = e.kind === "brute";
      const wasChaser = Boolean(e.isChaser);
      entities.removeEnemy(idx);
      kills++;
      if (!wasChaser) waveKilled++;
      score += isBrute ? 50 : 15;
      physics.spawnDebrisBurst(
        ex,
        0.75,
        ez,
        isBrute ? "brute" : "zombie",
        isBrute ? 8 : 5,
        knockX * 0.45,
        knockZ * 0.45
      );
      if (isBrute) {
        entities.spawnExplosion(ex, ez, 2.5);
        physics.applyExplosionImpulse(ex, ez, 4.5, 8);
        audio.play("explosion", { volume: 0.55 });
        screenShake = Math.max(screenShake, 0.35);
      }
      const coinCount = isBrute ? 5 : 2;
      const perCoin = Math.max(1, Math.round(dropCoins / coinCount));
      for (let c = 0; c < coinCount; c++) {
        entities.spawnPickup("coin", ex, ez, perCoin, entities.playerX, entities.playerZ);
      }
      if (dropGem) {
        entities.spawnPickup("gem", ex, ez, isBrute ? 3 : 1, entities.playerX, entities.playerZ);
      }
    }
  }
  function triggerBarrelExplosion(bx, bz) {
    entities.spawnExplosion(bx, bz, 3.8);
    physics.applyExplosionImpulse(bx, bz, 5.5, 11);
    audio.play("explosion", { volume: 0.65 });
    screenShake = Math.max(screenShake, 0.42);
    ui.spawnPopup(bx, 2, bz, "BOOM!", "info");
    for (let k = entities.enemies.length - 1; k >= 0; k--) {
      const ek = entities.enemies[k];
      const d = Math.hypot(ek.x - bx, ek.z - bz);
      if (d <= 4.2) {
        const nx = (ek.x - bx) / Math.max(0.1, d);
        const nz = (ek.z - bz) / Math.max(0.1, d);
        damageEnemy(k, 85, nx * 9, nz * 9);
      }
    }
  }
  function findNearestEnemy(x, z, maxRange) {
    let bestIdx = -1;
    let bestDistSq = maxRange * maxRange;
    for (let i = 0; i < entities.enemies.length; i++) {
      const e = entities.enemies[i];
      const dx = e.x - x;
      const dz = e.z - z;
      const dSq = dx * dx + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestIdx = i;
      }
    }
    return bestIdx;
  }
  function handlePadAction(pad) {
    if (pad.kind === "unlock_room") {
      if (world.arsenalUnlocked || coins < pad.cost) return;
      coins -= pad.cost;
      missionPhase = "arsenal_unlocked";
      world.unlockArsenalRoom();
      physics.setDynamicBarrier("arsenal_door", null);
      audio.play("level_up", { volume: 0.72 });
      screenShake = Math.max(screenShake, 0.38);
      entities.spawnHitSparks(6.5, 1.3, 0.7, 14, false);
      ui.showWaveBanner("SALA DO ARSENAL DESBLOQUEADA!");
      ui.spawnPopup(6.5, 2.5, 0.7, "ARSENAL ABERTO!", "info");
      pad.progress = 0;
      persistProgress();
      return;
    }
    if (pad.kind === "arsenal") {
      if (!world.arsenalUnlocked || armoryPadCooldown > 0) return;
      audio.play("ui_click");
      armoryOpen = true;
      pad.progress = 0;
      ui.openArmory(buildSnapshot(), unlockedWeapons);
      return;
    }
    if (pad.kind === "tower") {
      if (coins < pad.cost) return;
      coins -= pad.cost;
      entities.buildOrUpgradeTower(pad.targetIndex);
      pad.kind = "upgrade_tower";
      pad.label = "Melhorar";
      pad.cost = 85 + pad.targetIndex * 15;
      pad.progress = 0;
      audio.play("build");
      ui.spawnPopup(pad.x, 2.2, pad.z, "TORRE CONSTRU\xCDDA!", "info");
    } else if (pad.kind === "upgrade_tower") {
      const tower = entities.towers[pad.targetIndex];
      if (!tower || tower.level >= 4 || coins < pad.cost) return;
      coins -= pad.cost;
      entities.buildOrUpgradeTower(pad.targetIndex);
      pad.cost = Math.round(pad.cost * 1.65);
      pad.progress = 0;
      if (tower.level >= 4) pad.maxed = true;
      audio.play("build");
      ui.spawnPopup(tower.x, 3, tower.z, `TORRE NV.${tower.level}!`, "info");
    } else if (pad.kind === "gate") {
      const gate = world.gates[pad.targetIndex];
      if (!gate || coins < pad.cost) return;
      coins -= pad.cost;
      if (gate.broken || gate.hp < gate.maxHp) {
        gate.broken = false;
        gate.hp = gate.maxHp;
        physics.setDynamicBarrier(gate.id, gate.aabb);
        ui.spawnPopup(gate.x, 2.3, gate.z, "PORT\xC3O REPARADO!", "heal");
      } else {
        gate.level++;
        gate.maxHp += 100;
        gate.hp = gate.maxHp;
        pad.cost += 25;
        ui.spawnPopup(gate.x, 2.3, gate.z, `PORT\xC3O NV.${gate.level}!`, "info");
      }
      pad.progress = 0;
      audio.play("build");
    } else if (pad.kind === "heal") {
      if (entities.playerHp >= entities.playerMaxHp || coins < pad.cost) return;
      coins -= pad.cost;
      entities.playerHp = entities.playerMaxHp;
      pad.progress = 0;
      audio.play("build");
      ui.spawnPopup(entities.playerX, 2.4, entities.playerZ, "+VIDA CHEIA!", "heal");
    }
  }
  function stepSimulation(dt) {
    elapsed += dt;
    world.update(dt, elapsed);
    if (screen !== "playing" || paused || armoryOpen) {
      if (screen === "title") {
        entities.updatePlayerAnimation(dt, 0);
        physics.step(dt);
      }
      return;
    }
    if (armoryPadCooldown > 0) armoryPadCooldown = Math.max(0, armoryPadCooldown - dt);
    const move = getMoveInput();
    const moveMag = Math.hypot(move.x, move.z);
    const playerSpeed = missionPhase === "escape" ? 8.2 : 7.6;
    if (moveMag > 0.05) {
      entities.playerX += move.x * playerSpeed * dt;
      entities.playerZ += move.z * playerSpeed * dt;
      const resolved = world.resolveCircleCollisions(entities.playerX, entities.playerZ, 0.48, true);
      entities.playerX = resolved.x;
      entities.playerZ = resolved.z;
      if (missionPhase === "escape") {
        entities.playerX = THREE7.MathUtils.clamp(entities.playerX, -5.8, 5.8);
        entities.playerZ = THREE7.MathUtils.clamp(entities.playerZ, ROOM1_MIN_Z + 0.8, 22);
      } else {
        const maxX = world.arsenalUnlocked ? ROOM2_MAX_X - 0.8 : ROOM1_MAX_X - 0.8;
        entities.playerX = THREE7.MathUtils.clamp(entities.playerX, ROOM1_MIN_X + 0.8, maxX);
        entities.playerZ = THREE7.MathUtils.clamp(entities.playerZ, ROOM1_MIN_Z + 0.8, ROOM1_MAX_Z - 0.8);
      }
      physics.pushPropsFromCircle(entities.playerX, entities.playerZ, 0.56, 4.2);
    }
    if (missionPhase === "escape" && entities.playerZ < ROOM1_MAX_Z - 1.2 && entities.playerX > ROOM1_MIN_X + 0.5 && entities.playerX < ROOM1_MAX_X - 0.5) {
      triggerEnterSafeRoom();
    }
    const weapon = getActiveWeapon();
    const effDamage = weapon.damage * (1 + (damageLevel - 1) * 0.22);
    const effFireRate = weapon.fireRate * (1 + (fireRateLevel - 1) * 0.14);
    const targetIdx = findNearestEnemy(entities.playerX, entities.playerZ, weapon.range);
    if (targetIdx !== -1) {
      const target = entities.enemies[targetIdx];
      const dx = target.x - entities.playerX;
      const dz = target.z - entities.playerZ;
      const desiredAngle = Math.atan2(-dx, -dz);
      let diff = desiredAngle - entities.playerAngle;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      entities.playerAngle += diff * Math.min(1, dt * 16);
      entities.playerFireCooldown -= dt;
      if (entities.playerFireCooldown <= 0) {
        entities.playerFireCooldown = 1 / effFireRate;
        const barrelX = entities.playerX - Math.sin(entities.playerAngle) * 0.85;
        const barrelZ = entities.playerZ - Math.cos(entities.playerAngle) * 0.85;
        for (let p = 0; p < weapon.pellets; p++) {
          const jitter = (Math.random() - 0.5) * weapon.spread;
          entities.spawnProjectile(barrelX, 0.96, barrelZ, entities.playerAngle + jitter, weapon, effDamage);
        }
        entities.triggerPlayerMuzzle(entities.playerAngle);
        audio.play(weapon.sfx, { volume: 0.45, jitter: 0.1, minGapMs: 55 });
      }
    } else if (moveMag > 0.08) {
      const moveAngle = Math.atan2(-move.x, -move.z);
      let diff = moveAngle - entities.playerAngle;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      entities.playerAngle += diff * Math.min(1, dt * 12);
    }
    entities.updatePlayerAnimation(dt, moveMag * playerSpeed, move.x, move.z);
    for (const tower of entities.towers) {
      if (!tower.built || !tower.root || !tower.gunnerPivot) continue;
      if (tower.popScale < 1) {
        tower.popScale = Math.min(1, tower.popScale + dt * 4.5);
        const bounce = 1 + Math.sin(tower.popScale * Math.PI) * 0.15;
        tower.root.scale.setScalar(tower.popScale * bounce);
      } else {
        tower.root.scale.setScalar(1);
      }
      if (tower.muzzleTimer > 0) {
        tower.muzzleTimer -= dt;
        if (tower.muzzleTimer <= 0 && tower.muzzleFlash) tower.muzzleFlash.visible = false;
      }
      const range = 13.5 + tower.level * 1.2;
      const tIdx = findNearestEnemy(tower.x, tower.z, range);
      if (tIdx !== -1) {
        const te = entities.enemies[tIdx];
        const ang = Math.atan2(-(te.x - tower.x), -(te.z - tower.z));
        tower.gunnerPivot.rotation.y = ang;
        tower.fireCooldown -= dt;
        if (tower.fireCooldown <= 0) {
          tower.fireCooldown = 1 / (2.4 + tower.level * 0.95);
          const dmg = 11 + tower.level * 5;
          const bx = tower.x - Math.sin(ang) * 0.9;
          const bz = tower.z - Math.cos(ang) * 0.9;
          entities.spawnProjectile(bx, 2.35, bz, ang, WEAPONS[0], dmg);
          if (tower.muzzleFlash) {
            tower.muzzleFlash.visible = true;
            tower.muzzleFlash.rotation.z = Math.random() * Math.PI * 2;
          }
          tower.muzzleTimer = 0.05;
          audio.play("shoot_rifle", { volume: 0.24, rate: 1.18, jitter: 0.1, minGapMs: 75 });
        }
      }
    }
    onBenchPad = false;
    for (const pad of world.pads) {
      if (pad.hidden) continue;
      if (pad.requiresArsenal && !world.arsenalUnlocked) {
        world.refreshPadVisual(pad, false);
        continue;
      }
      const dist = Math.hypot(entities.playerX - pad.x, entities.playerZ - pad.z);
      const inside = dist < pad.radius;
      if (pad.kind === "gate") {
        const g = world.gates[pad.targetIndex];
        pad.label = g && (g.broken || g.hp < g.maxHp) ? "Reparar" : "Refor\xE7ar";
      }
      const canUse = pad.kind === "bench" ? true : pad.kind === "arsenal" ? armoryPadCooldown <= 0 : pad.kind === "heal" ? entities.playerHp < entities.playerMaxHp && coins >= pad.cost : !pad.maxed && coins >= pad.cost;
      if (inside && pad.kind === "bench") {
        onBenchPad = true;
        pad.progress = 1;
      } else if (inside && canUse) {
        const fillRate = pad.kind === "arsenal" ? 2.2 : 1.65;
        pad.progress = Math.min(1, pad.progress + dt * fillRate);
        if (pad.progress >= 1) {
          handlePadAction(pad);
        }
      } else {
        pad.progress = Math.max(0, pad.progress - dt * 2.5);
      }
      world.refreshPadVisual(pad, canUse);
    }
    if (missionPhase !== "escape") {
      if (waveSpawned < waveTotal) {
        spawnTimer -= dt;
        if (spawnTimer <= 0 && entities.enemies.length < 32) {
          spawnWaveEnemy();
          spawnTimer = Math.max(0.36, 1.1 - level * 0.07);
        }
      } else if (entities.enemies.length === 0) {
        entities.magnetizeAllPickups();
        if (waveClearPause <= 0) {
          waveClearPause = 2;
          const waveBonus = 25 + level * 10;
          coins += waveBonus;
          totalCoinsEarned += waveBonus;
          gems += 2;
          score += 100;
          audio.play("level_up", { volume: 0.65 });
          ui.spawnPopup(entities.playerX, 2.5, entities.playerZ, `+${waveBonus} MOEDAS!`, "coin");
          persistProgress();
        } else {
          waveClearPause -= dt;
          if (waveClearPause <= 0) {
            configureWave(level + 1);
          }
        }
      }
    }
    for (let i = 0; i < entities.enemies.length; i++) {
      const e = entities.enemies[i];
      const gate = world.gates[e.targetGateIdx];
      const insideBase = world.isInsideActiveCompound(e.x, e.z);
      let goalX = entities.playerX;
      let goalZ = entities.playerZ;
      let bashingGate = false;
      if (!e.isChaser && !insideBase) {
        if (!gate.broken) {
          goalX = gate.x + gate.spawnDirX * 0.85;
          goalZ = gate.z + gate.spawnDirZ * 0.85;
          const distGate = Math.hypot(goalX - e.x, goalZ - e.z);
          if (distGate < 1.15 + e.radius) {
            bashingGate = true;
            e.attackCooldown -= dt;
            if (e.attackCooldown <= 0) {
              e.attackCooldown = 0.85;
              gate.hp -= e.damage;
              gate.hitFlash = 1;
              audio.play("gate_hit", { volume: 0.35, minGapMs: 110 });
              entities.spawnWoodSplinters(gate.x, gate.z, gate.spawnDirX, gate.spawnDirZ, 2);
              if (gate.hp <= 0) {
                gate.hp = 0;
                gate.broken = true;
                physics.setDynamicBarrier(gate.id, null);
                audio.play("gate_break", { volume: 0.7 });
                entities.spawnWoodSplinters(gate.x, gate.z, gate.spawnDirX, gate.spawnDirZ, 8);
                screenShake = Math.max(screenShake, 0.32);
                ui.spawnPopup(gate.x, 2.3, gate.z, "PORT\xC3O QUEBRADO!", "info");
              }
            }
          }
        } else {
          const distToGate = Math.hypot(gate.x - e.x, gate.z - e.z);
          if (distToGate > 1.8) {
            goalX = gate.x - gate.spawnDirX * 1.2;
            goalZ = gate.z - gate.spawnDirZ * 1.2;
          }
        }
      }
      const dx = goalX - e.x;
      const dz = goalZ - e.z;
      const dist = Math.hypot(dx, dz);
      if (!bashingGate && dist > 0.1) {
        e.x += dx / dist * e.speed * dt;
        e.z += dz / dist * e.speed * dt;
      }
      e.x += e.vx * dt;
      e.z += e.vz * dt;
      e.vx *= Math.pow(0.03, dt);
      e.vz *= Math.pow(0.03, dt);
      for (let j = i + 1; j < entities.enemies.length; j++) {
        const o = entities.enemies[j];
        const sx = e.x - o.x;
        const sz = e.z - o.z;
        const minD = e.radius + o.radius;
        const dSq = sx * sx + sz * sz;
        if (dSq > 1e-4 && dSq < minD * minD) {
          const d = Math.sqrt(dSq);
          const push = (minD - d) * 0.45;
          const nx = sx / d;
          const nz = sz / d;
          e.x += nx * push;
          e.z += nz * push;
          o.x -= nx * push;
          o.z -= nz * push;
        }
      }
      const col = world.resolveCircleCollisions(e.x, e.z, e.radius, true);
      e.x = col.x;
      e.z = col.z;
      physics.pushPropsFromCircle(e.x, e.z, e.radius + 0.08, 2.4);
      e.root.position.set(e.x, 0, e.z);
      if (dist > 0.05) {
        e.root.rotation.y = Math.atan2(-dx, -dz);
      }
      e.staggerTilt = Math.max(0, e.staggerTilt - dt * 3.2);
      e.phase += dt * (bashingGate ? 12 : 9.5);
      e.model.rotation.x = e.staggerTilt;
      e.model.rotation.z = Math.sin(e.phase) * 0.08;
      const swing = Math.sin(e.phase) * 0.65;
      if (e.legL) e.legL.rotation.x = bashingGate ? 0 : swing;
      if (e.legR) e.legR.rotation.x = bashingGate ? 0 : -swing;
      if (e.armL) e.armL.rotation.x = 1.25 + Math.sin(e.phase * 1.4) * (bashingGate ? 0.5 : 0.2);
      if (e.armR) e.armR.rotation.x = 1.25 - Math.sin(e.phase * 1.4) * (bashingGate ? 0.5 : 0.2);
      if (e.hitFlash > 0) {
        e.hitFlash = Math.max(0, e.hitFlash - dt * 6);
        for (const m of e.materials) {
          m.emissive.setHex(16777215);
          m.emissiveIntensity = e.hitFlash * 0.78;
        }
      }
      const distPlayer = Math.hypot(entities.playerX - e.x, entities.playerZ - e.z);
      if (distPlayer < e.radius + 0.55) {
        e.attackCooldown -= dt;
        if (e.attackCooldown <= 0) {
          e.attackCooldown = 0.75;
          entities.playerHp = Math.max(0, entities.playerHp - e.damage);
          entities.triggerHurtSquash();
          screenShake = Math.max(screenShake, 0.24);
          audio.play("hurt", { volume: 0.55 });
          navigator.vibrate?.(25);
          if (entities.playerHp <= 0) {
            screen = "gameover";
            persistProgress();
            ui.showGameOver(level, kills, totalCoinsEarned);
            syncWindowGame();
            return;
          }
        }
      }
    }
    for (let i = entities.projectiles.length - 1; i >= 0; i--) {
      const p = entities.projectiles[i];
      p.life -= dt;
      p.x += p.vx * dt;
      p.z += p.vz * dt;
      p.mesh.position.set(p.x, p.y, p.z);
      if (p.isFlame) {
        p.mesh.scale.addScalar(dt * 3.5);
      }
      let hit = false;
      for (let j = entities.enemies.length - 1; j >= 0; j--) {
        const e = entities.enemies[j];
        const hitR = e.radius + (p.isFlame ? 0.55 : 0.35);
        const dx = p.x - e.x;
        const dz = p.z - e.z;
        if (dx * dx + dz * dz < hitR * hitR) {
          hit = true;
          if (p.splashRadius > 0) {
            if (p.isRocket) {
              entities.spawnExplosion(p.x, p.z, p.splashRadius);
              physics.applyExplosionImpulse(p.x, p.z, p.splashRadius + 1.5, 9);
              audio.play("explosion", { volume: 0.55 });
              screenShake = Math.max(screenShake, 0.28);
            }
            for (let k = entities.enemies.length - 1; k >= 0; k--) {
              const ek = entities.enemies[k];
              if (Math.hypot(ek.x - p.x, ek.z - p.z) <= p.splashRadius) {
                damageEnemy(k, p.damage, (ek.x - p.x) * 3.2, (ek.z - p.z) * 3.2);
              }
            }
          } else {
            const spd = Math.hypot(p.vx, p.vz) || 1;
            damageEnemy(j, p.damage, p.vx / spd * 4.2, p.vz / spd * 4.2);
          }
          break;
        }
      }
      if (!hit && !p.isFlame) {
        for (const prop of physics.props) {
          if (prop.destroyed) continue;
          const pt = prop.body.translation();
          const dx = p.x - pt.x;
          const dz = p.z - pt.z;
          const r = prop.radius + 0.22;
          if (dx * dx + dz * dz < r * r) {
            hit = true;
            const spd = Math.hypot(p.vx, p.vz) || 1;
            const res = physics.damageProp(prop, p.damage, p.vx / spd * 3.8, p.vz / spd * 3.8);
            entities.spawnHitSparks(p.x, 0.7, p.z, 3, false);
            audio.play("gate_hit", { volume: 0.25, rate: 1.25, minGapMs: 65 });
            if (res.destroyed) {
              if (res.kind === "barrel") {
                triggerBarrelExplosion(res.x, res.z);
              } else {
                entities.spawnPickup("coin", res.x, res.z, 5, entities.playerX, entities.playerZ);
                entities.spawnPickup("coin", res.x, res.z, 5, entities.playerX, entities.playerZ);
              }
            }
            break;
          }
        }
      }
      if (hit || p.life <= 0) {
        entities.group.remove(p.mesh);
        entities.projectiles.splice(i, 1);
      }
    }
    for (let i = entities.pickups.length - 1; i >= 0; i--) {
      const pk = entities.pickups[i];
      pk.age += dt;
      const dx = entities.playerX - pk.x;
      const dz = entities.playerZ - pk.z;
      const dist = Math.hypot(dx, dz);
      const magnetActive = pk.age > 0.32 && (dist < 12.5 || pk.age > 1.6 || pk.forceMagnet);
      if (magnetActive) {
        const pullSpeed = Math.min(28, 13.5 + pk.age * 7.5);
        pk.x += dx / Math.max(0.01, dist) * pullSpeed * dt;
        pk.z += dz / Math.max(0.01, dist) * pullSpeed * dt;
        const targetY = dist > 2.2 ? 1.35 : 0.75;
        pk.y += (targetY - pk.y) * Math.min(1, dt * 8);
      } else {
        pk.vy -= 18 * dt;
        pk.x += pk.vx * dt;
        pk.y += pk.vy * dt;
        pk.z += pk.vz * dt;
        if (pk.y < 0.34) {
          pk.y = 0.34;
          if (Math.abs(pk.vy) > 1.1) {
            pk.vy = -pk.vy * 0.48;
            pk.vx *= 0.76;
            pk.vz *= 0.76;
          } else {
            pk.vy = 0;
            pk.vx *= 0.82;
            pk.vz *= 0.82;
          }
        }
      }
      pk.mesh.position.set(pk.x, pk.y + Math.sin(elapsed * 5.5 + i) * 0.06, pk.z);
      pk.mesh.rotation.y += dt * pk.rotSpeed;
      if (dist < 1.25 && pk.age > 0.16) {
        if (pk.kind === "coin") {
          coins += pk.value;
          totalCoinsEarned += pk.value;
          audio.play("coin", { volume: 0.45, jitter: 0.12, minGapMs: 45 });
          ui.spawnPopup(entities.playerX, 2, entities.playerZ, `+${pk.value}`, "coin");
        } else {
          gems += pk.value;
          audio.play("gem", { volume: 0.55 });
          ui.spawnPopup(entities.playerX, 2.2, entities.playerZ, `+${pk.value} \u{1F48E}`, "gem");
        }
        entities.group.remove(pk.mesh);
        entities.pickups.splice(i, 1);
      }
    }
    physics.step(dt);
    entities.updateParticles(dt);
    if (screenShake > 0) screenShake = Math.max(0, screenShake - dt * 1.8);
    syncWindowGame();
  }
  function updateCamera(dt) {
    if (screen === "title") {
      const a = elapsed * 0.24;
      camera.position.set(Math.sin(a) * 9.5, 16.5, 25.5 + Math.cos(a) * 2.5);
      camera.lookAt(0, 0.5, 8);
      return;
    }
    const shakeX = screenShake > 0 ? (Math.random() - 0.5) * screenShake : 0;
    const shakeZ = screenShake > 0 ? (Math.random() - 0.5) * screenShake : 0;
    const isPortrait = window.innerHeight > window.innerWidth;
    const camY = isPortrait ? 20.5 : 16.2;
    const camZOffset = isPortrait ? 15 : 12.6;
    const targetCamX = entities.playerX * 0.85 + shakeX;
    const targetCamZ = entities.playerZ + camZOffset + shakeZ;
    camera.position.x += (targetCamX - camera.position.x) * Math.min(1, dt * 6.5);
    camera.position.y += (camY - camera.position.y) * Math.min(1, dt * 6.5);
    camera.position.z += (targetCamZ - camera.position.z) * Math.min(1, dt * 6.5);
    camera.lookAt(entities.playerX * 0.82, 0.4, entities.playerZ - 1.5);
    sunLight.position.set(entities.playerX + 13, 25, entities.playerZ + 12);
    sunLight.target.position.set(entities.playerX, 0, entities.playerZ);
  }
  const onResize = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  };
  window.addEventListener("resize", onResize);
  const syncWindowGame = () => {
    if (window.game) {
      window.game.state = buildSnapshot();
    }
  };
  window.game = {
    state: buildSnapshot(),
    sim(seconds) {
      const step = 1 / 60;
      const steps = Math.max(1, Math.round(seconds / step));
      for (let i = 0; i < steps; i++) {
        stepSimulation(step);
      }
      updateCamera(step);
      syncWindowGame();
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
    },
    startGame() {
      if (screen === "title") startGame();
    },
    moveTo(x, z) {
      entities.playerX = x;
      entities.playerZ = z;
      entities.updatePlayerAnimation(0.016, 0);
      syncWindowGame();
    },
    addCurrency(c, g = 0) {
      coins += c;
      gems += g;
      syncWindowGame();
    }
  };
  await warmupShaders({
    renderer,
    scene,
    camera,
    deferredObjects: [entityTemplates.enemy, entityTemplates.sentry, entityTemplates.coin, entityTemplates.gem]
  });
  ui.showTitle();
  ui.markReady();
  const timer = new THREE7.Timer();
  function animate(time) {
    requestAnimationFrame(animate);
    timer.update(time);
    const dt = Math.min(timer.getDelta(), 0.05);
    stepSimulation(dt);
    updateCamera(dt);
    const snap = buildSnapshot();
    ui.updateHud(
      snap,
      unlockedWeapons,
      getDmgCost(),
      damageLevel >= MAX_STAT_LEVEL,
      getFrCost(),
      fireRateLevel >= MAX_STAT_LEVEL,
      onBenchPad
    );
    ui.updateWorldOverlays(
      dt,
      camera,
      entities.playerGroup.position,
      entities.playerHp,
      entities.playerMaxHp,
      world.gates,
      entities.towers
    );
    renderer.render(scene, camera);
  }
  requestAnimationFrame(animate);
}
main().catch((err) => {
  console.error("Erro ao inicializar Basti\xE3o Azul:", err);
});
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsiLi4vc3JjL21haW4udHMiLCAiLi4vLi4vb3B0L3BpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybS50cyIsICIuLi8uLi9vcHQvcGlsbG93Zm9ydC93ZWIta2l0L2F1ZGlvLnRzIiwgIi4uL3NyYy9hdWRpby50cyIsICIuLi9zcmMvZW50aXRpZXMudHMiLCAiLi4vc3JjL3R5cGVzLnRzIiwgIi4uL3NyYy90ZXh0dXJlcy50cyIsICIuLi9zcmMvcGh5c2ljcy50cyIsICIuLi9zcmMvc2hhZGVyV2FybXVwLnRzIiwgIi4uL3NyYy91aS50cyIsICIuLi9zcmMvd29ybGQudHMiXSwKICAic291cmNlc0NvbnRlbnQiOiBbImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcbmltcG9ydCB7IEdMVEZMb2FkZXIgfSBmcm9tICd0aHJlZS9hZGRvbnMvbG9hZGVycy9HTFRGTG9hZGVyLmpzJztcbmltcG9ydCB7IFJvb21FbnZpcm9ubWVudCB9IGZyb20gJ3RocmVlL2FkZG9ucy9lbnZpcm9ubWVudHMvUm9vbUVudmlyb25tZW50LmpzJztcbmltcG9ydCB7IGxvYWRTdGF0ZSwgcmVnaXN0ZXJBdXRvU2F2ZSwgc2F2ZVN0YXRlIH0gZnJvbSAnQHBpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybSc7XG5pbXBvcnQgeyBHYW1lQXVkaW8gfSBmcm9tICcuL2F1ZGlvJztcbmltcG9ydCB7IEVudGl0eU1hbmFnZXIsIHR5cGUgRW5lbXlLaW5kLCB0eXBlIE1vZGVsVGVtcGxhdGVzIH0gZnJvbSAnLi9lbnRpdGllcyc7XG5pbXBvcnQgeyBQaHlzaWNzV29ybGQgfSBmcm9tICcuL3BoeXNpY3MnO1xuaW1wb3J0IHsgd2FybXVwU2hhZGVycyB9IGZyb20gJy4vc2hhZGVyV2FybXVwJztcbmltcG9ydCB7XG4gIFdFQVBPTlMsXG4gIHR5cGUgQmlvbWVUeXBlLFxuICB0eXBlIEdhbWVTdGF0ZVNuYXBzaG90LFxuICB0eXBlIE1pc3Npb25QaGFzZSxcbiAgdHlwZSBTYXZlZFByb2dyZXNzLFxuICB0eXBlIFNjcmVlbk1vZGUsXG4gIHR5cGUgV2VhcG9uSWQsXG59IGZyb20gJy4vdHlwZXMnO1xuaW1wb3J0IHsgR2FtZVVJIH0gZnJvbSAnLi91aSc7XG5pbXBvcnQge1xuICBBUlNFTkFMX1VOTE9DS19DT1NULFxuICBHYW1lV29ybGQsXG4gIFJPT00xX01BWF9YLFxuICBST09NMV9NQVhfWixcbiAgUk9PTTFfTUlOX1gsXG4gIFJPT00xX01JTl9aLFxuICBST09NMl9NQVhfWCxcbiAgdHlwZSBFbnZQcm9wVGVtcGxhdGVzLFxuICB0eXBlIEZsb29yUGFkLFxufSBmcm9tICcuL3dvcmxkJztcblxuY29uc3QgU0FWRV9LRVkgPSAnYmFzdGlhb19henVsX3YyJztcbmNvbnN0IERFRkFVTFRfU0FWRTogU2F2ZWRQcm9ncmVzcyA9IHtcbiAgYmVzdExldmVsOiAxLFxuICB1bmxvY2tlZFdlYXBvbnM6IFsncmlmbGUnXSxcbiAgZXF1aXBwZWRXZWFwb246ICdyaWZsZScsXG4gIGdlbXM6IDQsXG59O1xuXG5jb25zdCBNQVhfU1RBVF9MRVZFTCA9IDg7XG5cbmFzeW5jIGZ1bmN0aW9uIG1haW4oKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IGNhbnZhcyA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnYW1lLWNhbnZhcycpIGFzIEhUTUxDYW52YXNFbGVtZW50O1xuICBjb25zdCByZW5kZXJlciA9IG5ldyBUSFJFRS5XZWJHTFJlbmRlcmVyKHsgY2FudmFzLCBhbnRpYWxpYXM6IHRydWUsIHBvd2VyUHJlZmVyZW5jZTogJ2hpZ2gtcGVyZm9ybWFuY2UnIH0pO1xuICByZW5kZXJlci5zZXRQaXhlbFJhdGlvKE1hdGgubWluKHdpbmRvdy5kZXZpY2VQaXhlbFJhdGlvIHx8IDEsIDIpKTtcbiAgcmVuZGVyZXIuc2V0U2l6ZSh3aW5kb3cuaW5uZXJXaWR0aCwgd2luZG93LmlubmVySGVpZ2h0LCBmYWxzZSk7XG4gIHJlbmRlcmVyLm91dHB1dENvbG9yU3BhY2UgPSBUSFJFRS5TUkdCQ29sb3JTcGFjZTtcbiAgcmVuZGVyZXIudG9uZU1hcHBpbmcgPSBUSFJFRS5BZ1hUb25lTWFwcGluZztcbiAgcmVuZGVyZXIudG9uZU1hcHBpbmdFeHBvc3VyZSA9IDEuMDg7XG4gIHJlbmRlcmVyLnNoYWRvd01hcC5lbmFibGVkID0gdHJ1ZTtcbiAgcmVuZGVyZXIuc2hhZG93TWFwLnR5cGUgPSBUSFJFRS5QQ0ZTaGFkb3dNYXA7XG5cbiAgY2FudmFzLmFkZEV2ZW50TGlzdGVuZXIoJ3dlYmdsY29udGV4dGxvc3QnLCAoZSkgPT4ge1xuICAgIGUucHJldmVudERlZmF1bHQoKTtcbiAgfSk7XG5cbiAgY29uc3Qgc2NlbmUgPSBuZXcgVEhSRUUuU2NlbmUoKTtcbiAgY29uc3Qgc2NlbmVGb2cgPSBuZXcgVEhSRUUuRm9nKCcjYmZlOWZmJywgNDIsIDEwNSk7XG4gIHNjZW5lLmZvZyA9IHNjZW5lRm9nO1xuXG4gIC8vIFN1YnRsZSBQTVJFTSBlbnZpcm9ubWVudCBmb3IgY3Jpc3AgbWV0YWxsaWMvY2xlYXJjb2F0IHNwZWN1bGFyIGhpZ2hsaWdodHNcbiAgY29uc3QgcG1yZW0gPSBuZXcgVEhSRUUuUE1SRU1HZW5lcmF0b3IocmVuZGVyZXIpO1xuICBjb25zdCBlbnZUZXggPSBwbXJlbS5mcm9tU2NlbmUobmV3IFJvb21FbnZpcm9ubWVudCgpLCAwLjA0KS50ZXh0dXJlO1xuICBzY2VuZS5lbnZpcm9ubWVudCA9IGVudlRleDtcbiAgc2NlbmUuZW52aXJvbm1lbnRJbnRlbnNpdHkgPSAwLjUyO1xuICBwbXJlbS5kaXNwb3NlKCk7XG5cbiAgY29uc3QgY2FtZXJhID0gbmV3IFRIUkVFLlBlcnNwZWN0aXZlQ2FtZXJhKDQ2LCB3aW5kb3cuaW5uZXJXaWR0aCAvIHdpbmRvdy5pbm5lckhlaWdodCwgMC41LCAxOTApO1xuICBjYW1lcmEucG9zaXRpb24uc2V0KDAsIDE3LjUsIDI5LjUpO1xuICBjYW1lcmEubG9va0F0KDAsIDAuNSwgMTIuMCk7XG5cbiAgLy8gQmFsYW5jZWQgMy1wb2ludCBzdW5saWdodCByaWcgd2l0aCBjcmlzcCAyMDQ4IHBsYXllci1mb2xsb3dpbmcgc2hhZG93IGZydXN0dW1cbiAgY29uc3QgaGVtaUxpZ2h0ID0gbmV3IFRIUkVFLkhlbWlzcGhlcmVMaWdodCgweGYwZjlmZiwgMHg1Yzg1NDIsIDEuMzIpO1xuICBzY2VuZS5hZGQoaGVtaUxpZ2h0KTtcblxuICBjb25zdCBzdW5MaWdodCA9IG5ldyBUSFJFRS5EaXJlY3Rpb25hbExpZ2h0KDB4ZmZmNGQ2LCAyLjQ1KTtcbiAgc3VuTGlnaHQucG9zaXRpb24uc2V0KDE0LCAyNiwgMjgpO1xuICBzdW5MaWdodC5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgc3VuTGlnaHQuc2hhZG93Lm1hcFNpemUuc2V0KDIwNDgsIDIwNDgpO1xuICBzdW5MaWdodC5zaGFkb3cuY2FtZXJhLm5lYXIgPSA0O1xuICBzdW5MaWdodC5zaGFkb3cuY2FtZXJhLmZhciA9IDc1O1xuICBjb25zdCBzaGFkb3dTcGFuID0gMjI7XG4gIHN1bkxpZ2h0LnNoYWRvdy5jYW1lcmEubGVmdCA9IC1zaGFkb3dTcGFuO1xuICBzdW5MaWdodC5zaGFkb3cuY2FtZXJhLnJpZ2h0ID0gc2hhZG93U3BhbjtcbiAgc3VuTGlnaHQuc2hhZG93LmNhbWVyYS50b3AgPSBzaGFkb3dTcGFuO1xuICBzdW5MaWdodC5zaGFkb3cuY2FtZXJhLmJvdHRvbSA9IC1zaGFkb3dTcGFuO1xuICBzdW5MaWdodC5zaGFkb3cuYmlhcyA9IC0wLjAwMDY7XG4gIHN1bkxpZ2h0LnNoYWRvdy5ub3JtYWxCaWFzID0gMC4wMjtcbiAgc2NlbmUuYWRkKHN1bkxpZ2h0KTtcbiAgc2NlbmUuYWRkKHN1bkxpZ2h0LnRhcmdldCk7XG5cbiAgY29uc3QgcmltTGlnaHQgPSBuZXcgVEhSRUUuRGlyZWN0aW9uYWxMaWdodCgweDliZDZmZiwgMC42Mik7XG4gIHJpbUxpZ2h0LnBvc2l0aW9uLnNldCgtMTYsIDE0LCAtMTQpO1xuICBzY2VuZS5hZGQocmltTGlnaHQpO1xuXG4gIC8vIExvYWQgQXVkaW8sIFNhdmVkIFByb2dyZXNzLCBSYXBpZXIzRCBQaHlzaWNzLCBhbmQgR0xCIE1vZGVscyBpbiBwYXJhbGxlbFxuICBjb25zdCBhdWRpbyA9IG5ldyBHYW1lQXVkaW8oKTtcbiAgY29uc3QgcGh5c2ljcyA9IG5ldyBQaHlzaWNzV29ybGQoKTtcbiAgY29uc3QgbG9hZGVyID0gbmV3IEdMVEZMb2FkZXIoKTtcbiAgY29uc3QgbG9hZEdsYiA9ICh1cmw6IHN0cmluZykgPT4gbG9hZGVyLmxvYWRBc3luYyh1cmwpO1xuXG4gIGNvbnN0IFtzYXZlZCwgLCAsIHBsYXllckdsdGYsIGVuZW15R2x0Ziwgc2VudHJ5R2x0ZiwgYmVuY2hHbHRmLCB3ZWFwb25zR2x0ZiwgcHJvcHNHbHRmXSA9IGF3YWl0IFByb21pc2UuYWxsKFtcbiAgICBsb2FkU3RhdGU8U2F2ZWRQcm9ncmVzcz4oU0FWRV9LRVksIERFRkFVTFRfU0FWRSksXG4gICAgYXVkaW8ucHJlbG9hZCgpLFxuICAgIHBoeXNpY3MuaW5pdCgpLFxuICAgIGxvYWRHbGIoJ2Fzc2V0cy9tb2RlbHMvcGxheWVyLmdsYicpLFxuICAgIGxvYWRHbGIoJ2Fzc2V0cy9tb2RlbHMvZW5lbXkuZ2xiJyksXG4gICAgbG9hZEdsYignYXNzZXRzL21vZGVscy9zZW50cnlfdG93ZXIuZ2xiJyksXG4gICAgbG9hZEdsYignYXNzZXRzL21vZGVscy91cGdyYWRlX2JlbmNoLmdsYicpLFxuICAgIGxvYWRHbGIoJ2Fzc2V0cy9tb2RlbHMvd2VhcG9ucy5nbGInKSxcbiAgICBsb2FkR2xiKCdhc3NldHMvbW9kZWxzL2Vudl9wcm9wcy5nbGInKSxcbiAgXSk7XG5cbiAgY29uc3Qgd2VhcG9uTWFwOiBSZWNvcmQ8c3RyaW5nLCBUSFJFRS5PYmplY3QzRD4gPSB7fTtcbiAgZm9yIChjb25zdCB3IG9mIFdFQVBPTlMpIHtcbiAgICBjb25zdCBvYmogPSB3ZWFwb25zR2x0Zi5zY2VuZS5nZXRPYmplY3RCeU5hbWUody5tb2RlbE5hbWUpO1xuICAgIGlmIChvYmopIHdlYXBvbk1hcFt3Lm1vZGVsTmFtZV0gPSBvYmo7XG4gIH1cblxuICBjb25zdCBlbnZUZW1wbGF0ZXM6IEVudlByb3BUZW1wbGF0ZXMgPSB7XG4gICAgcGluZTogcHJvcHNHbHRmLnNjZW5lLmdldE9iamVjdEJ5TmFtZSgncGluZV90cmVlJykhLFxuICAgIHJvY2s6IHByb3BzR2x0Zi5zY2VuZS5nZXRPYmplY3RCeU5hbWUoJ3JvY2tfcHJvcCcpISxcbiAgICBjYWN0dXM6IHByb3BzR2x0Zi5zY2VuZS5nZXRPYmplY3RCeU5hbWUoJ2NhY3R1c19wcm9wJykhLFxuICAgIGJlbmNoOiBiZW5jaEdsdGYuc2NlbmUsXG4gIH07XG5cbiAgY29uc3QgZW50aXR5VGVtcGxhdGVzOiBNb2RlbFRlbXBsYXRlcyA9IHtcbiAgICBwbGF5ZXI6IHBsYXllckdsdGYuc2NlbmUsXG4gICAgZW5lbXk6IGVuZW15R2x0Zi5zY2VuZSxcbiAgICBzZW50cnk6IHNlbnRyeUdsdGYuc2NlbmUsXG4gICAgd2VhcG9uczogd2VhcG9uTWFwLFxuICAgIGNvaW46IHByb3BzR2x0Zi5zY2VuZS5nZXRPYmplY3RCeU5hbWUoJ2NvaW5fcHJvcCcpISxcbiAgICBnZW06IHByb3BzR2x0Zi5zY2VuZS5nZXRPYmplY3RCeU5hbWUoJ2dlbV9wcm9wJykhLFxuICB9O1xuXG4gIGNvbnN0IHdvcmxkID0gbmV3IEdhbWVXb3JsZChlbnZUZW1wbGF0ZXMpO1xuICBzY2VuZS5hZGQod29ybGQuZ3JvdXApO1xuXG4gIGNvbnN0IGVudGl0aWVzID0gbmV3IEVudGl0eU1hbmFnZXIoZW50aXR5VGVtcGxhdGVzLCB3b3JsZC50b3dlclBvc2l0aW9ucyk7XG4gIHNjZW5lLmFkZChlbnRpdGllcy5ncm91cCk7XG5cbiAgLy8gV2lyZSBwaHlzaWNzIGJhcnJpZXJzICYgc3Bhd24gaW5pdGlhbCBjcmF0ZXMvYmFycmVsc1xuICBzY2VuZS5hZGQocGh5c2ljcy5ncm91cCk7XG4gIHBoeXNpY3Muc3luY1N0YXRpY1dhbGxzKHdvcmxkLndhbGxzKTtcbiAgcGh5c2ljcy5zZXREeW5hbWljQmFycmllcignYXJzZW5hbF9kb29yJywgd29ybGQuYXJzZW5hbERvb3JBQUJCKTtcbiAgZm9yIChjb25zdCBnIG9mIHdvcmxkLmdhdGVzKSB7XG4gICAgcGh5c2ljcy5zZXREeW5hbWljQmFycmllcihnLmlkLCBnLmFhYmIpO1xuICB9XG4gIHBoeXNpY3Muc3Bhd25Jbml0aWFsUHJvcHMoKTtcblxuICAvLyBSdW50aW1lIGdhbWUgc3RhdGVcbiAgbGV0IHNjcmVlbjogU2NyZWVuTW9kZSA9ICd0aXRsZSc7XG4gIGxldCBtaXNzaW9uUGhhc2U6IE1pc3Npb25QaGFzZSA9ICdlc2NhcGUnO1xuICBsZXQgcGF1c2VkID0gZmFsc2U7XG4gIGxldCBhcm1vcnlPcGVuID0gZmFsc2U7XG4gIGxldCBhcm1vcnlQYWRDb29sZG93biA9IDA7XG4gIGxldCBsZXZlbCA9IDE7XG4gIGxldCBiaW9tZTogQmlvbWVUeXBlID0gJ2dyYXNzJztcbiAgbGV0IGNvaW5zID0gMTA7XG4gIGxldCB0b3RhbENvaW5zRWFybmVkID0gMTA7XG4gIGxldCBnZW1zID0gc2F2ZWQuZ2VtcyA/PyA0O1xuICBsZXQga2lsbHMgPSAwO1xuICBsZXQgc2NvcmUgPSAwO1xuICBsZXQgZGFtYWdlTGV2ZWwgPSAxO1xuICBsZXQgZmlyZVJhdGVMZXZlbCA9IDE7XG4gIGxldCB1bmxvY2tlZFdlYXBvbnM6IFdlYXBvbklkW10gPVxuICAgIEFycmF5LmlzQXJyYXkoc2F2ZWQudW5sb2NrZWRXZWFwb25zKSAmJiBzYXZlZC51bmxvY2tlZFdlYXBvbnMubGVuZ3RoID4gMCA/IFsuLi5zYXZlZC51bmxvY2tlZFdlYXBvbnNdIDogWydyaWZsZSddO1xuICBsZXQgZXF1aXBwZWRXZWFwb246IFdlYXBvbklkID0gdW5sb2NrZWRXZWFwb25zLmluY2x1ZGVzKHNhdmVkLmVxdWlwcGVkV2VhcG9uKSA/IHNhdmVkLmVxdWlwcGVkV2VhcG9uIDogJ3JpZmxlJztcbiAgZW50aXRpZXMuZXF1aXBXZWFwb24oZXF1aXBwZWRXZWFwb24pO1xuXG4gIC8vIFdhdmUgc3Bhd25lciBzdGF0ZVxuICBsZXQgd2F2ZVRvdGFsID0gODtcbiAgbGV0IHdhdmVTcGF3bmVkID0gMDtcbiAgbGV0IHdhdmVLaWxsZWQgPSAwO1xuICBsZXQgc3Bhd25UaW1lciA9IDAuNjtcbiAgbGV0IHdhdmVDbGVhclBhdXNlID0gMDtcbiAgbGV0IHNjcmVlblNoYWtlID0gMDtcbiAgbGV0IG9uQmVuY2hQYWQgPSBmYWxzZTtcbiAgbGV0IGVsYXBzZWQgPSAwO1xuXG4gIGNvbnN0IGdldERtZ0Nvc3QgPSAoKSA9PiAzNSArIChkYW1hZ2VMZXZlbCAtIDEpICogMzA7XG4gIGNvbnN0IGdldEZyQ29zdCA9ICgpID0+IDM1ICsgKGZpcmVSYXRlTGV2ZWwgLSAxKSAqIDMwO1xuICBjb25zdCBnZXRBY3RpdmVXZWFwb24gPSAoKSA9PiBXRUFQT05TLmZpbmQoKHcpID0+IHcuaWQgPT09IGVxdWlwcGVkV2VhcG9uKSA/PyBXRUFQT05TWzBdO1xuXG4gIGNvbnN0IGJ1aWxkU25hcHNob3QgPSAoKTogR2FtZVN0YXRlU25hcHNob3QgPT4gKHtcbiAgICBzY3JlZW4sXG4gICAgbWlzc2lvblBoYXNlLFxuICAgIGVudHJhbmNlR2F0ZUNsb3NlZDogd29ybGQuZW50cmFuY2VHYXRlQ2xvc2VkLFxuICAgIGFyc2VuYWxVbmxvY2tlZDogd29ybGQuYXJzZW5hbFVubG9ja2VkLFxuICAgIHNjb3JlLFxuICAgIGxpdmVzOiBlbnRpdGllcy5wbGF5ZXJIcCA+IDAgPyAxIDogMCxcbiAgICBsZXZlbCxcbiAgICBiaW9tZSxcbiAgICBjb2lucyxcbiAgICBnZW1zLFxuICAgIGtpbGxzLFxuICAgIHdhdmVLaWxsZWQsXG4gICAgd2F2ZVRvdGFsLFxuICAgIGRhbWFnZUxldmVsLFxuICAgIGZpcmVSYXRlTGV2ZWwsXG4gICAgdG93ZXJzQnVpbHQ6IGVudGl0aWVzLnRvd2Vycy5maWx0ZXIoKHQpID0+IHQuYnVpbHQpLmxlbmd0aCxcbiAgICBlcXVpcHBlZFdlYXBvbixcbiAgICBhcm1vcnlPcGVuLFxuICAgIHBsYXllcjoge1xuICAgICAgeDogTnVtYmVyKGVudGl0aWVzLnBsYXllclgudG9GaXhlZCgyKSksXG4gICAgICB6OiBOdW1iZXIoZW50aXRpZXMucGxheWVyWi50b0ZpeGVkKDIpKSxcbiAgICAgIGhwOiBNYXRoLnJvdW5kKGVudGl0aWVzLnBsYXllckhwKSxcbiAgICAgIG1heEhwOiBlbnRpdGllcy5wbGF5ZXJNYXhIcCxcbiAgICB9LFxuICB9KTtcblxuICBjb25zdCBwZXJzaXN0UHJvZ3Jlc3MgPSAoKSA9PiB7XG4gICAgdm9pZCBzYXZlU3RhdGU8U2F2ZWRQcm9ncmVzcz4oU0FWRV9LRVksIHtcbiAgICAgIGJlc3RMZXZlbDogTWF0aC5tYXgoc2F2ZWQuYmVzdExldmVsID8/IDEsIGxldmVsKSxcbiAgICAgIHVubG9ja2VkV2VhcG9ucyxcbiAgICAgIGVxdWlwcGVkV2VhcG9uLFxuICAgICAgZ2VtcyxcbiAgICB9KTtcbiAgfTtcbiAgcmVnaXN0ZXJBdXRvU2F2ZShcbiAgICAoKSA9PiAoe1xuICAgICAgYmVzdExldmVsOiBNYXRoLm1heChzYXZlZC5iZXN0TGV2ZWwgPz8gMSwgbGV2ZWwpLFxuICAgICAgdW5sb2NrZWRXZWFwb25zLFxuICAgICAgZXF1aXBwZWRXZWFwb24sXG4gICAgICBnZW1zLFxuICAgIH0pLFxuICAgIHsga2V5OiBTQVZFX0tFWSB9XG4gICk7XG5cbiAgY29uc3QgdWkgPSBuZXcgR2FtZVVJKHtcbiAgICBvblN0YXJ0OiAoKSA9PiBzdGFydEdhbWUoKSxcbiAgICBvblJlc3RhcnQ6ICgpID0+IHJlc3RhcnRHYW1lKCksXG4gICAgb25Ub2dnbGVNdXRlOiAoKSA9PiB7XG4gICAgICBhdWRpby51bmxvY2tBbmRTdGFydEJnbSgpO1xuICAgICAgcmV0dXJuIGF1ZGlvLnRvZ2dsZU11dGUoKTtcbiAgICB9LFxuICAgIG9uT3BlbkFybW9yeTogKCkgPT4ge1xuICAgICAgaWYgKHNjcmVlbiAhPT0gJ3BsYXlpbmcnIHx8ICF3b3JsZC5hcnNlbmFsVW5sb2NrZWQpIHJldHVybjtcbiAgICAgIGF1ZGlvLnBsYXkoJ3VpX2NsaWNrJyk7XG4gICAgICBhcm1vcnlPcGVuID0gdHJ1ZTtcbiAgICAgIHVpLm9wZW5Bcm1vcnkoYnVpbGRTbmFwc2hvdCgpLCB1bmxvY2tlZFdlYXBvbnMpO1xuICAgIH0sXG4gICAgb25DbG9zZUFybW9yeTogKCkgPT4ge1xuICAgICAgYXVkaW8ucGxheSgndWlfY2xpY2snKTtcbiAgICAgIGFybW9yeU9wZW4gPSBmYWxzZTtcbiAgICAgIGFybW9yeVBhZENvb2xkb3duID0gMS42O1xuICAgICAgdWkuY2xvc2VBcm1vcnkoKTtcbiAgICB9LFxuICAgIG9uU2VsZWN0T3JCdXlXZWFwb246IChpZDogV2VhcG9uSWQpID0+IHtcbiAgICAgIGNvbnN0IGRlZiA9IFdFQVBPTlMuZmluZCgodykgPT4gdy5pZCA9PT0gaWQpO1xuICAgICAgaWYgKCFkZWYpIHJldHVybjtcbiAgICAgIGlmICh1bmxvY2tlZFdlYXBvbnMuaW5jbHVkZXMoaWQpKSB7XG4gICAgICAgIGVxdWlwcGVkV2VhcG9uID0gaWQ7XG4gICAgICAgIGVudGl0aWVzLmVxdWlwV2VhcG9uKGlkKTtcbiAgICAgICAgYXVkaW8ucGxheSgndWlfY2xpY2snKTtcbiAgICAgICAgcGVyc2lzdFByb2dyZXNzKCk7XG4gICAgICAgIHVpLnJlbmRlckFybW9yeShidWlsZFNuYXBzaG90KCksIHVubG9ja2VkV2VhcG9ucyk7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIGlmIChkZWYuY3VycmVuY3kgPT09ICdjb2lucycgJiYgY29pbnMgPj0gZGVmLmNvc3QpIHtcbiAgICAgICAgY29pbnMgLT0gZGVmLmNvc3Q7XG4gICAgICAgIHVubG9ja2VkV2VhcG9ucy5wdXNoKGlkKTtcbiAgICAgICAgZXF1aXBwZWRXZWFwb24gPSBpZDtcbiAgICAgICAgZW50aXRpZXMuZXF1aXBXZWFwb24oaWQpO1xuICAgICAgICBhdWRpby5wbGF5KCdidWlsZCcpO1xuICAgICAgICBwZXJzaXN0UHJvZ3Jlc3MoKTtcbiAgICAgICAgdWkucmVuZGVyQXJtb3J5KGJ1aWxkU25hcHNob3QoKSwgdW5sb2NrZWRXZWFwb25zKTtcbiAgICAgIH0gZWxzZSBpZiAoZGVmLmN1cnJlbmN5ID09PSAnZ2VtcycgJiYgZ2VtcyA+PSBkZWYuY29zdCkge1xuICAgICAgICBnZW1zIC09IGRlZi5jb3N0O1xuICAgICAgICB1bmxvY2tlZFdlYXBvbnMucHVzaChpZCk7XG4gICAgICAgIGVxdWlwcGVkV2VhcG9uID0gaWQ7XG4gICAgICAgIGVudGl0aWVzLmVxdWlwV2VhcG9uKGlkKTtcbiAgICAgICAgYXVkaW8ucGxheSgnZ2VtJyk7XG4gICAgICAgIHBlcnNpc3RQcm9ncmVzcygpO1xuICAgICAgICB1aS5yZW5kZXJBcm1vcnkoYnVpbGRTbmFwc2hvdCgpLCB1bmxvY2tlZFdlYXBvbnMpO1xuICAgICAgfVxuICAgIH0sXG4gICAgb25VcGdyYWRlRGFtYWdlOiAoKSA9PiB7XG4gICAgICBpZiAoZGFtYWdlTGV2ZWwgPj0gTUFYX1NUQVRfTEVWRUwpIHJldHVybjtcbiAgICAgIGNvbnN0IGNvc3QgPSBnZXREbWdDb3N0KCk7XG4gICAgICBpZiAoY29pbnMgPCBjb3N0KSByZXR1cm47XG4gICAgICBjb2lucyAtPSBjb3N0O1xuICAgICAgZGFtYWdlTGV2ZWwrKztcbiAgICAgIGF1ZGlvLnBsYXkoJ2J1aWxkJyk7XG4gICAgICB1aS5zcGF3blBvcHVwKGVudGl0aWVzLnBsYXllclgsIDIuMywgZW50aXRpZXMucGxheWVyWiwgJ0RBTk8gKzEhJywgJ2luZm8nKTtcbiAgICB9LFxuICAgIG9uVXBncmFkZUZpcmVSYXRlOiAoKSA9PiB7XG4gICAgICBpZiAoZmlyZVJhdGVMZXZlbCA+PSBNQVhfU1RBVF9MRVZFTCkgcmV0dXJuO1xuICAgICAgY29uc3QgY29zdCA9IGdldEZyQ29zdCgpO1xuICAgICAgaWYgKGNvaW5zIDwgY29zdCkgcmV0dXJuO1xuICAgICAgY29pbnMgLT0gY29zdDtcbiAgICAgIGZpcmVSYXRlTGV2ZWwrKztcbiAgICAgIGF1ZGlvLnBsYXkoJ2J1aWxkJyk7XG4gICAgICB1aS5zcGF3blBvcHVwKGVudGl0aWVzLnBsYXllclgsIDIuMywgZW50aXRpZXMucGxheWVyWiwgJ0NBRFx1MDBDQU5DSUEgKzEhJywgJ2luZm8nKTtcbiAgICB9LFxuICB9KTtcbiAgdWkuc2V0TXV0ZWRJY29uKGF1ZGlvLmlzTXV0ZWQoKSk7XG5cbiAgLy8gSW5wdXQgc3RhdGUgKEtleWJvYXJkICsgVmlydHVhbCBKb3lzdGljayArIEhhcmR3YXJlIEdhbWVwYWQpXG4gIGNvbnN0IGtleXMgPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ2tleWRvd24nLCAoZSkgPT4ge1xuICAgIGtleXMuYWRkKGUuY29kZSk7XG4gICAgaWYgKGUuY29kZSA9PT0gJ0tleUInICYmIHNjcmVlbiA9PT0gJ3BsYXlpbmcnICYmIHdvcmxkLmFyc2VuYWxVbmxvY2tlZCkge1xuICAgICAgaWYgKGFybW9yeU9wZW4pIHtcbiAgICAgICAgYXJtb3J5T3BlbiA9IGZhbHNlO1xuICAgICAgICBhcm1vcnlQYWRDb29sZG93biA9IDEuMDtcbiAgICAgICAgdWkuY2xvc2VBcm1vcnkoKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGFybW9yeU9wZW4gPSB0cnVlO1xuICAgICAgICB1aS5vcGVuQXJtb3J5KGJ1aWxkU25hcHNob3QoKSwgdW5sb2NrZWRXZWFwb25zKTtcbiAgICAgIH1cbiAgICB9XG4gICAgaWYgKGUuY29kZSA9PT0gJ0VzY2FwZScgJiYgYXJtb3J5T3Blbikge1xuICAgICAgYXJtb3J5T3BlbiA9IGZhbHNlO1xuICAgICAgYXJtb3J5UGFkQ29vbGRvd24gPSAxLjA7XG4gICAgICB1aS5jbG9zZUFybW9yeSgpO1xuICAgIH1cbiAgfSk7XG4gIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdrZXl1cCcsIChlKSA9PiBrZXlzLmRlbGV0ZShlLmNvZGUpKTtcblxuICBsZXQgam95QWN0aXZlID0gZmFsc2U7XG4gIGxldCBqb3lQb2ludGVySWQgPSAtMTtcbiAgbGV0IGpveU9yaWdpblggPSAwO1xuICBsZXQgam95T3JpZ2luWSA9IDA7XG4gIGxldCBqb3lWZWNYID0gMDtcbiAgbGV0IGpveVZlY1ogPSAwO1xuICBjb25zdCBKT1lfTUFYX1IgPSA0NjtcblxuICBjYW52YXMuYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcmRvd24nLCAoZSkgPT4ge1xuICAgIGlmIChzY3JlZW4gIT09ICdwbGF5aW5nJyB8fCBhcm1vcnlPcGVuKSByZXR1cm47XG4gICAgYXVkaW8udW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICBqb3lBY3RpdmUgPSB0cnVlO1xuICAgIGpveVBvaW50ZXJJZCA9IGUucG9pbnRlcklkO1xuICAgIGpveU9yaWdpblggPSBlLmNsaWVudFg7XG4gICAgam95T3JpZ2luWSA9IGUuY2xpZW50WTtcbiAgICBqb3lWZWNYID0gMDtcbiAgICBqb3lWZWNaID0gMDtcbiAgICB1aS5zZXRKb3lzdGlja1Zpc3VhbCh0cnVlLCBqb3lPcmlnaW5YLCBqb3lPcmlnaW5ZLCAwLCAwKTtcbiAgfSk7XG5cbiAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ3BvaW50ZXJtb3ZlJywgKGUpID0+IHtcbiAgICBpZiAoIWpveUFjdGl2ZSB8fCBlLnBvaW50ZXJJZCAhPT0gam95UG9pbnRlcklkKSByZXR1cm47XG4gICAgY29uc3QgZHggPSBlLmNsaWVudFggLSBqb3lPcmlnaW5YO1xuICAgIGNvbnN0IGR5ID0gZS5jbGllbnRZIC0gam95T3JpZ2luWTtcbiAgICBjb25zdCBsZW4gPSBNYXRoLmh5cG90KGR4LCBkeSk7XG4gICAgY29uc3QgY2xhbXBlZCA9IE1hdGgubWluKGxlbiwgSk9ZX01BWF9SKTtcbiAgICBjb25zdCBueCA9IGxlbiA+IDQgPyAoZHggLyBsZW4pICogKGNsYW1wZWQgLyBKT1lfTUFYX1IpIDogMDtcbiAgICBjb25zdCBueSA9IGxlbiA+IDQgPyAoZHkgLyBsZW4pICogKGNsYW1wZWQgLyBKT1lfTUFYX1IpIDogMDtcbiAgICBqb3lWZWNYID0gbng7XG4gICAgam95VmVjWiA9IG55O1xuICAgIHVpLnNldEpveXN0aWNrVmlzdWFsKHRydWUsIGpveU9yaWdpblgsIGpveU9yaWdpblksIG54ICogSk9ZX01BWF9SLCBueSAqIEpPWV9NQVhfUik7XG4gIH0pO1xuXG4gIGNvbnN0IGVuZEpveSA9IChlOiBQb2ludGVyRXZlbnQpID0+IHtcbiAgICBpZiAoIWpveUFjdGl2ZSB8fCBlLnBvaW50ZXJJZCAhPT0gam95UG9pbnRlcklkKSByZXR1cm47XG4gICAgam95QWN0aXZlID0gZmFsc2U7XG4gICAgam95UG9pbnRlcklkID0gLTE7XG4gICAgam95VmVjWCA9IDA7XG4gICAgam95VmVjWiA9IDA7XG4gICAgdWkuc2V0Sm95c3RpY2tWaXN1YWwoZmFsc2UsIDAsIDAsIDAsIDApO1xuICB9O1xuICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcnVwJywgZW5kSm95KTtcbiAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ3BvaW50ZXJjYW5jZWwnLCBlbmRKb3kpO1xuXG4gIGZ1bmN0aW9uIGdldE1vdmVJbnB1dCgpOiB7IHg6IG51bWJlcjsgejogbnVtYmVyIH0ge1xuICAgIGxldCBpeCA9IGpveVZlY1g7XG4gICAgbGV0IGl6ID0gam95VmVjWjtcbiAgICBpZiAoa2V5cy5oYXMoJ0tleVcnKSB8fCBrZXlzLmhhcygnQXJyb3dVcCcpKSBpeiAtPSAxO1xuICAgIGlmIChrZXlzLmhhcygnS2V5UycpIHx8IGtleXMuaGFzKCdBcnJvd0Rvd24nKSkgaXogKz0gMTtcbiAgICBpZiAoa2V5cy5oYXMoJ0tleUEnKSB8fCBrZXlzLmhhcygnQXJyb3dMZWZ0JykpIGl4IC09IDE7XG4gICAgaWYgKGtleXMuaGFzKCdLZXlEJykgfHwga2V5cy5oYXMoJ0Fycm93UmlnaHQnKSkgaXggKz0gMTtcblxuICAgIGNvbnN0IHBhZHMgPSBuYXZpZ2F0b3IuZ2V0R2FtZXBhZHM/LigpO1xuICAgIGlmIChwYWRzKSB7XG4gICAgICBmb3IgKGNvbnN0IGdwIG9mIHBhZHMpIHtcbiAgICAgICAgaWYgKCFncCkgY29udGludWU7XG4gICAgICAgIGNvbnN0IGF4ID0gZ3AuYXhlc1swXSA/PyAwO1xuICAgICAgICBjb25zdCBheSA9IGdwLmF4ZXNbMV0gPz8gMDtcbiAgICAgICAgaWYgKE1hdGguaHlwb3QoYXgsIGF5KSA+IDAuMTgpIHtcbiAgICAgICAgICBpeCArPSBheDtcbiAgICAgICAgICBpeiArPSBheTtcbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cblxuICAgIGNvbnN0IGxlbiA9IE1hdGguaHlwb3QoaXgsIGl6KTtcbiAgICBpZiAobGVuID4gMSkge1xuICAgICAgaXggLz0gbGVuO1xuICAgICAgaXogLz0gbGVuO1xuICAgIH1cbiAgICByZXR1cm4geyB4OiBpeCwgejogaXogfTtcbiAgfVxuXG4gIGZ1bmN0aW9uIHN0YXJ0RXNjYXBlUGhhc2UoKTogdm9pZCB7XG4gICAgbWlzc2lvblBoYXNlID0gJ2VzY2FwZSc7XG4gICAgbGV2ZWwgPSAxO1xuICAgIGJpb21lID0gJ2dyYXNzJztcbiAgICB3b3JsZC5zZXRCaW9tZSgnZ3Jhc3MnLCBzY2VuZUZvZyk7XG4gICAgZW50aXRpZXMucGxheWVyWCA9IDA7XG4gICAgZW50aXRpZXMucGxheWVyWiA9IDE2LjA7XG4gICAgZW50aXRpZXMucGxheWVyQW5nbGUgPSAwO1xuICAgIHdhdmVUb3RhbCA9IDg7XG4gICAgd2F2ZVNwYXduZWQgPSAwO1xuICAgIHdhdmVLaWxsZWQgPSAwO1xuXG4gICAgLy8gU3Bhd24gNSBwdXJzdWluZyB6b21iaWVzIGJlaGluZCB0aGUgcGxheWVyIG9uIHRoZSBlc2NhcGUgc3RyZWV0IVxuICAgIGNvbnN0IGNoYXNlckNvb3JkczogQXJyYXk8W251bWJlciwgbnVtYmVyXT4gPSBbXG4gICAgICBbLTEuOCwgMjEuMF0sXG4gICAgICBbMC4yLCAyMi4wXSxcbiAgICAgIFsyLjEsIDIxLjJdLFxuICAgICAgWy0wLjksIDIzLjhdLFxuICAgICAgWzEuNCwgMjQuMF0sXG4gICAgXTtcbiAgICBmb3IgKGNvbnN0IFtjeCwgY3pdIG9mIGNoYXNlckNvb3Jkcykge1xuICAgICAgZW50aXRpZXMuc3Bhd25FbmVteSgnbm9ybWFsJywgY3gsIGN6LCAwLCAxLCB0cnVlKTtcbiAgICB9XG5cbiAgICB1aS5zaG93V2F2ZUJhbm5lcignQ09SUkEgUEFSQSBPIEFCUklHTyEnKTtcbiAgfVxuXG4gIGZ1bmN0aW9uIHRyaWdnZXJFbnRlclNhZmVSb29tKCk6IHZvaWQge1xuICAgIGlmIChtaXNzaW9uUGhhc2UgIT09ICdlc2NhcGUnKSByZXR1cm47XG4gICAgbWlzc2lvblBoYXNlID0gJ2RlZmVuZF9yb29tJztcbiAgICB3b3JsZC5jbG9zZUVudHJhbmNlR2F0ZSgpO1xuICAgIHBoeXNpY3Muc2V0RHluYW1pY0JhcnJpZXIoJ2VudHJhbmNlX2dhdGUnLCB3b3JsZC5lbnRyYW5jZUdhdGVBQUJCKTtcbiAgICBhdWRpby5wbGF5KCdnYXRlX2JyZWFrJywgeyB2b2x1bWU6IDAuNiwgcmF0ZTogMC43MiB9KTtcbiAgICBzY3JlZW5TaGFrZSA9IE1hdGgubWF4KHNjcmVlblNoYWtlLCAwLjM0KTtcbiAgICB1aS5zaG93V2F2ZUJhbm5lcignUE9SVFx1MDBDM08gRkVDSEFETyEgREVSUk9URSBPUyBaVU1CSVMhJyk7XG4gICAgdWkuc3Bhd25Qb3B1cCgwLCAyLjYsIDUuNiwgJ1BPUlRcdTAwQzNPIFRSQU5DQURPIScsICdpbmZvJyk7XG5cbiAgICAvLyBDbGVhciBhbnkgc3RyZWV0IGNoYXNlcnMgbGVmdCBvdXRzaWRlIHNvdXRoIHNvIHdhdmUgMSBhdHRhY2tzIGNsZWFubHkgZnJvbSBOb3J0aCBHYXRlXG4gICAgZm9yIChsZXQgaSA9IGVudGl0aWVzLmVuZW1pZXMubGVuZ3RoIC0gMTsgaSA+PSAwOyBpLS0pIHtcbiAgICAgIGNvbnN0IGUgPSBlbnRpdGllcy5lbmVtaWVzW2ldO1xuICAgICAgaWYgKGUuaXNDaGFzZXIgJiYgZS56ID4gUk9PTTFfTUFYX1ogLSAwLjIpIHtcbiAgICAgICAgZW50aXRpZXMucmVtb3ZlRW5lbXkoaSk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBlLmlzQ2hhc2VyID0gZmFsc2U7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gQ29uZmlndXJlIFBoYXNlIDIgV2F2ZSAxICg4IHpvbWJpZXMgYXR0YWNraW5nIHRoZSBzbWFsbCByb29tLCBlbm91Z2ggY29pbnMgZm9yIEFyc2VuYWwhKVxuICAgIGxldmVsID0gMTtcbiAgICB3YXZlVG90YWwgPSA4O1xuICAgIHdhdmVTcGF3bmVkID0gMDtcbiAgICB3YXZlS2lsbGVkID0gMDtcbiAgICBzcGF3blRpbWVyID0gMC40O1xuICB9XG5cbiAgZnVuY3Rpb24gY29uZmlndXJlV2F2ZShsdmw6IG51bWJlcik6IHZvaWQge1xuICAgIGxldmVsID0gbHZsO1xuICAgIGNvbnN0IG5leHRCaW9tZTogQmlvbWVUeXBlID0gTWF0aC5mbG9vcigobHZsIC0gMSkgLyAzKSAlIDIgPT09IDEgPyAnZGVzZXJ0JyA6ICdncmFzcyc7XG4gICAgYmlvbWUgPSBuZXh0QmlvbWU7XG4gICAgd29ybGQuc2V0QmlvbWUoYmlvbWUsIHNjZW5lRm9nKTtcblxuICAgIHdhdmVUb3RhbCA9IDkgKyBsdmwgKiA0O1xuICAgIHdhdmVTcGF3bmVkID0gMDtcbiAgICB3YXZlS2lsbGVkID0gMDtcbiAgICBzcGF3blRpbWVyID0gMC42NTtcbiAgICB1aS5zaG93V2F2ZUJhbm5lcihiaW9tZSA9PT0gJ2Rlc2VydCcgJiYgbHZsICUgMyA9PT0gMSA/IGBERVNFUlRPIFx1MjAyMiBPTkRBICR7bHZsfWAgOiBgT05EQSAke2x2bH1gKTtcbiAgfVxuXG4gIGZ1bmN0aW9uIHN0YXJ0R2FtZSgpOiB2b2lkIHtcbiAgICBhdWRpby51bmxvY2tBbmRTdGFydEJnbSgpO1xuICAgIGF1ZGlvLnBsYXkoJ3VpX2NsaWNrJyk7XG4gICAgc2NyZWVuID0gJ3BsYXlpbmcnO1xuICAgIGFybW9yeU9wZW4gPSBmYWxzZTtcbiAgICB1aS5zaG93UGxheWluZygpO1xuICAgIHN0YXJ0RXNjYXBlUGhhc2UoKTtcbiAgICBzeW5jV2luZG93R2FtZSgpO1xuICB9XG5cbiAgZnVuY3Rpb24gcmVzdGFydEdhbWUoKTogdm9pZCB7XG4gICAgYXVkaW8udW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICBhdWRpby5wbGF5KCd1aV9jbGljaycpO1xuICAgIGVudGl0aWVzLnJlc2V0QWxsKCk7XG4gICAgd29ybGQucmVzZXRXb3JsZCgpO1xuICAgIHBoeXNpY3Muc2V0RHluYW1pY0JhcnJpZXIoJ2VudHJhbmNlX2dhdGUnLCBudWxsKTtcbiAgICBwaHlzaWNzLnNldER5bmFtaWNCYXJyaWVyKCdhcnNlbmFsX2Rvb3InLCB3b3JsZC5hcnNlbmFsRG9vckFBQkIpO1xuICAgIGZvciAoY29uc3QgZyBvZiB3b3JsZC5nYXRlcykge1xuICAgICAgcGh5c2ljcy5zZXREeW5hbWljQmFycmllcihnLmlkLCBnLmFhYmIpO1xuICAgIH1cbiAgICBwaHlzaWNzLnNwYXduSW5pdGlhbFByb3BzKCk7XG5cbiAgICBjb25zdCB0b3dlckNvc3RzID0gWzQ1LCA2NSwgOTVdO1xuICAgIGZvciAoY29uc3QgcGFkIG9mIHdvcmxkLnBhZHMpIHtcbiAgICAgIHBhZC5wcm9ncmVzcyA9IDA7XG4gICAgICBwYWQubWF4ZWQgPSBmYWxzZTtcbiAgICAgIGlmIChwYWQuaWQuc3RhcnRzV2l0aCgncGFkX3Rvd2VyXycpKSB7XG4gICAgICAgIHBhZC5raW5kID0gJ3Rvd2VyJztcbiAgICAgICAgcGFkLmxhYmVsID0gJ1RvcnJlJztcbiAgICAgICAgcGFkLmNvc3QgPSB0b3dlckNvc3RzW3BhZC50YXJnZXRJbmRleF0gPz8gODA7XG4gICAgICB9IGVsc2UgaWYgKHBhZC5pZC5zdGFydHNXaXRoKCdwYWRfZ2F0ZV8nKSkge1xuICAgICAgICBwYWQuY29zdCA9IDM1O1xuICAgICAgICBwYWQubGFiZWwgPSAnUG9ydFx1MDBFM28nO1xuICAgICAgfSBlbHNlIGlmIChwYWQuaWQgPT09ICdwYWRfdW5sb2NrX2Fyc2VuYWwnKSB7XG4gICAgICAgIHBhZC5oaWRkZW4gPSBmYWxzZTtcbiAgICAgICAgcGFkLmNvc3QgPSBBUlNFTkFMX1VOTE9DS19DT1NUO1xuICAgICAgfVxuICAgICAgcGFkLmxhc3RLZXkgPSAnJztcbiAgICB9XG4gICAgY29pbnMgPSAxMDtcbiAgICB0b3RhbENvaW5zRWFybmVkID0gMTA7XG4gICAga2lsbHMgPSAwO1xuICAgIHNjb3JlID0gMDtcbiAgICBkYW1hZ2VMZXZlbCA9IDE7XG4gICAgZmlyZVJhdGVMZXZlbCA9IDE7XG4gICAgd2F2ZUNsZWFyUGF1c2UgPSAwO1xuICAgIHNjcmVlbiA9ICdwbGF5aW5nJztcbiAgICBhcm1vcnlPcGVuID0gZmFsc2U7XG4gICAgdWkuc2hvd1BsYXlpbmcoKTtcbiAgICBzdGFydEVzY2FwZVBoYXNlKCk7XG4gICAgc3luY1dpbmRvd0dhbWUoKTtcbiAgfVxuXG4gIGZ1bmN0aW9uIHNwYXduV2F2ZUVuZW15KCk6IHZvaWQge1xuICAgIC8vIE9ubHkgdXNlIGdhdGVzIGJlbG9uZ2luZyB0byB1bmxvY2tlZCByb29tc1xuICAgIGNvbnN0IGF2YWlsYWJsZUdhdGVzID0gd29ybGQuYXJzZW5hbFVubG9ja2VkID8gWzAsIDEsIDJdIDogWzBdO1xuICAgIGNvbnN0IGdhdGVJZHggPSBhdmFpbGFibGVHYXRlc1t3YXZlU3Bhd25lZCAlIGF2YWlsYWJsZUdhdGVzLmxlbmd0aF07XG4gICAgY29uc3QgZ2F0ZSA9IHdvcmxkLmdhdGVzW2dhdGVJZHhdO1xuXG4gICAgLy8gU3Bhd24gY2xvc2VyIHRvIHRoZSBnYXRlIHNvIGFjdGlvbiBpcyBpbW1lZGlhdGUgYW5kIGNvaW5zIGxhbmQgbmVhcmJ5XG4gICAgY29uc3QgZGlzdCA9IDQuNSArIE1hdGgucmFuZG9tKCkgKiA0LjA7XG4gICAgY29uc3Qgc3ByZWFkID0gKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMy4yO1xuICAgIGNvbnN0IHN4ID0gZ2F0ZS54ICsgZ2F0ZS5zcGF3bkRpclggKiBkaXN0ICsgKGdhdGUuc3Bhd25EaXJaICE9PSAwID8gc3ByZWFkIDogMCk7XG4gICAgY29uc3Qgc3ogPSBnYXRlLnogKyBnYXRlLnNwYXduRGlyWiAqIGRpc3QgKyAoZ2F0ZS5zcGF3bkRpclggIT09IDAgPyBzcHJlYWQgOiAwKTtcblxuICAgIGxldCBraW5kOiBFbmVteUtpbmQgPSAnbm9ybWFsJztcbiAgICBpZiAod2F2ZVNwYXduZWQgPT09IHdhdmVUb3RhbCAtIDEgJiYgbGV2ZWwgPj0gMikge1xuICAgICAga2luZCA9ICdicnV0ZSc7XG4gICAgfSBlbHNlIGlmIChsZXZlbCA+PSAzICYmIHdhdmVTcGF3bmVkICUgNiA9PT0gNSkge1xuICAgICAga2luZCA9ICdicnV0ZSc7XG4gICAgfSBlbHNlIGlmIChsZXZlbCA+PSAyICYmIHdhdmVTcGF3bmVkICUgNCA9PT0gMikge1xuICAgICAga2luZCA9ICdydW5uZXInO1xuICAgIH1cblxuICAgIGVudGl0aWVzLnNwYXduRW5lbXkoa2luZCwgc3gsIHN6LCBnYXRlSWR4LCBsZXZlbCwgZmFsc2UpO1xuICAgIHdhdmVTcGF3bmVkKys7XG4gIH1cblxuICBmdW5jdGlvbiBkYW1hZ2VFbmVteShpZHg6IG51bWJlciwgZG1nOiBudW1iZXIsIGtub2NrWDogbnVtYmVyLCBrbm9ja1o6IG51bWJlcik6IHZvaWQge1xuICAgIGNvbnN0IGUgPSBlbnRpdGllcy5lbmVtaWVzW2lkeF07XG4gICAgaWYgKCFlKSByZXR1cm47XG4gICAgZS5ocCAtPSBkbWc7XG4gICAgZS5oaXRGbGFzaCA9IDEuMDtcbiAgICBlLnZ4ICs9IGtub2NrWDtcbiAgICBlLnZ6ICs9IGtub2NrWjtcbiAgICBlLnN0YWdnZXJUaWx0ID0gTWF0aC5taW4oMC41NSwgZS5zdGFnZ2VyVGlsdCArIDAuMzIpO1xuICAgIGVudGl0aWVzLnNwYXduSGl0U3BhcmtzKGUueCwgMS4wLCBlLnosIDQsIHRydWUpO1xuICAgIGF1ZGlvLnBsYXkoJ2hpdCcsIHsgdm9sdW1lOiAwLjQsIGppdHRlcjogMC4xNSwgbWluR2FwTXM6IDU1IH0pO1xuXG4gICAgaWYgKGUuaHAgPD0gMCkge1xuICAgICAgY29uc3QgZXggPSBlLng7XG4gICAgICBjb25zdCBleiA9IGUuejtcbiAgICAgIGNvbnN0IGRyb3BDb2lucyA9IGUuY29pbkRyb3A7XG4gICAgICBjb25zdCBkcm9wR2VtID0gTWF0aC5yYW5kb20oKSA8IGUuZ2VtQ2hhbmNlO1xuICAgICAgY29uc3QgaXNCcnV0ZSA9IGUua2luZCA9PT0gJ2JydXRlJztcbiAgICAgIGNvbnN0IHdhc0NoYXNlciA9IEJvb2xlYW4oZS5pc0NoYXNlcik7XG4gICAgICBlbnRpdGllcy5yZW1vdmVFbmVteShpZHgpO1xuXG4gICAgICBraWxscysrO1xuICAgICAgaWYgKCF3YXNDaGFzZXIpIHdhdmVLaWxsZWQrKztcbiAgICAgIHNjb3JlICs9IGlzQnJ1dGUgPyA1MCA6IDE1O1xuXG4gICAgICAvLyBSZWFsIFJhcGllcjNEIHBoeXNpY3MgZGVicmlzIGN1YmVzIHR1bWJsaW5nIG91dHdhcmQgb24gZW5lbXkgZGVhdGghXG4gICAgICBwaHlzaWNzLnNwYXduRGVicmlzQnVyc3QoXG4gICAgICAgIGV4LFxuICAgICAgICAwLjc1LFxuICAgICAgICBleixcbiAgICAgICAgaXNCcnV0ZSA/ICdicnV0ZScgOiAnem9tYmllJyxcbiAgICAgICAgaXNCcnV0ZSA/IDggOiA1LFxuICAgICAgICBrbm9ja1ggKiAwLjQ1LFxuICAgICAgICBrbm9ja1ogKiAwLjQ1XG4gICAgICApO1xuXG4gICAgICBpZiAoaXNCcnV0ZSkge1xuICAgICAgICBlbnRpdGllcy5zcGF3bkV4cGxvc2lvbihleCwgZXosIDIuNSk7XG4gICAgICAgIHBoeXNpY3MuYXBwbHlFeHBsb3Npb25JbXB1bHNlKGV4LCBleiwgNC41LCA4LjApO1xuICAgICAgICBhdWRpby5wbGF5KCdleHBsb3Npb24nLCB7IHZvbHVtZTogMC41NSB9KTtcbiAgICAgICAgc2NyZWVuU2hha2UgPSBNYXRoLm1heChzY3JlZW5TaGFrZSwgMC4zNSk7XG4gICAgICB9XG5cbiAgICAgIC8vIERyb3AgY29pbnMgd2l0aCBhIGdlbnRsZSB0b3NzIGJpYXMgdG93YXJkIHBsYXllciBzbyB0aGV5IGFyZSBhbHdheXMgcmVhY2hhYmxlXG4gICAgICBjb25zdCBjb2luQ291bnQgPSBpc0JydXRlID8gNSA6IDI7XG4gICAgICBjb25zdCBwZXJDb2luID0gTWF0aC5tYXgoMSwgTWF0aC5yb3VuZChkcm9wQ29pbnMgLyBjb2luQ291bnQpKTtcbiAgICAgIGZvciAobGV0IGMgPSAwOyBjIDwgY29pbkNvdW50OyBjKyspIHtcbiAgICAgICAgZW50aXRpZXMuc3Bhd25QaWNrdXAoJ2NvaW4nLCBleCwgZXosIHBlckNvaW4sIGVudGl0aWVzLnBsYXllclgsIGVudGl0aWVzLnBsYXllclopO1xuICAgICAgfVxuICAgICAgaWYgKGRyb3BHZW0pIHtcbiAgICAgICAgZW50aXRpZXMuc3Bhd25QaWNrdXAoJ2dlbScsIGV4LCBleiwgaXNCcnV0ZSA/IDMgOiAxLCBlbnRpdGllcy5wbGF5ZXJYLCBlbnRpdGllcy5wbGF5ZXJaKTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBmdW5jdGlvbiB0cmlnZ2VyQmFycmVsRXhwbG9zaW9uKGJ4OiBudW1iZXIsIGJ6OiBudW1iZXIpOiB2b2lkIHtcbiAgICBlbnRpdGllcy5zcGF3bkV4cGxvc2lvbihieCwgYnosIDMuOCk7XG4gICAgcGh5c2ljcy5hcHBseUV4cGxvc2lvbkltcHVsc2UoYngsIGJ6LCA1LjUsIDExLjApO1xuICAgIGF1ZGlvLnBsYXkoJ2V4cGxvc2lvbicsIHsgdm9sdW1lOiAwLjY1IH0pO1xuICAgIHNjcmVlblNoYWtlID0gTWF0aC5tYXgoc2NyZWVuU2hha2UsIDAuNDIpO1xuICAgIHVpLnNwYXduUG9wdXAoYngsIDIuMCwgYnosICdCT09NIScsICdpbmZvJyk7XG5cbiAgICAvLyBEYW1hZ2UgYWxsIG5lYXJieSBlbmVtaWVzIHdpdGggaGVhdnkga25vY2tiYWNrXG4gICAgZm9yIChsZXQgayA9IGVudGl0aWVzLmVuZW1pZXMubGVuZ3RoIC0gMTsgayA+PSAwOyBrLS0pIHtcbiAgICAgIGNvbnN0IGVrID0gZW50aXRpZXMuZW5lbWllc1trXTtcbiAgICAgIGNvbnN0IGQgPSBNYXRoLmh5cG90KGVrLnggLSBieCwgZWsueiAtIGJ6KTtcbiAgICAgIGlmIChkIDw9IDQuMikge1xuICAgICAgICBjb25zdCBueCA9IChlay54IC0gYngpIC8gTWF0aC5tYXgoMC4xLCBkKTtcbiAgICAgICAgY29uc3QgbnogPSAoZWsueiAtIGJ6KSAvIE1hdGgubWF4KDAuMSwgZCk7XG4gICAgICAgIGRhbWFnZUVuZW15KGssIDg1LCBueCAqIDkuMCwgbnogKiA5LjApO1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIGZ1bmN0aW9uIGZpbmROZWFyZXN0RW5lbXkoeDogbnVtYmVyLCB6OiBudW1iZXIsIG1heFJhbmdlOiBudW1iZXIpOiBudW1iZXIge1xuICAgIGxldCBiZXN0SWR4ID0gLTE7XG4gICAgbGV0IGJlc3REaXN0U3EgPSBtYXhSYW5nZSAqIG1heFJhbmdlO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgZW50aXRpZXMuZW5lbWllcy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgZSA9IGVudGl0aWVzLmVuZW1pZXNbaV07XG4gICAgICBjb25zdCBkeCA9IGUueCAtIHg7XG4gICAgICBjb25zdCBkeiA9IGUueiAtIHo7XG4gICAgICBjb25zdCBkU3EgPSBkeCAqIGR4ICsgZHogKiBkejtcbiAgICAgIGlmIChkU3EgPCBiZXN0RGlzdFNxKSB7XG4gICAgICAgIGJlc3REaXN0U3EgPSBkU3E7XG4gICAgICAgIGJlc3RJZHggPSBpO1xuICAgICAgfVxuICAgIH1cbiAgICByZXR1cm4gYmVzdElkeDtcbiAgfVxuXG4gIGZ1bmN0aW9uIGhhbmRsZVBhZEFjdGlvbihwYWQ6IEZsb29yUGFkKTogdm9pZCB7XG4gICAgaWYgKHBhZC5raW5kID09PSAndW5sb2NrX3Jvb20nKSB7XG4gICAgICBpZiAod29ybGQuYXJzZW5hbFVubG9ja2VkIHx8IGNvaW5zIDwgcGFkLmNvc3QpIHJldHVybjtcbiAgICAgIGNvaW5zIC09IHBhZC5jb3N0O1xuICAgICAgbWlzc2lvblBoYXNlID0gJ2Fyc2VuYWxfdW5sb2NrZWQnO1xuICAgICAgd29ybGQudW5sb2NrQXJzZW5hbFJvb20oKTtcbiAgICAgIHBoeXNpY3Muc2V0RHluYW1pY0JhcnJpZXIoJ2Fyc2VuYWxfZG9vcicsIG51bGwpO1xuICAgICAgYXVkaW8ucGxheSgnbGV2ZWxfdXAnLCB7IHZvbHVtZTogMC43MiB9KTtcbiAgICAgIHNjcmVlblNoYWtlID0gTWF0aC5tYXgoc2NyZWVuU2hha2UsIDAuMzgpO1xuICAgICAgZW50aXRpZXMuc3Bhd25IaXRTcGFya3MoNi41LCAxLjMsIDAuNywgMTQsIGZhbHNlKTtcbiAgICAgIHVpLnNob3dXYXZlQmFubmVyKCdTQUxBIERPIEFSU0VOQUwgREVTQkxPUVVFQURBIScpO1xuICAgICAgdWkuc3Bhd25Qb3B1cCg2LjUsIDIuNSwgMC43LCAnQVJTRU5BTCBBQkVSVE8hJywgJ2luZm8nKTtcbiAgICAgIHBhZC5wcm9ncmVzcyA9IDA7XG4gICAgICBwZXJzaXN0UHJvZ3Jlc3MoKTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBpZiAocGFkLmtpbmQgPT09ICdhcnNlbmFsJykge1xuICAgICAgaWYgKCF3b3JsZC5hcnNlbmFsVW5sb2NrZWQgfHwgYXJtb3J5UGFkQ29vbGRvd24gPiAwKSByZXR1cm47XG4gICAgICBhdWRpby5wbGF5KCd1aV9jbGljaycpO1xuICAgICAgYXJtb3J5T3BlbiA9IHRydWU7XG4gICAgICBwYWQucHJvZ3Jlc3MgPSAwO1xuICAgICAgdWkub3BlbkFybW9yeShidWlsZFNuYXBzaG90KCksIHVubG9ja2VkV2VhcG9ucyk7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgaWYgKHBhZC5raW5kID09PSAndG93ZXInKSB7XG4gICAgICBpZiAoY29pbnMgPCBwYWQuY29zdCkgcmV0dXJuO1xuICAgICAgY29pbnMgLT0gcGFkLmNvc3Q7XG4gICAgICBlbnRpdGllcy5idWlsZE9yVXBncmFkZVRvd2VyKHBhZC50YXJnZXRJbmRleCk7XG4gICAgICBwYWQua2luZCA9ICd1cGdyYWRlX3Rvd2VyJztcbiAgICAgIHBhZC5sYWJlbCA9ICdNZWxob3Jhcic7XG4gICAgICBwYWQuY29zdCA9IDg1ICsgcGFkLnRhcmdldEluZGV4ICogMTU7XG4gICAgICBwYWQucHJvZ3Jlc3MgPSAwO1xuICAgICAgYXVkaW8ucGxheSgnYnVpbGQnKTtcbiAgICAgIHVpLnNwYXduUG9wdXAocGFkLngsIDIuMiwgcGFkLnosICdUT1JSRSBDT05TVFJVXHUwMENEREEhJywgJ2luZm8nKTtcbiAgICB9IGVsc2UgaWYgKHBhZC5raW5kID09PSAndXBncmFkZV90b3dlcicpIHtcbiAgICAgIGNvbnN0IHRvd2VyID0gZW50aXRpZXMudG93ZXJzW3BhZC50YXJnZXRJbmRleF07XG4gICAgICBpZiAoIXRvd2VyIHx8IHRvd2VyLmxldmVsID49IDQgfHwgY29pbnMgPCBwYWQuY29zdCkgcmV0dXJuO1xuICAgICAgY29pbnMgLT0gcGFkLmNvc3Q7XG4gICAgICBlbnRpdGllcy5idWlsZE9yVXBncmFkZVRvd2VyKHBhZC50YXJnZXRJbmRleCk7XG4gICAgICBwYWQuY29zdCA9IE1hdGgucm91bmQocGFkLmNvc3QgKiAxLjY1KTtcbiAgICAgIHBhZC5wcm9ncmVzcyA9IDA7XG4gICAgICBpZiAodG93ZXIubGV2ZWwgPj0gNCkgcGFkLm1heGVkID0gdHJ1ZTtcbiAgICAgIGF1ZGlvLnBsYXkoJ2J1aWxkJyk7XG4gICAgICB1aS5zcGF3blBvcHVwKHRvd2VyLngsIDMuMCwgdG93ZXIueiwgYFRPUlJFIE5WLiR7dG93ZXIubGV2ZWx9IWAsICdpbmZvJyk7XG4gICAgfSBlbHNlIGlmIChwYWQua2luZCA9PT0gJ2dhdGUnKSB7XG4gICAgICBjb25zdCBnYXRlID0gd29ybGQuZ2F0ZXNbcGFkLnRhcmdldEluZGV4XTtcbiAgICAgIGlmICghZ2F0ZSB8fCBjb2lucyA8IHBhZC5jb3N0KSByZXR1cm47XG4gICAgICBjb2lucyAtPSBwYWQuY29zdDtcbiAgICAgIGlmIChnYXRlLmJyb2tlbiB8fCBnYXRlLmhwIDwgZ2F0ZS5tYXhIcCkge1xuICAgICAgICBnYXRlLmJyb2tlbiA9IGZhbHNlO1xuICAgICAgICBnYXRlLmhwID0gZ2F0ZS5tYXhIcDtcbiAgICAgICAgcGh5c2ljcy5zZXREeW5hbWljQmFycmllcihnYXRlLmlkLCBnYXRlLmFhYmIpO1xuICAgICAgICB1aS5zcGF3blBvcHVwKGdhdGUueCwgMi4zLCBnYXRlLnosICdQT1JUXHUwMEMzTyBSRVBBUkFETyEnLCAnaGVhbCcpO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgZ2F0ZS5sZXZlbCsrO1xuICAgICAgICBnYXRlLm1heEhwICs9IDEwMDtcbiAgICAgICAgZ2F0ZS5ocCA9IGdhdGUubWF4SHA7XG4gICAgICAgIHBhZC5jb3N0ICs9IDI1O1xuICAgICAgICB1aS5zcGF3blBvcHVwKGdhdGUueCwgMi4zLCBnYXRlLnosIGBQT1JUXHUwMEMzTyBOVi4ke2dhdGUubGV2ZWx9IWAsICdpbmZvJyk7XG4gICAgICB9XG4gICAgICBwYWQucHJvZ3Jlc3MgPSAwO1xuICAgICAgYXVkaW8ucGxheSgnYnVpbGQnKTtcbiAgICB9IGVsc2UgaWYgKHBhZC5raW5kID09PSAnaGVhbCcpIHtcbiAgICAgIGlmIChlbnRpdGllcy5wbGF5ZXJIcCA+PSBlbnRpdGllcy5wbGF5ZXJNYXhIcCB8fCBjb2lucyA8IHBhZC5jb3N0KSByZXR1cm47XG4gICAgICBjb2lucyAtPSBwYWQuY29zdDtcbiAgICAgIGVudGl0aWVzLnBsYXllckhwID0gZW50aXRpZXMucGxheWVyTWF4SHA7XG4gICAgICBwYWQucHJvZ3Jlc3MgPSAwO1xuICAgICAgYXVkaW8ucGxheSgnYnVpbGQnKTtcbiAgICAgIHVpLnNwYXduUG9wdXAoZW50aXRpZXMucGxheWVyWCwgMi40LCBlbnRpdGllcy5wbGF5ZXJaLCAnK1ZJREEgQ0hFSUEhJywgJ2hlYWwnKTtcbiAgICB9XG4gIH1cblxuICBmdW5jdGlvbiBzdGVwU2ltdWxhdGlvbihkdDogbnVtYmVyKTogdm9pZCB7XG4gICAgZWxhcHNlZCArPSBkdDtcbiAgICB3b3JsZC51cGRhdGUoZHQsIGVsYXBzZWQpO1xuXG4gICAgaWYgKHNjcmVlbiAhPT0gJ3BsYXlpbmcnIHx8IHBhdXNlZCB8fCBhcm1vcnlPcGVuKSB7XG4gICAgICBpZiAoc2NyZWVuID09PSAndGl0bGUnKSB7XG4gICAgICAgIGVudGl0aWVzLnVwZGF0ZVBsYXllckFuaW1hdGlvbihkdCwgMCk7XG4gICAgICAgIHBoeXNpY3Muc3RlcChkdCk7XG4gICAgICB9XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgaWYgKGFybW9yeVBhZENvb2xkb3duID4gMCkgYXJtb3J5UGFkQ29vbGRvd24gPSBNYXRoLm1heCgwLCBhcm1vcnlQYWRDb29sZG93biAtIGR0KTtcblxuICAgIC8vIDEuIFBsYXllciBNb3ZlbWVudCAmIFBoeXNpY2FsIFByb3AgUHVzaGluZ1xuICAgIGNvbnN0IG1vdmUgPSBnZXRNb3ZlSW5wdXQoKTtcbiAgICBjb25zdCBtb3ZlTWFnID0gTWF0aC5oeXBvdChtb3ZlLngsIG1vdmUueik7XG4gICAgY29uc3QgcGxheWVyU3BlZWQgPSBtaXNzaW9uUGhhc2UgPT09ICdlc2NhcGUnID8gOC4yIDogNy42O1xuICAgIGlmIChtb3ZlTWFnID4gMC4wNSkge1xuICAgICAgZW50aXRpZXMucGxheWVyWCArPSBtb3ZlLnggKiBwbGF5ZXJTcGVlZCAqIGR0O1xuICAgICAgZW50aXRpZXMucGxheWVyWiArPSBtb3ZlLnogKiBwbGF5ZXJTcGVlZCAqIGR0O1xuICAgICAgY29uc3QgcmVzb2x2ZWQgPSB3b3JsZC5yZXNvbHZlQ2lyY2xlQ29sbGlzaW9ucyhlbnRpdGllcy5wbGF5ZXJYLCBlbnRpdGllcy5wbGF5ZXJaLCAwLjQ4LCB0cnVlKTtcbiAgICAgIGVudGl0aWVzLnBsYXllclggPSByZXNvbHZlZC54O1xuICAgICAgZW50aXRpZXMucGxheWVyWiA9IHJlc29sdmVkLno7XG5cbiAgICAgIGlmIChtaXNzaW9uUGhhc2UgPT09ICdlc2NhcGUnKSB7XG4gICAgICAgIC8vIEtlZXAgcGxheWVyIHdpdGhpbiB0aGUgZXNjYXBlIHN0cmVldCAvIFJvb20gMSBjb3JyaWRvclxuICAgICAgICBlbnRpdGllcy5wbGF5ZXJYID0gVEhSRUUuTWF0aFV0aWxzLmNsYW1wKGVudGl0aWVzLnBsYXllclgsIC01LjgsIDUuOCk7XG4gICAgICAgIGVudGl0aWVzLnBsYXllclogPSBUSFJFRS5NYXRoVXRpbHMuY2xhbXAoZW50aXRpZXMucGxheWVyWiwgUk9PTTFfTUlOX1ogKyAwLjgsIDIyLjApO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgY29uc3QgbWF4WCA9IHdvcmxkLmFyc2VuYWxVbmxvY2tlZCA/IFJPT00yX01BWF9YIC0gMC44IDogUk9PTTFfTUFYX1ggLSAwLjg7XG4gICAgICAgIGVudGl0aWVzLnBsYXllclggPSBUSFJFRS5NYXRoVXRpbHMuY2xhbXAoZW50aXRpZXMucGxheWVyWCwgUk9PTTFfTUlOX1ggKyAwLjgsIG1heFgpO1xuICAgICAgICBlbnRpdGllcy5wbGF5ZXJaID0gVEhSRUUuTWF0aFV0aWxzLmNsYW1wKGVudGl0aWVzLnBsYXllclosIFJPT00xX01JTl9aICsgMC44LCBST09NMV9NQVhfWiAtIDAuOCk7XG4gICAgICB9XG5cbiAgICAgIHBoeXNpY3MucHVzaFByb3BzRnJvbUNpcmNsZShlbnRpdGllcy5wbGF5ZXJYLCBlbnRpdGllcy5wbGF5ZXJaLCAwLjU2LCA0LjIpO1xuICAgIH1cblxuICAgIC8vIENoZWNrIFBoYXNlIDEgLT4gUGhhc2UgMiB0cmlnZ2VyIChQbGF5ZXIgZW50ZXJzIFNtYWxsIFNhZmUgUm9vbSEpXG4gICAgaWYgKFxuICAgICAgbWlzc2lvblBoYXNlID09PSAnZXNjYXBlJyAmJlxuICAgICAgZW50aXRpZXMucGxheWVyWiA8IFJPT00xX01BWF9aIC0gMS4yICYmXG4gICAgICBlbnRpdGllcy5wbGF5ZXJYID4gUk9PTTFfTUlOX1ggKyAwLjUgJiZcbiAgICAgIGVudGl0aWVzLnBsYXllclggPCBST09NMV9NQVhfWCAtIDAuNVxuICAgICkge1xuICAgICAgdHJpZ2dlckVudGVyU2FmZVJvb20oKTtcbiAgICB9XG5cbiAgICAvLyAyLiBQbGF5ZXIgQXV0by1BaW0gJiBBdXRvLUZpcmVcbiAgICBjb25zdCB3ZWFwb24gPSBnZXRBY3RpdmVXZWFwb24oKTtcbiAgICBjb25zdCBlZmZEYW1hZ2UgPSB3ZWFwb24uZGFtYWdlICogKDEgKyAoZGFtYWdlTGV2ZWwgLSAxKSAqIDAuMjIpO1xuICAgIGNvbnN0IGVmZkZpcmVSYXRlID0gd2VhcG9uLmZpcmVSYXRlICogKDEgKyAoZmlyZVJhdGVMZXZlbCAtIDEpICogMC4xNCk7XG4gICAgY29uc3QgdGFyZ2V0SWR4ID0gZmluZE5lYXJlc3RFbmVteShlbnRpdGllcy5wbGF5ZXJYLCBlbnRpdGllcy5wbGF5ZXJaLCB3ZWFwb24ucmFuZ2UpO1xuXG4gICAgaWYgKHRhcmdldElkeCAhPT0gLTEpIHtcbiAgICAgIGNvbnN0IHRhcmdldCA9IGVudGl0aWVzLmVuZW1pZXNbdGFyZ2V0SWR4XTtcbiAgICAgIGNvbnN0IGR4ID0gdGFyZ2V0LnggLSBlbnRpdGllcy5wbGF5ZXJYO1xuICAgICAgY29uc3QgZHogPSB0YXJnZXQueiAtIGVudGl0aWVzLnBsYXllclo7XG4gICAgICBjb25zdCBkZXNpcmVkQW5nbGUgPSBNYXRoLmF0YW4yKC1keCwgLWR6KTtcbiAgICAgIGxldCBkaWZmID0gZGVzaXJlZEFuZ2xlIC0gZW50aXRpZXMucGxheWVyQW5nbGU7XG4gICAgICB3aGlsZSAoZGlmZiA+IE1hdGguUEkpIGRpZmYgLT0gTWF0aC5QSSAqIDI7XG4gICAgICB3aGlsZSAoZGlmZiA8IC1NYXRoLlBJKSBkaWZmICs9IE1hdGguUEkgKiAyO1xuICAgICAgZW50aXRpZXMucGxheWVyQW5nbGUgKz0gZGlmZiAqIE1hdGgubWluKDEsIGR0ICogMTYpO1xuXG4gICAgICBlbnRpdGllcy5wbGF5ZXJGaXJlQ29vbGRvd24gLT0gZHQ7XG4gICAgICBpZiAoZW50aXRpZXMucGxheWVyRmlyZUNvb2xkb3duIDw9IDApIHtcbiAgICAgICAgZW50aXRpZXMucGxheWVyRmlyZUNvb2xkb3duID0gMSAvIGVmZkZpcmVSYXRlO1xuICAgICAgICBjb25zdCBiYXJyZWxYID0gZW50aXRpZXMucGxheWVyWCAtIE1hdGguc2luKGVudGl0aWVzLnBsYXllckFuZ2xlKSAqIDAuODU7XG4gICAgICAgIGNvbnN0IGJhcnJlbFogPSBlbnRpdGllcy5wbGF5ZXJaIC0gTWF0aC5jb3MoZW50aXRpZXMucGxheWVyQW5nbGUpICogMC44NTtcbiAgICAgICAgZm9yIChsZXQgcCA9IDA7IHAgPCB3ZWFwb24ucGVsbGV0czsgcCsrKSB7XG4gICAgICAgICAgY29uc3Qgaml0dGVyID0gKE1hdGgucmFuZG9tKCkgLSAwLjUpICogd2VhcG9uLnNwcmVhZDtcbiAgICAgICAgICBlbnRpdGllcy5zcGF3blByb2plY3RpbGUoYmFycmVsWCwgMC45NiwgYmFycmVsWiwgZW50aXRpZXMucGxheWVyQW5nbGUgKyBqaXR0ZXIsIHdlYXBvbiwgZWZmRGFtYWdlKTtcbiAgICAgICAgfVxuICAgICAgICBlbnRpdGllcy50cmlnZ2VyUGxheWVyTXV6emxlKGVudGl0aWVzLnBsYXllckFuZ2xlKTtcbiAgICAgICAgYXVkaW8ucGxheSh3ZWFwb24uc2Z4LCB7IHZvbHVtZTogMC40NSwgaml0dGVyOiAwLjEsIG1pbkdhcE1zOiA1NSB9KTtcbiAgICAgIH1cbiAgICB9IGVsc2UgaWYgKG1vdmVNYWcgPiAwLjA4KSB7XG4gICAgICBjb25zdCBtb3ZlQW5nbGUgPSBNYXRoLmF0YW4yKC1tb3ZlLngsIC1tb3ZlLnopO1xuICAgICAgbGV0IGRpZmYgPSBtb3ZlQW5nbGUgLSBlbnRpdGllcy5wbGF5ZXJBbmdsZTtcbiAgICAgIHdoaWxlIChkaWZmID4gTWF0aC5QSSkgZGlmZiAtPSBNYXRoLlBJICogMjtcbiAgICAgIHdoaWxlIChkaWZmIDwgLU1hdGguUEkpIGRpZmYgKz0gTWF0aC5QSSAqIDI7XG4gICAgICBlbnRpdGllcy5wbGF5ZXJBbmdsZSArPSBkaWZmICogTWF0aC5taW4oMSwgZHQgKiAxMik7XG4gICAgfVxuICAgIGVudGl0aWVzLnVwZGF0ZVBsYXllckFuaW1hdGlvbihkdCwgbW92ZU1hZyAqIHBsYXllclNwZWVkLCBtb3ZlLngsIG1vdmUueik7XG5cbiAgICAvLyAzLiBTZW50cnkgVG93ZXJzIEF1dG8tRmlyZVxuICAgIGZvciAoY29uc3QgdG93ZXIgb2YgZW50aXRpZXMudG93ZXJzKSB7XG4gICAgICBpZiAoIXRvd2VyLmJ1aWx0IHx8ICF0b3dlci5yb290IHx8ICF0b3dlci5ndW5uZXJQaXZvdCkgY29udGludWU7XG4gICAgICBpZiAodG93ZXIucG9wU2NhbGUgPCAxKSB7XG4gICAgICAgIHRvd2VyLnBvcFNjYWxlID0gTWF0aC5taW4oMSwgdG93ZXIucG9wU2NhbGUgKyBkdCAqIDQuNSk7XG4gICAgICAgIGNvbnN0IGJvdW5jZSA9IDEgKyBNYXRoLnNpbih0b3dlci5wb3BTY2FsZSAqIE1hdGguUEkpICogMC4xNTtcbiAgICAgICAgdG93ZXIucm9vdC5zY2FsZS5zZXRTY2FsYXIodG93ZXIucG9wU2NhbGUgKiBib3VuY2UpO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgdG93ZXIucm9vdC5zY2FsZS5zZXRTY2FsYXIoMSk7XG4gICAgICB9XG5cbiAgICAgIGlmICh0b3dlci5tdXp6bGVUaW1lciA+IDApIHtcbiAgICAgICAgdG93ZXIubXV6emxlVGltZXIgLT0gZHQ7XG4gICAgICAgIGlmICh0b3dlci5tdXp6bGVUaW1lciA8PSAwICYmIHRvd2VyLm11enpsZUZsYXNoKSB0b3dlci5tdXp6bGVGbGFzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICB9XG5cbiAgICAgIGNvbnN0IHJhbmdlID0gMTMuNSArIHRvd2VyLmxldmVsICogMS4yO1xuICAgICAgY29uc3QgdElkeCA9IGZpbmROZWFyZXN0RW5lbXkodG93ZXIueCwgdG93ZXIueiwgcmFuZ2UpO1xuICAgICAgaWYgKHRJZHggIT09IC0xKSB7XG4gICAgICAgIGNvbnN0IHRlID0gZW50aXRpZXMuZW5lbWllc1t0SWR4XTtcbiAgICAgICAgY29uc3QgYW5nID0gTWF0aC5hdGFuMigtKHRlLnggLSB0b3dlci54KSwgLSh0ZS56IC0gdG93ZXIueikpO1xuICAgICAgICB0b3dlci5ndW5uZXJQaXZvdC5yb3RhdGlvbi55ID0gYW5nO1xuICAgICAgICB0b3dlci5maXJlQ29vbGRvd24gLT0gZHQ7XG4gICAgICAgIGlmICh0b3dlci5maXJlQ29vbGRvd24gPD0gMCkge1xuICAgICAgICAgIHRvd2VyLmZpcmVDb29sZG93biA9IDEgLyAoMi40ICsgdG93ZXIubGV2ZWwgKiAwLjk1KTtcbiAgICAgICAgICBjb25zdCBkbWcgPSAxMSArIHRvd2VyLmxldmVsICogNTtcbiAgICAgICAgICBjb25zdCBieCA9IHRvd2VyLnggLSBNYXRoLnNpbihhbmcpICogMC45O1xuICAgICAgICAgIGNvbnN0IGJ6ID0gdG93ZXIueiAtIE1hdGguY29zKGFuZykgKiAwLjk7XG4gICAgICAgICAgZW50aXRpZXMuc3Bhd25Qcm9qZWN0aWxlKGJ4LCAyLjM1LCBieiwgYW5nLCBXRUFQT05TWzBdLCBkbWcpO1xuICAgICAgICAgIGlmICh0b3dlci5tdXp6bGVGbGFzaCkge1xuICAgICAgICAgICAgdG93ZXIubXV6emxlRmxhc2gudmlzaWJsZSA9IHRydWU7XG4gICAgICAgICAgICB0b3dlci5tdXp6bGVGbGFzaC5yb3RhdGlvbi56ID0gTWF0aC5yYW5kb20oKSAqIE1hdGguUEkgKiAyO1xuICAgICAgICAgIH1cbiAgICAgICAgICB0b3dlci5tdXp6bGVUaW1lciA9IDAuMDU7XG4gICAgICAgICAgYXVkaW8ucGxheSgnc2hvb3RfcmlmbGUnLCB7IHZvbHVtZTogMC4yNCwgcmF0ZTogMS4xOCwgaml0dGVyOiAwLjEsIG1pbkdhcE1zOiA3NSB9KTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cblxuICAgIC8vIDQuIEZsb29yIFBhZCBJbnRlcmFjdGlvbnNcbiAgICBvbkJlbmNoUGFkID0gZmFsc2U7XG4gICAgZm9yIChjb25zdCBwYWQgb2Ygd29ybGQucGFkcykge1xuICAgICAgaWYgKHBhZC5oaWRkZW4pIGNvbnRpbnVlO1xuICAgICAgaWYgKHBhZC5yZXF1aXJlc0Fyc2VuYWwgJiYgIXdvcmxkLmFyc2VuYWxVbmxvY2tlZCkge1xuICAgICAgICB3b3JsZC5yZWZyZXNoUGFkVmlzdWFsKHBhZCwgZmFsc2UpO1xuICAgICAgICBjb250aW51ZTtcbiAgICAgIH1cblxuICAgICAgY29uc3QgZGlzdCA9IE1hdGguaHlwb3QoZW50aXRpZXMucGxheWVyWCAtIHBhZC54LCBlbnRpdGllcy5wbGF5ZXJaIC0gcGFkLnopO1xuICAgICAgY29uc3QgaW5zaWRlID0gZGlzdCA8IHBhZC5yYWRpdXM7XG5cbiAgICAgIGlmIChwYWQua2luZCA9PT0gJ2dhdGUnKSB7XG4gICAgICAgIGNvbnN0IGcgPSB3b3JsZC5nYXRlc1twYWQudGFyZ2V0SW5kZXhdO1xuICAgICAgICBwYWQubGFiZWwgPSBnICYmIChnLmJyb2tlbiB8fCBnLmhwIDwgZy5tYXhIcCkgPyAnUmVwYXJhcicgOiAnUmVmb3JcdTAwRTdhcic7XG4gICAgICB9XG5cbiAgICAgIGNvbnN0IGNhblVzZSA9XG4gICAgICAgIHBhZC5raW5kID09PSAnYmVuY2gnXG4gICAgICAgICAgPyB0cnVlXG4gICAgICAgICAgOiBwYWQua2luZCA9PT0gJ2Fyc2VuYWwnXG4gICAgICAgICAgICA/IGFybW9yeVBhZENvb2xkb3duIDw9IDBcbiAgICAgICAgICAgIDogcGFkLmtpbmQgPT09ICdoZWFsJ1xuICAgICAgICAgICAgICA/IGVudGl0aWVzLnBsYXllckhwIDwgZW50aXRpZXMucGxheWVyTWF4SHAgJiYgY29pbnMgPj0gcGFkLmNvc3RcbiAgICAgICAgICAgICAgOiAhcGFkLm1heGVkICYmIGNvaW5zID49IHBhZC5jb3N0O1xuXG4gICAgICBpZiAoaW5zaWRlICYmIHBhZC5raW5kID09PSAnYmVuY2gnKSB7XG4gICAgICAgIG9uQmVuY2hQYWQgPSB0cnVlO1xuICAgICAgICBwYWQucHJvZ3Jlc3MgPSAxO1xuICAgICAgfSBlbHNlIGlmIChpbnNpZGUgJiYgY2FuVXNlKSB7XG4gICAgICAgIGNvbnN0IGZpbGxSYXRlID0gcGFkLmtpbmQgPT09ICdhcnNlbmFsJyA/IDIuMiA6IDEuNjU7XG4gICAgICAgIHBhZC5wcm9ncmVzcyA9IE1hdGgubWluKDEsIHBhZC5wcm9ncmVzcyArIGR0ICogZmlsbFJhdGUpO1xuICAgICAgICBpZiAocGFkLnByb2dyZXNzID49IDEpIHtcbiAgICAgICAgICBoYW5kbGVQYWRBY3Rpb24ocGFkKTtcbiAgICAgICAgfVxuICAgICAgfSBlbHNlIHtcbiAgICAgICAgcGFkLnByb2dyZXNzID0gTWF0aC5tYXgoMCwgcGFkLnByb2dyZXNzIC0gZHQgKiAyLjUpO1xuICAgICAgfVxuXG4gICAgICB3b3JsZC5yZWZyZXNoUGFkVmlzdWFsKHBhZCwgY2FuVXNlKTtcbiAgICB9XG5cbiAgICAvLyA1LiBXYXZlIFNwYXduZXIgKEFjdGl2ZSBvbmNlIGluc2lkZSB0aGUgU2FmZSBSb29tISlcbiAgICBpZiAobWlzc2lvblBoYXNlICE9PSAnZXNjYXBlJykge1xuICAgICAgaWYgKHdhdmVTcGF3bmVkIDwgd2F2ZVRvdGFsKSB7XG4gICAgICAgIHNwYXduVGltZXIgLT0gZHQ7XG4gICAgICAgIGlmIChzcGF3blRpbWVyIDw9IDAgJiYgZW50aXRpZXMuZW5lbWllcy5sZW5ndGggPCAzMikge1xuICAgICAgICAgIHNwYXduV2F2ZUVuZW15KCk7XG4gICAgICAgICAgc3Bhd25UaW1lciA9IE1hdGgubWF4KDAuMzYsIDEuMSAtIGxldmVsICogMC4wNyk7XG4gICAgICAgIH1cbiAgICAgIH0gZWxzZSBpZiAoZW50aXRpZXMuZW5lbWllcy5sZW5ndGggPT09IDApIHtcbiAgICAgICAgLy8gQXV0by1tYWduZXRpemUgYW55IHJlbWFpbmluZyBjb2lucyBvbiB3YXZlIGNsZWFyIHNvIHBsYXllciBuZXZlciBtaXNzZXMgYSBzaW5nbGUgY29pbiFcbiAgICAgICAgZW50aXRpZXMubWFnbmV0aXplQWxsUGlja3VwcygpO1xuXG4gICAgICAgIGlmICh3YXZlQ2xlYXJQYXVzZSA8PSAwKSB7XG4gICAgICAgICAgd2F2ZUNsZWFyUGF1c2UgPSAyLjA7XG4gICAgICAgICAgY29uc3Qgd2F2ZUJvbnVzID0gMjUgKyBsZXZlbCAqIDEwO1xuICAgICAgICAgIGNvaW5zICs9IHdhdmVCb251cztcbiAgICAgICAgICB0b3RhbENvaW5zRWFybmVkICs9IHdhdmVCb251cztcbiAgICAgICAgICBnZW1zICs9IDI7XG4gICAgICAgICAgc2NvcmUgKz0gMTAwO1xuICAgICAgICAgIGF1ZGlvLnBsYXkoJ2xldmVsX3VwJywgeyB2b2x1bWU6IDAuNjUgfSk7XG4gICAgICAgICAgdWkuc3Bhd25Qb3B1cChlbnRpdGllcy5wbGF5ZXJYLCAyLjUsIGVudGl0aWVzLnBsYXllclosIGArJHt3YXZlQm9udXN9IE1PRURBUyFgLCAnY29pbicpO1xuICAgICAgICAgIHBlcnNpc3RQcm9ncmVzcygpO1xuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgIHdhdmVDbGVhclBhdXNlIC09IGR0O1xuICAgICAgICAgIGlmICh3YXZlQ2xlYXJQYXVzZSA8PSAwKSB7XG4gICAgICAgICAgICBjb25maWd1cmVXYXZlKGxldmVsICsgMSk7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gNi4gRW5lbXkgQUksIEdhdGUgQmFzaGluZywgUHJvcCBQdXNoaW5nICYgUGxheWVyIERhbWFnZVxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgZW50aXRpZXMuZW5lbWllcy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgZSA9IGVudGl0aWVzLmVuZW1pZXNbaV07XG4gICAgICBjb25zdCBnYXRlID0gd29ybGQuZ2F0ZXNbZS50YXJnZXRHYXRlSWR4XTtcbiAgICAgIGNvbnN0IGluc2lkZUJhc2UgPSB3b3JsZC5pc0luc2lkZUFjdGl2ZUNvbXBvdW5kKGUueCwgZS56KTtcblxuICAgICAgbGV0IGdvYWxYID0gZW50aXRpZXMucGxheWVyWDtcbiAgICAgIGxldCBnb2FsWiA9IGVudGl0aWVzLnBsYXllclo7XG4gICAgICBsZXQgYmFzaGluZ0dhdGUgPSBmYWxzZTtcblxuICAgICAgaWYgKCFlLmlzQ2hhc2VyICYmICFpbnNpZGVCYXNlKSB7XG4gICAgICAgIGlmICghZ2F0ZS5icm9rZW4pIHtcbiAgICAgICAgICBnb2FsWCA9IGdhdGUueCArIGdhdGUuc3Bhd25EaXJYICogMC44NTtcbiAgICAgICAgICBnb2FsWiA9IGdhdGUueiArIGdhdGUuc3Bhd25EaXJaICogMC44NTtcbiAgICAgICAgICBjb25zdCBkaXN0R2F0ZSA9IE1hdGguaHlwb3QoZ29hbFggLSBlLngsIGdvYWxaIC0gZS56KTtcbiAgICAgICAgICBpZiAoZGlzdEdhdGUgPCAxLjE1ICsgZS5yYWRpdXMpIHtcbiAgICAgICAgICAgIGJhc2hpbmdHYXRlID0gdHJ1ZTtcbiAgICAgICAgICAgIGUuYXR0YWNrQ29vbGRvd24gLT0gZHQ7XG4gICAgICAgICAgICBpZiAoZS5hdHRhY2tDb29sZG93biA8PSAwKSB7XG4gICAgICAgICAgICAgIGUuYXR0YWNrQ29vbGRvd24gPSAwLjg1O1xuICAgICAgICAgICAgICBnYXRlLmhwIC09IGUuZGFtYWdlO1xuICAgICAgICAgICAgICBnYXRlLmhpdEZsYXNoID0gMS4wO1xuICAgICAgICAgICAgICBhdWRpby5wbGF5KCdnYXRlX2hpdCcsIHsgdm9sdW1lOiAwLjM1LCBtaW5HYXBNczogMTEwIH0pO1xuICAgICAgICAgICAgICBlbnRpdGllcy5zcGF3bldvb2RTcGxpbnRlcnMoZ2F0ZS54LCBnYXRlLnosIGdhdGUuc3Bhd25EaXJYLCBnYXRlLnNwYXduRGlyWiwgMik7XG4gICAgICAgICAgICAgIGlmIChnYXRlLmhwIDw9IDApIHtcbiAgICAgICAgICAgICAgICBnYXRlLmhwID0gMDtcbiAgICAgICAgICAgICAgICBnYXRlLmJyb2tlbiA9IHRydWU7XG4gICAgICAgICAgICAgICAgcGh5c2ljcy5zZXREeW5hbWljQmFycmllcihnYXRlLmlkLCBudWxsKTtcbiAgICAgICAgICAgICAgICBhdWRpby5wbGF5KCdnYXRlX2JyZWFrJywgeyB2b2x1bWU6IDAuNyB9KTtcbiAgICAgICAgICAgICAgICBlbnRpdGllcy5zcGF3bldvb2RTcGxpbnRlcnMoZ2F0ZS54LCBnYXRlLnosIGdhdGUuc3Bhd25EaXJYLCBnYXRlLnNwYXduRGlyWiwgOCk7XG4gICAgICAgICAgICAgICAgc2NyZWVuU2hha2UgPSBNYXRoLm1heChzY3JlZW5TaGFrZSwgMC4zMik7XG4gICAgICAgICAgICAgICAgdWkuc3Bhd25Qb3B1cChnYXRlLngsIDIuMywgZ2F0ZS56LCAnUE9SVFx1MDBDM08gUVVFQlJBRE8hJywgJ2luZm8nKTtcbiAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfVxuICAgICAgICAgIH1cbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICBjb25zdCBkaXN0VG9HYXRlID0gTWF0aC5oeXBvdChnYXRlLnggLSBlLngsIGdhdGUueiAtIGUueik7XG4gICAgICAgICAgaWYgKGRpc3RUb0dhdGUgPiAxLjgpIHtcbiAgICAgICAgICAgIGdvYWxYID0gZ2F0ZS54IC0gZ2F0ZS5zcGF3bkRpclggKiAxLjI7XG4gICAgICAgICAgICBnb2FsWiA9IGdhdGUueiAtIGdhdGUuc3Bhd25EaXJaICogMS4yO1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICBjb25zdCBkeCA9IGdvYWxYIC0gZS54O1xuICAgICAgY29uc3QgZHogPSBnb2FsWiAtIGUuejtcbiAgICAgIGNvbnN0IGRpc3QgPSBNYXRoLmh5cG90KGR4LCBkeik7XG4gICAgICBpZiAoIWJhc2hpbmdHYXRlICYmIGRpc3QgPiAwLjEpIHtcbiAgICAgICAgZS54ICs9IChkeCAvIGRpc3QpICogZS5zcGVlZCAqIGR0O1xuICAgICAgICBlLnogKz0gKGR6IC8gZGlzdCkgKiBlLnNwZWVkICogZHQ7XG4gICAgICB9XG5cbiAgICAgIC8vIEtub2NrYmFjayB2ZWxvY2l0eSArIGRlY2F5XG4gICAgICBlLnggKz0gZS52eCAqIGR0O1xuICAgICAgZS56ICs9IGUudnogKiBkdDtcbiAgICAgIGUudnggKj0gTWF0aC5wb3coMC4wMywgZHQpO1xuICAgICAgZS52eiAqPSBNYXRoLnBvdygwLjAzLCBkdCk7XG5cbiAgICAgIC8vIFNvZnQgc2VwYXJhdGlvbiBiZXR3ZWVuIG5lYXJieSBlbmVtaWVzXG4gICAgICBmb3IgKGxldCBqID0gaSArIDE7IGogPCBlbnRpdGllcy5lbmVtaWVzLmxlbmd0aDsgaisrKSB7XG4gICAgICAgIGNvbnN0IG8gPSBlbnRpdGllcy5lbmVtaWVzW2pdO1xuICAgICAgICBjb25zdCBzeCA9IGUueCAtIG8ueDtcbiAgICAgICAgY29uc3Qgc3ogPSBlLnogLSBvLno7XG4gICAgICAgIGNvbnN0IG1pbkQgPSBlLnJhZGl1cyArIG8ucmFkaXVzO1xuICAgICAgICBjb25zdCBkU3EgPSBzeCAqIHN4ICsgc3ogKiBzejtcbiAgICAgICAgaWYgKGRTcSA+IDAuMDAwMSAmJiBkU3EgPCBtaW5EICogbWluRCkge1xuICAgICAgICAgIGNvbnN0IGQgPSBNYXRoLnNxcnQoZFNxKTtcbiAgICAgICAgICBjb25zdCBwdXNoID0gKG1pbkQgLSBkKSAqIDAuNDU7XG4gICAgICAgICAgY29uc3QgbnggPSBzeCAvIGQ7XG4gICAgICAgICAgY29uc3QgbnogPSBzeiAvIGQ7XG4gICAgICAgICAgZS54ICs9IG54ICogcHVzaDtcbiAgICAgICAgICBlLnogKz0gbnogKiBwdXNoO1xuICAgICAgICAgIG8ueCAtPSBueCAqIHB1c2g7XG4gICAgICAgICAgby56IC09IG56ICogcHVzaDtcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICBjb25zdCBjb2wgPSB3b3JsZC5yZXNvbHZlQ2lyY2xlQ29sbGlzaW9ucyhlLngsIGUueiwgZS5yYWRpdXMsIHRydWUpO1xuICAgICAgZS54ID0gY29sLng7XG4gICAgICBlLnogPSBjb2wuejtcblxuICAgICAgLy8gWm9tYmllcyBwaHlzaWNhbGx5IHB1c2ggY3JhdGVzICYgYmFycmVscyFcbiAgICAgIHBoeXNpY3MucHVzaFByb3BzRnJvbUNpcmNsZShlLngsIGUueiwgZS5yYWRpdXMgKyAwLjA4LCAyLjQpO1xuXG4gICAgICBlLnJvb3QucG9zaXRpb24uc2V0KGUueCwgMCwgZS56KTtcbiAgICAgIGlmIChkaXN0ID4gMC4wNSkge1xuICAgICAgICBlLnJvb3Qucm90YXRpb24ueSA9IE1hdGguYXRhbjIoLWR4LCAtZHopO1xuICAgICAgfVxuXG4gICAgICAvLyBEeW5hbWljIGtub2NrYmFjayBzdGFnZ2VyIHRpbHQgKyBydW4gd29iYmxlXG4gICAgICBlLnN0YWdnZXJUaWx0ID0gTWF0aC5tYXgoMCwgZS5zdGFnZ2VyVGlsdCAtIGR0ICogMy4yKTtcbiAgICAgIGUucGhhc2UgKz0gZHQgKiAoYmFzaGluZ0dhdGUgPyAxMiA6IDkuNSk7XG4gICAgICBlLm1vZGVsLnJvdGF0aW9uLnggPSBlLnN0YWdnZXJUaWx0O1xuICAgICAgZS5tb2RlbC5yb3RhdGlvbi56ID0gTWF0aC5zaW4oZS5waGFzZSkgKiAwLjA4O1xuXG4gICAgICBjb25zdCBzd2luZyA9IE1hdGguc2luKGUucGhhc2UpICogMC42NTtcbiAgICAgIGlmIChlLmxlZ0wpIGUubGVnTC5yb3RhdGlvbi54ID0gYmFzaGluZ0dhdGUgPyAwIDogc3dpbmc7XG4gICAgICBpZiAoZS5sZWdSKSBlLmxlZ1Iucm90YXRpb24ueCA9IGJhc2hpbmdHYXRlID8gMCA6IC1zd2luZztcbiAgICAgIGlmIChlLmFybUwpIGUuYXJtTC5yb3RhdGlvbi54ID0gMS4yNSArIE1hdGguc2luKGUucGhhc2UgKiAxLjQpICogKGJhc2hpbmdHYXRlID8gMC41IDogMC4yKTtcbiAgICAgIGlmIChlLmFybVIpIGUuYXJtUi5yb3RhdGlvbi54ID0gMS4yNSAtIE1hdGguc2luKGUucGhhc2UgKiAxLjQpICogKGJhc2hpbmdHYXRlID8gMC41IDogMC4yKTtcblxuICAgICAgaWYgKGUuaGl0Rmxhc2ggPiAwKSB7XG4gICAgICAgIGUuaGl0Rmxhc2ggPSBNYXRoLm1heCgwLCBlLmhpdEZsYXNoIC0gZHQgKiA2KTtcbiAgICAgICAgZm9yIChjb25zdCBtIG9mIGUubWF0ZXJpYWxzKSB7XG4gICAgICAgICAgbS5lbWlzc2l2ZS5zZXRIZXgoMHhmZmZmZmYpO1xuICAgICAgICAgIG0uZW1pc3NpdmVJbnRlbnNpdHkgPSBlLmhpdEZsYXNoICogMC43ODtcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICAvLyBDb250YWN0IGRhbWFnZSB0byBQbGF5ZXJcbiAgICAgIGNvbnN0IGRpc3RQbGF5ZXIgPSBNYXRoLmh5cG90KGVudGl0aWVzLnBsYXllclggLSBlLngsIGVudGl0aWVzLnBsYXllclogLSBlLnopO1xuICAgICAgaWYgKGRpc3RQbGF5ZXIgPCBlLnJhZGl1cyArIDAuNTUpIHtcbiAgICAgICAgZS5hdHRhY2tDb29sZG93biAtPSBkdDtcbiAgICAgICAgaWYgKGUuYXR0YWNrQ29vbGRvd24gPD0gMCkge1xuICAgICAgICAgIGUuYXR0YWNrQ29vbGRvd24gPSAwLjc1O1xuICAgICAgICAgIGVudGl0aWVzLnBsYXllckhwID0gTWF0aC5tYXgoMCwgZW50aXRpZXMucGxheWVySHAgLSBlLmRhbWFnZSk7XG4gICAgICAgICAgZW50aXRpZXMudHJpZ2dlckh1cnRTcXVhc2goKTtcbiAgICAgICAgICBzY3JlZW5TaGFrZSA9IE1hdGgubWF4KHNjcmVlblNoYWtlLCAwLjI0KTtcbiAgICAgICAgICBhdWRpby5wbGF5KCdodXJ0JywgeyB2b2x1bWU6IDAuNTUgfSk7XG4gICAgICAgICAgbmF2aWdhdG9yLnZpYnJhdGU/LigyNSk7XG4gICAgICAgICAgaWYgKGVudGl0aWVzLnBsYXllckhwIDw9IDApIHtcbiAgICAgICAgICAgIHNjcmVlbiA9ICdnYW1lb3Zlcic7XG4gICAgICAgICAgICBwZXJzaXN0UHJvZ3Jlc3MoKTtcbiAgICAgICAgICAgIHVpLnNob3dHYW1lT3ZlcihsZXZlbCwga2lsbHMsIHRvdGFsQ29pbnNFYXJuZWQpO1xuICAgICAgICAgICAgc3luY1dpbmRvd0dhbWUoKTtcbiAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyA3LiBQcm9qZWN0aWxlcyBDb2xsaXNpb24gKEVuZW1pZXMgKyBEZXN0cnVjdGlibGUgUGh5c2ljcyBQcm9wcylcbiAgICBmb3IgKGxldCBpID0gZW50aXRpZXMucHJvamVjdGlsZXMubGVuZ3RoIC0gMTsgaSA+PSAwOyBpLS0pIHtcbiAgICAgIGNvbnN0IHAgPSBlbnRpdGllcy5wcm9qZWN0aWxlc1tpXTtcbiAgICAgIHAubGlmZSAtPSBkdDtcbiAgICAgIHAueCArPSBwLnZ4ICogZHQ7XG4gICAgICBwLnogKz0gcC52eiAqIGR0O1xuICAgICAgcC5tZXNoLnBvc2l0aW9uLnNldChwLngsIHAueSwgcC56KTtcbiAgICAgIGlmIChwLmlzRmxhbWUpIHtcbiAgICAgICAgcC5tZXNoLnNjYWxlLmFkZFNjYWxhcihkdCAqIDMuNSk7XG4gICAgICB9XG5cbiAgICAgIGxldCBoaXQgPSBmYWxzZTtcblxuICAgICAgLy8gQ2hlY2sgZW5lbWllc1xuICAgICAgZm9yIChsZXQgaiA9IGVudGl0aWVzLmVuZW1pZXMubGVuZ3RoIC0gMTsgaiA+PSAwOyBqLS0pIHtcbiAgICAgICAgY29uc3QgZSA9IGVudGl0aWVzLmVuZW1pZXNbal07XG4gICAgICAgIGNvbnN0IGhpdFIgPSBlLnJhZGl1cyArIChwLmlzRmxhbWUgPyAwLjU1IDogMC4zNSk7XG4gICAgICAgIGNvbnN0IGR4ID0gcC54IC0gZS54O1xuICAgICAgICBjb25zdCBkeiA9IHAueiAtIGUuejtcbiAgICAgICAgaWYgKGR4ICogZHggKyBkeiAqIGR6IDwgaGl0UiAqIGhpdFIpIHtcbiAgICAgICAgICBoaXQgPSB0cnVlO1xuICAgICAgICAgIGlmIChwLnNwbGFzaFJhZGl1cyA+IDApIHtcbiAgICAgICAgICAgIGlmIChwLmlzUm9ja2V0KSB7XG4gICAgICAgICAgICAgIGVudGl0aWVzLnNwYXduRXhwbG9zaW9uKHAueCwgcC56LCBwLnNwbGFzaFJhZGl1cyk7XG4gICAgICAgICAgICAgIHBoeXNpY3MuYXBwbHlFeHBsb3Npb25JbXB1bHNlKHAueCwgcC56LCBwLnNwbGFzaFJhZGl1cyArIDEuNSwgOS4wKTtcbiAgICAgICAgICAgICAgYXVkaW8ucGxheSgnZXhwbG9zaW9uJywgeyB2b2x1bWU6IDAuNTUgfSk7XG4gICAgICAgICAgICAgIHNjcmVlblNoYWtlID0gTWF0aC5tYXgoc2NyZWVuU2hha2UsIDAuMjgpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgZm9yIChsZXQgayA9IGVudGl0aWVzLmVuZW1pZXMubGVuZ3RoIC0gMTsgayA+PSAwOyBrLS0pIHtcbiAgICAgICAgICAgICAgY29uc3QgZWsgPSBlbnRpdGllcy5lbmVtaWVzW2tdO1xuICAgICAgICAgICAgICBpZiAoTWF0aC5oeXBvdChlay54IC0gcC54LCBlay56IC0gcC56KSA8PSBwLnNwbGFzaFJhZGl1cykge1xuICAgICAgICAgICAgICAgIGRhbWFnZUVuZW15KGssIHAuZGFtYWdlLCAoZWsueCAtIHAueCkgKiAzLjIsIChlay56IC0gcC56KSAqIDMuMik7XG4gICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgY29uc3Qgc3BkID0gTWF0aC5oeXBvdChwLnZ4LCBwLnZ6KSB8fCAxO1xuICAgICAgICAgICAgZGFtYWdlRW5lbXkoaiwgcC5kYW1hZ2UsIChwLnZ4IC8gc3BkKSAqIDQuMiwgKHAudnogLyBzcGQpICogNC4yKTtcbiAgICAgICAgICB9XG4gICAgICAgICAgYnJlYWs7XG4gICAgICAgIH1cbiAgICAgIH1cblxuICAgICAgLy8gQ2hlY2sgZGVzdHJ1Y3RpYmxlIHBoeXNpY3MgcHJvcHMgKGNyYXRlcyAmIGV4cGxvc2l2ZSBiYXJyZWxzKVxuICAgICAgaWYgKCFoaXQgJiYgIXAuaXNGbGFtZSkge1xuICAgICAgICBmb3IgKGNvbnN0IHByb3Agb2YgcGh5c2ljcy5wcm9wcykge1xuICAgICAgICAgIGlmIChwcm9wLmRlc3Ryb3llZCkgY29udGludWU7XG4gICAgICAgICAgY29uc3QgcHQgPSBwcm9wLmJvZHkudHJhbnNsYXRpb24oKTtcbiAgICAgICAgICBjb25zdCBkeCA9IHAueCAtIHB0Lng7XG4gICAgICAgICAgY29uc3QgZHogPSBwLnogLSBwdC56O1xuICAgICAgICAgIGNvbnN0IHIgPSBwcm9wLnJhZGl1cyArIDAuMjI7XG4gICAgICAgICAgaWYgKGR4ICogZHggKyBkeiAqIGR6IDwgciAqIHIpIHtcbiAgICAgICAgICAgIGhpdCA9IHRydWU7XG4gICAgICAgICAgICBjb25zdCBzcGQgPSBNYXRoLmh5cG90KHAudngsIHAudnopIHx8IDE7XG4gICAgICAgICAgICBjb25zdCByZXMgPSBwaHlzaWNzLmRhbWFnZVByb3AocHJvcCwgcC5kYW1hZ2UsIChwLnZ4IC8gc3BkKSAqIDMuOCwgKHAudnogLyBzcGQpICogMy44KTtcbiAgICAgICAgICAgIGVudGl0aWVzLnNwYXduSGl0U3BhcmtzKHAueCwgMC43LCBwLnosIDMsIGZhbHNlKTtcbiAgICAgICAgICAgIGF1ZGlvLnBsYXkoJ2dhdGVfaGl0JywgeyB2b2x1bWU6IDAuMjUsIHJhdGU6IDEuMjUsIG1pbkdhcE1zOiA2NSB9KTtcbiAgICAgICAgICAgIGlmIChyZXMuZGVzdHJveWVkKSB7XG4gICAgICAgICAgICAgIGlmIChyZXMua2luZCA9PT0gJ2JhcnJlbCcpIHtcbiAgICAgICAgICAgICAgICB0cmlnZ2VyQmFycmVsRXhwbG9zaW9uKHJlcy54LCByZXMueik7XG4gICAgICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAgICAgLy8gV29vZGVuIGNyYXRlIGRyb3BzIGJvbnVzIGNvaW5zIVxuICAgICAgICAgICAgICAgIGVudGl0aWVzLnNwYXduUGlja3VwKCdjb2luJywgcmVzLngsIHJlcy56LCA1LCBlbnRpdGllcy5wbGF5ZXJYLCBlbnRpdGllcy5wbGF5ZXJaKTtcbiAgICAgICAgICAgICAgICBlbnRpdGllcy5zcGF3blBpY2t1cCgnY29pbicsIHJlcy54LCByZXMueiwgNSwgZW50aXRpZXMucGxheWVyWCwgZW50aXRpZXMucGxheWVyWik7XG4gICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGJyZWFrO1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICBpZiAoaGl0IHx8IHAubGlmZSA8PSAwKSB7XG4gICAgICAgIGVudGl0aWVzLmdyb3VwLnJlbW92ZShwLm1lc2gpO1xuICAgICAgICBlbnRpdGllcy5wcm9qZWN0aWxlcy5zcGxpY2UoaSwgMSk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gOC4gUGlja3VwcyAoQm91bmNpbmcgUGh5c2ljcyArIEdlbmVyb3VzICYgQXV0by1NYWduZXRpemVkIENvbGxlY3Rpb24gb3ZlciBXYWxscy9HYXRlcyEpXG4gICAgZm9yIChsZXQgaSA9IGVudGl0aWVzLnBpY2t1cHMubGVuZ3RoIC0gMTsgaSA+PSAwOyBpLS0pIHtcbiAgICAgIGNvbnN0IHBrID0gZW50aXRpZXMucGlja3Vwc1tpXTtcbiAgICAgIHBrLmFnZSArPSBkdDtcblxuICAgICAgY29uc3QgZHggPSBlbnRpdGllcy5wbGF5ZXJYIC0gcGsueDtcbiAgICAgIGNvbnN0IGR6ID0gZW50aXRpZXMucGxheWVyWiAtIHBrLno7XG4gICAgICBjb25zdCBkaXN0ID0gTWF0aC5oeXBvdChkeCwgZHopO1xuXG4gICAgICAvLyBBdXRvLW1hZ25ldGl6ZSBpZiB3aXRoaW4gMTIuNW0sIE9SIGFmdGVyIDEuNnMgYW55d2hlcmUgb24gbWFwLCBPUiBmb3JjZWQgb24gd2F2ZSBjbGVhciFcbiAgICAgIGNvbnN0IG1hZ25ldEFjdGl2ZSA9IHBrLmFnZSA+IDAuMzIgJiYgKGRpc3QgPCAxMi41IHx8IHBrLmFnZSA+IDEuNiB8fCBway5mb3JjZU1hZ25ldCk7XG5cbiAgICAgIGlmIChtYWduZXRBY3RpdmUpIHtcbiAgICAgICAgY29uc3QgcHVsbFNwZWVkID0gTWF0aC5taW4oMjgsIDEzLjUgKyBway5hZ2UgKiA3LjUpO1xuICAgICAgICBway54ICs9IChkeCAvIE1hdGgubWF4KDAuMDEsIGRpc3QpKSAqIHB1bGxTcGVlZCAqIGR0O1xuICAgICAgICBway56ICs9IChkeiAvIE1hdGgubWF4KDAuMDEsIGRpc3QpKSAqIHB1bGxTcGVlZCAqIGR0O1xuICAgICAgICAvLyBHZW50bHkgYXJjIHVwIG92ZXIgZmVuY2VzL3dhbGxzIHdoaWxlIGZseWluZyB0byB0aGUgcGxheWVyXG4gICAgICAgIGNvbnN0IHRhcmdldFkgPSBkaXN0ID4gMi4yID8gMS4zNSA6IDAuNzU7XG4gICAgICAgIHBrLnkgKz0gKHRhcmdldFkgLSBway55KSAqIE1hdGgubWluKDEsIGR0ICogOCk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICAvLyBMaXZlbHkgYm91bmNpbmcgcGh5c2ljcyBiZWZvcmUgbWFnbmV0aXppbmdcbiAgICAgICAgcGsudnkgLT0gMTggKiBkdDtcbiAgICAgICAgcGsueCArPSBway52eCAqIGR0O1xuICAgICAgICBway55ICs9IHBrLnZ5ICogZHQ7XG4gICAgICAgIHBrLnogKz0gcGsudnogKiBkdDtcbiAgICAgICAgaWYgKHBrLnkgPCAwLjM0KSB7XG4gICAgICAgICAgcGsueSA9IDAuMzQ7XG4gICAgICAgICAgaWYgKE1hdGguYWJzKHBrLnZ5KSA+IDEuMSkge1xuICAgICAgICAgICAgcGsudnkgPSAtcGsudnkgKiAwLjQ4O1xuICAgICAgICAgICAgcGsudnggKj0gMC43NjtcbiAgICAgICAgICAgIHBrLnZ6ICo9IDAuNzY7XG4gICAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIHBrLnZ5ID0gMDtcbiAgICAgICAgICAgIHBrLnZ4ICo9IDAuODI7XG4gICAgICAgICAgICBway52eiAqPSAwLjgyO1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICBway5tZXNoLnBvc2l0aW9uLnNldChway54LCBway55ICsgTWF0aC5zaW4oZWxhcHNlZCAqIDUuNSArIGkpICogMC4wNiwgcGsueik7XG4gICAgICBway5tZXNoLnJvdGF0aW9uLnkgKz0gZHQgKiBway5yb3RTcGVlZDtcblxuICAgICAgaWYgKGRpc3QgPCAxLjI1ICYmIHBrLmFnZSA+IDAuMTYpIHtcbiAgICAgICAgaWYgKHBrLmtpbmQgPT09ICdjb2luJykge1xuICAgICAgICAgIGNvaW5zICs9IHBrLnZhbHVlO1xuICAgICAgICAgIHRvdGFsQ29pbnNFYXJuZWQgKz0gcGsudmFsdWU7XG4gICAgICAgICAgYXVkaW8ucGxheSgnY29pbicsIHsgdm9sdW1lOiAwLjQ1LCBqaXR0ZXI6IDAuMTIsIG1pbkdhcE1zOiA0NSB9KTtcbiAgICAgICAgICB1aS5zcGF3blBvcHVwKGVudGl0aWVzLnBsYXllclgsIDIuMCwgZW50aXRpZXMucGxheWVyWiwgYCske3BrLnZhbHVlfWAsICdjb2luJyk7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgZ2VtcyArPSBway52YWx1ZTtcbiAgICAgICAgICBhdWRpby5wbGF5KCdnZW0nLCB7IHZvbHVtZTogMC41NSB9KTtcbiAgICAgICAgICB1aS5zcGF3blBvcHVwKGVudGl0aWVzLnBsYXllclgsIDIuMiwgZW50aXRpZXMucGxheWVyWiwgYCske3BrLnZhbHVlfSBcdUQ4M0RcdURDOEVgLCAnZ2VtJyk7XG4gICAgICAgIH1cbiAgICAgICAgZW50aXRpZXMuZ3JvdXAucmVtb3ZlKHBrLm1lc2gpO1xuICAgICAgICBlbnRpdGllcy5waWNrdXBzLnNwbGljZShpLCAxKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyA5LiBTdGVwIFJhcGllcjNEIFBoeXNpY3MgJiBQYXJ0aWNsZXNcbiAgICBwaHlzaWNzLnN0ZXAoZHQpO1xuICAgIGVudGl0aWVzLnVwZGF0ZVBhcnRpY2xlcyhkdCk7XG5cbiAgICAvLyAxMC4gU2NyZWVuIHNoYWtlIGRlY2F5ICYgc3RhdGUgc3luY1xuICAgIGlmIChzY3JlZW5TaGFrZSA+IDApIHNjcmVlblNoYWtlID0gTWF0aC5tYXgoMCwgc2NyZWVuU2hha2UgLSBkdCAqIDEuOCk7XG4gICAgc3luY1dpbmRvd0dhbWUoKTtcbiAgfVxuXG4gIGZ1bmN0aW9uIHVwZGF0ZUNhbWVyYShkdDogbnVtYmVyKTogdm9pZCB7XG4gICAgaWYgKHNjcmVlbiA9PT0gJ3RpdGxlJykge1xuICAgICAgY29uc3QgYSA9IGVsYXBzZWQgKiAwLjI0O1xuICAgICAgY2FtZXJhLnBvc2l0aW9uLnNldChNYXRoLnNpbihhKSAqIDkuNSwgMTYuNSwgMjUuNSArIE1hdGguY29zKGEpICogMi41KTtcbiAgICAgIGNhbWVyYS5sb29rQXQoMCwgMC41LCA4LjApO1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIGNvbnN0IHNoYWtlWCA9IHNjcmVlblNoYWtlID4gMCA/IChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIHNjcmVlblNoYWtlIDogMDtcbiAgICBjb25zdCBzaGFrZVogPSBzY3JlZW5TaGFrZSA+IDAgPyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiBzY3JlZW5TaGFrZSA6IDA7XG4gICAgY29uc3QgaXNQb3J0cmFpdCA9IHdpbmRvdy5pbm5lckhlaWdodCA+IHdpbmRvdy5pbm5lcldpZHRoO1xuICAgIGNvbnN0IGNhbVkgPSBpc1BvcnRyYWl0ID8gMjAuNSA6IDE2LjI7XG4gICAgY29uc3QgY2FtWk9mZnNldCA9IGlzUG9ydHJhaXQgPyAxNS4wIDogMTIuNjtcblxuICAgIGNvbnN0IHRhcmdldENhbVggPSBlbnRpdGllcy5wbGF5ZXJYICogMC44NSArIHNoYWtlWDtcbiAgICBjb25zdCB0YXJnZXRDYW1aID0gZW50aXRpZXMucGxheWVyWiArIGNhbVpPZmZzZXQgKyBzaGFrZVo7XG4gICAgY2FtZXJhLnBvc2l0aW9uLnggKz0gKHRhcmdldENhbVggLSBjYW1lcmEucG9zaXRpb24ueCkgKiBNYXRoLm1pbigxLCBkdCAqIDYuNSk7XG4gICAgY2FtZXJhLnBvc2l0aW9uLnkgKz0gKGNhbVkgLSBjYW1lcmEucG9zaXRpb24ueSkgKiBNYXRoLm1pbigxLCBkdCAqIDYuNSk7XG4gICAgY2FtZXJhLnBvc2l0aW9uLnogKz0gKHRhcmdldENhbVogLSBjYW1lcmEucG9zaXRpb24ueikgKiBNYXRoLm1pbigxLCBkdCAqIDYuNSk7XG4gICAgY2FtZXJhLmxvb2tBdChlbnRpdGllcy5wbGF5ZXJYICogMC44MiwgMC40LCBlbnRpdGllcy5wbGF5ZXJaIC0gMS41KTtcblxuICAgIC8vIEtlZXAgZGlyZWN0aW9uYWwgc2hhZG93IGZydXN0dW0gdGlnaHRseSBjZW50ZXJlZCBvbiB0aGUgcGxheWVyXG4gICAgc3VuTGlnaHQucG9zaXRpb24uc2V0KGVudGl0aWVzLnBsYXllclggKyAxMywgMjUsIGVudGl0aWVzLnBsYXllclogKyAxMik7XG4gICAgc3VuTGlnaHQudGFyZ2V0LnBvc2l0aW9uLnNldChlbnRpdGllcy5wbGF5ZXJYLCAwLCBlbnRpdGllcy5wbGF5ZXJaKTtcbiAgfVxuXG4gIGNvbnN0IG9uUmVzaXplID0gKCkgPT4ge1xuICAgIGNvbnN0IHcgPSB3aW5kb3cuaW5uZXJXaWR0aDtcbiAgICBjb25zdCBoID0gd2luZG93LmlubmVySGVpZ2h0O1xuICAgIGNhbWVyYS5hc3BlY3QgPSB3IC8gaDtcbiAgICBjYW1lcmEudXBkYXRlUHJvamVjdGlvbk1hdHJpeCgpO1xuICAgIHJlbmRlcmVyLnNldFNpemUodywgaCwgZmFsc2UpO1xuICB9O1xuICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcigncmVzaXplJywgb25SZXNpemUpO1xuXG4gIGNvbnN0IHN5bmNXaW5kb3dHYW1lID0gKCkgPT4ge1xuICAgIGlmICh3aW5kb3cuZ2FtZSkge1xuICAgICAgd2luZG93LmdhbWUuc3RhdGUgPSBidWlsZFNuYXBzaG90KCk7XG4gICAgfVxuICB9O1xuXG4gIHdpbmRvdy5nYW1lID0ge1xuICAgIHN0YXRlOiBidWlsZFNuYXBzaG90KCksXG4gICAgc2ltKHNlY29uZHM6IG51bWJlcikge1xuICAgICAgY29uc3Qgc3RlcCA9IDEgLyA2MDtcbiAgICAgIGNvbnN0IHN0ZXBzID0gTWF0aC5tYXgoMSwgTWF0aC5yb3VuZChzZWNvbmRzIC8gc3RlcCkpO1xuICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBzdGVwczsgaSsrKSB7XG4gICAgICAgIHN0ZXBTaW11bGF0aW9uKHN0ZXApO1xuICAgICAgfVxuICAgICAgdXBkYXRlQ2FtZXJhKHN0ZXApO1xuICAgICAgc3luY1dpbmRvd0dhbWUoKTtcbiAgICB9LFxuICAgIHBhdXNlKCkge1xuICAgICAgcGF1c2VkID0gdHJ1ZTtcbiAgICB9LFxuICAgIHJlc3VtZSgpIHtcbiAgICAgIHBhdXNlZCA9IGZhbHNlO1xuICAgIH0sXG4gICAgc3RhcnRHYW1lKCkge1xuICAgICAgaWYgKHNjcmVlbiA9PT0gJ3RpdGxlJykgc3RhcnRHYW1lKCk7XG4gICAgfSxcbiAgICBtb3ZlVG8oeDogbnVtYmVyLCB6OiBudW1iZXIpIHtcbiAgICAgIGVudGl0aWVzLnBsYXllclggPSB4O1xuICAgICAgZW50aXRpZXMucGxheWVyWiA9IHo7XG4gICAgICBlbnRpdGllcy51cGRhdGVQbGF5ZXJBbmltYXRpb24oMC4wMTYsIDApO1xuICAgICAgc3luY1dpbmRvd0dhbWUoKTtcbiAgICB9LFxuICAgIGFkZEN1cnJlbmN5KGM6IG51bWJlciwgZyA9IDApIHtcbiAgICAgIGNvaW5zICs9IGM7XG4gICAgICBnZW1zICs9IGc7XG4gICAgICBzeW5jV2luZG93R2FtZSgpO1xuICAgIH0sXG4gIH07XG5cbiAgYXdhaXQgd2FybXVwU2hhZGVycyh7XG4gICAgcmVuZGVyZXIsXG4gICAgc2NlbmUsXG4gICAgY2FtZXJhLFxuICAgIGRlZmVycmVkT2JqZWN0czogW2VudGl0eVRlbXBsYXRlcy5lbmVteSwgZW50aXR5VGVtcGxhdGVzLnNlbnRyeSwgZW50aXR5VGVtcGxhdGVzLmNvaW4sIGVudGl0eVRlbXBsYXRlcy5nZW1dLFxuICB9KTtcblxuICB1aS5zaG93VGl0bGUoKTtcbiAgdWkubWFya1JlYWR5KCk7XG5cbiAgY29uc3QgdGltZXIgPSBuZXcgVEhSRUUuVGltZXIoKTtcbiAgZnVuY3Rpb24gYW5pbWF0ZSh0aW1lPzogbnVtYmVyKTogdm9pZCB7XG4gICAgcmVxdWVzdEFuaW1hdGlvbkZyYW1lKGFuaW1hdGUpO1xuICAgIHRpbWVyLnVwZGF0ZSh0aW1lKTtcbiAgICBjb25zdCBkdCA9IE1hdGgubWluKHRpbWVyLmdldERlbHRhKCksIDAuMDUpO1xuXG4gICAgc3RlcFNpbXVsYXRpb24oZHQpO1xuICAgIHVwZGF0ZUNhbWVyYShkdCk7XG5cbiAgICBjb25zdCBzbmFwID0gYnVpbGRTbmFwc2hvdCgpO1xuICAgIHVpLnVwZGF0ZUh1ZChcbiAgICAgIHNuYXAsXG4gICAgICB1bmxvY2tlZFdlYXBvbnMsXG4gICAgICBnZXREbWdDb3N0KCksXG4gICAgICBkYW1hZ2VMZXZlbCA+PSBNQVhfU1RBVF9MRVZFTCxcbiAgICAgIGdldEZyQ29zdCgpLFxuICAgICAgZmlyZVJhdGVMZXZlbCA+PSBNQVhfU1RBVF9MRVZFTCxcbiAgICAgIG9uQmVuY2hQYWRcbiAgICApO1xuICAgIHVpLnVwZGF0ZVdvcmxkT3ZlcmxheXMoXG4gICAgICBkdCxcbiAgICAgIGNhbWVyYSxcbiAgICAgIGVudGl0aWVzLnBsYXllckdyb3VwLnBvc2l0aW9uLFxuICAgICAgZW50aXRpZXMucGxheWVySHAsXG4gICAgICBlbnRpdGllcy5wbGF5ZXJNYXhIcCxcbiAgICAgIHdvcmxkLmdhdGVzLFxuICAgICAgZW50aXRpZXMudG93ZXJzXG4gICAgKTtcblxuICAgIHJlbmRlcmVyLnJlbmRlcihzY2VuZSwgY2FtZXJhKTtcbiAgfVxuICByZXF1ZXN0QW5pbWF0aW9uRnJhbWUoYW5pbWF0ZSk7XG59XG5cbm1haW4oKS5jYXRjaCgoZXJyKSA9PiB7XG4gIGNvbnNvbGUuZXJyb3IoJ0Vycm8gYW8gaW5pY2lhbGl6YXIgQmFzdGlcdTAwRTNvIEF6dWw6JywgZXJyKTtcbn0pO1xuIiwgIi8qKlxuICogQGZpbGVvdmVydmlldyBQbGF0Zm9ybSBzdG9yYWdlLCBhdXRvLXNhdmUsIGFuZCB0b3VjaC1nYW1lcGFkIGhlbHBlcnMgZm9yXG4gKiBQaWxsb3dmb3J0IFdlYiBnYW1lcy5cbiAqXG4gKiBXcmFwcyBgd2luZG93LnBpbGxvd2ZvcnQ/LnN0b3JhZ2VgICh3aXRoIGEgc2FmZSBgbG9jYWxTdG9yYWdlYCBmYWxsYmFjayBmb3JcbiAqIGxvY2FsIHBsYXl0ZXN0cyBhbmQgc3RhbmRhbG9uZSBwcmV2aWV3cykgYW5kIGB3aW5kb3cucGlsbG93Zm9ydD8uZ2FtZXBhZGBcbiAqIHNvIGdhbWVzIGRvIG5vdCBuZWVkIHRvIHJlLWltcGxlbWVudCBwZXJzaXN0ZW5jZSBwbHVtYmluZyBvciByZWFkIFNESyBgLmQudHNgXG4gKiBmaWxlcyBvbiBldmVyeSBidWlsZC5cbiAqL1xuXG4vKiogQSB0b3VjaC1nYW1lcGFkIGJ1dHRvbiBzcGVjIG1hdGNoaW5nIGBwaWxsb3dmb3J0L2dhbWVwYWQuZC50c2AuICovXG5leHBvcnQgdHlwZSBHYW1lcGFkQnV0dG9uID0gdHJ1ZSB8IHN0cmluZyB8IHtsYWJlbDogc3RyaW5nOyBrZXk6IHN0cmluZ307XG5cbi8qKiBUb3VjaC1nYW1lcGFkIGNvbnRyb2wgbGF5b3V0IG1hdGNoaW5nIGBwaWxsb3dmb3J0L2dhbWVwYWQuZC50c2AuICovXG5leHBvcnQgaW50ZXJmYWNlIEdhbWVwYWRDb250cm9scyB7XG4gIGRwYWQ/OiB0cnVlIHwgJ2Fycm93cycgfCAnd2FzZCc7XG4gIGE/OiBHYW1lcGFkQnV0dG9uO1xuICBiPzogR2FtZXBhZEJ1dHRvbjtcbiAgeD86IEdhbWVwYWRCdXR0b247XG4gIHk/OiBHYW1lcGFkQnV0dG9uO1xuICBsb29rPzogKGR4OiBudW1iZXIsIGR5OiBudW1iZXIpID0+IHZvaWQ7XG4gIHpvb20/OiB0cnVlO1xufVxuXG4vKiogT3B0aW9ucyBmb3IgcmVnaXN0ZXJBdXRvU2F2ZSgpLCBtYXRjaGluZyBgcGlsbG93Zm9ydC9zdG9yYWdlLmQudHNgLiAqL1xuZXhwb3J0IGludGVyZmFjZSBBdXRvU2F2ZU9wdGlvbnMge1xuICAvKiogUGVyaW9kaWMgc2F2ZSBpbnRlcnZhbCBpbiBtcyAoZGVmYXVsdCAxMDAwMCwgbWluIDEwMDA7IDAgZGlzYWJsZXMpLiAqL1xuICBpbnRlcnZhbE1zPzogbnVtYmVyO1xuICAvKiogV2hlbiBzZXQsIHBlcnNpc3RzIHRoZSBjYWxsYmFjaydzIHJldHVybiB2YWx1ZSB1bmRlciB0aGlzIHNpbmdsZSBrZXkuICovXG4gIGtleT86IHN0cmluZztcbn1cblxuLyoqIENhbGxiYWNrIHBhc3NlZCB0byByZWdpc3RlckF1dG9TYXZlKCkuICovXG5leHBvcnQgdHlwZSBBdXRvU2F2ZUNhbGxiYWNrID0gKFxuICByZWFzb246IHN0cmluZyxcbikgPT5cbiAgfCBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPlxuICB8IHVua25vd25cbiAgfCB2b2lkXG4gIHwgUHJvbWlzZTxSZWNvcmQ8c3RyaW5nLCB1bmtub3duPiB8IHVua25vd24gfCB2b2lkPjtcblxuaW50ZXJmYWNlIFBpbGxvd2ZvcnRTdG9yYWdlIHtcbiAgZ2V0PFQgPSB1bmtub3duPihrZXk6IHN0cmluZywgZGVmYXVsdFZhbHVlPzogVCk6IFByb21pc2U8VCB8IG51bGw+O1xuICBzZXQ8VD4oa2V5OiBzdHJpbmcsIHZhbHVlOiBUKTogUHJvbWlzZTxUPjtcbiAgZGVsZXRlKGtleTogc3RyaW5nKTogUHJvbWlzZTx2b2lkPjtcbiAgb25BdXRvU2F2ZShjYWxsYmFjazogQXV0b1NhdmVDYWxsYmFjaywgb3B0aW9ucz86IEF1dG9TYXZlT3B0aW9ucyk6ICgpID0+IHZvaWQ7XG59XG5cbmludGVyZmFjZSBQaWxsb3dmb3J0R2xvYmFsIHtcbiAgc3RvcmFnZT86IFBpbGxvd2ZvcnRTdG9yYWdlO1xuICBnYW1lcGFkPzoge1xuICAgIHNldENvbnRyb2xzKGNvbnRyb2xzOiBHYW1lcGFkQ29udHJvbHMgfCBudWxsKTogdm9pZDtcbiAgfTtcbn1cblxuLyoqXG4gKiBNYXggdGltZSAobXMpIHRvIHdhaXQgZm9yIHRoZSBwYXJlbnQtZnJhbWUgc3RvcmFnZSBicmlkZ2UgYmVmb3JlIGZhbGxpbmcgYmFja1xuICogdG8gYGxvY2FsU3RvcmFnZWAuIFByZXZlbnRzIDE1cyBmcmVlemVzIHdoZW4gYSBnYW1lIGlzIGVtYmVkZGVkIGluIGFuIGlmcmFtZVxuICogd2l0aG91dCBQaWxsb3dmb3J0J3Mgc3RvcmFnZSBob3N0IChlLmcuIFppcGxpbmUgU3hTIG9yIENyb3dkUGl4KS5cbiAqL1xuY29uc3QgSE9TVF9TVE9SQUdFX1RJTUVPVVRfTVMgPSAyMDAwO1xuXG4vKiogU3RvcmFnZSBpbnN0YW5jZXMgdGhhdCB0aW1lZCBvdXQgd2l0aCBubyBob3N0IHJlc3BvbmRlciAoY2lyY3VpdCBicmVha2VyKS4gKi9cbmNvbnN0IHRpbWVkT3V0U3RvcmFnZXMgPSBuZXcgV2Vha1NldDxQaWxsb3dmb3J0U3RvcmFnZT4oKTtcblxuZnVuY3Rpb24gZ2V0UGlsbG93Zm9ydCgpOiBQaWxsb3dmb3J0R2xvYmFsIHwgdW5kZWZpbmVkIHtcbiAgcmV0dXJuIChnbG9iYWxUaGlzIGFzIHtwaWxsb3dmb3J0PzogUGlsbG93Zm9ydEdsb2JhbH0pLnBpbGxvd2ZvcnQ7XG59XG5cbmZ1bmN0aW9uIGNhbGxIb3N0U3RvcmFnZTxUPihcbiAgc3RvcmFnZTogUGlsbG93Zm9ydFN0b3JhZ2UsXG4gIGZuOiAoKSA9PiBQcm9taXNlPFQ+LFxuKTogUHJvbWlzZTxUPiB7XG4gIGlmICh0aW1lZE91dFN0b3JhZ2VzLmhhcyhzdG9yYWdlKSkge1xuICAgIHJldHVybiBQcm9taXNlLnJlamVjdChuZXcgRXJyb3IoJ0hvc3Qgc3RvcmFnZSB0aW1lZCBvdXQnKSk7XG4gIH1cbiAgcmV0dXJuIG5ldyBQcm9taXNlPFQ+KChyZXNvbHZlLCByZWplY3QpID0+IHtcbiAgICBsZXQgc2V0dGxlZCA9IGZhbHNlO1xuICAgIGNvbnN0IHRpbWVyID0gc2V0VGltZW91dCgoKSA9PiB7XG4gICAgICBpZiAoc2V0dGxlZCkgcmV0dXJuO1xuICAgICAgc2V0dGxlZCA9IHRydWU7XG4gICAgICB0aW1lZE91dFN0b3JhZ2VzLmFkZChzdG9yYWdlKTtcbiAgICAgIGNvbnNvbGUud2FybihcbiAgICAgICAgJ1t3ZWIta2l0XSBob3N0IHN0b3JhZ2UgdGltZWQgb3V0OyBmYWxsaW5nIGJhY2sgdG8gbG9jYWxTdG9yYWdlIGZvciB0aGlzIHNlc3Npb24uJyxcbiAgICAgICk7XG4gICAgICByZWplY3QobmV3IEVycm9yKCdIb3N0IHN0b3JhZ2UgdGltZWQgb3V0JykpO1xuICAgIH0sIEhPU1RfU1RPUkFHRV9USU1FT1VUX01TKTtcblxuICAgIFByb21pc2UucmVzb2x2ZSgpXG4gICAgICAudGhlbihmbilcbiAgICAgIC50aGVuKFxuICAgICAgICAodmFsdWUpID0+IHtcbiAgICAgICAgICBjbGVhclRpbWVvdXQodGltZXIpO1xuICAgICAgICAgIGlmICghc2V0dGxlZCkge1xuICAgICAgICAgICAgc2V0dGxlZCA9IHRydWU7XG4gICAgICAgICAgICByZXNvbHZlKHZhbHVlKTtcbiAgICAgICAgICB9XG4gICAgICAgIH0sXG4gICAgICAgIChlcnIpID0+IHtcbiAgICAgICAgICBjbGVhclRpbWVvdXQodGltZXIpO1xuICAgICAgICAgIGlmICghc2V0dGxlZCkge1xuICAgICAgICAgICAgc2V0dGxlZCA9IHRydWU7XG4gICAgICAgICAgICByZWplY3QoZXJyKTtcbiAgICAgICAgICB9XG4gICAgICAgIH0sXG4gICAgICApO1xuICB9KTtcbn1cblxuZnVuY3Rpb24gcmVhZExvY2FsU3RvcmFnZTxUPihrZXk6IHN0cmluZywgZGVmYXVsdFZhbHVlOiBUKTogVCB7XG4gIHRyeSB7XG4gICAgY29uc3QgcmF3ID0gZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LmdldEl0ZW0oa2V5KTtcbiAgICBpZiAocmF3ID09PSBudWxsIHx8IHJhdyA9PT0gdW5kZWZpbmVkKSByZXR1cm4gZGVmYXVsdFZhbHVlO1xuICAgIHJldHVybiBKU09OLnBhcnNlKHJhdykgYXMgVDtcbiAgfSBjYXRjaCB7XG4gICAgcmV0dXJuIGRlZmF1bHRWYWx1ZTtcbiAgfVxufVxuXG5mdW5jdGlvbiB3cml0ZUxvY2FsU3RvcmFnZShrZXk6IHN0cmluZywgdmFsdWU6IHVua25vd24pOiB2b2lkIHtcbiAgdHJ5IHtcbiAgICBpZiAodmFsdWUgPT09IHVuZGVmaW5lZCkge1xuICAgICAgZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LnJlbW92ZUl0ZW0oa2V5KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAgY29uc3Qgc2VyaWFsaXplZCA9IEpTT04uc3RyaW5naWZ5KHZhbHVlKTtcbiAgICBpZiAoc2VyaWFsaXplZCAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICBnbG9iYWxUaGlzLmxvY2FsU3RvcmFnZT8uc2V0SXRlbShrZXksIHNlcmlhbGl6ZWQpO1xuICAgIH1cbiAgfSBjYXRjaCB7XG4gICAgLy8gT3BhcXVlIGJsb2I6IGlmcmFtZXMgYW5kIHF1b3RhIGVycm9ycyB0aHJvdzsgaWdub3JlIHNhZmVseS5cbiAgfVxufVxuXG4vKipcbiAqIFJlYWRzIHBlcnNpc3RlZCBKU09OIGZvciBga2V5YCwgZmFsbGluZyBiYWNrIHRvIGBsb2NhbFN0b3JhZ2VgIGFuZCB0aGVuXG4gKiBgZGVmYXVsdFZhbHVlYCB3aGVuIG1pc3Npbmcgb3IgdW5yZWFkYWJsZS5cbiAqL1xuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIGxvYWRTdGF0ZTxUPihrZXk6IHN0cmluZywgZGVmYXVsdFZhbHVlOiBUKTogUHJvbWlzZTxUPiB7XG4gIGNvbnN0IHN0b3JhZ2UgPSBnZXRQaWxsb3dmb3J0KCk/LnN0b3JhZ2U7XG4gIGlmIChzdG9yYWdlPy5nZXQpIHtcbiAgICB0cnkge1xuICAgICAgY29uc3QgdmFsdWUgPSBhd2FpdCBjYWxsSG9zdFN0b3JhZ2Uoc3RvcmFnZSwgKCkgPT5cbiAgICAgICAgc3RvcmFnZS5nZXQ8VD4oa2V5LCBkZWZhdWx0VmFsdWUpLFxuICAgICAgKTtcbiAgICAgIHJldHVybiB2YWx1ZSA9PT0gbnVsbCB8fCB2YWx1ZSA9PT0gdW5kZWZpbmVkID8gZGVmYXVsdFZhbHVlIDogdmFsdWU7XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBGYWxsIHRocm91Z2ggdG8gbG9jYWxTdG9yYWdlIGZhbGxiYWNrLlxuICAgIH1cbiAgfVxuICByZXR1cm4gcmVhZExvY2FsU3RvcmFnZShrZXksIGRlZmF1bHRWYWx1ZSk7XG59XG5cbi8qKlxuICogUGVyc2lzdHMgSlNPTi1zZXJpYWxpemFibGUgYHZhbHVlYCB1bmRlciBga2V5YCB2aWEgcGxhdGZvcm0gc3RvcmFnZSwgZmFsbGluZ1xuICogYmFjayB0byBgbG9jYWxTdG9yYWdlYC4gTmV2ZXIgdGhyb3dzIG9uIHN0b3JhZ2UgdW5hdmFpbGFiaWxpdHkuXG4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBzYXZlU3RhdGU8VD4oa2V5OiBzdHJpbmcsIHZhbHVlOiBUKTogUHJvbWlzZTxUPiB7XG4gIGNvbnN0IHN0b3JhZ2UgPSBnZXRQaWxsb3dmb3J0KCk/LnN0b3JhZ2U7XG4gIGlmIChzdG9yYWdlPy5zZXQpIHtcbiAgICB0cnkge1xuICAgICAgcmV0dXJuIGF3YWl0IGNhbGxIb3N0U3RvcmFnZShzdG9yYWdlLCAoKSA9PiBzdG9yYWdlLnNldChrZXksIHZhbHVlKSk7XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBGYWxsIHRocm91Z2ggdG8gbG9jYWxTdG9yYWdlIGZhbGxiYWNrLlxuICAgIH1cbiAgfVxuICB3cml0ZUxvY2FsU3RvcmFnZShrZXksIHZhbHVlKTtcbiAgcmV0dXJuIHZhbHVlO1xufVxuXG4vKiogRGVsZXRlcyBga2V5YCBmcm9tIHBsYXRmb3JtIHN0b3JhZ2UgKG9yIGBsb2NhbFN0b3JhZ2VgIGZhbGxiYWNrKS4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBkZWxldGVTdGF0ZShrZXk6IHN0cmluZyk6IFByb21pc2U8dm9pZD4ge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8uZGVsZXRlKSB7XG4gICAgdHJ5IHtcbiAgICAgIGF3YWl0IGNhbGxIb3N0U3RvcmFnZShzdG9yYWdlLCAoKSA9PiBzdG9yYWdlLmRlbGV0ZShrZXkpKTtcbiAgICAgIHJldHVybjtcbiAgICB9IGNhdGNoIHtcbiAgICAgIC8vIEZhbGwgdGhyb3VnaCB0byBsb2NhbFN0b3JhZ2UgZmFsbGJhY2suXG4gICAgfVxuICB9XG4gIHRyeSB7XG4gICAgZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LnJlbW92ZUl0ZW0oa2V5KTtcbiAgfSBjYXRjaCB7XG4gICAgLy8gSWdub3JlIGluIG9wYXF1ZSBpZnJhbWVzLlxuICB9XG59XG5cbmZ1bmN0aW9uIG1pcnJvckF1dG9TYXZlVG9Mb2NhbFN0b3JhZ2UoXG4gIGRhdGE6IHVua25vd24sXG4gIG9wdGlvbnM6IEF1dG9TYXZlT3B0aW9ucyxcbik6IHZvaWQge1xuICBpZiAoZGF0YSA9PT0gdW5kZWZpbmVkIHx8IGRhdGEgPT09IG51bGwpIHJldHVybjtcbiAgaWYgKG9wdGlvbnMua2V5KSB7XG4gICAgd3JpdGVMb2NhbFN0b3JhZ2Uob3B0aW9ucy5rZXksIGRhdGEpO1xuICB9IGVsc2UgaWYgKHR5cGVvZiBkYXRhID09PSAnb2JqZWN0JyAmJiAhQXJyYXkuaXNBcnJheShkYXRhKSkge1xuICAgIGZvciAoY29uc3QgW2ssIHZdIG9mIE9iamVjdC5lbnRyaWVzKGRhdGEgYXMgUmVjb3JkPHN0cmluZywgdW5rbm93bj4pKSB7XG4gICAgICBpZiAodiAhPT0gdW5kZWZpbmVkKSB3cml0ZUxvY2FsU3RvcmFnZShrLCB2KTtcbiAgICB9XG4gIH1cbn1cblxuYXN5bmMgZnVuY3Rpb24gcGVyc2lzdEF1dG9TYXZlUmVzdWx0KFxuICBkYXRhOiB1bmtub3duLFxuICBvcHRpb25zOiBBdXRvU2F2ZU9wdGlvbnMsXG4pOiBQcm9taXNlPHZvaWQ+IHtcbiAgaWYgKGRhdGEgPT09IHVuZGVmaW5lZCB8fCBkYXRhID09PSBudWxsKSByZXR1cm47XG4gIGlmIChvcHRpb25zLmtleSkge1xuICAgIGF3YWl0IHNhdmVTdGF0ZShvcHRpb25zLmtleSwgZGF0YSk7XG4gIH0gZWxzZSBpZiAodHlwZW9mIGRhdGEgPT09ICdvYmplY3QnICYmICFBcnJheS5pc0FycmF5KGRhdGEpKSB7XG4gICAgYXdhaXQgUHJvbWlzZS5hbGwoXG4gICAgICBPYmplY3QuZW50cmllcyhkYXRhIGFzIFJlY29yZDxzdHJpbmcsIHVua25vd24+KVxuICAgICAgICAuZmlsdGVyKChbLCB2XSkgPT4gdiAhPT0gdW5kZWZpbmVkKVxuICAgICAgICAubWFwKChbaywgdl0pID0+IHNhdmVTdGF0ZShrLCB2KSksXG4gICAgKTtcbiAgfVxufVxuXG4vKipcbiAqIFJlZ2lzdGVycyBhbiBhdXRvLXNhdmUgY2FsbGJhY2sgdXNpbmcgYHBpbGxvd2ZvcnQuc3RvcmFnZS5vbkF1dG9TYXZlYCB3aGVuXG4gKiBhdmFpbGFibGUsIG9yIGZhbGxzIGJhY2sgdG8gYHZpc2liaWxpdHljaGFuZ2VgLCBgcGFnZWhpZGVgLCBhbmQgYSBwZXJpb2RpY1xuICogdGltZXIgd3JpdGluZyB0aHJvdWdoIGBzYXZlU3RhdGVgLiBSZXR1cm5zIGB1bnN1YnNjcmliZSgpYC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHJlZ2lzdGVyQXV0b1NhdmUoXG4gIGNhbGxiYWNrOiBBdXRvU2F2ZUNhbGxiYWNrLFxuICBvcHRpb25zOiBBdXRvU2F2ZU9wdGlvbnMgPSB7fSxcbik6ICgpID0+IHZvaWQge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8ub25BdXRvU2F2ZSAmJiAhdGltZWRPdXRTdG9yYWdlcy5oYXMoc3RvcmFnZSkpIHtcbiAgICByZXR1cm4gc3RvcmFnZS5vbkF1dG9TYXZlKGFzeW5jIChyZWFzb24pID0+IHtcbiAgICAgIGNvbnN0IGRhdGEgPSBhd2FpdCBjYWxsYmFjayhyZWFzb24pO1xuICAgICAgaWYgKHRpbWVkT3V0U3RvcmFnZXMuaGFzKHN0b3JhZ2UpKSB7XG4gICAgICAgIGF3YWl0IHBlcnNpc3RBdXRvU2F2ZVJlc3VsdChkYXRhLCBvcHRpb25zKTtcbiAgICAgICAgcmV0dXJuIHVuZGVmaW5lZDtcbiAgICAgIH1cbiAgICAgIC8vIE1pcnJvciB0byBsb2NhbFN0b3JhZ2UgKGNhdWdodCBuby1vcCBpbiByZWFsIFBpbGxvd2ZvcnQgZ2FtZSBpZnJhbWVzKVxuICAgICAgLy8gc28gaG9zdGxlc3MgaWZyYW1lcyBzdGlsbCBwZXJzaXN0IGlmIG5vIGVhcmxpZXIgcmVhZCB0aW1lZCBvdXQsIHdoaWxlXG4gICAgICAvLyByZXR1cm5pbmcgYGRhdGFgIHByZXNlcnZlcyBzdG9yYWdlLmpzJ3Mgc2V0QmF0Y2ggKyBmbHVzaEltbWVkaWF0ZS5cbiAgICAgIG1pcnJvckF1dG9TYXZlVG9Mb2NhbFN0b3JhZ2UoZGF0YSwgb3B0aW9ucyk7XG4gICAgICByZXR1cm4gZGF0YTtcbiAgICB9LCBvcHRpb25zKTtcbiAgfVxuXG4gIGxldCBkaXNwb3NlZCA9IGZhbHNlO1xuICBjb25zdCBydW4gPSBhc3luYyAocmVhc29uOiBzdHJpbmcpID0+IHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybjtcbiAgICB0cnkge1xuICAgICAgY29uc3QgZGF0YSA9IGF3YWl0IGNhbGxiYWNrKHJlYXNvbik7XG4gICAgICBhd2FpdCBwZXJzaXN0QXV0b1NhdmVSZXN1bHQoZGF0YSwgb3B0aW9ucyk7XG4gICAgfSBjYXRjaCAoZXJyb3IpIHtcbiAgICAgIGNvbnNvbGUuZXJyb3IoJ1t3ZWIta2l0XSBhdXRvLXNhdmU6JywgZXJyb3IpO1xuICAgIH1cbiAgfTtcblxuICBjb25zdCBhYm9ydCA9IG5ldyBBYm9ydENvbnRyb2xsZXIoKTtcbiAgY29uc3QgbGlzdGVuZXJPcHRzID0ge3NpZ25hbDogYWJvcnQuc2lnbmFsfTtcbiAgY29uc3QgZG9jID0gKGdsb2JhbFRoaXMgYXMge2RvY3VtZW50PzogRG9jdW1lbnR9KS5kb2N1bWVudDtcbiAgY29uc3Qgd2luID0gKGdsb2JhbFRoaXMgYXMge3dpbmRvdz86IFdpbmRvd30pLndpbmRvdztcbiAgZG9jPy5hZGRFdmVudExpc3RlbmVyKFxuICAgICd2aXNpYmlsaXR5Y2hhbmdlJyxcbiAgICAoKSA9PiB7XG4gICAgICBpZiAoZG9jPy52aXNpYmlsaXR5U3RhdGUgPT09ICdoaWRkZW4nKSB2b2lkIHJ1bigndmlzaWJpbGl0eWNoYW5nZScpO1xuICAgIH0sXG4gICAgbGlzdGVuZXJPcHRzLFxuICApO1xuICB3aW4/LmFkZEV2ZW50TGlzdGVuZXIoJ3BhZ2VoaWRlJywgKCkgPT4gdm9pZCBydW4oJ3BhZ2VoaWRlJyksIGxpc3RlbmVyT3B0cyk7XG5cbiAgY29uc3QgcmF3SW50ZXJ2YWwgPSBvcHRpb25zLmludGVydmFsTXMgPz8gMTAwMDA7XG4gIGxldCB0aW1lcjogUmV0dXJuVHlwZTx0eXBlb2Ygc2V0SW50ZXJ2YWw+IHwgbnVsbCA9IG51bGw7XG4gIGlmIChOdW1iZXIuaXNGaW5pdGUocmF3SW50ZXJ2YWwpICYmIHJhd0ludGVydmFsID4gMCkge1xuICAgIGNvbnN0IGNsYW1wZWRNcyA9IE1hdGgubWF4KDEwMDAsIHJhd0ludGVydmFsKTtcbiAgICB0aW1lciA9IHNldEludGVydmFsKCgpID0+IHZvaWQgcnVuKCdpbnRlcnZhbCcpLCBjbGFtcGVkTXMpO1xuICB9XG5cbiAgcmV0dXJuICgpID0+IHtcbiAgICBkaXNwb3NlZCA9IHRydWU7XG4gICAgYWJvcnQuYWJvcnQoKTtcbiAgICBpZiAodGltZXIgIT09IG51bGwpIGNsZWFySW50ZXJ2YWwodGltZXIpO1xuICB9O1xufVxuXG4vKipcbiAqIFNob3dzIG9yIHVwZGF0ZXMgdG91Y2ggY29udHJvbHMgb24gcGhvbmVzLCBvciBoaWRlcyB0aGVtIHdoZW4gYG51bGxgLlxuICogU2FmZSBuby1vcCB3aGVuIHRoZSB0b3VjaC1nYW1lcGFkIHNjcmlwdCBpcyBub3QgbG9hZGVkLlxuICovXG5leHBvcnQgZnVuY3Rpb24gc2V0VG91Y2hDb250cm9scyhjb250cm9sczogR2FtZXBhZENvbnRyb2xzIHwgbnVsbCk6IHZvaWQge1xuICB0cnkge1xuICAgIChcbiAgICAgIGdsb2JhbFRoaXMgYXMge3BpbGxvd2ZvcnQ/OiBQaWxsb3dmb3J0R2xvYmFsfVxuICAgICkucGlsbG93Zm9ydD8uZ2FtZXBhZD8uc2V0Q29udHJvbHMoY29udHJvbHMpO1xuICB9IGNhdGNoIHtcbiAgICAvLyBJZ25vcmUgaWYgdG91Y2gtZ2FtZXBhZCBob3N0IHNjcmlwdCBpcyB1bmF2YWlsYWJsZS5cbiAgfVxufVxuIiwgIi8qKlxuICogQGZpbGVvdmVydmlldyBFbmdpbmUtYWdub3N0aWMgV2ViIEF1ZGlvIHBsdW1iaW5nIGZvciBQaWxsb3dmb3J0IFdlYiBnYW1lcy5cbiAqXG4gKiBIYW5kbGVzIGZpcnN0LWdlc3R1cmUgQXVkaW9Db250ZXh0IHVubG9jaywgaWZyYW1lLXNhZmUgYGZldGNoKHN0cmluZylgIGF1ZGlvXG4gKiBsb2FkaW5nLCBsb29waW5nIEJHTSB3aXRoIGNyb3NzZmFkZS9zdG9wLCByYXRlLWxpbWl0ZWQgb25lLXNob3QgU0ZYLCB2b2x1bWVcbiAqIGJ1c2VzLCBhbmQgb3B0aW9uYWwgbXV0ZSBwZXJzaXN0ZW5jZS4gQ29udGFpbnMgbm8gcHJlc2V0IHNvdW5kczsgZXhwb3Nlc1xuICogYGNvbnRleHRgIGFuZCBgc2Z4R2FpbmAvYGJnbUdhaW5gIHNvIGdhbWVzIHdpdGggY3VzdG9tIFdlYiBBdWRpbyBzeW50aHMgY2FuXG4gKiBjb25uZWN0IGludG8gdGhlIHNhbWUgdW5sb2NrZWQsIG11dGUtYXdhcmUgYnVzLlxuICovXG5cbmltcG9ydCB7bG9hZFN0YXRlLCBzYXZlU3RhdGV9IGZyb20gJ0BwaWxsb3dmb3J0L3dlYi1raXQvcGxhdGZvcm0nO1xuXG4vKiogT3B0aW9ucyBmb3IgY3JlYXRlQXVkaW8oKS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXVkaW9PcHRpb25zIHtcbiAgLyoqIEluaXRpYWwgQkdNIGJ1cyBnYWluIGluIFswLCAxXS4gRGVmYXVsdCAwLjUuICovXG4gIGJnbVZvbHVtZT86IG51bWJlcjtcbiAgLyoqIEluaXRpYWwgU0ZYIGJ1cyBnYWluIGluIFswLCAxXS4gRGVmYXVsdCAwLjguICovXG4gIHNmeFZvbHVtZT86IG51bWJlcjtcbiAgLyoqIEluaXRpYWwgbXV0ZSBzdGF0ZSAob3ZlcnJpZGRlbiBpZiBgbXV0ZVN0b3JhZ2VLZXlgIGhhcyBhIHNhdmVkIHZhbHVlKS4gKi9cbiAgbXV0ZWQ/OiBib29sZWFuO1xuICAvKiogV2hlbiBzZXQsIGxvYWRzIGFuZCBwZXJzaXN0cyB0aGUgbXV0ZSBib29sZWFuIHVuZGVyIHRoaXMgc3RvcmFnZSBrZXkuICovXG4gIG11dGVTdG9yYWdlS2V5Pzogc3RyaW5nO1xuICAvKiogRGVmYXVsdCBtaW5pbXVtIG1zIGJldHdlZW4gaWRlbnRpY2FsIFNGWCBwbGF5cy4gRGVmYXVsdCA0MC4gKi9cbiAgZGVmYXVsdFNmeE1pbkdhcE1zPzogbnVtYmVyO1xuICAvKiogVGVzdCBob29rIGZvciBzdXBwbHlpbmcgYSBmYWtlIEF1ZGlvQ29udGV4dC4gKi9cbiAgY3JlYXRlQ29udGV4dD86ICgpID0+IEF1ZGlvQ29udGV4dDtcbiAgLyoqIFRlc3QgaG9vayBmb3IgdGhlIG1vbm90b25pYyBjbG9jayAobXMpLiBEZWZhdWx0cyB0byBgcGVyZm9ybWFuY2Uubm93YC4gKi9cbiAgbm93PzogKCkgPT4gbnVtYmVyO1xufVxuXG4vKiogT3B0aW9ucyBmb3IgcGxheUJnbSgpLiAqL1xuZXhwb3J0IGludGVyZmFjZSBCZ21QbGF5T3B0aW9ucyB7XG4gIGxvb3A/OiBib29sZWFuO1xuICAvKiogUGVyLXRyYWNrIGdhaW4gbXVsdGlwbGllciBpbiBbMCwgMV0uIERlZmF1bHQgMS4gKi9cbiAgdm9sdW1lPzogbnVtYmVyO1xuICAvKiogT3B0aW9uYWwgZmFkZS1pbi9vdXQgZHVyYXRpb24gaW4gbXMuIERlZmF1bHQgMC4gKi9cbiAgZmFkZU1zPzogbnVtYmVyO1xufVxuXG4vKiogT3B0aW9ucyBmb3IgcGxheVNmeCgpLiAqL1xuZXhwb3J0IGludGVyZmFjZSBTZnhQbGF5T3B0aW9ucyB7XG4gIC8qKiBQZXItcGxheSBnYWluIG11bHRpcGxpZXIgaW4gWzAsIDFdLiBEZWZhdWx0IDEuICovXG4gIHZvbHVtZT86IG51bWJlcjtcbiAgLyoqIEJhc2UgcGxheWJhY2sgcmF0ZS4gRGVmYXVsdCAxLiAqL1xuICByYXRlPzogbnVtYmVyO1xuICAvKiogUmFuZG9tIFx1MDBCMSBwbGF5YmFjayByYXRlIHNwcmVhZCAoZS5nLiAwLjA4IFx1MjE5MiBbcmF0ZS0wLjA4LCByYXRlKzAuMDhdKS4gKi9cbiAgaml0dGVyPzogbnVtYmVyO1xuICAvKiogTWluaW11bSBtcyBiZXR3ZWVuIHBsYXlzIG9mIHRoZSBzYW1lIGtleS4gRGVmYXVsdHMgdG8gYGRlZmF1bHRTZnhNaW5HYXBNc2AuICovXG4gIG1pbkdhcE1zPzogbnVtYmVyO1xufVxuXG4vKiogSGFuZGxlIHJldHVybmVkIGJ5IGNyZWF0ZUF1ZGlvKCkuICovXG5leHBvcnQgaW50ZXJmYWNlIEF1ZGlvTWFuYWdlciB7XG4gIC8qKiBVbmxvY2tlZCBBdWRpb0NvbnRleHQgKG51bGwgYmVmb3JlIGZpcnN0IHVubG9jayBvciB3aGVuIHVuc3VwcG9ydGVkKS4gKi9cbiAgcmVhZG9ubHkgY29udGV4dDogQXVkaW9Db250ZXh0IHwgbnVsbDtcbiAgLyoqIEJHTSBnYWluIGJ1cyBmb3IgY3VzdG9tIHJvdXRpbmcuICovXG4gIHJlYWRvbmx5IGJnbUdhaW46IEdhaW5Ob2RlIHwgbnVsbDtcbiAgLyoqIFNGWCBnYWluIGJ1cyBmb3IgY3VzdG9tIFdlYiBBdWRpbyBzeW50aHMuICovXG4gIHJlYWRvbmx5IHNmeEdhaW46IEdhaW5Ob2RlIHwgbnVsbDtcbiAgLyoqIExhemlseSBjcmVhdGVzIGFuZCByZXN1bWVzIHRoZSBBdWRpb0NvbnRleHQ7IHNhZmUgdG8gY2FsbCByZXBlYXRlZGx5LiAqL1xuICB1bmxvY2soKTogUHJvbWlzZTx2b2lkPjtcbiAgLyoqIFByZWxvYWRzIG5hbWVkIGF1ZGlvIFVSTHMgaW4gcGFyYWxsZWw7IG5ldmVyIHJlamVjdHMgb24gbWlzc2luZyBmaWxlcy4gKi9cbiAgbG9hZChcbiAgICB0cmFja3M6IFJlY29yZDxzdHJpbmcsIHN0cmluZyB8IFVSTD4sXG4gICk6IFByb21pc2U8e2xvYWRlZDogc3RyaW5nW107IGZhaWxlZDogc3RyaW5nW119PjtcbiAgLyoqIFBsYXlzIGEgcHJlbG9hZGVkIGtleSBvciBVUkwgYXMgbG9vcGluZyBCR00uICovXG4gIHBsYXlCZ20oa2V5T3JVcmw6IHN0cmluZywgb3B0aW9ucz86IEJnbVBsYXlPcHRpb25zKTogdm9pZDtcbiAgLyoqIFN0b3BzIGFjdGl2ZSBCR00gKHdpdGggb3B0aW9uYWwgZmFkZS1vdXQgaW4gbXMpLiAqL1xuICBzdG9wQmdtKGZhZGVNcz86IG51bWJlcik6IHZvaWQ7XG4gIC8qKiBQbGF5cyBhIHByZWxvYWRlZCBrZXkgb3IgVVJMIGFzIGEgb25lLXNob3QgU0ZYLiAqL1xuICBwbGF5U2Z4KGtleU9yVXJsOiBzdHJpbmcsIG9wdGlvbnM/OiBTZnhQbGF5T3B0aW9ucyk6IHZvaWQ7XG4gIHNldE11dGVkKG11dGVkOiBib29sZWFuKTogdm9pZDtcbiAgdG9nZ2xlTXV0ZSgpOiBib29sZWFuO1xuICBpc011dGVkKCk6IGJvb2xlYW47XG4gIHNldEJnbVZvbHVtZSh2b2x1bWU6IG51bWJlcik6IHZvaWQ7XG4gIHNldFNmeFZvbHVtZSh2b2x1bWU6IG51bWJlcik6IHZvaWQ7XG4gIC8qKiBTdG9wcyBhdWRpbywgcmVtb3ZlcyBnZXN0dXJlIGxpc3RlbmVycywgYW5kIGNsb3NlcyB0aGUgQXVkaW9Db250ZXh0LiAqL1xuICBkaXNwb3NlKCk6IHZvaWQ7XG59XG5cbmZ1bmN0aW9uIGNsYW1wMDEodjogbnVtYmVyKTogbnVtYmVyIHtcbiAgcmV0dXJuIE51bWJlci5pc0Zpbml0ZSh2KSA/IE1hdGgubWluKDEsIE1hdGgubWF4KDAsIHYpKSA6IDA7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHJlYWRTYXZlZE11dGUoa2V5OiBzdHJpbmcpOiBQcm9taXNlPGJvb2xlYW4gfCBudWxsPiB7XG4gIGNvbnN0IHZhbCA9IGF3YWl0IGxvYWRTdGF0ZTxib29sZWFuIHwgbnVsbD4oa2V5LCBudWxsKTtcbiAgcmV0dXJuIHR5cGVvZiB2YWwgPT09ICdib29sZWFuJyA/IHZhbCA6IG51bGw7XG59XG5cbmZ1bmN0aW9uIHdyaXRlU2F2ZWRNdXRlKGtleTogc3RyaW5nLCBtdXRlZDogYm9vbGVhbik6IHZvaWQge1xuICB2b2lkIHNhdmVTdGF0ZShrZXksIG11dGVkKTtcbn1cblxuLyoqIENyZWF0ZXMgYW4gZW5naW5lLWFnbm9zdGljIFdlYiBBdWRpbyBtYW5hZ2VyIHdpdGggYXV0b21hdGljIGdlc3R1cmUgdW5sb2NrLiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGNyZWF0ZUF1ZGlvKG9wdGlvbnM6IEF1ZGlvT3B0aW9ucyA9IHt9KTogQXVkaW9NYW5hZ2VyIHtcbiAgbGV0IGJnbVZvbHVtZSA9IGNsYW1wMDEob3B0aW9ucy5iZ21Wb2x1bWUgPz8gMC41KTtcbiAgbGV0IHNmeFZvbHVtZSA9IGNsYW1wMDEob3B0aW9ucy5zZnhWb2x1bWUgPz8gMC44KTtcbiAgbGV0IG11dGVkID0gQm9vbGVhbihvcHRpb25zLm11dGVkID8/IGZhbHNlKTtcbiAgY29uc3QgbXV0ZVN0b3JhZ2VLZXkgPSBvcHRpb25zLm11dGVTdG9yYWdlS2V5O1xuICBjb25zdCBkZWZhdWx0U2Z4TWluR2FwTXMgPSBNYXRoLm1heCgwLCBvcHRpb25zLmRlZmF1bHRTZnhNaW5HYXBNcyA/PyA0MCk7XG4gIGNvbnN0IG5vdyA9IG9wdGlvbnMubm93ID8/ICgoKSA9PiBwZXJmb3JtYW5jZS5ub3coKSk7XG5cbiAgbGV0IGN0eDogQXVkaW9Db250ZXh0IHwgbnVsbCA9IG51bGw7XG4gIGxldCBtYXN0ZXJHYWluOiBHYWluTm9kZSB8IG51bGwgPSBudWxsO1xuICBsZXQgYmdtR2FpbjogR2Fpbk5vZGUgfCBudWxsID0gbnVsbDtcbiAgbGV0IHNmeEdhaW46IEdhaW5Ob2RlIHwgbnVsbCA9IG51bGw7XG4gIGxldCBkaXNwb3NlZCA9IGZhbHNlO1xuICBsZXQgbXV0ZUV4cGxpY2l0bHlTZXQgPSBmYWxzZTtcblxuICBjb25zdCByYXdCeXRlcyA9IG5ldyBNYXA8c3RyaW5nLCBBcnJheUJ1ZmZlcj4oKTtcbiAgY29uc3QgZGVjb2RlZCA9IG5ldyBNYXA8c3RyaW5nLCBBdWRpb0J1ZmZlcj4oKTtcbiAgY29uc3QgcGVuZGluZ0xvYWRzID0gbmV3IE1hcDxzdHJpbmcsIFByb21pc2U8dm9pZD4+KCk7XG4gIGNvbnN0IHJlZ2lzdGVyZWRLZXlzID0gbmV3IFNldDxzdHJpbmc+KCk7XG4gIGNvbnN0IHBlbmRpbmdEZWNvZGVzID0gbmV3IE1hcDxzdHJpbmcsIFByb21pc2U8QXVkaW9CdWZmZXIgfCBudWxsPj4oKTtcbiAgY29uc3QgbGFzdFNmeEF0ID0gbmV3IE1hcDxzdHJpbmcsIG51bWJlcj4oKTtcblxuICBsZXQgY3VycmVudEJnbToge1xuICAgIGtleTogc3RyaW5nO1xuICAgIHNvdXJjZTogQXVkaW9CdWZmZXJTb3VyY2VOb2RlO1xuICAgIGdhaW46IEdhaW5Ob2RlO1xuICB9IHwgbnVsbCA9IG51bGw7XG4gIGxldCBwZW5kaW5nQmdtOiB7a2V5OiBzdHJpbmc7IG9wdHM6IEJnbVBsYXlPcHRpb25zfSB8IG51bGwgPSBudWxsO1xuICBsZXQgbG9hZGluZ0JnbUtleTogc3RyaW5nIHwgbnVsbCA9IG51bGw7XG4gIGxldCBiZ21HZW5lcmF0aW9uID0gMDtcblxuICBpZiAobXV0ZVN0b3JhZ2VLZXkpIHtcbiAgICB2b2lkIHJlYWRTYXZlZE11dGUobXV0ZVN0b3JhZ2VLZXkpLnRoZW4oKHNhdmVkKSA9PiB7XG4gICAgICBpZiAoIWRpc3Bvc2VkICYmICFtdXRlRXhwbGljaXRseVNldCAmJiBzYXZlZCAhPT0gbnVsbCkge1xuICAgICAgICBtdXRlZCA9IHNhdmVkO1xuICAgICAgICBzeW5jR2FpbnMoKTtcbiAgICAgIH1cbiAgICB9KTtcbiAgfVxuXG4gIGZ1bmN0aW9uIHN5bmNHYWlucygpOiB2b2lkIHtcbiAgICBpZiAobWFzdGVyR2FpbikgbWFzdGVyR2Fpbi5nYWluLnZhbHVlID0gbXV0ZWQgPyAwIDogMTtcbiAgICBpZiAoYmdtR2FpbikgYmdtR2Fpbi5nYWluLnZhbHVlID0gYmdtVm9sdW1lO1xuICAgIGlmIChzZnhHYWluKSBzZnhHYWluLmdhaW4udmFsdWUgPSBzZnhWb2x1bWU7XG4gIH1cblxuICBmdW5jdGlvbiBlbnN1cmVDb250ZXh0KCk6IEF1ZGlvQ29udGV4dCB8IG51bGwge1xuICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgaWYgKGN0eCkgcmV0dXJuIGN0eDtcbiAgICBjb25zdCBjdG9yID1cbiAgICAgIG9wdGlvbnMuY3JlYXRlQ29udGV4dCA/P1xuICAgICAgKCgpID0+IHtcbiAgICAgICAgY29uc3QgQXVkaW9DdHggPVxuICAgICAgICAgIGdsb2JhbFRoaXMuQXVkaW9Db250ZXh0ID8/XG4gICAgICAgICAgKGdsb2JhbFRoaXMgYXMge3dlYmtpdEF1ZGlvQ29udGV4dD86IHR5cGVvZiBBdWRpb0NvbnRleHR9KVxuICAgICAgICAgICAgLndlYmtpdEF1ZGlvQ29udGV4dDtcbiAgICAgICAgaWYgKCFBdWRpb0N0eCkgdGhyb3cgbmV3IEVycm9yKCdBdWRpb0NvbnRleHQgdW5hdmFpbGFibGUnKTtcbiAgICAgICAgcmV0dXJuIG5ldyBBdWRpb0N0eCgpO1xuICAgICAgfSk7XG4gICAgdHJ5IHtcbiAgICAgIGN0eCA9IGN0b3IoKTtcbiAgICAgIG1hc3RlckdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgYmdtR2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICBzZnhHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIGJnbUdhaW4uY29ubmVjdChtYXN0ZXJHYWluKTtcbiAgICAgIHNmeEdhaW4uY29ubmVjdChtYXN0ZXJHYWluKTtcbiAgICAgIG1hc3RlckdhaW4uY29ubmVjdChjdHguZGVzdGluYXRpb24pO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgICByZXR1cm4gY3R4O1xuICAgIH0gY2F0Y2gge1xuICAgICAgY3R4ID0gbnVsbDtcbiAgICAgIHJldHVybiBudWxsO1xuICAgIH1cbiAgfVxuXG4gIGFzeW5jIGZ1bmN0aW9uIGZldGNoQnl0ZXModXJsOiBzdHJpbmcgfCBVUkwpOiBQcm9taXNlPEFycmF5QnVmZmVyIHwgbnVsbD4ge1xuICAgIHRyeSB7XG4gICAgICAvLyBQbGFpbiBzdHJpbmcgZmV0Y2goKSB3b3JrcyBpbnNpZGUgdGhlIGJsb2I6IHByZXZpZXcgaWZyYW1lIGJyaWRnZS5cbiAgICAgIGNvbnN0IHJlcyA9IGF3YWl0IGZldGNoKFN0cmluZyh1cmwpKTtcbiAgICAgIGlmICghcmVzLm9rKSByZXR1cm4gbnVsbDtcbiAgICAgIHJldHVybiBhd2FpdCByZXMuYXJyYXlCdWZmZXIoKTtcbiAgICB9IGNhdGNoIHtcbiAgICAgIHJldHVybiBudWxsO1xuICAgIH1cbiAgfVxuXG4gIGFzeW5jIGZ1bmN0aW9uIHJlc29sdmVCdWZmZXIoa2V5T3JVcmw6IHN0cmluZyk6IFByb21pc2U8QXVkaW9CdWZmZXIgfCBudWxsPiB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICBjb25zdCBjYWNoZWQgPSBkZWNvZGVkLmdldChrZXlPclVybCk7XG4gICAgaWYgKGNhY2hlZCkgcmV0dXJuIGNhY2hlZDtcbiAgICBjb25zdCBpbmZsaWdodCA9IHBlbmRpbmdEZWNvZGVzLmdldChrZXlPclVybCk7XG4gICAgaWYgKGluZmxpZ2h0KSByZXR1cm4gaW5mbGlnaHQ7XG5cbiAgICBjb25zdCB0YXNrID0gKGFzeW5jICgpID0+IHtcbiAgICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IHBlbmRpbmdMb2FkID0gcGVuZGluZ0xvYWRzLmdldChrZXlPclVybCk7XG4gICAgICAgIGlmIChwZW5kaW5nTG9hZCkge1xuICAgICAgICAgIGF3YWl0IHBlbmRpbmdMb2FkO1xuICAgICAgICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgICAgICAgY29uc3QgYWZ0ZXJMb2FkID0gZGVjb2RlZC5nZXQoa2V5T3JVcmwpO1xuICAgICAgICAgIGlmIChhZnRlckxvYWQpIHJldHVybiBhZnRlckxvYWQ7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgYXVkaW9DdHggPSBlbnN1cmVDb250ZXh0KCk7XG4gICAgICAgIGlmICghYXVkaW9DdHgpIHJldHVybiBudWxsO1xuICAgICAgICBsZXQgYnl0ZXMgPSByYXdCeXRlcy5nZXQoa2V5T3JVcmwpO1xuICAgICAgICBpZiAoIWJ5dGVzKSB7XG4gICAgICAgICAgaWYgKHJlZ2lzdGVyZWRLZXlzLmhhcyhrZXlPclVybCkpIHJldHVybiBudWxsO1xuICAgICAgICAgIGNvbnN0IGZldGNoZWQgPSBhd2FpdCBmZXRjaEJ5dGVzKGtleU9yVXJsKTtcbiAgICAgICAgICBpZiAoIWZldGNoZWQgfHwgZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgICAgICAgIGJ5dGVzID0gZmV0Y2hlZDtcbiAgICAgICAgfVxuICAgICAgICAvLyBTbGljZSBzbyBkZWNvZGVBdWRpb0RhdGEgZGV0YWNoaW5nIHRoZSBidWZmZXIgZG9lcyBub3QgY29ycnVwdCBjYWNoZS5cbiAgICAgICAgY29uc3QgYnVmID0gYXdhaXQgYXVkaW9DdHguZGVjb2RlQXVkaW9EYXRhKGJ5dGVzLnNsaWNlKDApKTtcbiAgICAgICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICAgICAgcmF3Qnl0ZXMuZGVsZXRlKGtleU9yVXJsKTtcbiAgICAgICAgZGVjb2RlZC5zZXQoa2V5T3JVcmwsIGJ1Zik7XG4gICAgICAgIHJldHVybiBidWY7XG4gICAgICB9IGNhdGNoIHtcbiAgICAgICAgcmF3Qnl0ZXMuZGVsZXRlKGtleU9yVXJsKTtcbiAgICAgICAgcmV0dXJuIG51bGw7XG4gICAgICB9IGZpbmFsbHkge1xuICAgICAgICBwZW5kaW5nRGVjb2Rlcy5kZWxldGUoa2V5T3JVcmwpO1xuICAgICAgfVxuICAgIH0pKCk7XG4gICAgcGVuZGluZ0RlY29kZXMuc2V0KGtleU9yVXJsLCB0YXNrKTtcbiAgICByZXR1cm4gdGFzaztcbiAgfVxuXG4gIGZ1bmN0aW9uIHN0b3BCZ20oZmFkZU1zID0gMCk6IHZvaWQge1xuICAgIGJnbUdlbmVyYXRpb24rKztcbiAgICBwZW5kaW5nQmdtID0gbnVsbDtcbiAgICBsb2FkaW5nQmdtS2V5ID0gbnVsbDtcbiAgICBpZiAoIWN1cnJlbnRCZ20pIHJldHVybjtcbiAgICBjb25zdCBhY3RpdmUgPSBjdXJyZW50QmdtO1xuICAgIGN1cnJlbnRCZ20gPSBudWxsO1xuICAgIHRyeSB7XG4gICAgICBpZiAoZmFkZU1zID4gMCAmJiBjdHggJiYgYWN0aXZlLmdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSkge1xuICAgICAgICBjb25zdCB0ID0gY3R4LmN1cnJlbnRUaW1lO1xuICAgICAgICBhY3RpdmUuZ2Fpbi5nYWluLmNhbmNlbFNjaGVkdWxlZFZhbHVlcz8uKHQpO1xuICAgICAgICBhY3RpdmUuZ2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lPy4oYWN0aXZlLmdhaW4uZ2Fpbi52YWx1ZSwgdCk7XG4gICAgICAgIGFjdGl2ZS5nYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUoMCwgdCArIGZhZGVNcyAvIDEwMDApO1xuICAgICAgICBhY3RpdmUuc291cmNlLnN0b3AodCArIGZhZGVNcyAvIDEwMDApO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgYWN0aXZlLnNvdXJjZS5zdG9wKCk7XG4gICAgICB9XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBTb3VyY2UgbWF5IGFscmVhZHkgaGF2ZSBlbmRlZC5cbiAgICB9XG4gIH1cblxuICBmdW5jdGlvbiBzdGFydEJnbU5vdyhrZXk6IHN0cmluZywgb3B0czogQmdtUGxheU9wdGlvbnMsIGdlbjogbnVtYmVyKTogdm9pZCB7XG4gICAgbG9hZGluZ0JnbUtleSA9IGtleTtcbiAgICB2b2lkIHJlc29sdmVCdWZmZXIoa2V5KS50aGVuKChidWZmZXIpID0+IHtcbiAgICAgIGlmIChnZW4gPT09IGJnbUdlbmVyYXRpb24gJiYgbG9hZGluZ0JnbUtleSA9PT0ga2V5KSB7XG4gICAgICAgIGxvYWRpbmdCZ21LZXkgPSBudWxsO1xuICAgICAgfVxuICAgICAgaWYgKGRpc3Bvc2VkIHx8IGdlbiAhPT0gYmdtR2VuZXJhdGlvbiB8fCAhYnVmZmVyIHx8ICFjdHggfHwgIWJnbUdhaW4pIHtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgaWYgKGN0eC5zdGF0ZSA9PT0gJ3N1c3BlbmRlZCcpIHtcbiAgICAgICAgcGVuZGluZ0JnbSA9IHtrZXksIG9wdHN9O1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBjb25zdCBzb3VyY2UgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIGNvbnN0IHRhcmdldFZvbCA9IGNsYW1wMDEob3B0cy52b2x1bWUgPz8gMSk7XG4gICAgICBzb3VyY2UuYnVmZmVyID0gYnVmZmVyO1xuICAgICAgc291cmNlLmxvb3AgPSBvcHRzLmxvb3AgPz8gdHJ1ZTtcbiAgICAgIHNvdXJjZS5jb25uZWN0KGdhaW4pO1xuICAgICAgZ2Fpbi5jb25uZWN0KGJnbUdhaW4pO1xuICAgICAgY29uc3QgZmFkZU1zID0gTWF0aC5tYXgoMCwgb3B0cy5mYWRlTXMgPz8gMCk7XG4gICAgICBpZiAoZmFkZU1zID4gMCAmJiBnYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUpIHtcbiAgICAgICAgY29uc3QgdCA9IGN0eC5jdXJyZW50VGltZTtcbiAgICAgICAgZ2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lPy4oMCwgdCk7XG4gICAgICAgIGdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSh0YXJnZXRWb2wsIHQgKyBmYWRlTXMgLyAxMDAwKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGdhaW4uZ2Fpbi52YWx1ZSA9IHRhcmdldFZvbDtcbiAgICAgIH1cbiAgICAgIHNvdXJjZS5vbmVuZGVkID0gKCkgPT4ge1xuICAgICAgICBpZiAoY3VycmVudEJnbT8uc291cmNlID09PSBzb3VyY2UpIHtcbiAgICAgICAgICBjdXJyZW50QmdtID0gbnVsbDtcbiAgICAgICAgfVxuICAgICAgfTtcbiAgICAgIHNvdXJjZS5zdGFydCgpO1xuICAgICAgY3VycmVudEJnbSA9IHtrZXksIHNvdXJjZSwgZ2Fpbn07XG4gICAgfSk7XG4gIH1cblxuICBmdW5jdGlvbiBwbGF5QmdtKGtleU9yVXJsOiBzdHJpbmcsIG9wdHM6IEJnbVBsYXlPcHRpb25zID0ge30pOiB2b2lkIHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybjtcbiAgICBpZiAoY3VycmVudEJnbT8ua2V5ID09PSBrZXlPclVybCB8fCBsb2FkaW5nQmdtS2V5ID09PSBrZXlPclVybCkgcmV0dXJuO1xuICAgIHN0b3BCZ20ob3B0cy5mYWRlTXMgPz8gMCk7XG4gICAgY29uc3QgZ2VuID0gKytiZ21HZW5lcmF0aW9uO1xuICAgIGNvbnN0IGF1ZGlvQ3R4ID0gZW5zdXJlQ29udGV4dCgpO1xuICAgIGlmICghYXVkaW9DdHggfHwgYXVkaW9DdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnKSB7XG4gICAgICBwZW5kaW5nQmdtID0ge2tleToga2V5T3JVcmwsIG9wdHN9O1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICBzdGFydEJnbU5vdyhrZXlPclVybCwgb3B0cywgZ2VuKTtcbiAgfVxuXG4gIGFzeW5jIGZ1bmN0aW9uIHVubG9jaygpOiBQcm9taXNlPHZvaWQ+IHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybjtcbiAgICBjb25zdCBhdWRpb0N0eCA9IGVuc3VyZUNvbnRleHQoKTtcbiAgICBpZiAoIWF1ZGlvQ3R4KSByZXR1cm47XG4gICAgaWYgKGF1ZGlvQ3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJykge1xuICAgICAgdHJ5IHtcbiAgICAgICAgYXdhaXQgYXVkaW9DdHgucmVzdW1lKCk7XG4gICAgICB9IGNhdGNoIHtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgIH1cbiAgICBpZiAoYXVkaW9DdHguc3RhdGUgPT09ICdydW5uaW5nJykge1xuICAgICAgYWJvcnQuYWJvcnQoKTtcbiAgICAgIGlmIChwZW5kaW5nQmdtICYmICFkaXNwb3NlZCkge1xuICAgICAgICBjb25zdCB7a2V5LCBvcHRzfSA9IHBlbmRpbmdCZ207XG4gICAgICAgIHBlbmRpbmdCZ20gPSBudWxsO1xuICAgICAgICBzdGFydEJnbU5vdyhrZXksIG9wdHMsIGJnbUdlbmVyYXRpb24pO1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIGNvbnN0IGFib3J0ID0gbmV3IEFib3J0Q29udHJvbGxlcigpO1xuICBjb25zdCB3aW4gPSAoZ2xvYmFsVGhpcyBhcyB7d2luZG93PzogV2luZG93fSkud2luZG93O1xuICBpZiAod2luPy5hZGRFdmVudExpc3RlbmVyKSB7XG4gICAgY29uc3Qgb25HZXN0dXJlID0gKCkgPT4ge1xuICAgICAgdm9pZCB1bmxvY2soKTtcbiAgICB9O1xuICAgIHdpbi5hZGRFdmVudExpc3RlbmVyKCdwb2ludGVyZG93bicsIG9uR2VzdHVyZSwge3NpZ25hbDogYWJvcnQuc2lnbmFsfSk7XG4gICAgd2luLmFkZEV2ZW50TGlzdGVuZXIoJ2tleWRvd24nLCBvbkdlc3R1cmUsIHtzaWduYWw6IGFib3J0LnNpZ25hbH0pO1xuICB9XG5cbiAgcmV0dXJuIHtcbiAgICBnZXQgY29udGV4dCgpIHtcbiAgICAgIHJldHVybiBjdHg7XG4gICAgfSxcbiAgICBnZXQgYmdtR2FpbigpIHtcbiAgICAgIHJldHVybiBiZ21HYWluO1xuICAgIH0sXG4gICAgZ2V0IHNmeEdhaW4oKSB7XG4gICAgICByZXR1cm4gc2Z4R2FpbjtcbiAgICB9LFxuICAgIHVubG9jayxcbiAgICBhc3luYyBsb2FkKHRyYWNrcykge1xuICAgICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4ge2xvYWRlZDogW10sIGZhaWxlZDogT2JqZWN0LmtleXModHJhY2tzKX07XG4gICAgICBjb25zdCBsb2FkZWQ6IHN0cmluZ1tdID0gW107XG4gICAgICBjb25zdCBmYWlsZWQ6IHN0cmluZ1tdID0gW107XG4gICAgICBhd2FpdCBQcm9taXNlLmFsbChcbiAgICAgICAgT2JqZWN0LmVudHJpZXModHJhY2tzKS5tYXAoKFtrZXksIHVybF0pID0+IHtcbiAgICAgICAgICByZWdpc3RlcmVkS2V5cy5hZGQoa2V5KTtcbiAgICAgICAgICBjb25zdCB0YXNrID0gKGFzeW5jICgpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IGJ5dGVzID0gYXdhaXQgZmV0Y2hCeXRlcyh1cmwpO1xuICAgICAgICAgICAgaWYgKCFieXRlcyB8fCBkaXNwb3NlZCkge1xuICAgICAgICAgICAgICBmYWlsZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAoY3R4KSB7XG4gICAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgY29uc3QgYnVmID0gYXdhaXQgY3R4LmRlY29kZUF1ZGlvRGF0YShieXRlcy5zbGljZSgwKSk7XG4gICAgICAgICAgICAgICAgaWYgKGRpc3Bvc2VkKSB7XG4gICAgICAgICAgICAgICAgICBmYWlsZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICBkZWNvZGVkLnNldChrZXksIGJ1Zik7XG4gICAgICAgICAgICAgICAgbG9hZGVkLnB1c2goa2V5KTtcbiAgICAgICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgICAgIH0gY2F0Y2gge1xuICAgICAgICAgICAgICAgIGZhaWxlZC5wdXNoKGtleSk7XG4gICAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICByYXdCeXRlcy5zZXQoa2V5LCBieXRlcyk7XG4gICAgICAgICAgICBsb2FkZWQucHVzaChrZXkpO1xuICAgICAgICAgIH0pKCk7XG4gICAgICAgICAgY29uc3QgdHJhY2tlZCA9IHRhc2suZmluYWxseSgoKSA9PiB7XG4gICAgICAgICAgICBpZiAocGVuZGluZ0xvYWRzLmdldChrZXkpID09PSB0cmFja2VkKSB7XG4gICAgICAgICAgICAgIHBlbmRpbmdMb2Fkcy5kZWxldGUoa2V5KTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9KTtcbiAgICAgICAgICBwZW5kaW5nTG9hZHMuc2V0KGtleSwgdHJhY2tlZCk7XG4gICAgICAgICAgcmV0dXJuIHRyYWNrZWQ7XG4gICAgICAgIH0pLFxuICAgICAgKTtcbiAgICAgIHJldHVybiB7bG9hZGVkLCBmYWlsZWR9O1xuICAgIH0sXG4gICAgcGxheUJnbSxcbiAgICBzdG9wQmdtLFxuICAgIHBsYXlTZngoa2V5T3JVcmwsIG9wdHMgPSB7fSkge1xuICAgICAgaWYgKGRpc3Bvc2VkIHx8IG11dGVkKSByZXR1cm47XG4gICAgICBjb25zdCBhdWRpb0N0eCA9IGVuc3VyZUNvbnRleHQoKTtcbiAgICAgIGlmICghYXVkaW9DdHggfHwgYXVkaW9DdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnIHx8ICFzZnhHYWluKSByZXR1cm47XG4gICAgICBjb25zdCBtaW5HYXAgPSBvcHRzLm1pbkdhcE1zID8/IGRlZmF1bHRTZnhNaW5HYXBNcztcbiAgICAgIGNvbnN0IHQgPSBub3coKTtcbiAgICAgIGNvbnN0IHByZXYgPSBsYXN0U2Z4QXQuZ2V0KGtleU9yVXJsKTtcbiAgICAgIGlmIChtaW5HYXAgPiAwICYmIHByZXYgIT09IHVuZGVmaW5lZCAmJiB0IC0gcHJldiA8IG1pbkdhcCkgcmV0dXJuO1xuICAgICAgbGFzdFNmeEF0LnNldChrZXlPclVybCwgdCk7XG5cbiAgICAgIHZvaWQgcmVzb2x2ZUJ1ZmZlcihrZXlPclVybCkudGhlbigoYnVmZmVyKSA9PiB7XG4gICAgICAgIGlmIChkaXNwb3NlZCB8fCBtdXRlZCB8fCAhYnVmZmVyIHx8ICFjdHggfHwgIXNmeEdhaW4pIHJldHVybjtcbiAgICAgICAgY29uc3Qgc291cmNlID0gY3R4LmNyZWF0ZUJ1ZmZlclNvdXJjZSgpO1xuICAgICAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgICAgc291cmNlLmJ1ZmZlciA9IGJ1ZmZlcjtcbiAgICAgICAgY29uc3QgYmFzZVJhdGUgPSBvcHRzLnJhdGUgPz8gMTtcbiAgICAgICAgY29uc3Qgaml0dGVyID0gb3B0cy5qaXR0ZXIgPz8gMDtcbiAgICAgICAgaWYgKHNvdXJjZS5wbGF5YmFja1JhdGUpIHtcbiAgICAgICAgICBzb3VyY2UucGxheWJhY2tSYXRlLnZhbHVlID1cbiAgICAgICAgICAgIGppdHRlciA+IDBcbiAgICAgICAgICAgICAgPyBNYXRoLm1heCgwLjI1LCBiYXNlUmF0ZSArIChNYXRoLnJhbmRvbSgpICogMiAtIDEpICogaml0dGVyKVxuICAgICAgICAgICAgICA6IGJhc2VSYXRlO1xuICAgICAgICB9XG4gICAgICAgIGdhaW4uZ2Fpbi52YWx1ZSA9IGNsYW1wMDEob3B0cy52b2x1bWUgPz8gMSk7XG4gICAgICAgIHNvdXJjZS5jb25uZWN0KGdhaW4pO1xuICAgICAgICBnYWluLmNvbm5lY3Qoc2Z4R2Fpbik7XG4gICAgICAgIHNvdXJjZS5zdGFydCgpO1xuICAgICAgfSk7XG4gICAgfSxcbiAgICBzZXRNdXRlZChuZXh0KSB7XG4gICAgICBtdXRlRXhwbGljaXRseVNldCA9IHRydWU7XG4gICAgICBtdXRlZCA9IEJvb2xlYW4obmV4dCk7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICAgIGlmIChtdXRlU3RvcmFnZUtleSkgd3JpdGVTYXZlZE11dGUobXV0ZVN0b3JhZ2VLZXksIG11dGVkKTtcbiAgICB9LFxuICAgIHRvZ2dsZU11dGUoKSB7XG4gICAgICBtdXRlRXhwbGljaXRseVNldCA9IHRydWU7XG4gICAgICBtdXRlZCA9ICFtdXRlZDtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgICAgaWYgKG11dGVTdG9yYWdlS2V5KSB3cml0ZVNhdmVkTXV0ZShtdXRlU3RvcmFnZUtleSwgbXV0ZWQpO1xuICAgICAgcmV0dXJuIG11dGVkO1xuICAgIH0sXG4gICAgaXNNdXRlZDogKCkgPT4gbXV0ZWQsXG4gICAgc2V0QmdtVm9sdW1lKHZvbHVtZSkge1xuICAgICAgYmdtVm9sdW1lID0gY2xhbXAwMSh2b2x1bWUpO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgfSxcbiAgICBzZXRTZnhWb2x1bWUodm9sdW1lKSB7XG4gICAgICBzZnhWb2x1bWUgPSBjbGFtcDAxKHZvbHVtZSk7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICB9LFxuICAgIGRpc3Bvc2UoKSB7XG4gICAgICBkaXNwb3NlZCA9IHRydWU7XG4gICAgICBzdG9wQmdtKCk7XG4gICAgICBhYm9ydC5hYm9ydCgpO1xuICAgICAgY29uc3QgdG9DbG9zZSA9IGN0eDtcbiAgICAgIGN0eCA9IG51bGw7XG4gICAgICBtYXN0ZXJHYWluID0gbnVsbDtcbiAgICAgIGJnbUdhaW4gPSBudWxsO1xuICAgICAgc2Z4R2FpbiA9IG51bGw7XG4gICAgICB2b2lkIHRvQ2xvc2U/LmNsb3NlPy4oKS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgfSxcbiAgfTtcbn1cbiIsICJpbXBvcnQgeyBjcmVhdGVBdWRpbywgdHlwZSBBdWRpb01hbmFnZXIgfSBmcm9tICdAcGlsbG93Zm9ydC93ZWIta2l0L2F1ZGlvJztcblxuY29uc3QgU0ZYX1RSQUNLUzogUmVjb3JkPHN0cmluZywgc3RyaW5nPiA9IHtcbiAgYmdtOiAnYXNzZXRzL2F1ZGlvL2JnbS5tcDMnLFxuICBzaG9vdF9yaWZsZTogJ2Fzc2V0cy9hdWRpby9zaG9vdF9yaWZsZS53YXYnLFxuICBzaG9vdF9zaG90Z3VuOiAnYXNzZXRzL2F1ZGlvL3Nob290X3Nob3RndW4ud2F2JyxcbiAgc2hvb3RfZmxhbWU6ICdhc3NldHMvYXVkaW8vc2hvb3RfZmxhbWUud2F2JyxcbiAgc2hvb3Rfcm9ja2V0OiAnYXNzZXRzL2F1ZGlvL3Nob290X3JvY2tldC53YXYnLFxuICBleHBsb3Npb246ICdhc3NldHMvYXVkaW8vZXhwbG9zaW9uLndhdicsXG4gIGhpdDogJ2Fzc2V0cy9hdWRpby9oaXQud2F2JyxcbiAgY29pbjogJ2Fzc2V0cy9hdWRpby9jb2luLndhdicsXG4gIGdlbTogJ2Fzc2V0cy9hdWRpby9nZW0ud2F2JyxcbiAgYnVpbGQ6ICdhc3NldHMvYXVkaW8vYnVpbGQud2F2JyxcbiAgZ2F0ZV9oaXQ6ICdhc3NldHMvYXVkaW8vZ2F0ZV9oaXQud2F2JyxcbiAgZ2F0ZV9icmVhazogJ2Fzc2V0cy9hdWRpby9nYXRlX2JyZWFrLndhdicsXG4gIGxldmVsX3VwOiAnYXNzZXRzL2F1ZGlvL2xldmVsX3VwLndhdicsXG4gIGh1cnQ6ICdhc3NldHMvYXVkaW8vaHVydC53YXYnLFxuICB1aV9jbGljazogJ2Fzc2V0cy9hdWRpby91aV9jbGljay53YXYnLFxufTtcblxuZXhwb3J0IGNsYXNzIEdhbWVBdWRpbyB7XG4gIHByaXZhdGUgbWdyOiBBdWRpb01hbmFnZXI7XG4gIHByaXZhdGUgbG9hZGVkID0gZmFsc2U7XG4gIHByaXZhdGUgYmdtU3RhcnRlZCA9IGZhbHNlO1xuXG4gIGNvbnN0cnVjdG9yKCkge1xuICAgIHRoaXMubWdyID0gY3JlYXRlQXVkaW8oe1xuICAgICAgYmdtVm9sdW1lOiAwLjM0LFxuICAgICAgc2Z4Vm9sdW1lOiAwLjY1LFxuICAgICAgbXV0ZVN0b3JhZ2VLZXk6ICdiYXN0aWFvX2F6dWxfbXV0ZWQnLFxuICAgICAgZGVmYXVsdFNmeE1pbkdhcE1zOiA0MCxcbiAgICB9KTtcbiAgfVxuXG4gIGFzeW5jIHByZWxvYWQoKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgaWYgKHRoaXMubG9hZGVkKSByZXR1cm47XG4gICAgYXdhaXQgdGhpcy5tZ3IubG9hZChTRlhfVFJBQ0tTKTtcbiAgICB0aGlzLmxvYWRlZCA9IHRydWU7XG4gIH1cblxuICB1bmxvY2tBbmRTdGFydEJnbSgpOiB2b2lkIHtcbiAgICB0aGlzLm1nci51bmxvY2soKTtcbiAgICBpZiAoIXRoaXMuYmdtU3RhcnRlZCAmJiB0aGlzLmxvYWRlZCkge1xuICAgICAgdGhpcy5iZ21TdGFydGVkID0gdHJ1ZTtcbiAgICAgIHRoaXMubWdyLnBsYXlCZ20oJ2JnbScsIHsgbG9vcDogdHJ1ZSwgdm9sdW1lOiAwLjMyLCBmYWRlTXM6IDQ1MCB9KTtcbiAgICB9XG4gIH1cblxuICBlbnN1cmVCZ20oKTogdm9pZCB7XG4gICAgaWYgKCF0aGlzLmJnbVN0YXJ0ZWQgJiYgdGhpcy5sb2FkZWQpIHtcbiAgICAgIHRoaXMuYmdtU3RhcnRlZCA9IHRydWU7XG4gICAgICB0aGlzLm1nci5wbGF5QmdtKCdiZ20nLCB7IGxvb3A6IHRydWUsIHZvbHVtZTogMC4zMiwgZmFkZU1zOiA0NTAgfSk7XG4gICAgfVxuICB9XG5cbiAgcGxheShrZXk6IHN0cmluZywgb3B0cz86IHsgdm9sdW1lPzogbnVtYmVyOyByYXRlPzogbnVtYmVyOyBqaXR0ZXI/OiBudW1iZXI7IG1pbkdhcE1zPzogbnVtYmVyIH0pOiB2b2lkIHtcbiAgICBpZiAoIXRoaXMubG9hZGVkKSByZXR1cm47XG4gICAgdGhpcy5tZ3IucGxheVNmeChrZXksIG9wdHMpO1xuICB9XG5cbiAgdG9nZ2xlTXV0ZSgpOiBib29sZWFuIHtcbiAgICBjb25zdCBtdXRlZCA9IHRoaXMubWdyLnRvZ2dsZU11dGUoKTtcbiAgICBpZiAoIW11dGVkKSB0aGlzLmVuc3VyZUJnbSgpO1xuICAgIHJldHVybiBtdXRlZDtcbiAgfVxuXG4gIGlzTXV0ZWQoKTogYm9vbGVhbiB7XG4gICAgcmV0dXJuIHRoaXMubWdyLmlzTXV0ZWQoKTtcbiAgfVxufVxuIiwgImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcbmltcG9ydCB7IFdFQVBPTlMsIHR5cGUgV2VhcG9uRGVmLCB0eXBlIFdlYXBvbklkIH0gZnJvbSAnLi90eXBlcyc7XG5pbXBvcnQgeyBjcmVhdGVDb250YWN0U2hhZG93TWF0ZXJpYWwgfSBmcm9tICcuL3RleHR1cmVzJztcblxuZXhwb3J0IHR5cGUgRW5lbXlLaW5kID0gJ25vcm1hbCcgfCAncnVubmVyJyB8ICdicnV0ZSc7XG5cbmV4cG9ydCBpbnRlcmZhY2UgRW5lbXlFbnRpdHkge1xuICBpZDogbnVtYmVyO1xuICBraW5kOiBFbmVteUtpbmQ7XG4gIHJvb3Q6IFRIUkVFLkdyb3VwO1xuICBtb2RlbDogVEhSRUUuT2JqZWN0M0Q7XG4gIGxlZ0w6IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgbGVnUjogVEhSRUUuT2JqZWN0M0QgfCBudWxsO1xuICBhcm1MOiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIGFybVI6IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgbWF0ZXJpYWxzOiBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbFtdO1xuICB4OiBudW1iZXI7XG4gIHo6IG51bWJlcjtcbiAgdng6IG51bWJlcjtcbiAgdno6IG51bWJlcjtcbiAgc3RhZ2dlclRpbHQ6IG51bWJlcjtcbiAgcmFkaXVzOiBudW1iZXI7XG4gIGhwOiBudW1iZXI7XG4gIG1heEhwOiBudW1iZXI7XG4gIHNwZWVkOiBudW1iZXI7XG4gIGRhbWFnZTogbnVtYmVyO1xuICB0YXJnZXRHYXRlSWR4OiBudW1iZXI7XG4gIHBoYXNlOiBudW1iZXI7XG4gIGhpdEZsYXNoOiBudW1iZXI7XG4gIGF0dGFja0Nvb2xkb3duOiBudW1iZXI7XG4gIGNvaW5Ecm9wOiBudW1iZXI7XG4gIGdlbUNoYW5jZTogbnVtYmVyO1xuICBpc0NoYXNlcj86IGJvb2xlYW47XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgU2VudHJ5VG93ZXJFbnRpdHkge1xuICBzbG90SW5kZXg6IG51bWJlcjtcbiAgeDogbnVtYmVyO1xuICB6OiBudW1iZXI7XG4gIGJ1aWx0OiBib29sZWFuO1xuICBsZXZlbDogbnVtYmVyO1xuICByb290OiBUSFJFRS5Hcm91cCB8IG51bGw7XG4gIGd1bm5lclBpdm90OiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIG11enpsZUZsYXNoOiBUSFJFRS5NZXNoIHwgbnVsbDtcbiAgZmlyZUNvb2xkb3duOiBudW1iZXI7XG4gIG11enpsZVRpbWVyOiBudW1iZXI7XG4gIHBvcFNjYWxlOiBudW1iZXI7XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgUHJvamVjdGlsZUVudGl0eSB7XG4gIG1lc2g6IFRIUkVFLk1lc2g7XG4gIHg6IG51bWJlcjtcbiAgeTogbnVtYmVyO1xuICB6OiBudW1iZXI7XG4gIHZ4OiBudW1iZXI7XG4gIHZ5OiBudW1iZXI7XG4gIHZ6OiBudW1iZXI7XG4gIGRhbWFnZTogbnVtYmVyO1xuICBzcGxhc2hSYWRpdXM6IG51bWJlcjtcbiAgbGlmZTogbnVtYmVyO1xuICBpc0ZsYW1lOiBib29sZWFuO1xuICBpc1JvY2tldDogYm9vbGVhbjtcbn1cblxuZXhwb3J0IGludGVyZmFjZSBQaWNrdXBFbnRpdHkge1xuICBraW5kOiAnY29pbicgfCAnZ2VtJztcbiAgbWVzaDogVEhSRUUuT2JqZWN0M0Q7XG4gIHg6IG51bWJlcjtcbiAgeTogbnVtYmVyO1xuICB6OiBudW1iZXI7XG4gIHZ4OiBudW1iZXI7XG4gIHZ5OiBudW1iZXI7XG4gIHZ6OiBudW1iZXI7XG4gIHJvdFNwZWVkOiBudW1iZXI7XG4gIHZhbHVlOiBudW1iZXI7XG4gIGFnZTogbnVtYmVyO1xuICBmb3JjZU1hZ25ldDogYm9vbGVhbjtcbn1cblxuZXhwb3J0IGludGVyZmFjZSBQYXJ0aWNsZUVudGl0eSB7XG4gIG1lc2g6IFRIUkVFLk1lc2g7XG4gIHg6IG51bWJlcjtcbiAgeTogbnVtYmVyO1xuICB6OiBudW1iZXI7XG4gIHZ4OiBudW1iZXI7XG4gIHZ5OiBudW1iZXI7XG4gIHZ6OiBudW1iZXI7XG4gIHJ4OiBudW1iZXI7XG4gIHJ5OiBudW1iZXI7XG4gIHJ6OiBudW1iZXI7XG4gIGdyYXZpdHk6IG51bWJlcjtcbiAgYWdlOiBudW1iZXI7XG4gIG1heEFnZTogbnVtYmVyO1xuICBib3VuY2VzOiBib29sZWFuO1xuICBzaHJpbms6IGJvb2xlYW47XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgTW9kZWxUZW1wbGF0ZXMge1xuICBwbGF5ZXI6IFRIUkVFLk9iamVjdDNEO1xuICBlbmVteTogVEhSRUUuT2JqZWN0M0Q7XG4gIHNlbnRyeTogVEhSRUUuT2JqZWN0M0Q7XG4gIHdlYXBvbnM6IFJlY29yZDxzdHJpbmcsIFRIUkVFLk9iamVjdDNEPjtcbiAgY29pbjogVEhSRUUuT2JqZWN0M0Q7XG4gIGdlbTogVEhSRUUuT2JqZWN0M0Q7XG59XG5cbmV4cG9ydCBjbGFzcyBFbnRpdHlNYW5hZ2VyIHtcbiAgcHVibGljIHJlYWRvbmx5IGdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHB1YmxpYyByZWFkb25seSBlbmVtaWVzOiBFbmVteUVudGl0eVtdID0gW107XG4gIHB1YmxpYyByZWFkb25seSB0b3dlcnM6IFNlbnRyeVRvd2VyRW50aXR5W10gPSBbXTtcbiAgcHVibGljIHJlYWRvbmx5IHByb2plY3RpbGVzOiBQcm9qZWN0aWxlRW50aXR5W10gPSBbXTtcbiAgcHVibGljIHJlYWRvbmx5IHBpY2t1cHM6IFBpY2t1cEVudGl0eVtdID0gW107XG4gIHB1YmxpYyByZWFkb25seSBwYXJ0aWNsZXM6IFBhcnRpY2xlRW50aXR5W10gPSBbXTtcblxuICBwdWJsaWMgcmVhZG9ubHkgcGxheWVyR3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgcHVibGljIHBsYXllck1vZGVsITogVEhSRUUuT2JqZWN0M0Q7XG4gIHB1YmxpYyBwbGF5ZXJYID0gMDtcbiAgcHVibGljIHBsYXllclogPSAxNi4wO1xuICBwdWJsaWMgcGxheWVyQW5nbGUgPSAwO1xuICBwdWJsaWMgcGxheWVySHAgPSAxMDA7XG4gIHB1YmxpYyBwbGF5ZXJNYXhIcCA9IDEwMDtcbiAgcHVibGljIHBsYXllckZpcmVDb29sZG93biA9IDA7XG4gIHB1YmxpYyBwbGF5ZXJIdXJ0Rmxhc2ggPSAwO1xuICBwdWJsaWMgcGxheWVyV2Fsa1BoYXNlID0gMDtcbiAgcHJpdmF0ZSBwbGF5ZXJMZWFuWCA9IDA7XG4gIHByaXZhdGUgcGxheWVyTGVhblogPSAwO1xuICBwcml2YXRlIHBsYXllclNxdWFzaCA9IDA7XG5cbiAgcHJpdmF0ZSBwbGF5ZXJMZWdMOiBUSFJFRS5PYmplY3QzRCB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIHBsYXllckxlZ1I6IFRIUkVFLk9iamVjdDNEIHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgcGxheWVyVG9yc286IFRIUkVFLk9iamVjdDNEIHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgcGxheWVyV2VhcG9uTW91bnQ6IFRIUkVFLk9iamVjdDNEIHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgcGxheWVyQWN0aXZlV2VhcG9uT2JqOiBUSFJFRS5PYmplY3QzRCB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIHBsYXllck11enpsZUZsYXNoOiBUSFJFRS5NZXNoO1xuICBwcml2YXRlIG11enpsZUxpZ2h0OiBUSFJFRS5Qb2ludExpZ2h0O1xuICBwcml2YXRlIHBsYXllck11enpsZVRpbWVyID0gMDtcbiAgcHJpdmF0ZSBwbGF5ZXJSZWNvaWwgPSAwO1xuICBwcml2YXRlIHBsYXllck1hdHM6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsW10gPSBbXTtcblxuICBwcml2YXRlIG5leHRFbmVteUlkID0gMTtcbiAgcHJpdmF0ZSBzaGFkb3dHZW8gPSBuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeSgxLjMyLCAxLjMyKTtcbiAgcHJpdmF0ZSBzaGFkb3dNYXQgPSBjcmVhdGVDb250YWN0U2hhZG93TWF0ZXJpYWwoKTtcblxuICAvLyBTaGFyZWQgVkZYIGdlb21ldHJpZXMgJiBtYXRlcmlhbHNcbiAgcHJpdmF0ZSBidWxsZXRHZW8gPSBuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4xMiwgMC4xMiwgMS4xNSk7XG4gIHByaXZhdGUgYnVsbGV0TWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHsgY29sb3I6IDB4ZmZmNThhIH0pO1xuICBwcml2YXRlIGZsYW1lR2VvID0gbmV3IFRIUkVFLlNwaGVyZUdlb21ldHJ5KDAuMywgOCwgNik7XG4gIHByaXZhdGUgZmxhbWVNYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoeyBjb2xvcjogMHhmZjZiMWEgfSk7XG4gIHByaXZhdGUgcm9ja2V0R2VvID0gbmV3IFRIUkVFLkN5bGluZGVyR2VvbWV0cnkoMC4wOSwgMC4xMSwgMC43MiwgOCk7XG4gIHByaXZhdGUgcm9ja2V0TWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHsgY29sb3I6IDB4ZmZkNjMzIH0pO1xuICBwcml2YXRlIGNhc2luZ0dlbyA9IG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgwLjA2LCAwLjA2LCAwLjE2KTtcbiAgcHJpdmF0ZSBjYXNpbmdNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHhmZmRjM2IsIHJvdWdobmVzczogMC4yNSwgbWV0YWxuZXNzOiAwLjcgfSk7XG4gIHByaXZhdGUgc3BhcmtHZW8gPSBuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4xNiwgMC4xNiwgMC4xNik7XG4gIHByaXZhdGUgc3BhcmtPcmFuZ2VNYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoeyBjb2xvcjogMHhmZjkyMjQgfSk7XG4gIHByaXZhdGUgc3BhcmtHcmVlbk1hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7IGNvbG9yOiAweDNlZjA0ZiB9KTtcbiAgcHJpdmF0ZSBzcGFya1Ntb2tlTWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHsgY29sb3I6IDB4ZGZlOGYyLCB0cmFuc3BhcmVudDogdHJ1ZSwgb3BhY2l0eTogMC41NSB9KTtcbiAgcHJpdmF0ZSBwbGFua0dlbyA9IG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgwLjc1LCAwLjEwLCAwLjE4KTtcbiAgcHJpdmF0ZSBwbGFua01hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweGU2OGIyNCwgcm91Z2huZXNzOiAwLjYgfSk7XG4gIHByaXZhdGUgbXV6emxlR2VvID0gbmV3IFRIUkVFLkNvbmVHZW9tZXRyeSgwLjI4LCAwLjg1LCA3KTtcbiAgcHJpdmF0ZSBtdXp6bGVNYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoeyBjb2xvcjogMHhmZmU5NmIsIHRyYW5zcGFyZW50OiB0cnVlLCBvcGFjaXR5OiAwLjk0IH0pO1xuICBwcml2YXRlIGV4cGxvc2lvbkdlbyA9IG5ldyBUSFJFRS5TcGhlcmVHZW9tZXRyeSgwLjYyLCAxMiwgOCk7XG4gIHByaXZhdGUgZXhwbG9zaW9uTWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHsgY29sb3I6IDB4ZmY3ODFmLCB0cmFuc3BhcmVudDogdHJ1ZSwgb3BhY2l0eTogMC44OCB9KTtcbiAgcHJpdmF0ZSBjb2luUmluZ0dlbyA9IG5ldyBUSFJFRS5SaW5nR2VvbWV0cnkoMC4yNCwgMC4zOCwgMTQpO1xuICBwcml2YXRlIGNvaW5SaW5nTWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICBjb2xvcjogMHhmZmU0NWMsXG4gICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgb3BhY2l0eTogMC41NSxcbiAgICBzaWRlOiBUSFJFRS5Eb3VibGVTaWRlLFxuICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICB9KTtcblxuICBjb25zdHJ1Y3Rvcihwcml2YXRlIHRlbXBsYXRlczogTW9kZWxUZW1wbGF0ZXMsIHRvd2VyUG9zaXRpb25zOiBBcnJheTx7IHg6IG51bWJlcjsgejogbnVtYmVyIH0+KSB7XG4gICAgdGhpcy5zaGFkb3dHZW8ucm90YXRlWCgtTWF0aC5QSSAvIDIpO1xuICAgIHRoaXMucm9ja2V0R2VvLnJvdGF0ZVgoTWF0aC5QSSAvIDIpO1xuICAgIHRoaXMubXV6emxlR2VvLnJvdGF0ZVgoLU1hdGguUEkgLyAyKTtcbiAgICB0aGlzLmNvaW5SaW5nR2VvLnJvdGF0ZVgoLU1hdGguUEkgLyAyKTtcblxuICAgIC8vIFNldHVwIFBsYXllclxuICAgIGNvbnN0IHBNb2RlbCA9IHRlbXBsYXRlcy5wbGF5ZXIuY2xvbmUodHJ1ZSk7XG4gICAgcE1vZGVsLnRyYXZlcnNlKChvKSA9PiB7XG4gICAgICBpZiAobyBpbnN0YW5jZW9mIFRIUkVFLk1lc2gpIHtcbiAgICAgICAgby5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgby5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgY29uc3QgbSA9IChvLm1hdGVyaWFsIGFzIFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKS5jbG9uZSgpO1xuICAgICAgICBtLnJvdWdobmVzcyA9IE1hdGgubWluKDAuNDUsIG0ucm91Z2huZXNzKTtcbiAgICAgICAgby5tYXRlcmlhbCA9IG07XG4gICAgICAgIHRoaXMucGxheWVyTWF0cy5wdXNoKG0pO1xuICAgICAgfVxuICAgIH0pO1xuICAgIHRoaXMucGxheWVyTW9kZWwgPSBwTW9kZWw7XG4gICAgdGhpcy5wbGF5ZXJMZWdMID0gcE1vZGVsLmdldE9iamVjdEJ5TmFtZSgnbGVnX2wnKSA/PyBudWxsO1xuICAgIHRoaXMucGxheWVyTGVnUiA9IHBNb2RlbC5nZXRPYmplY3RCeU5hbWUoJ2xlZ19yJykgPz8gbnVsbDtcbiAgICB0aGlzLnBsYXllclRvcnNvID0gcE1vZGVsLmdldE9iamVjdEJ5TmFtZSgndG9yc28nKSA/PyBudWxsO1xuICAgIHRoaXMucGxheWVyV2VhcG9uTW91bnQgPSBwTW9kZWwuZ2V0T2JqZWN0QnlOYW1lKCd3ZWFwb25fbW91bnQnKSA/PyBudWxsO1xuXG4gICAgY29uc3QgcFNoYWRvdyA9IG5ldyBUSFJFRS5NZXNoKHRoaXMuc2hhZG93R2VvLCB0aGlzLnNoYWRvd01hdCk7XG4gICAgcFNoYWRvdy5wb3NpdGlvbi55ID0gMC4wMjtcbiAgICB0aGlzLnBsYXllckdyb3VwLmFkZChwTW9kZWwsIHBTaGFkb3cpO1xuXG4gICAgdGhpcy5wbGF5ZXJNdXp6bGVGbGFzaCA9IG5ldyBUSFJFRS5NZXNoKHRoaXMubXV6emxlR2VvLCB0aGlzLm11enpsZU1hdCk7XG4gICAgdGhpcy5wbGF5ZXJNdXp6bGVGbGFzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgaWYgKHRoaXMucGxheWVyV2VhcG9uTW91bnQpIHtcbiAgICAgIHRoaXMucGxheWVyTXV6emxlRmxhc2gucG9zaXRpb24uc2V0KDAsIDAuMDQsIC0xLjApO1xuICAgICAgdGhpcy5wbGF5ZXJXZWFwb25Nb3VudC5hZGQodGhpcy5wbGF5ZXJNdXp6bGVGbGFzaCk7XG4gICAgfVxuXG4gICAgLy8gRHluYW1pYyBwb29sZWQgbXV6emxlL2V4cGxvc2lvbiBQb2ludExpZ2h0IChhbHdheXMgdmlzaWJsZT10cnVlOyBpbnRlbnNpdHk9MCB3aGVuIGlkbGUpXG4gICAgdGhpcy5tdXp6bGVMaWdodCA9IG5ldyBUSFJFRS5Qb2ludExpZ2h0KDB4ZmZjYjU3LCAwLCAxMCwgMS44KTtcbiAgICB0aGlzLm11enpsZUxpZ2h0LnBvc2l0aW9uLnNldCgwLCAxLjIsIDApO1xuICAgIHRoaXMuZ3JvdXAuYWRkKHRoaXMubXV6emxlTGlnaHQpO1xuXG4gICAgdGhpcy5wbGF5ZXJHcm91cC5wb3NpdGlvbi5zZXQodGhpcy5wbGF5ZXJYLCAwLCB0aGlzLnBsYXllclopO1xuICAgIHRoaXMuZ3JvdXAuYWRkKHRoaXMucGxheWVyR3JvdXApO1xuICAgIHRoaXMuZXF1aXBXZWFwb24oJ3JpZmxlJyk7XG5cbiAgICB0b3dlclBvc2l0aW9ucy5mb3JFYWNoKChwb3MsIGlkeCkgPT4ge1xuICAgICAgdGhpcy50b3dlcnMucHVzaCh7XG4gICAgICAgIHNsb3RJbmRleDogaWR4LFxuICAgICAgICB4OiBwb3MueCxcbiAgICAgICAgejogcG9zLnosXG4gICAgICAgIGJ1aWx0OiBmYWxzZSxcbiAgICAgICAgbGV2ZWw6IDAsXG4gICAgICAgIHJvb3Q6IG51bGwsXG4gICAgICAgIGd1bm5lclBpdm90OiBudWxsLFxuICAgICAgICBtdXp6bGVGbGFzaDogbnVsbCxcbiAgICAgICAgZmlyZUNvb2xkb3duOiAwLFxuICAgICAgICBtdXp6bGVUaW1lcjogMCxcbiAgICAgICAgcG9wU2NhbGU6IDEsXG4gICAgICB9KTtcbiAgICB9KTtcbiAgfVxuXG4gIHB1YmxpYyBlcXVpcFdlYXBvbih3ZWFwb25JZDogV2VhcG9uSWQpOiB2b2lkIHtcbiAgICBjb25zdCBkZWYgPSBXRUFQT05TLmZpbmQoKHcpID0+IHcuaWQgPT09IHdlYXBvbklkKSA/PyBXRUFQT05TWzBdO1xuICAgIGlmICghdGhpcy5wbGF5ZXJXZWFwb25Nb3VudCkgcmV0dXJuO1xuICAgIGlmICh0aGlzLnBsYXllckFjdGl2ZVdlYXBvbk9iaikge1xuICAgICAgdGhpcy5wbGF5ZXJXZWFwb25Nb3VudC5yZW1vdmUodGhpcy5wbGF5ZXJBY3RpdmVXZWFwb25PYmopO1xuICAgICAgdGhpcy5wbGF5ZXJBY3RpdmVXZWFwb25PYmogPSBudWxsO1xuICAgIH1cbiAgICBjb25zdCB0cGwgPSB0aGlzLnRlbXBsYXRlcy53ZWFwb25zW2RlZi5tb2RlbE5hbWVdO1xuICAgIGlmICh0cGwpIHtcbiAgICAgIGNvbnN0IGNsb25lID0gdHBsLmNsb25lKHRydWUpO1xuICAgICAgY2xvbmUudHJhdmVyc2UoKG8pID0+IHtcbiAgICAgICAgaWYgKG8gaW5zdGFuY2VvZiBUSFJFRS5NZXNoKSB7XG4gICAgICAgICAgby5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgfVxuICAgICAgfSk7XG4gICAgICB0aGlzLnBsYXllcldlYXBvbk1vdW50LmFkZChjbG9uZSk7XG4gICAgICB0aGlzLnBsYXllckFjdGl2ZVdlYXBvbk9iaiA9IGNsb25lO1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyBidWlsZE9yVXBncmFkZVRvd2VyKHNsb3RJbmRleDogbnVtYmVyKTogU2VudHJ5VG93ZXJFbnRpdHkge1xuICAgIGNvbnN0IHQgPSB0aGlzLnRvd2Vyc1tzbG90SW5kZXhdO1xuICAgIGlmICghdC5idWlsdCkge1xuICAgICAgdC5idWlsdCA9IHRydWU7XG4gICAgICB0LmxldmVsID0gMTtcbiAgICAgIHQucG9wU2NhbGUgPSAwLjE7XG4gICAgICBjb25zdCByb290ID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gICAgICByb290LnBvc2l0aW9uLnNldCh0LngsIDAsIHQueik7XG4gICAgICBjb25zdCBtb2RlbCA9IHRoaXMudGVtcGxhdGVzLnNlbnRyeS5jbG9uZSh0cnVlKTtcbiAgICAgIG1vZGVsLnRyYXZlcnNlKChvKSA9PiB7XG4gICAgICAgIGlmIChvIGluc3RhbmNlb2YgVEhSRUUuTWVzaCkge1xuICAgICAgICAgIG8uY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICAgICAgby5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgfVxuICAgICAgfSk7XG4gICAgICBjb25zdCBzaGFkb3cgPSBuZXcgVEhSRUUuTWVzaCh0aGlzLnNoYWRvd0dlbywgdGhpcy5zaGFkb3dNYXQpO1xuICAgICAgc2hhZG93LnNjYWxlLnNldFNjYWxhcigxLjU1KTtcbiAgICAgIHNoYWRvdy5wb3NpdGlvbi55ID0gMC4wMjtcbiAgICAgIHJvb3QuYWRkKG1vZGVsLCBzaGFkb3cpO1xuXG4gICAgICBjb25zdCBwaXZvdCA9IG1vZGVsLmdldE9iamVjdEJ5TmFtZSgnZ3VubmVyX3Bpdm90JykgPz8gbnVsbDtcbiAgICAgIGNvbnN0IGZsYXNoID0gbmV3IFRIUkVFLk1lc2godGhpcy5tdXp6bGVHZW8sIHRoaXMubXV6emxlTWF0KTtcbiAgICAgIGZsYXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICAgIGZsYXNoLnBvc2l0aW9uLnNldCgwLjEsIDAuODYsIC0xLjA1KTtcbiAgICAgIGlmIChwaXZvdCkgcGl2b3QuYWRkKGZsYXNoKTtcblxuICAgICAgdGhpcy5ncm91cC5hZGQocm9vdCk7XG4gICAgICB0LnJvb3QgPSByb290O1xuICAgICAgdC5ndW5uZXJQaXZvdCA9IHBpdm90O1xuICAgICAgdC5tdXp6bGVGbGFzaCA9IGZsYXNoO1xuICAgIH0gZWxzZSB7XG4gICAgICB0LmxldmVsID0gTWF0aC5taW4oNCwgdC5sZXZlbCArIDEpO1xuICAgICAgdC5wb3BTY2FsZSA9IDAuNzI7XG4gICAgfVxuICAgIHJldHVybiB0O1xuICB9XG5cbiAgcHVibGljIHNwYXduRW5lbXkoXG4gICAga2luZDogRW5lbXlLaW5kLFxuICAgIHg6IG51bWJlcixcbiAgICB6OiBudW1iZXIsXG4gICAgdGFyZ2V0R2F0ZUlkeDogbnVtYmVyLFxuICAgIGxldmVsOiBudW1iZXIsXG4gICAgaXNDaGFzZXIgPSBmYWxzZVxuICApOiBFbmVteUVudGl0eSB7XG4gICAgY29uc3Qgcm9vdCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgIGNvbnN0IG1vZGVsID0gdGhpcy50ZW1wbGF0ZXMuZW5lbXkuY2xvbmUodHJ1ZSk7XG4gICAgY29uc3QgbWF0czogVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWxbXSA9IFtdO1xuXG4gICAgY29uc3QgY29sb3JIZXggPSBraW5kID09PSAnYnJ1dGUnID8gMHgxNjc4MjggOiBraW5kID09PSAncnVubmVyJyA/IDB4N2JlODI3IDogMHgyOGNjMzg7XG4gICAgY29uc3Qgc2NhbGUgPSBraW5kID09PSAnYnJ1dGUnID8gMS40OCA6IGtpbmQgPT09ICdydW5uZXInID8gMC44OCA6IDEuMDtcblxuICAgIG1vZGVsLnRyYXZlcnNlKChvKSA9PiB7XG4gICAgICBpZiAobyBpbnN0YW5jZW9mIFRIUkVFLk1lc2gpIHtcbiAgICAgICAgby5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgby5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgY29uc3QgbSA9IChvLm1hdGVyaWFsIGFzIFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKS5jbG9uZSgpO1xuICAgICAgICBtLmNvbG9yLnNldEhleChjb2xvckhleCk7XG4gICAgICAgIG0ucm91Z2huZXNzID0gMC40ODtcbiAgICAgICAgby5tYXRlcmlhbCA9IG07XG4gICAgICAgIG1hdHMucHVzaChtKTtcbiAgICAgIH1cbiAgICB9KTtcbiAgICBtb2RlbC5zY2FsZS5zZXRTY2FsYXIoc2NhbGUpO1xuXG4gICAgY29uc3Qgc2hhZG93ID0gbmV3IFRIUkVFLk1lc2godGhpcy5zaGFkb3dHZW8sIHRoaXMuc2hhZG93TWF0KTtcbiAgICBzaGFkb3cuc2NhbGUuc2V0U2NhbGFyKHNjYWxlICogMC45Mik7XG4gICAgc2hhZG93LnBvc2l0aW9uLnkgPSAwLjAyO1xuICAgIHJvb3QuYWRkKG1vZGVsLCBzaGFkb3cpO1xuICAgIHJvb3QucG9zaXRpb24uc2V0KHgsIDAsIHopO1xuICAgIHRoaXMuZ3JvdXAuYWRkKHJvb3QpO1xuXG4gICAgY29uc3QgaHBTY2FsZSA9IDEgKyAobGV2ZWwgLSAxKSAqIDAuMjQ7XG4gICAgY29uc3QgYmFzZUhwID0ga2luZCA9PT0gJ2JydXRlJyA/IDEzNSA6IGtpbmQgPT09ICdydW5uZXInID8gMjQgOiAzNDtcbiAgICBjb25zdCBtYXhIcCA9IE1hdGgucm91bmQoYmFzZUhwICogaHBTY2FsZSk7XG4gICAgY29uc3Qgc3BlZWQgPSBpc0NoYXNlciA/IDQuNCA6IGtpbmQgPT09ICdicnV0ZScgPyAyLjE1IDoga2luZCA9PT0gJ3J1bm5lcicgPyA0LjQ1IDogMy4xNTtcbiAgICBjb25zdCBkYW1hZ2UgPSBraW5kID09PSAnYnJ1dGUnID8gMjIgOiBraW5kID09PSAncnVubmVyJyA/IDkgOiAxMTtcblxuICAgIGNvbnN0IGU6IEVuZW15RW50aXR5ID0ge1xuICAgICAgaWQ6IHRoaXMubmV4dEVuZW15SWQrKyxcbiAgICAgIGtpbmQsXG4gICAgICByb290LFxuICAgICAgbW9kZWwsXG4gICAgICBsZWdMOiBtb2RlbC5nZXRPYmplY3RCeU5hbWUoJ2xlZ19sJykgPz8gbnVsbCxcbiAgICAgIGxlZ1I6IG1vZGVsLmdldE9iamVjdEJ5TmFtZSgnbGVnX3InKSA/PyBudWxsLFxuICAgICAgYXJtTDogbW9kZWwuZ2V0T2JqZWN0QnlOYW1lKCdhcm1fbCcpID8/IG51bGwsXG4gICAgICBhcm1SOiBtb2RlbC5nZXRPYmplY3RCeU5hbWUoJ2FybV9yJykgPz8gbnVsbCxcbiAgICAgIG1hdGVyaWFsczogbWF0cyxcbiAgICAgIHgsXG4gICAgICB6LFxuICAgICAgdng6IDAsXG4gICAgICB2ejogMCxcbiAgICAgIHN0YWdnZXJUaWx0OiAwLFxuICAgICAgcmFkaXVzOiAwLjQyICogc2NhbGUsXG4gICAgICBocDogbWF4SHAsXG4gICAgICBtYXhIcCxcbiAgICAgIHNwZWVkOiBzcGVlZCArIE1hdGgubWluKDEuMiwgKGxldmVsIC0gMSkgKiAwLjA4KSxcbiAgICAgIGRhbWFnZSxcbiAgICAgIHRhcmdldEdhdGVJZHgsXG4gICAgICBwaGFzZTogTWF0aC5yYW5kb20oKSAqIE1hdGguUEkgKiAyLFxuICAgICAgaGl0Rmxhc2g6IDAsXG4gICAgICBhdHRhY2tDb29sZG93bjogMCxcbiAgICAgIGNvaW5Ecm9wOiBraW5kID09PSAnYnJ1dGUnID8gMjIgOiBsZXZlbCA9PT0gMSA/IDEwIDoga2luZCA9PT0gJ3J1bm5lcicgPyA3IDogNixcbiAgICAgIGdlbUNoYW5jZToga2luZCA9PT0gJ2JydXRlJyA/IDEuMCA6IDAuMTIsXG4gICAgICBpc0NoYXNlcixcbiAgICB9O1xuICAgIHRoaXMuZW5lbWllcy5wdXNoKGUpO1xuICAgIHJldHVybiBlO1xuICB9XG5cbiAgcHVibGljIHJlbW92ZUVuZW15KGluZGV4OiBudW1iZXIpOiB2b2lkIHtcbiAgICBjb25zdCBlID0gdGhpcy5lbmVtaWVzW2luZGV4XTtcbiAgICB0aGlzLmdyb3VwLnJlbW92ZShlLnJvb3QpO1xuICAgIGZvciAoY29uc3QgbSBvZiBlLm1hdGVyaWFscykgbS5kaXNwb3NlKCk7XG4gICAgdGhpcy5lbmVtaWVzLnNwbGljZShpbmRleCwgMSk7XG4gIH1cblxuICBwdWJsaWMgc3Bhd25Qcm9qZWN0aWxlKFxuICAgIHg6IG51bWJlcixcbiAgICB5OiBudW1iZXIsXG4gICAgejogbnVtYmVyLFxuICAgIGFuZ2xlOiBudW1iZXIsXG4gICAgd2VhcG9uOiBXZWFwb25EZWYsXG4gICAgZGFtYWdlOiBudW1iZXJcbiAgKTogdm9pZCB7XG4gICAgY29uc3QgaXNGbGFtZSA9IHdlYXBvbi5pZCA9PT0gJ2ZsYW1ldGhyb3dlcic7XG4gICAgY29uc3QgaXNSb2NrZXQgPSB3ZWFwb24uaWQgPT09ICdyb2NrZXQnO1xuICAgIGNvbnN0IGdlbyA9IGlzRmxhbWUgPyB0aGlzLmZsYW1lR2VvIDogaXNSb2NrZXQgPyB0aGlzLnJvY2tldEdlbyA6IHRoaXMuYnVsbGV0R2VvO1xuICAgIGNvbnN0IG1hdCA9IGlzRmxhbWUgPyB0aGlzLmZsYW1lTWF0IDogaXNSb2NrZXQgPyB0aGlzLnJvY2tldE1hdCA6IHRoaXMuYnVsbGV0TWF0O1xuICAgIGNvbnN0IG1lc2ggPSBuZXcgVEhSRUUuTWVzaChnZW8sIG1hdCk7XG4gICAgbWVzaC5wb3NpdGlvbi5zZXQoeCwgeSwgeik7XG4gICAgbWVzaC5yb3RhdGlvbi55ID0gYW5nbGU7XG4gICAgdGhpcy5ncm91cC5hZGQobWVzaCk7XG5cbiAgICBjb25zdCBkaXJYID0gLU1hdGguc2luKGFuZ2xlKTtcbiAgICBjb25zdCBkaXJaID0gLU1hdGguY29zKGFuZ2xlKTtcbiAgICB0aGlzLnByb2plY3RpbGVzLnB1c2goe1xuICAgICAgbWVzaCxcbiAgICAgIHgsXG4gICAgICB5LFxuICAgICAgeixcbiAgICAgIHZ4OiBkaXJYICogd2VhcG9uLnByb2plY3RpbGVTcGVlZCxcbiAgICAgIHZ5OiAwLFxuICAgICAgdno6IGRpclogKiB3ZWFwb24ucHJvamVjdGlsZVNwZWVkLFxuICAgICAgZGFtYWdlLFxuICAgICAgc3BsYXNoUmFkaXVzOiB3ZWFwb24uc3BsYXNoUmFkaXVzLFxuICAgICAgbGlmZTogd2VhcG9uLnJhbmdlIC8gd2VhcG9uLnByb2plY3RpbGVTcGVlZCArIDAuMDgsXG4gICAgICBpc0ZsYW1lLFxuICAgICAgaXNSb2NrZXQsXG4gICAgfSk7XG4gIH1cblxuICBwdWJsaWMgdHJpZ2dlclBsYXllck11enpsZShhbmdsZTogbnVtYmVyKTogdm9pZCB7XG4gICAgdGhpcy5wbGF5ZXJNdXp6bGVUaW1lciA9IDAuMDY1O1xuICAgIHRoaXMucGxheWVyUmVjb2lsID0gMC4xODtcbiAgICB0aGlzLnBsYXllclNxdWFzaCA9IE1hdGgubWluKDAuMTgsIHRoaXMucGxheWVyU3F1YXNoICsgMC4wOSk7XG4gICAgdGhpcy5wbGF5ZXJNdXp6bGVGbGFzaC52aXNpYmxlID0gdHJ1ZTtcbiAgICB0aGlzLnBsYXllck11enpsZUZsYXNoLnJvdGF0aW9uLnogPSBNYXRoLnJhbmRvbSgpICogTWF0aC5QSSAqIDI7XG4gICAgdGhpcy5wbGF5ZXJNdXp6bGVGbGFzaC5zY2FsZS5zZXRTY2FsYXIoMC45ICsgTWF0aC5yYW5kb20oKSAqIDAuMzUpO1xuXG4gICAgY29uc3QgYnggPSB0aGlzLnBsYXllclggLSBNYXRoLnNpbihhbmdsZSkgKiAwLjk7XG4gICAgY29uc3QgYnogPSB0aGlzLnBsYXllclogLSBNYXRoLmNvcyhhbmdsZSkgKiAwLjk7XG4gICAgdGhpcy5tdXp6bGVMaWdodC5wb3NpdGlvbi5zZXQoYngsIDEuMTUsIGJ6KTtcbiAgICB0aGlzLm11enpsZUxpZ2h0LmNvbG9yLnNldEhleCgweGZmZDI1YSk7XG4gICAgdGhpcy5tdXp6bGVMaWdodC5pbnRlbnNpdHkgPSA5LjA7XG5cbiAgICB0aGlzLnNwYXduU2hlbGxDYXNpbmcodGhpcy5wbGF5ZXJYLCAwLjk2LCB0aGlzLnBsYXllclosIGFuZ2xlKTtcbiAgICB0aGlzLnNwYXduU21va2VQdWZmKGJ4LCAwLjk2LCBieik7XG4gIH1cblxuICBwdWJsaWMgdHJpZ2dlckh1cnRTcXVhc2goKTogdm9pZCB7XG4gICAgdGhpcy5wbGF5ZXJIdXJ0Rmxhc2ggPSAxLjA7XG4gICAgdGhpcy5wbGF5ZXJTcXVhc2ggPSAwLjI4O1xuICB9XG5cbiAgcHVibGljIHNwYXduU21va2VQdWZmKHg6IG51bWJlciwgeTogbnVtYmVyLCB6OiBudW1iZXIpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5wYXJ0aWNsZXMubGVuZ3RoID4gOTUpIHJldHVybjtcbiAgICBjb25zdCBtZXNoID0gbmV3IFRIUkVFLk1lc2godGhpcy5zcGFya0dlbywgdGhpcy5zcGFya1Ntb2tlTWF0KTtcbiAgICBtZXNoLnBvc2l0aW9uLnNldCh4LCB5LCB6KTtcbiAgICBtZXNoLnNjYWxlLnNldFNjYWxhcigwLjkpO1xuICAgIHRoaXMuZ3JvdXAuYWRkKG1lc2gpO1xuICAgIHRoaXMucGFydGljbGVzLnB1c2goe1xuICAgICAgbWVzaCxcbiAgICAgIHgsXG4gICAgICB5LFxuICAgICAgeixcbiAgICAgIHZ4OiAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAxLjEsXG4gICAgICB2eTogMS40ICsgTWF0aC5yYW5kb20oKSAqIDAuOCxcbiAgICAgIHZ6OiAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAxLjEsXG4gICAgICByeDogMixcbiAgICAgIHJ5OiAyLFxuICAgICAgcno6IDIsXG4gICAgICBncmF2aXR5OiAtMC41LFxuICAgICAgYWdlOiAwLFxuICAgICAgbWF4QWdlOiAwLjI4LFxuICAgICAgYm91bmNlczogZmFsc2UsXG4gICAgICBzaHJpbms6IHRydWUsXG4gICAgfSk7XG4gIH1cblxuICBwdWJsaWMgc3Bhd25TaGVsbENhc2luZyh4OiBudW1iZXIsIHk6IG51bWJlciwgejogbnVtYmVyLCBhbmdsZTogbnVtYmVyKTogdm9pZCB7XG4gICAgaWYgKHRoaXMucGFydGljbGVzLmxlbmd0aCA+IDk1KSByZXR1cm47XG4gICAgY29uc3QgbWVzaCA9IG5ldyBUSFJFRS5NZXNoKHRoaXMuY2FzaW5nR2VvLCB0aGlzLmNhc2luZ01hdCk7XG4gICAgbWVzaC5wb3NpdGlvbi5zZXQoeCwgeSwgeik7XG4gICAgdGhpcy5ncm91cC5hZGQobWVzaCk7XG5cbiAgICBjb25zdCByaWdodFggPSBNYXRoLmNvcyhhbmdsZSk7XG4gICAgY29uc3QgcmlnaHRaID0gLU1hdGguc2luKGFuZ2xlKTtcbiAgICBjb25zdCBzcGQgPSAyLjYgKyBNYXRoLnJhbmRvbSgpICogMS44O1xuICAgIHRoaXMucGFydGljbGVzLnB1c2goe1xuICAgICAgbWVzaCxcbiAgICAgIHgsXG4gICAgICB5LFxuICAgICAgeixcbiAgICAgIHZ4OiByaWdodFggKiBzcGQgKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAxLjIsXG4gICAgICB2eTogMy4wICsgTWF0aC5yYW5kb20oKSAqIDEuNixcbiAgICAgIHZ6OiByaWdodFogKiBzcGQgKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAxLjIsXG4gICAgICByeDogMTIsXG4gICAgICByeTogMTUsXG4gICAgICByejogOCxcbiAgICAgIGdyYXZpdHk6IDE2LFxuICAgICAgYWdlOiAwLFxuICAgICAgbWF4QWdlOiAxLjQsXG4gICAgICBib3VuY2VzOiB0cnVlLFxuICAgICAgc2hyaW5rOiBmYWxzZSxcbiAgICB9KTtcbiAgfVxuXG4gIHB1YmxpYyBzcGF3bkhpdFNwYXJrcyh4OiBudW1iZXIsIHk6IG51bWJlciwgejogbnVtYmVyLCBjb3VudDogbnVtYmVyLCBncmVlbiA9IHRydWUpOiB2b2lkIHtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IGNvdW50OyBpKyspIHtcbiAgICAgIGlmICh0aGlzLnBhcnRpY2xlcy5sZW5ndGggPiAxMjApIGJyZWFrO1xuICAgICAgY29uc3QgbWVzaCA9IG5ldyBUSFJFRS5NZXNoKHRoaXMuc3BhcmtHZW8sIGdyZWVuID8gdGhpcy5zcGFya0dyZWVuTWF0IDogdGhpcy5zcGFya09yYW5nZU1hdCk7XG4gICAgICBtZXNoLnBvc2l0aW9uLnNldCh4LCB5LCB6KTtcbiAgICAgIHRoaXMuZ3JvdXAuYWRkKG1lc2gpO1xuICAgICAgY29uc3QgYSA9IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMjtcbiAgICAgIGNvbnN0IHNwZCA9IDIuNiArIE1hdGgucmFuZG9tKCkgKiA0LjY7XG4gICAgICB0aGlzLnBhcnRpY2xlcy5wdXNoKHtcbiAgICAgICAgbWVzaCxcbiAgICAgICAgeCxcbiAgICAgICAgeSxcbiAgICAgICAgeixcbiAgICAgICAgdng6IE1hdGguY29zKGEpICogc3BkLFxuICAgICAgICB2eTogMi41ICsgTWF0aC5yYW5kb20oKSAqIDMuNSxcbiAgICAgICAgdno6IE1hdGguc2luKGEpICogc3BkLFxuICAgICAgICByeDogMTAsXG4gICAgICAgIHJ5OiAxMCxcbiAgICAgICAgcno6IDEwLFxuICAgICAgICBncmF2aXR5OiAxNSxcbiAgICAgICAgYWdlOiAwLFxuICAgICAgICBtYXhBZ2U6IDAuMzYgKyBNYXRoLnJhbmRvbSgpICogMC4yNCxcbiAgICAgICAgYm91bmNlczogdHJ1ZSxcbiAgICAgICAgc2hyaW5rOiB0cnVlLFxuICAgICAgfSk7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHNwYXduV29vZFNwbGludGVycyh4OiBudW1iZXIsIHo6IG51bWJlciwgZGlyWDogbnVtYmVyLCBkaXJaOiBudW1iZXIsIGNvdW50OiBudW1iZXIpOiB2b2lkIHtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IGNvdW50OyBpKyspIHtcbiAgICAgIGNvbnN0IG1lc2ggPSBuZXcgVEhSRUUuTWVzaCh0aGlzLnBsYW5rR2VvLCB0aGlzLnBsYW5rTWF0KTtcbiAgICAgIG1lc2gucG9zaXRpb24uc2V0KHggKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAxLjYsIDAuOCArIE1hdGgucmFuZG9tKCkgKiAwLjgsIHogKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAxLjYpO1xuICAgICAgbWVzaC5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgIHRoaXMuZ3JvdXAuYWRkKG1lc2gpO1xuICAgICAgdGhpcy5wYXJ0aWNsZXMucHVzaCh7XG4gICAgICAgIG1lc2gsXG4gICAgICAgIHg6IG1lc2gucG9zaXRpb24ueCxcbiAgICAgICAgeTogbWVzaC5wb3NpdGlvbi55LFxuICAgICAgICB6OiBtZXNoLnBvc2l0aW9uLnosXG4gICAgICAgIHZ4OiAtZGlyWCAqICgzLjUgKyBNYXRoLnJhbmRvbSgpICogMy41KSArIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDMuNSxcbiAgICAgICAgdnk6IDMuNSArIE1hdGgucmFuZG9tKCkgKiAzLjAsXG4gICAgICAgIHZ6OiAtZGlyWiAqICgzLjUgKyBNYXRoLnJhbmRvbSgpICogMy41KSArIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDMuNSxcbiAgICAgICAgcng6IChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDEyLFxuICAgICAgICByeTogKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMTIsXG4gICAgICAgIHJ6OiAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAxMixcbiAgICAgICAgZ3Jhdml0eTogMTYsXG4gICAgICAgIGFnZTogMCxcbiAgICAgICAgbWF4QWdlOiAyLjAsXG4gICAgICAgIGJvdW5jZXM6IHRydWUsXG4gICAgICAgIHNocmluazogZmFsc2UsXG4gICAgICB9KTtcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgc3Bhd25FeHBsb3Npb24oeDogbnVtYmVyLCB6OiBudW1iZXIsIHJhZGl1czogbnVtYmVyKTogdm9pZCB7XG4gICAgY29uc3QgbWVzaCA9IG5ldyBUSFJFRS5NZXNoKHRoaXMuZXhwbG9zaW9uR2VvLCB0aGlzLmV4cGxvc2lvbk1hdCk7XG4gICAgbWVzaC5wb3NpdGlvbi5zZXQoeCwgMC43Miwgeik7XG4gICAgbWVzaC5zY2FsZS5zZXRTY2FsYXIoTWF0aC5tYXgoMS4yLCByYWRpdXMgKiAwLjYpKTtcbiAgICB0aGlzLmdyb3VwLmFkZChtZXNoKTtcbiAgICB0aGlzLnBhcnRpY2xlcy5wdXNoKHtcbiAgICAgIG1lc2gsXG4gICAgICB4LFxuICAgICAgeTogMC43MixcbiAgICAgIHosXG4gICAgICB2eDogMCxcbiAgICAgIHZ5OiAxLjQsXG4gICAgICB2ejogMCxcbiAgICAgIHJ4OiAwLFxuICAgICAgcnk6IDUsXG4gICAgICByejogMCxcbiAgICAgIGdyYXZpdHk6IDAsXG4gICAgICBhZ2U6IDAsXG4gICAgICBtYXhBZ2U6IDAuMzYsXG4gICAgICBib3VuY2VzOiBmYWxzZSxcbiAgICAgIHNocmluazogdHJ1ZSxcbiAgICB9KTtcbiAgICB0aGlzLm11enpsZUxpZ2h0LnBvc2l0aW9uLnNldCh4LCAxLjgsIHopO1xuICAgIHRoaXMubXV6emxlTGlnaHQuY29sb3Iuc2V0SGV4KDB4ZmY3NzIyKTtcbiAgICB0aGlzLm11enpsZUxpZ2h0LmludGVuc2l0eSA9IDE4LjA7XG4gICAgdGhpcy5zcGF3bkhpdFNwYXJrcyh4LCAwLjg1LCB6LCAxMiwgZmFsc2UpO1xuICB9XG5cbiAgcHVibGljIHNwYXduUGlja3VwKFxuICAgIGtpbmQ6ICdjb2luJyB8ICdnZW0nLFxuICAgIHg6IG51bWJlcixcbiAgICB6OiBudW1iZXIsXG4gICAgdmFsdWU6IG51bWJlcixcbiAgICBiaWFzVG93YXJkWD86IG51bWJlcixcbiAgICBiaWFzVG93YXJkWj86IG51bWJlclxuICApOiB2b2lkIHtcbiAgICBjb25zdCB0cGwgPSBraW5kID09PSAnZ2VtJyA/IHRoaXMudGVtcGxhdGVzLmdlbSA6IHRoaXMudGVtcGxhdGVzLmNvaW47XG4gICAgY29uc3QgaG9sZGVyID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gICAgY29uc3QgbW9kZWwgPSB0cGwuY2xvbmUodHJ1ZSk7XG4gICAgaG9sZGVyLmFkZChtb2RlbCk7XG5cbiAgICBpZiAoa2luZCA9PT0gJ2NvaW4nKSB7XG4gICAgICBjb25zdCByaW5nID0gbmV3IFRIUkVFLk1lc2godGhpcy5jb2luUmluZ0dlbywgdGhpcy5jb2luUmluZ01hdCk7XG4gICAgICByaW5nLnBvc2l0aW9uLnkgPSAtMC4yODtcbiAgICAgIGhvbGRlci5hZGQocmluZyk7XG4gICAgfVxuXG4gICAgaG9sZGVyLnBvc2l0aW9uLnNldCh4LCAwLjU1LCB6KTtcbiAgICB0aGlzLmdyb3VwLmFkZChob2xkZXIpO1xuXG4gICAgY29uc3QgYSA9IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMjtcbiAgICBjb25zdCBzcGQgPSAyLjIgKyBNYXRoLnJhbmRvbSgpICogMi4yO1xuICAgIGxldCB2eCA9IE1hdGguY29zKGEpICogc3BkO1xuICAgIGxldCB2eiA9IE1hdGguc2luKGEpICogc3BkO1xuXG4gICAgLy8gU2xpZ2h0IHRvc3MgYmlhcyB0b3dhcmQgdGhlIHBsYXllciB3aGVuIGVuZW15IGRpZXMgb3V0c2lkZSBhIHdhbGwvZ2F0ZVxuICAgIGlmIChiaWFzVG93YXJkWCAhPT0gdW5kZWZpbmVkICYmIGJpYXNUb3dhcmRaICE9PSB1bmRlZmluZWQpIHtcbiAgICAgIGNvbnN0IGR4ID0gYmlhc1Rvd2FyZFggLSB4O1xuICAgICAgY29uc3QgZHogPSBiaWFzVG93YXJkWiAtIHo7XG4gICAgICBjb25zdCBkID0gTWF0aC5oeXBvdChkeCwgZHopIHx8IDE7XG4gICAgICB2eCArPSAoZHggLyBkKSAqIDIuMjtcbiAgICAgIHZ6ICs9IChkeiAvIGQpICogMi4yO1xuICAgIH1cblxuICAgIHRoaXMucGlja3Vwcy5wdXNoKHtcbiAgICAgIGtpbmQsXG4gICAgICBtZXNoOiBob2xkZXIsXG4gICAgICB4LFxuICAgICAgeTogMC41NSxcbiAgICAgIHosXG4gICAgICB2eCxcbiAgICAgIHZ5OiA1LjQgKyBNYXRoLnJhbmRvbSgpICogMi4yLFxuICAgICAgdnosXG4gICAgICByb3RTcGVlZDogNC41ICsgTWF0aC5yYW5kb20oKSAqIDMuNSxcbiAgICAgIHZhbHVlLFxuICAgICAgYWdlOiAwLFxuICAgICAgZm9yY2VNYWduZXQ6IGZhbHNlLFxuICAgIH0pO1xuICB9XG5cbiAgcHVibGljIG1hZ25ldGl6ZUFsbFBpY2t1cHMoKTogdm9pZCB7XG4gICAgZm9yIChjb25zdCBwayBvZiB0aGlzLnBpY2t1cHMpIHtcbiAgICAgIHBrLmZvcmNlTWFnbmV0ID0gdHJ1ZTtcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgdXBkYXRlUGxheWVyQW5pbWF0aW9uKGR0OiBudW1iZXIsIG1vdmVTcGVlZDogbnVtYmVyLCBtb3ZlRGlyWCA9IDAsIG1vdmVEaXJaID0gMCk6IHZvaWQge1xuICAgIHRoaXMucGxheWVyR3JvdXAucG9zaXRpb24uc2V0KHRoaXMucGxheWVyWCwgMCwgdGhpcy5wbGF5ZXJaKTtcbiAgICB0aGlzLnBsYXllckdyb3VwLnJvdGF0aW9uLnkgPSB0aGlzLnBsYXllckFuZ2xlO1xuXG4gICAgLy8gU21vb3RoIHBoeXNpY2FsIGxlYW4gaW50byBtb3ZlbWVudCBkaXJlY3Rpb25cbiAgICBjb25zdCB0YXJnZXRMZWFuWCA9IG1vdmVEaXJaICogMC4xNDtcbiAgICBjb25zdCB0YXJnZXRMZWFuWiA9IC1tb3ZlRGlyWCAqIDAuMTQ7XG4gICAgdGhpcy5wbGF5ZXJMZWFuWCArPSAodGFyZ2V0TGVhblggLSB0aGlzLnBsYXllckxlYW5YKSAqIE1hdGgubWluKDEsIGR0ICogMTApO1xuICAgIHRoaXMucGxheWVyTGVhblogKz0gKHRhcmdldExlYW5aIC0gdGhpcy5wbGF5ZXJMZWFuWikgKiBNYXRoLm1pbigxLCBkdCAqIDEwKTtcblxuICAgIC8vIFNxdWFzaCAmIHN0cmV0Y2ggZGVjYXlcbiAgICB0aGlzLnBsYXllclNxdWFzaCA9IE1hdGgubWF4KDAsIHRoaXMucGxheWVyU3F1YXNoIC0gZHQgKiAxLjgpO1xuICAgIGNvbnN0IHN4ID0gMSArIHRoaXMucGxheWVyU3F1YXNoICogMC4zNTtcbiAgICBjb25zdCBzeSA9IDEgLSB0aGlzLnBsYXllclNxdWFzaCAqIDAuMjg7XG4gICAgY29uc3Qgc3ogPSAxICsgdGhpcy5wbGF5ZXJTcXVhc2ggKiAwLjM1O1xuICAgIHRoaXMucGxheWVyTW9kZWwuc2NhbGUuc2V0KHN4LCBzeSwgc3opO1xuXG4gICAgLy8gQ29udmVydCB3b3JsZCBsZWFuIHRvIGxvY2FsIHRpbHRcbiAgICBjb25zdCBjb3NBID0gTWF0aC5jb3ModGhpcy5wbGF5ZXJBbmdsZSk7XG4gICAgY29uc3Qgc2luQSA9IE1hdGguc2luKHRoaXMucGxheWVyQW5nbGUpO1xuICAgIHRoaXMucGxheWVyTW9kZWwucm90YXRpb24ueCA9IHRoaXMucGxheWVyTGVhblggKiBjb3NBICsgdGhpcy5wbGF5ZXJMZWFuWiAqIHNpbkE7XG4gICAgdGhpcy5wbGF5ZXJNb2RlbC5yb3RhdGlvbi56ID0gLXRoaXMucGxheWVyTGVhblggKiBzaW5BICsgdGhpcy5wbGF5ZXJMZWFuWiAqIGNvc0E7XG5cbiAgICBpZiAobW92ZVNwZWVkID4gMC4xNSkge1xuICAgICAgdGhpcy5wbGF5ZXJXYWxrUGhhc2UgKz0gZHQgKiAxNC4wO1xuICAgICAgY29uc3Qgc3dpbmcgPSBNYXRoLnNpbih0aGlzLnBsYXllcldhbGtQaGFzZSkgKiAwLjc0O1xuICAgICAgaWYgKHRoaXMucGxheWVyTGVnTCkgdGhpcy5wbGF5ZXJMZWdMLnJvdGF0aW9uLnggPSBzd2luZztcbiAgICAgIGlmICh0aGlzLnBsYXllckxlZ1IpIHRoaXMucGxheWVyTGVnUi5yb3RhdGlvbi54ID0gLXN3aW5nO1xuICAgICAgaWYgKHRoaXMucGxheWVyVG9yc28pIHRoaXMucGxheWVyVG9yc28ucG9zaXRpb24ueSA9IDAuODggKyBNYXRoLmFicyhNYXRoLnNpbih0aGlzLnBsYXllcldhbGtQaGFzZSkpICogMC4wNjtcbiAgICB9IGVsc2Uge1xuICAgICAgaWYgKHRoaXMucGxheWVyTGVnTCkgdGhpcy5wbGF5ZXJMZWdMLnJvdGF0aW9uLnggKj0gMC44MjtcbiAgICAgIGlmICh0aGlzLnBsYXllckxlZ1IpIHRoaXMucGxheWVyTGVnUi5yb3RhdGlvbi54ICo9IDAuODI7XG4gICAgICBpZiAodGhpcy5wbGF5ZXJUb3JzbykgdGhpcy5wbGF5ZXJUb3Jzby5wb3NpdGlvbi55ID0gMC44ODtcbiAgICB9XG5cbiAgICBpZiAodGhpcy5wbGF5ZXJNdXp6bGVUaW1lciA+IDApIHtcbiAgICAgIHRoaXMucGxheWVyTXV6emxlVGltZXIgLT0gZHQ7XG4gICAgICBpZiAodGhpcy5wbGF5ZXJNdXp6bGVUaW1lciA8PSAwKSB0aGlzLnBsYXllck11enpsZUZsYXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICB9XG4gICAgaWYgKHRoaXMubXV6emxlTGlnaHQuaW50ZW5zaXR5ID4gMC4wNSkge1xuICAgICAgdGhpcy5tdXp6bGVMaWdodC5pbnRlbnNpdHkgKj0gTWF0aC5wb3coMC4wMDA1LCBkdCk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMubXV6emxlTGlnaHQuaW50ZW5zaXR5ID0gMDtcbiAgICB9XG4gICAgaWYgKHRoaXMucGxheWVyUmVjb2lsID4gMCAmJiB0aGlzLnBsYXllckFjdGl2ZVdlYXBvbk9iaikge1xuICAgICAgdGhpcy5wbGF5ZXJSZWNvaWwgPSBNYXRoLm1heCgwLCB0aGlzLnBsYXllclJlY29pbCAtIGR0ICogMS41KTtcbiAgICAgIHRoaXMucGxheWVyQWN0aXZlV2VhcG9uT2JqLnBvc2l0aW9uLnogPSB0aGlzLnBsYXllclJlY29pbDtcbiAgICB9XG4gICAgaWYgKHRoaXMucGxheWVySHVydEZsYXNoID4gMCkge1xuICAgICAgdGhpcy5wbGF5ZXJIdXJ0Rmxhc2ggPSBNYXRoLm1heCgwLCB0aGlzLnBsYXllckh1cnRGbGFzaCAtIGR0ICogNC41KTtcbiAgICAgIGZvciAoY29uc3QgbSBvZiB0aGlzLnBsYXllck1hdHMpIHtcbiAgICAgICAgbS5lbWlzc2l2ZS5zZXRIZXgoMHhmZjJiM2EpO1xuICAgICAgICBtLmVtaXNzaXZlSW50ZW5zaXR5ID0gdGhpcy5wbGF5ZXJIdXJ0Rmxhc2ggKiAwLjg1O1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyB1cGRhdGVQYXJ0aWNsZXMoZHQ6IG51bWJlcik6IHZvaWQge1xuICAgIGZvciAobGV0IGkgPSB0aGlzLnBhcnRpY2xlcy5sZW5ndGggLSAxOyBpID49IDA7IGktLSkge1xuICAgICAgY29uc3QgcCA9IHRoaXMucGFydGljbGVzW2ldO1xuICAgICAgcC5hZ2UgKz0gZHQ7XG4gICAgICBpZiAocC5hZ2UgPj0gcC5tYXhBZ2UpIHtcbiAgICAgICAgdGhpcy5ncm91cC5yZW1vdmUocC5tZXNoKTtcbiAgICAgICAgdGhpcy5wYXJ0aWNsZXMuc3BsaWNlKGksIDEpO1xuICAgICAgICBjb250aW51ZTtcbiAgICAgIH1cbiAgICAgIHAudnkgLT0gcC5ncmF2aXR5ICogZHQ7XG4gICAgICBwLnggKz0gcC52eCAqIGR0O1xuICAgICAgcC55ICs9IHAudnkgKiBkdDtcbiAgICAgIHAueiArPSBwLnZ6ICogZHQ7XG4gICAgICBpZiAocC55IDwgMC4wNikge1xuICAgICAgICBwLnkgPSAwLjA2O1xuICAgICAgICBpZiAocC5ib3VuY2VzKSB7XG4gICAgICAgICAgcC52eSA9IC1wLnZ5ICogMC4zODtcbiAgICAgICAgICBwLnZ4ICo9IDAuNjg7XG4gICAgICAgICAgcC52eiAqPSAwLjY4O1xuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgIHAudnggKj0gMC41O1xuICAgICAgICAgIHAudnogKj0gMC41O1xuICAgICAgICB9XG4gICAgICB9XG4gICAgICBwLm1lc2gucG9zaXRpb24uc2V0KHAueCwgcC55LCBwLnopO1xuICAgICAgcC5tZXNoLnJvdGF0aW9uLnggKz0gcC5yeCAqIGR0O1xuICAgICAgcC5tZXNoLnJvdGF0aW9uLnkgKz0gcC5yeSAqIGR0O1xuICAgICAgcC5tZXNoLnJvdGF0aW9uLnogKz0gcC5yeiAqIGR0O1xuICAgICAgaWYgKHAuc2hyaW5rKSB7XG4gICAgICAgIGNvbnN0IHMgPSBNYXRoLm1heCgwLjA1LCAxIC0gcC5hZ2UgLyBwLm1heEFnZSk7XG4gICAgICAgIHAubWVzaC5zY2FsZS5zZXRTY2FsYXIocyk7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHJlc2V0QWxsKCk6IHZvaWQge1xuICAgIGZvciAobGV0IGkgPSB0aGlzLmVuZW1pZXMubGVuZ3RoIC0gMTsgaSA+PSAwOyBpLS0pIHRoaXMucmVtb3ZlRW5lbXkoaSk7XG4gICAgZm9yIChjb25zdCBwIG9mIHRoaXMucHJvamVjdGlsZXMpIHRoaXMuZ3JvdXAucmVtb3ZlKHAubWVzaCk7XG4gICAgdGhpcy5wcm9qZWN0aWxlcy5sZW5ndGggPSAwO1xuICAgIGZvciAoY29uc3QgcGsgb2YgdGhpcy5waWNrdXBzKSB0aGlzLmdyb3VwLnJlbW92ZShway5tZXNoKTtcbiAgICB0aGlzLnBpY2t1cHMubGVuZ3RoID0gMDtcbiAgICBmb3IgKGNvbnN0IHB0IG9mIHRoaXMucGFydGljbGVzKSB0aGlzLmdyb3VwLnJlbW92ZShwdC5tZXNoKTtcbiAgICB0aGlzLnBhcnRpY2xlcy5sZW5ndGggPSAwO1xuXG4gICAgZm9yIChjb25zdCB0IG9mIHRoaXMudG93ZXJzKSB7XG4gICAgICBpZiAodC5yb290KSB0aGlzLmdyb3VwLnJlbW92ZSh0LnJvb3QpO1xuICAgICAgdC5yb290ID0gbnVsbDtcbiAgICAgIHQuZ3VubmVyUGl2b3QgPSBudWxsO1xuICAgICAgdC5tdXp6bGVGbGFzaCA9IG51bGw7XG4gICAgICB0LmJ1aWx0ID0gZmFsc2U7XG4gICAgICB0LmxldmVsID0gMDtcbiAgICAgIHQuZmlyZUNvb2xkb3duID0gMDtcbiAgICB9XG5cbiAgICB0aGlzLnBsYXllclggPSAwO1xuICAgIHRoaXMucGxheWVyWiA9IDE2LjA7XG4gICAgdGhpcy5wbGF5ZXJBbmdsZSA9IDA7XG4gICAgdGhpcy5wbGF5ZXJIcCA9IHRoaXMucGxheWVyTWF4SHA7XG4gICAgdGhpcy5wbGF5ZXJGaXJlQ29vbGRvd24gPSAwO1xuICAgIHRoaXMucGxheWVySHVydEZsYXNoID0gMDtcbiAgICB0aGlzLnBsYXllclNxdWFzaCA9IDA7XG4gICAgdGhpcy5wbGF5ZXJMZWFuWCA9IDA7XG4gICAgdGhpcy5wbGF5ZXJMZWFuWiA9IDA7XG4gICAgdGhpcy5tdXp6bGVMaWdodC5pbnRlbnNpdHkgPSAwO1xuICAgIHRoaXMucGxheWVyR3JvdXAucG9zaXRpb24uc2V0KHRoaXMucGxheWVyWCwgMCwgdGhpcy5wbGF5ZXJaKTtcbiAgICB0aGlzLnBsYXllckdyb3VwLnJvdGF0aW9uLnkgPSAwO1xuICB9XG59XG4iLCAiZXhwb3J0IHR5cGUgU2NyZWVuTW9kZSA9ICd0aXRsZScgfCAncGxheWluZycgfCAnZ2FtZW92ZXInO1xuZXhwb3J0IHR5cGUgQmlvbWVUeXBlID0gJ2dyYXNzJyB8ICdkZXNlcnQnO1xuZXhwb3J0IHR5cGUgV2VhcG9uSWQgPSAncmlmbGUnIHwgJ3Nob3RndW4nIHwgJ3NtZycgfCAnZmxhbWV0aHJvd2VyJyB8ICdyb2NrZXQnO1xuZXhwb3J0IHR5cGUgTWlzc2lvblBoYXNlID0gJ2VzY2FwZScgfCAnZGVmZW5kX3Jvb20nIHwgJ2Fyc2VuYWxfdW5sb2NrZWQnO1xuXG5leHBvcnQgaW50ZXJmYWNlIFdlYXBvbkRlZiB7XG4gIGlkOiBXZWFwb25JZDtcbiAgbmFtZTogc3RyaW5nO1xuICBkZXNjOiBzdHJpbmc7XG4gIGRhbWFnZTogbnVtYmVyO1xuICBmaXJlUmF0ZTogbnVtYmVyOyAvLyBzaG90cyBwZXIgc2Vjb25kXG4gIHJhbmdlOiBudW1iZXI7XG4gIHBlbGxldHM6IG51bWJlcjtcbiAgc3ByZWFkOiBudW1iZXI7XG4gIHByb2plY3RpbGVTcGVlZDogbnVtYmVyO1xuICBzcGxhc2hSYWRpdXM6IG51bWJlcjtcbiAgY3VycmVuY3k6ICdjb2lucycgfCAnZ2Vtcyc7XG4gIGNvc3Q6IG51bWJlcjtcbiAgbW9kZWxOYW1lOiBzdHJpbmc7XG4gIHNmeDogc3RyaW5nO1xuICBjb2xvcjogc3RyaW5nO1xufVxuXG5leHBvcnQgY29uc3QgV0VBUE9OUzogV2VhcG9uRGVmW10gPSBbXG4gIHtcbiAgICBpZDogJ3JpZmxlJyxcbiAgICBuYW1lOiAnUmlmbGUgVFx1MDBFMXRpY28nLFxuICAgIGRlc2M6ICdFcXVpbGlicmFkbywgcHJlY2lzbyBlIGNvbmZpXHUwMEUxdmVsIGNvbnRyYSBvbmRhcyBpbmljaWFpcy4nLFxuICAgIGRhbWFnZTogMTYsXG4gICAgZmlyZVJhdGU6IDUuNCxcbiAgICByYW5nZTogMTQuMCxcbiAgICBwZWxsZXRzOiAxLFxuICAgIHNwcmVhZDogMC4wNCxcbiAgICBwcm9qZWN0aWxlU3BlZWQ6IDM4LFxuICAgIHNwbGFzaFJhZGl1czogMCxcbiAgICBjdXJyZW5jeTogJ2NvaW5zJyxcbiAgICBjb3N0OiAwLFxuICAgIG1vZGVsTmFtZTogJ3dlYXBvbl9yaWZsZScsXG4gICAgc2Z4OiAnc2hvb3RfcmlmbGUnLFxuICAgIGNvbG9yOiAnIzhlNmJjNycsXG4gIH0sXG4gIHtcbiAgICBpZDogJ3Nob3RndW4nLFxuICAgIG5hbWU6ICdFc2NvcGV0YScsXG4gICAgZGVzYzogJ0Rpc3BhcmEgNSBwcm9qXHUwMEU5dGVpcyBlbSBsZXF1ZSBjb20gYWx0byBpbXBhY3RvIGUgZW1wdXJyXHUwMEUzby4nLFxuICAgIGRhbWFnZTogMTMsXG4gICAgZmlyZVJhdGU6IDEuOSxcbiAgICByYW5nZTogMTEuMCxcbiAgICBwZWxsZXRzOiA1LFxuICAgIHNwcmVhZDogMC4yOCxcbiAgICBwcm9qZWN0aWxlU3BlZWQ6IDMyLFxuICAgIHNwbGFzaFJhZGl1czogMCxcbiAgICBjdXJyZW5jeTogJ2NvaW5zJyxcbiAgICBjb3N0OiA2NSxcbiAgICBtb2RlbE5hbWU6ICd3ZWFwb25fc2hvdGd1bicsXG4gICAgc2Z4OiAnc2hvb3Rfc2hvdGd1bicsXG4gICAgY29sb3I6ICcjYWQ1YzI5JyxcbiAgfSxcbiAge1xuICAgIGlkOiAnc21nJyxcbiAgICBuYW1lOiAnTWV0cmFsaGFkb3JhJyxcbiAgICBkZXNjOiAnQ2FkXHUwMEVBbmNpYSBleHRyZW1hIHBhcmEgdmFycmVyIGdyYW5kZXMgZ3J1cG9zIHJhcGlkYW1lbnRlLicsXG4gICAgZGFtYWdlOiAxMSxcbiAgICBmaXJlUmF0ZTogMTAuOCxcbiAgICByYW5nZTogMTMuNSxcbiAgICBwZWxsZXRzOiAxLFxuICAgIHNwcmVhZDogMC4xMSxcbiAgICBwcm9qZWN0aWxlU3BlZWQ6IDQwLFxuICAgIHNwbGFzaFJhZGl1czogMCxcbiAgICBjdXJyZW5jeTogJ2NvaW5zJyxcbiAgICBjb3N0OiAxNjAsXG4gICAgbW9kZWxOYW1lOiAnd2VhcG9uX3NtZycsXG4gICAgc2Z4OiAnc2hvb3RfcmlmbGUnLFxuICAgIGNvbG9yOiAnI2Y1NzAxZicsXG4gIH0sXG4gIHtcbiAgICBpZDogJ2ZsYW1ldGhyb3dlcicsXG4gICAgbmFtZTogJ0xhblx1MDBFN2EtQ2hhbWFzJyxcbiAgICBkZXNjOiAnSmF0byBjb250XHUwMEVEbnVvIGRlIGZvZ28gcXVlIHF1ZWltYSB2XHUwMEUxcmlvcyBpbmltaWdvcyBcdTAwRTAgZnJlbnRlLicsXG4gICAgZGFtYWdlOiAxMCxcbiAgICBmaXJlUmF0ZTogMTIuMCxcbiAgICByYW5nZTogOS4yLFxuICAgIHBlbGxldHM6IDIsXG4gICAgc3ByZWFkOiAwLjIyLFxuICAgIHByb2plY3RpbGVTcGVlZDogMTYsXG4gICAgc3BsYXNoUmFkaXVzOiAxLjUsXG4gICAgY3VycmVuY3k6ICdnZW1zJyxcbiAgICBjb3N0OiAxMixcbiAgICBtb2RlbE5hbWU6ICd3ZWFwb25fZmxhbWV0aHJvd2VyJyxcbiAgICBzZng6ICdzaG9vdF9mbGFtZScsXG4gICAgY29sb3I6ICcjZmY2NjE5JyxcbiAgfSxcbiAge1xuICAgIGlkOiAncm9ja2V0JyxcbiAgICBuYW1lOiAnTGFuXHUwMEU3YS1Gb2d1ZXRlcycsXG4gICAgZGVzYzogJ0V4cGxvc1x1MDBGNWVzIHBvZGVyb3NhcyBxdWUgZGl6aW1hbSBob3JkYXMgaW50ZWlyYXMgbm8gcG9ydFx1MDBFM28uJyxcbiAgICBkYW1hZ2U6IDY0LFxuICAgIGZpcmVSYXRlOiAxLjMsXG4gICAgcmFuZ2U6IDE2LjAsXG4gICAgcGVsbGV0czogMSxcbiAgICBzcHJlYWQ6IDAuMDIsXG4gICAgcHJvamVjdGlsZVNwZWVkOiAyNCxcbiAgICBzcGxhc2hSYWRpdXM6IDMuNixcbiAgICBjdXJyZW5jeTogJ2dlbXMnLFxuICAgIGNvc3Q6IDI0LFxuICAgIG1vZGVsTmFtZTogJ3dlYXBvbl9yb2NrZXQnLFxuICAgIHNmeDogJ3Nob290X3JvY2tldCcsXG4gICAgY29sb3I6ICcjZjJjODI5JyxcbiAgfSxcbl07XG5cbmV4cG9ydCBpbnRlcmZhY2UgU2F2ZWRQcm9ncmVzcyB7XG4gIGJlc3RMZXZlbDogbnVtYmVyO1xuICB1bmxvY2tlZFdlYXBvbnM6IFdlYXBvbklkW107XG4gIGVxdWlwcGVkV2VhcG9uOiBXZWFwb25JZDtcbiAgZ2VtczogbnVtYmVyO1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIEdhbWVTdGF0ZVNuYXBzaG90IHtcbiAgc2NyZWVuOiBTY3JlZW5Nb2RlO1xuICBtaXNzaW9uUGhhc2U6IE1pc3Npb25QaGFzZTtcbiAgZW50cmFuY2VHYXRlQ2xvc2VkOiBib29sZWFuO1xuICBhcnNlbmFsVW5sb2NrZWQ6IGJvb2xlYW47XG4gIHNjb3JlOiBudW1iZXI7XG4gIGxpdmVzOiBudW1iZXI7XG4gIGxldmVsOiBudW1iZXI7XG4gIGJpb21lOiBCaW9tZVR5cGU7XG4gIGNvaW5zOiBudW1iZXI7XG4gIGdlbXM6IG51bWJlcjtcbiAga2lsbHM6IG51bWJlcjtcbiAgd2F2ZUtpbGxlZDogbnVtYmVyO1xuICB3YXZlVG90YWw6IG51bWJlcjtcbiAgZGFtYWdlTGV2ZWw6IG51bWJlcjtcbiAgZmlyZVJhdGVMZXZlbDogbnVtYmVyO1xuICB0b3dlcnNCdWlsdDogbnVtYmVyO1xuICBlcXVpcHBlZFdlYXBvbjogV2VhcG9uSWQ7XG4gIGFybW9yeU9wZW46IGJvb2xlYW47XG4gIHBsYXllcjoge1xuICAgIHg6IG51bWJlcjtcbiAgICB6OiBudW1iZXI7XG4gICAgaHA6IG51bWJlcjtcbiAgICBtYXhIcDogbnVtYmVyO1xuICB9O1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIEdhbWVIYW5kbGUge1xuICBzdGF0ZTogR2FtZVN0YXRlU25hcHNob3Q7XG4gIHNpbShzZWNvbmRzOiBudW1iZXIpOiB2b2lkO1xuICBwYXVzZSgpOiB2b2lkO1xuICByZXN1bWUoKTogdm9pZDtcbiAgc3RhcnRHYW1lKCk6IHZvaWQ7XG4gIG1vdmVUbyh4OiBudW1iZXIsIHo6IG51bWJlcik6IHZvaWQ7XG4gIGFkZEN1cnJlbmN5KGNvaW5zOiBudW1iZXIsIGdlbXM/OiBudW1iZXIpOiB2b2lkO1xufVxuXG5kZWNsYXJlIGdsb2JhbCB7XG4gIGludGVyZmFjZSBXaW5kb3cge1xuICAgIGdhbWU/OiBHYW1lSGFuZGxlO1xuICB9XG59XG4iLCAiaW1wb3J0ICogYXMgVEhSRUUgZnJvbSAndGhyZWUnO1xuXG5leHBvcnQgZnVuY3Rpb24gY3JlYXRlQ29uY3JldGVUZXh0dXJlKCk6IFRIUkVFLkNhbnZhc1RleHR1cmUge1xuICBjb25zdCBzaXplID0gNTEyO1xuICBjb25zdCBjID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnY2FudmFzJyk7XG4gIGMud2lkdGggPSBzaXplO1xuICBjLmhlaWdodCA9IHNpemU7XG4gIGNvbnN0IGN0eCA9IGMuZ2V0Q29udGV4dCgnMmQnKSE7XG5cbiAgY3R4LmZpbGxTdHlsZSA9ICcjZDhkMmMwJztcbiAgY3R4LmZpbGxSZWN0KDAsIDAsIHNpemUsIHNpemUpO1xuXG4gIC8vIFN1YnRsZSB0aWxlIHNoYWRpbmcgdmFyaWF0aW9uXG4gIGNvbnN0IHRpbGVzID0gNDtcbiAgY29uc3Qgc3RlcCA9IHNpemUgLyB0aWxlcztcbiAgZm9yIChsZXQgdHkgPSAwOyB0eSA8IHRpbGVzOyB0eSsrKSB7XG4gICAgZm9yIChsZXQgdHggPSAwOyB0eCA8IHRpbGVzOyB0eCsrKSB7XG4gICAgICBjb25zdCBzaGFkZSA9ICgodHggKiA3ICsgdHkgKiAxMykgJSAzIC0gMSkgKiA1O1xuICAgICAgY3R4LmZpbGxTdHlsZSA9IGByZ2IoJHsyMTYgKyBzaGFkZX0sICR7MjEwICsgc2hhZGV9LCAkezE5MiArIHNoYWRlfSlgO1xuICAgICAgY3R4LmZpbGxSZWN0KHR4ICogc3RlcCArIDIsIHR5ICogc3RlcCArIDIsIHN0ZXAgLSA0LCBzdGVwIC0gNCk7XG4gICAgICAvLyBTdWJ0bGUgaW5uZXIgaGlnaGxpZ2h0IGJldmVsXG4gICAgICBjdHguc3Ryb2tlU3R5bGUgPSAncmdiYSgyNTUsIDI1NSwgMjU1LCAwLjIyKSc7XG4gICAgICBjdHgubGluZVdpZHRoID0gMjtcbiAgICAgIGN0eC5zdHJva2VSZWN0KHR4ICogc3RlcCArIDQsIHR5ICogc3RlcCArIDQsIHN0ZXAgLSA4LCBzdGVwIC0gOCk7XG4gICAgfVxuICB9XG5cbiAgLy8gRmluZSBhZ2dyZWdhdGUgY29uY3JldGUgc3BlY2tsZVxuICBmb3IgKGxldCBpID0gMDsgaSA8IDI2MDA7IGkrKykge1xuICAgIGNvbnN0IHggPSAoKChNYXRoLnNpbihpICogMTIuOTg5OCkgKiA0Mzc1OC41NDUzKSAlIDEpICsgMSkgJSAxICogc2l6ZTtcbiAgICBjb25zdCB5ID0gKCgoTWF0aC5zaW4oaSAqIDc4LjIzMykgKiA0Mzc1OC41NDUzKSAlIDEpICsgMSkgJSAxICogc2l6ZTtcbiAgICBjdHguZmlsbFN0eWxlID0gaSAlIDIgPT09IDAgPyAncmdiYSgyNTUsMjU1LDI1NSwwLjE2KScgOiAncmdiYSg5OCw5Miw3OCwwLjEzKSc7XG4gICAgY3R4LmZpbGxSZWN0KHgsIHksIDMsIDMpO1xuICB9XG5cbiAgLy8gRXhwYW5zaW9uIGpvaW50IGdyaWQgbGluZXNcbiAgY3R4LnN0cm9rZVN0eWxlID0gJ3JnYmEoOTgsIDkyLCA3NiwgMC4zNiknO1xuICBjdHgubGluZVdpZHRoID0gMztcbiAgZm9yIChsZXQgaSA9IDA7IGkgPD0gdGlsZXM7IGkrKykge1xuICAgIGNvbnN0IHAgPSBpICogc3RlcDtcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgY3R4Lm1vdmVUbyhwLCAwKTtcbiAgICBjdHgubGluZVRvKHAsIHNpemUpO1xuICAgIGN0eC5tb3ZlVG8oMCwgcCk7XG4gICAgY3R4LmxpbmVUbyhzaXplLCBwKTtcbiAgICBjdHguc3Ryb2tlKCk7XG4gIH1cblxuICBjb25zdCB0ZXggPSBuZXcgVEhSRUUuQ2FudmFzVGV4dHVyZShjKTtcbiAgdGV4LmNvbG9yU3BhY2UgPSBUSFJFRS5TUkdCQ29sb3JTcGFjZTtcbiAgdGV4LndyYXBTID0gVEhSRUUuUmVwZWF0V3JhcHBpbmc7XG4gIHRleC53cmFwVCA9IFRIUkVFLlJlcGVhdFdyYXBwaW5nO1xuICB0ZXgucmVwZWF0LnNldCgzLjIsIDMuMCk7XG4gIHJldHVybiB0ZXg7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBjcmVhdGVBcnNlbmFsRmxvb3JUZXh0dXJlKCk6IFRIUkVFLkNhbnZhc1RleHR1cmUge1xuICBjb25zdCBzaXplID0gNTEyO1xuICBjb25zdCBjID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnY2FudmFzJyk7XG4gIGMud2lkdGggPSBzaXplO1xuICBjLmhlaWdodCA9IHNpemU7XG4gIGNvbnN0IGN0eCA9IGMuZ2V0Q29udGV4dCgnMmQnKSE7XG5cbiAgY3R4LmZpbGxTdHlsZSA9ICcjMzY0NjU5JztcbiAgY3R4LmZpbGxSZWN0KDAsIDAsIHNpemUsIHNpemUpO1xuXG4gIGNvbnN0IHRpbGVzID0gNDtcbiAgY29uc3Qgc3RlcCA9IHNpemUgLyB0aWxlcztcbiAgZm9yIChsZXQgdHkgPSAwOyB0eSA8IHRpbGVzOyB0eSsrKSB7XG4gICAgZm9yIChsZXQgdHggPSAwOyB0eCA8IHRpbGVzOyB0eCsrKSB7XG4gICAgICBjb25zdCBhbHQgPSAodHggKyB0eSkgJSAyID09PSAwO1xuICAgICAgY3R4LmZpbGxTdHlsZSA9IGFsdCA/ICcjM2Q0ZjY0JyA6ICcjMzM0MjU0JztcbiAgICAgIGN0eC5maWxsUmVjdCh0eCAqIHN0ZXAgKyAzLCB0eSAqIHN0ZXAgKyAzLCBzdGVwIC0gNiwgc3RlcCAtIDYpO1xuXG4gICAgICAvLyBUYWN0aWNhbCBkaWFtb25kLXBsYXRlIGRvdHNcbiAgICAgIGN0eC5maWxsU3R5bGUgPSAncmdiYSgxMzAsIDE4NSwgMjM1LCAwLjE2KSc7XG4gICAgICBmb3IgKGxldCBkeSA9IDE4OyBkeSA8IHN0ZXAgLSAxMjsgZHkgKz0gMjYpIHtcbiAgICAgICAgZm9yIChsZXQgZHggPSAxODsgZHggPCBzdGVwIC0gMTI7IGR4ICs9IDI2KSB7XG4gICAgICAgICAgY3R4LmZpbGxSZWN0KHR4ICogc3RlcCArIGR4LCB0eSAqIHN0ZXAgKyBkeSwgNiwgMyk7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICAgIC8vIENvcm5lciByaXZldHNcbiAgICAgIGN0eC5maWxsU3R5bGUgPSAncmdiYSgxODAsIDIxNSwgMjUwLCAwLjI1KSc7XG4gICAgICBjdHguZmlsbFJlY3QodHggKiBzdGVwICsgOCwgdHkgKiBzdGVwICsgOCwgNSwgNSk7XG4gICAgICBjdHguZmlsbFJlY3QoKHR4ICsgMSkgKiBzdGVwIC0gMTMsIHR5ICogc3RlcCArIDgsIDUsIDUpO1xuICAgICAgY3R4LmZpbGxSZWN0KHR4ICogc3RlcCArIDgsICh0eSArIDEpICogc3RlcCAtIDEzLCA1LCA1KTtcbiAgICAgIGN0eC5maWxsUmVjdCgodHggKyAxKSAqIHN0ZXAgLSAxMywgKHR5ICsgMSkgKiBzdGVwIC0gMTMsIDUsIDUpO1xuICAgIH1cbiAgfVxuXG4gIC8vIE1ldGFsbGljIHBhbmVsIHNlYW0gbGluZXNcbiAgY3R4LnN0cm9rZVN0eWxlID0gJ3JnYmEoMTgsIDI4LCA0MCwgMC42NSknO1xuICBjdHgubGluZVdpZHRoID0gNDtcbiAgZm9yIChsZXQgaSA9IDA7IGkgPD0gdGlsZXM7IGkrKykge1xuICAgIGNvbnN0IHAgPSBpICogc3RlcDtcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgY3R4Lm1vdmVUbyhwLCAwKTtcbiAgICBjdHgubGluZVRvKHAsIHNpemUpO1xuICAgIGN0eC5tb3ZlVG8oMCwgcCk7XG4gICAgY3R4LmxpbmVUbyhzaXplLCBwKTtcbiAgICBjdHguc3Ryb2tlKCk7XG4gIH1cblxuICBjb25zdCB0ZXggPSBuZXcgVEhSRUUuQ2FudmFzVGV4dHVyZShjKTtcbiAgdGV4LmNvbG9yU3BhY2UgPSBUSFJFRS5TUkdCQ29sb3JTcGFjZTtcbiAgdGV4LndyYXBTID0gVEhSRUUuUmVwZWF0V3JhcHBpbmc7XG4gIHRleC53cmFwVCA9IFRIUkVFLlJlcGVhdFdyYXBwaW5nO1xuICB0ZXgucmVwZWF0LnNldCgyLjgsIDMuMCk7XG4gIHJldHVybiB0ZXg7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBjcmVhdGVBc3BoYWx0VGV4dHVyZSgpOiBUSFJFRS5DYW52YXNUZXh0dXJlIHtcbiAgY29uc3Qgc2l6ZSA9IDUxMjtcbiAgY29uc3QgYyA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2NhbnZhcycpO1xuICBjLndpZHRoID0gc2l6ZTtcbiAgYy5oZWlnaHQgPSBzaXplO1xuICBjb25zdCBjdHggPSBjLmdldENvbnRleHQoJzJkJykhO1xuXG4gIGN0eC5maWxsU3R5bGUgPSAnIzRjNTI1Yyc7XG4gIGN0eC5maWxsUmVjdCgwLCAwLCBzaXplLCBzaXplKTtcblxuICAvLyBBc3BoYWx0IGdyaXRcbiAgZm9yIChsZXQgaSA9IDA7IGkgPCAzMjAwOyBpKyspIHtcbiAgICBjb25zdCB4ID0gKCgoTWF0aC5zaW4oaSAqIDE3LjMxKSAqIDQzNzU4LjU0NTMpICUgMSkgKyAxKSAlIDEgKiBzaXplO1xuICAgIGNvbnN0IHkgPSAoKChNYXRoLnNpbihpICogNjcuMTkpICogNDM3NTguNTQ1MykgJSAxKSArIDEpICUgMSAqIHNpemU7XG4gICAgY3R4LmZpbGxTdHlsZSA9IGkgJSAyID09PSAwID8gJ3JnYmEoMjU1LDI1NSwyNTUsMC4wOCknIDogJ3JnYmEoMTUsMTgsMjQsMC4xNiknO1xuICAgIGN0eC5maWxsUmVjdCh4LCB5LCAzLCAzKTtcbiAgfVxuXG4gIC8vIFNpZGUgd2hpdGUgZWRnZSBsaW5lc1xuICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoMjM1LCAyNDAsIDI0NSwgMC43MiknO1xuICBjdHguZmlsbFJlY3QoMjIsIDAsIDEyLCBzaXplKTtcbiAgY3R4LmZpbGxSZWN0KHNpemUgLSAzNCwgMCwgMTIsIHNpemUpO1xuXG4gIC8vIENlbnRlciB5ZWxsb3cgZGFzaGVkIGxpbmVcbiAgY3R4LmZpbGxTdHlsZSA9ICcjZjJjMTJlJztcbiAgZm9yIChsZXQgeSA9IDI0OyB5IDwgc2l6ZTsgeSArPSAxMjgpIHtcbiAgICBjdHguZmlsbFJlY3Qoc2l6ZSAqIDAuNSAtIDgsIHksIDE2LCA3Mik7XG4gIH1cblxuICBjb25zdCB0ZXggPSBuZXcgVEhSRUUuQ2FudmFzVGV4dHVyZShjKTtcbiAgdGV4LmNvbG9yU3BhY2UgPSBUSFJFRS5TUkdCQ29sb3JTcGFjZTtcbiAgdGV4LndyYXBTID0gVEhSRUUuUmVwZWF0V3JhcHBpbmc7XG4gIHRleC53cmFwVCA9IFRIUkVFLlJlcGVhdFdyYXBwaW5nO1xuICB0ZXgucmVwZWF0LnNldCgxLCAyLjQpO1xuICByZXR1cm4gdGV4O1xufVxuXG5leHBvcnQgZnVuY3Rpb24gY3JlYXRlQ3JhdGVUZXh0dXJlKCk6IFRIUkVFLkNhbnZhc1RleHR1cmUge1xuICBjb25zdCBzaXplID0gMjU2O1xuICBjb25zdCBjID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnY2FudmFzJyk7XG4gIGMud2lkdGggPSBzaXplO1xuICBjLmhlaWdodCA9IHNpemU7XG4gIGNvbnN0IGN0eCA9IGMuZ2V0Q29udGV4dCgnMmQnKSE7XG5cbiAgY3R4LmZpbGxTdHlsZSA9ICcjYjg3NjM4JztcbiAgY3R4LmZpbGxSZWN0KDAsIDAsIHNpemUsIHNpemUpO1xuXG4gIC8vIEhvcml6b250YWwgcGxhbmtzXG4gIGN0eC5zdHJva2VTdHlsZSA9ICcjNmU0MTE4JztcbiAgY3R4LmxpbmVXaWR0aCA9IDU7XG4gIGZvciAobGV0IHkgPSA0MjsgeSA8IHNpemU7IHkgKz0gNDIpIHtcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgY3R4Lm1vdmVUbygwLCB5KTtcbiAgICBjdHgubGluZVRvKHNpemUsIHkpO1xuICAgIGN0eC5zdHJva2UoKTtcbiAgfVxuXG4gIC8vIERpYWdvbmFsIGJyYWNlXG4gIGN0eC5maWxsU3R5bGUgPSAnI2NmOGM0Nic7XG4gIGN0eC5zYXZlKCk7XG4gIGN0eC50cmFuc2xhdGUoc2l6ZSAvIDIsIHNpemUgLyAyKTtcbiAgY3R4LnJvdGF0ZShNYXRoLlBJIC8gNCk7XG4gIGN0eC5maWxsUmVjdCgtc2l6ZSAqIDAuNTUsIC0xOCwgc2l6ZSAqIDEuMSwgMzYpO1xuICBjdHguc3Ryb2tlUmVjdCgtc2l6ZSAqIDAuNTUsIC0xOCwgc2l6ZSAqIDEuMSwgMzYpO1xuICBjdHgucmVzdG9yZSgpO1xuXG4gIC8vIE91dGVyIGZyYW1lIGJvcmRlclxuICBjdHguZmlsbFN0eWxlID0gJyNkOTk4NTAnO1xuICBjb25zdCBiID0gMjY7XG4gIGN0eC5maWxsUmVjdCgwLCAwLCBzaXplLCBiKTtcbiAgY3R4LmZpbGxSZWN0KDAsIHNpemUgLSBiLCBzaXplLCBiKTtcbiAgY3R4LmZpbGxSZWN0KDAsIDAsIGIsIHNpemUpO1xuICBjdHguZmlsbFJlY3Qoc2l6ZSAtIGIsIDAsIGIsIHNpemUpO1xuXG4gIGN0eC5zdHJva2VTdHlsZSA9ICcjNWEzMjEwJztcbiAgY3R4LmxpbmVXaWR0aCA9IDY7XG4gIGN0eC5zdHJva2VSZWN0KDMsIDMsIHNpemUgLSA2LCBzaXplIC0gNik7XG4gIGN0eC5zdHJva2VSZWN0KGIsIGIsIHNpemUgLSBiICogMiwgc2l6ZSAtIGIgKiAyKTtcblxuICAvLyBDb3JuZXIgbmFpbHNcbiAgY3R4LmZpbGxTdHlsZSA9ICcjMzg0MDRhJztcbiAgZm9yIChjb25zdCBbbngsIG55XSBvZiBbXG4gICAgWzEzLCAxM10sXG4gICAgW3NpemUgLSAxMywgMTNdLFxuICAgIFsxMywgc2l6ZSAtIDEzXSxcbiAgICBbc2l6ZSAtIDEzLCBzaXplIC0gMTNdLFxuICBdKSB7XG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgIGN0eC5hcmMobngsIG55LCA1LCAwLCBNYXRoLlBJICogMik7XG4gICAgY3R4LmZpbGwoKTtcbiAgfVxuXG4gIGNvbnN0IHRleCA9IG5ldyBUSFJFRS5DYW52YXNUZXh0dXJlKGMpO1xuICB0ZXguY29sb3JTcGFjZSA9IFRIUkVFLlNSR0JDb2xvclNwYWNlO1xuICByZXR1cm4gdGV4O1xufVxuXG5leHBvcnQgZnVuY3Rpb24gY3JlYXRlQmFycmVsVGV4dHVyZSgpOiBUSFJFRS5DYW52YXNUZXh0dXJlIHtcbiAgY29uc3Qgc2l6ZSA9IDI1NjtcbiAgY29uc3QgYyA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2NhbnZhcycpO1xuICBjLndpZHRoID0gc2l6ZTtcbiAgYy5oZWlnaHQgPSBzaXplO1xuICBjb25zdCBjdHggPSBjLmdldENvbnRleHQoJzJkJykhO1xuXG4gIGN0eC5maWxsU3R5bGUgPSAnI2Q5MmIyYic7XG4gIGN0eC5maWxsUmVjdCgwLCAwLCBzaXplLCBzaXplKTtcblxuICAvLyBEYXJrZXIgbWV0YWwgYmFuZHNcbiAgY3R4LmZpbGxTdHlsZSA9ICcjOGExYTFhJztcbiAgY3R4LmZpbGxSZWN0KDAsIDIwLCBzaXplLCAxNik7XG4gIGN0eC5maWxsUmVjdCgwLCBzaXplIC0gMzYsIHNpemUsIDE2KTtcblxuICAvLyBZZWxsb3cgaGF6YXJkIHN0cmlwZSBiYW5kIGluIGNlbnRlclxuICBjdHguZmlsbFN0eWxlID0gJyNmZmQyMzAnO1xuICBjdHguZmlsbFJlY3QoMCwgc2l6ZSAqIDAuMzgsIHNpemUsIHNpemUgKiAwLjI0KTtcbiAgY3R4LmZpbGxTdHlsZSA9ICcjMWIxZjI2JztcbiAgZm9yIChsZXQgeCA9IC1zaXplOyB4IDwgc2l6ZSAqIDI7IHggKz0gNDApIHtcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgY3R4Lm1vdmVUbyh4LCBzaXplICogMC4zOCk7XG4gICAgY3R4LmxpbmVUbyh4ICsgMjAsIHNpemUgKiAwLjM4KTtcbiAgICBjdHgubGluZVRvKHggKyA0LCBzaXplICogMC42Mik7XG4gICAgY3R4LmxpbmVUbyh4IC0gMTYsIHNpemUgKiAwLjYyKTtcbiAgICBjdHguY2xvc2VQYXRoKCk7XG4gICAgY3R4LmZpbGwoKTtcbiAgfVxuXG4gIGNvbnN0IHRleCA9IG5ldyBUSFJFRS5DYW52YXNUZXh0dXJlKGMpO1xuICB0ZXguY29sb3JTcGFjZSA9IFRIUkVFLlNSR0JDb2xvclNwYWNlO1xuICByZXR1cm4gdGV4O1xufVxuXG5leHBvcnQgZnVuY3Rpb24gY3JlYXRlVGVycmFpblRleHR1cmUoYmlvbWU6ICdncmFzcycgfCAnZGVzZXJ0Jyk6IFRIUkVFLkNhbnZhc1RleHR1cmUge1xuICBjb25zdCBzaXplID0gNTEyO1xuICBjb25zdCBjID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnY2FudmFzJyk7XG4gIGMud2lkdGggPSBzaXplO1xuICBjLmhlaWdodCA9IHNpemU7XG4gIGNvbnN0IGN0eCA9IGMuZ2V0Q29udGV4dCgnMmQnKSE7XG5cbiAgaWYgKGJpb21lID09PSAnZ3Jhc3MnKSB7XG4gICAgY3R4LmZpbGxTdHlsZSA9ICcjNzNjYzMzJztcbiAgICBjdHguZmlsbFJlY3QoMCwgMCwgc2l6ZSwgc2l6ZSk7XG4gICAgLy8gU29mdCBzdW4tZGFwcGxlZCBwYXRjaGVzXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCA0ODsgaSsrKSB7XG4gICAgICBjb25zdCB4ID0gKCgoTWF0aC5zaW4oaSAqIDQ1LjE2NCkgKiA0Mzc1OC41NDUzKSAlIDEpICsgMSkgJSAxICogc2l6ZTtcbiAgICAgIGNvbnN0IHkgPSAoKChNYXRoLnNpbihpICogOTMuNzEyKSAqIDQzNzU4LjU0NTMpICUgMSkgKyAxKSAlIDEgKiBzaXplO1xuICAgICAgY29uc3QgciA9IDI0ICsgKGkgJSA1KSAqIDE0O1xuICAgICAgY3R4LmZpbGxTdHlsZSA9IGkgJSAyID09PSAwID8gJ3JnYmEoMTQ4LCAyMjgsIDcyLCAwLjMyKScgOiAncmdiYSg4MiwgMTY4LCAzMCwgMC4yNCknO1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4LmFyYyh4LCB5LCByLCAwLCBNYXRoLlBJICogMik7XG4gICAgICBjdHguZmlsbCgpO1xuICAgIH1cbiAgICAvLyBTdHlsaXplZCBncmFzcyBibGFkZXNcbiAgICBjdHguc3Ryb2tlU3R5bGUgPSAncmdiYSg2NCwgMTQ4LCAyNCwgMC40NSknO1xuICAgIGN0eC5saW5lV2lkdGggPSAyLjU7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCAxODA7IGkrKykge1xuICAgICAgY29uc3QgeCA9ICgoKE1hdGguc2luKGkgKiAxOS4zMSkgKiA0Mzc1OC41NDUzKSAlIDEpICsgMSkgJSAxICogc2l6ZTtcbiAgICAgIGNvbnN0IHkgPSAoKChNYXRoLnNpbihpICogNjMuMTcpICogNDM3NTguNTQ1MykgJSAxKSArIDEpICUgMSAqIHNpemU7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHgubW92ZVRvKHgsIHkpO1xuICAgICAgY3R4LmxpbmVUbyh4IC0gNCwgeSAtIDkpO1xuICAgICAgY3R4Lm1vdmVUbyh4LCB5KTtcbiAgICAgIGN0eC5saW5lVG8oeCArIDQsIHkgLSA4KTtcbiAgICAgIGN0eC5zdHJva2UoKTtcbiAgICB9XG4gIH0gZWxzZSB7XG4gICAgY3R4LmZpbGxTdHlsZSA9ICcjZTVjOTczJztcbiAgICBjdHguZmlsbFJlY3QoMCwgMCwgc2l6ZSwgc2l6ZSk7XG4gICAgZm9yIChsZXQgeSA9IDA7IHkgPCBzaXplOyB5ICs9IDMyKSB7XG4gICAgICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoMjA4LCAxNzIsIDg4LCAwLjI2KSc7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHguZWxsaXBzZShzaXplICogMC41LCB5LCBzaXplICogMC42LCA4LCAwLjA4LCAwLCBNYXRoLlBJICogMik7XG4gICAgICBjdHguZmlsbCgpO1xuICAgIH1cbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDE4MDsgaSsrKSB7XG4gICAgICBjb25zdCB4ID0gKCgoTWF0aC5zaW4oaSAqIDI5LjMxKSAqIDQzNzU4LjU0NTMpICUgMSkgKyAxKSAlIDEgKiBzaXplO1xuICAgICAgY29uc3QgeSA9ICgoKE1hdGguc2luKGkgKiA4MS4xNykgKiA0Mzc1OC41NDUzKSAlIDEpICsgMSkgJSAxICogc2l6ZTtcbiAgICAgIGN0eC5maWxsU3R5bGUgPSBpICUgMiA9PT0gMCA/ICdyZ2JhKDI1NSwgMjQ0LCAxOTgsIDAuMzUpJyA6ICdyZ2JhKDE4MiwgMTQ2LCA3MiwgMC4yNSknO1xuICAgICAgY3R4LmZpbGxSZWN0KHgsIHksIDQsIDQpO1xuICAgIH1cbiAgfVxuXG4gIGNvbnN0IHRleCA9IG5ldyBUSFJFRS5DYW52YXNUZXh0dXJlKGMpO1xuICB0ZXguY29sb3JTcGFjZSA9IFRIUkVFLlNSR0JDb2xvclNwYWNlO1xuICB0ZXgud3JhcFMgPSBUSFJFRS5SZXBlYXRXcmFwcGluZztcbiAgdGV4LndyYXBUID0gVEhSRUUuUmVwZWF0V3JhcHBpbmc7XG4gIHRleC5yZXBlYXQuc2V0KDEyLCAxMik7XG4gIHJldHVybiB0ZXg7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBjcmVhdGVDaGFpbkxpbmtUZXh0dXJlKCk6IFRIUkVFLkNhbnZhc1RleHR1cmUge1xuICBjb25zdCBzaXplID0gMTI4O1xuICBjb25zdCBjID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnY2FudmFzJyk7XG4gIGMud2lkdGggPSBzaXplO1xuICBjLmhlaWdodCA9IHNpemU7XG4gIGNvbnN0IGN0eCA9IGMuZ2V0Q29udGV4dCgnMmQnKSE7XG4gIGN0eC5jbGVhclJlY3QoMCwgMCwgc2l6ZSwgc2l6ZSk7XG5cbiAgY3R4LnN0cm9rZVN0eWxlID0gJ3JnYmEoMjI1LCAyMzIsIDI0MCwgMC45MiknO1xuICBjdHgubGluZVdpZHRoID0gNDtcbiAgY29uc3Qgc3RlcCA9IDMyO1xuICBmb3IgKGxldCBpID0gLXNpemU7IGkgPD0gc2l6ZSAqIDI7IGkgKz0gc3RlcCkge1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHgubW92ZVRvKGksIDApO1xuICAgIGN0eC5saW5lVG8oaSArIHNpemUsIHNpemUpO1xuICAgIGN0eC5zdHJva2UoKTtcblxuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHgubW92ZVRvKGksIHNpemUpO1xuICAgIGN0eC5saW5lVG8oaSArIHNpemUsIDApO1xuICAgIGN0eC5zdHJva2UoKTtcbiAgfVxuICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoMjA1LCAyMTUsIDIyNiwgMC45NSknO1xuICBjdHguZmlsbFJlY3QoMCwgMCwgc2l6ZSwgNik7XG4gIGN0eC5maWxsUmVjdCgwLCBzaXplIC0gNiwgc2l6ZSwgNik7XG5cbiAgY29uc3QgdGV4ID0gbmV3IFRIUkVFLkNhbnZhc1RleHR1cmUoYyk7XG4gIHRleC5jb2xvclNwYWNlID0gVEhSRUUuU1JHQkNvbG9yU3BhY2U7XG4gIHRleC53cmFwUyA9IFRIUkVFLlJlcGVhdFdyYXBwaW5nO1xuICB0ZXgud3JhcFQgPSBUSFJFRS5SZXBlYXRXcmFwcGluZztcbiAgcmV0dXJuIHRleDtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGNyZWF0ZUhhemFyZFN0cmlwZVRleHR1cmUoKTogVEhSRUUuQ2FudmFzVGV4dHVyZSB7XG4gIGNvbnN0IHNpemUgPSAxMjg7XG4gIGNvbnN0IGMgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdjYW52YXMnKTtcbiAgYy53aWR0aCA9IHNpemU7XG4gIGMuaGVpZ2h0ID0gc2l6ZTtcbiAgY29uc3QgY3R4ID0gYy5nZXRDb250ZXh0KCcyZCcpITtcbiAgY3R4LmZpbGxTdHlsZSA9ICcjZjViZTE4JztcbiAgY3R4LmZpbGxSZWN0KDAsIDAsIHNpemUsIHNpemUpO1xuICBjdHguZmlsbFN0eWxlID0gJyMxYjIwMjgnO1xuICBmb3IgKGxldCBpID0gLXNpemU7IGkgPCBzaXplICogMjsgaSArPSAzMikge1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHgubW92ZVRvKGksIDApO1xuICAgIGN0eC5saW5lVG8oaSArIDE2LCAwKTtcbiAgICBjdHgubGluZVRvKGkgKyAxNiAtIHNpemUsIHNpemUpO1xuICAgIGN0eC5saW5lVG8oaSAtIHNpemUsIHNpemUpO1xuICAgIGN0eC5jbG9zZVBhdGgoKTtcbiAgICBjdHguZmlsbCgpO1xuICB9XG4gIGNvbnN0IHRleCA9IG5ldyBUSFJFRS5DYW52YXNUZXh0dXJlKGMpO1xuICB0ZXguY29sb3JTcGFjZSA9IFRIUkVFLlNSR0JDb2xvclNwYWNlO1xuICB0ZXgud3JhcFMgPSBUSFJFRS5SZXBlYXRXcmFwcGluZztcbiAgdGV4LndyYXBUID0gVEhSRUUuUmVwZWF0V3JhcHBpbmc7XG4gIHJldHVybiB0ZXg7XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgUGFkVmlzdWFsT3B0aW9ucyB7XG4gIGtpbmQ6ICd0b3dlcicgfCAndXBncmFkZV90b3dlcicgfCAnZ2F0ZScgfCAnYmVuY2gnIHwgJ2hlYWwnIHwgJ3VubG9ja19yb29tJyB8ICdhcnNlbmFsJztcbiAgbGFiZWw6IHN0cmluZztcbiAgY29zdDogbnVtYmVyO1xuICBwcm9ncmVzczogbnVtYmVyOyAvLyAwLi4xXG4gIGFmZm9yZGFibGU6IGJvb2xlYW47XG4gIG1heGVkPzogYm9vbGVhbjtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGRyYXdQYWRDYW52YXMoY2FudmFzOiBIVE1MQ2FudmFzRWxlbWVudCwgb3B0czogUGFkVmlzdWFsT3B0aW9ucyk6IHZvaWQge1xuICBjb25zdCBjdHggPSBjYW52YXMuZ2V0Q29udGV4dCgnMmQnKSE7XG4gIGNvbnN0IHcgPSBjYW52YXMud2lkdGg7XG4gIGNvbnN0IGggPSBjYW52YXMuaGVpZ2h0O1xuICBjdHguY2xlYXJSZWN0KDAsIDAsIHcsIGgpO1xuXG4gIGNvbnN0IGlzR3JlZW4gPSBvcHRzLmtpbmQgPT09ICdiZW5jaCcgfHwgb3B0cy5raW5kID09PSAnaGVhbCc7XG4gIGNvbnN0IGlzQ3lhbiA9IG9wdHMua2luZCA9PT0gJ2Fyc2VuYWwnO1xuICBjb25zdCBpc0dvbGQgPSBvcHRzLmtpbmQgPT09ICd1bmxvY2tfcm9vbSc7XG5cbiAgY29uc3QgYm9yZGVyQ29sID0gb3B0cy5tYXhlZFxuICAgID8gJyM5ZmIwYzcnXG4gICAgOiBpc0dvbGRcbiAgICAgID8gb3B0cy5hZmZvcmRhYmxlXG4gICAgICAgID8gJyNmZmUwNDcnXG4gICAgICAgIDogJ3JnYmEoMjU1LCAyMjQsIDcxLCAwLjcpJ1xuICAgICAgOiBpc0N5YW5cbiAgICAgICAgPyAnIzNjZDRmZidcbiAgICAgICAgOiBpc0dyZWVuXG4gICAgICAgICAgPyAnIzQ0ZTg1YydcbiAgICAgICAgICA6IG9wdHMuYWZmb3JkYWJsZVxuICAgICAgICAgICAgPyAnI2ZmZmZmZidcbiAgICAgICAgICAgIDogJ3JnYmEoMjU1LCAyNTUsIDI1NSwgMC42NSknO1xuXG4gIGNvbnN0IHBhZCA9IDEyO1xuICBjb25zdCByID0gMzQ7XG4gIGN0eC5zYXZlKCk7XG4gIGN0eC5iZWdpblBhdGgoKTtcbiAgY3R4LnJvdW5kUmVjdChwYWQsIHBhZCwgdyAtIHBhZCAqIDIsIGggLSBwYWQgKiAyLCByKTtcbiAgY3R4LmZpbGxTdHlsZSA9IGlzR29sZFxuICAgID8gJ3JnYmEoMjU1LCAxOTYsIDI4LCAwLjI4KSdcbiAgICA6IGlzQ3lhblxuICAgICAgPyAncmdiYSgzOCwgMTg2LCAyNTUsIDAuMjgpJ1xuICAgICAgOiBpc0dyZWVuXG4gICAgICAgID8gJ3JnYmEoNDIsIDE4NSwgNjgsIDAuMjYpJ1xuICAgICAgICA6ICdyZ2JhKDI1NSwgMjU1LCAyNTUsIDAuMjIpJztcbiAgY3R4LmZpbGwoKTtcblxuICBpZiAob3B0cy5wcm9ncmVzcyA+IDAuMDEgJiYgIW9wdHMubWF4ZWQpIHtcbiAgICBjdHguc2F2ZSgpO1xuICAgIGN0eC5jbGlwKCk7XG4gICAgY29uc3QgZmlsbEggPSAoaCAtIHBhZCAqIDIpICogTWF0aC5taW4oMSwgb3B0cy5wcm9ncmVzcyk7XG4gICAgY3R4LmZpbGxTdHlsZSA9IGlzQ3lhblxuICAgICAgPyAncmdiYSg2MCwgMjEyLCAyNTUsIDAuNTUpJ1xuICAgICAgOiBpc0dyZWVuXG4gICAgICAgID8gJ3JnYmEoNjgsIDIzMiwgOTIsIDAuNTUpJ1xuICAgICAgICA6ICdyZ2JhKDI1NSwgMjE0LCA1NCwgMC42MiknO1xuICAgIGN0eC5maWxsUmVjdChwYWQsIGggLSBwYWQgLSBmaWxsSCwgdyAtIHBhZCAqIDIsIGZpbGxIKTtcbiAgICBjdHgucmVzdG9yZSgpO1xuICB9XG5cbiAgY3R4LmxpbmVXaWR0aCA9IDEyO1xuICBjdHguc3Ryb2tlU3R5bGUgPSBib3JkZXJDb2w7XG4gIGN0eC5zdHJva2UoKTtcbiAgY3R4LnJlc3RvcmUoKTtcblxuICBjb25zdCBjeCA9IHcgKiAwLjU7XG4gIGlmIChvcHRzLmtpbmQgPT09ICd0b3dlcicpIHtcbiAgICBjdHguc2F2ZSgpO1xuICAgIGN0eC5maWxsU3R5bGUgPSAnIzRjODA1NSc7XG4gICAgY3R4LnN0cm9rZVN0eWxlID0gJyMxODI0MWMnO1xuICAgIGN0eC5saW5lV2lkdGggPSA3O1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHgucm91bmRSZWN0KGN4IC0gNTQsIDEwOCwgMTA4LCA0MiwgMjApO1xuICAgIGN0eC5maWxsKCk7XG4gICAgY3R4LnN0cm9rZSgpO1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHguYXJjKGN4LCA4OCwgMzgsIE1hdGguUEksIDApO1xuICAgIGN0eC5saW5lVG8oY3ggKyA0NiwgOTgpO1xuICAgIGN0eC5saW5lVG8oY3ggLSA0NiwgOTgpO1xuICAgIGN0eC5jbG9zZVBhdGgoKTtcbiAgICBjdHguZmlsbCgpO1xuICAgIGN0eC5zdHJva2UoKTtcbiAgICBjdHgucmVzdG9yZSgpO1xuICB9IGVsc2UgaWYgKG9wdHMua2luZCA9PT0gJ2hlYWwnKSB7XG4gICAgY3R4LmZpbGxTdHlsZSA9ICcjZmZmZmZmJztcbiAgICBjdHguc3Ryb2tlU3R5bGUgPSAnIzFkMmIzYSc7XG4gICAgY3R4LmxpbmVXaWR0aCA9IDY7XG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgIGN0eC5yb3VuZFJlY3QoY3ggLSA0MiwgNDYsIDg0LCA3MiwgMTQpO1xuICAgIGN0eC5maWxsKCk7XG4gICAgY3R4LnN0cm9rZSgpO1xuICAgIGN0eC5maWxsU3R5bGUgPSAnI2U4MmUzYyc7XG4gICAgY3R4LmZpbGxSZWN0KGN4IC0gMTAsIDU4LCAyMCwgNDgpO1xuICAgIGN0eC5maWxsUmVjdChjeCAtIDI0LCA3MiwgNDgsIDIwKTtcbiAgfSBlbHNlIGlmIChvcHRzLmtpbmQgPT09ICdnYXRlJykge1xuICAgIGN0eC5maWxsU3R5bGUgPSAnI2YwOGMxYyc7XG4gICAgY3R4LnN0cm9rZVN0eWxlID0gJyMyNDE4MGQnO1xuICAgIGN0eC5saW5lV2lkdGggPSA2O1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHgucm91bmRSZWN0KGN4IC0gNDYsIDUyLCA5MiwgNjIsIDEwKTtcbiAgICBjdHguZmlsbCgpO1xuICAgIGN0eC5zdHJva2UoKTtcbiAgICBjdHguc3Ryb2tlU3R5bGUgPSAnIzI0MTgwZCc7XG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgIGN0eC5tb3ZlVG8oY3ggLSA0NiwgNzQpO1xuICAgIGN0eC5saW5lVG8oY3ggKyA0NiwgNzQpO1xuICAgIGN0eC5tb3ZlVG8oY3ggLSA0NiwgOTQpO1xuICAgIGN0eC5saW5lVG8oY3ggKyA0NiwgOTQpO1xuICAgIGN0eC5zdHJva2UoKTtcbiAgfSBlbHNlIGlmIChvcHRzLmtpbmQgPT09ICd1cGdyYWRlX3Rvd2VyJykge1xuICAgIGN0eC5maWxsU3R5bGUgPSAnIzMzYjVmZic7XG4gICAgY3R4LnN0cm9rZVN0eWxlID0gJyMxMDI0M2InO1xuICAgIGN0eC5saW5lV2lkdGggPSA2O1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHgubW92ZVRvKGN4LCA0NCk7XG4gICAgY3R4LmxpbmVUbyhjeCArIDQyLCA5Mik7XG4gICAgY3R4LmxpbmVUbyhjeCArIDE4LCA5Mik7XG4gICAgY3R4LmxpbmVUbyhjeCArIDE4LCAxMjYpO1xuICAgIGN0eC5saW5lVG8oY3ggLSAxOCwgMTI2KTtcbiAgICBjdHgubGluZVRvKGN4IC0gMTgsIDkyKTtcbiAgICBjdHgubGluZVRvKGN4IC0gNDIsIDkyKTtcbiAgICBjdHguY2xvc2VQYXRoKCk7XG4gICAgY3R4LmZpbGwoKTtcbiAgICBjdHguc3Ryb2tlKCk7XG4gIH0gZWxzZSBpZiAob3B0cy5raW5kID09PSAndW5sb2NrX3Jvb20nKSB7XG4gICAgLy8gUGFkbG9jayArIGRvb3IgaWNvblxuICAgIGN0eC5zdHJva2VTdHlsZSA9ICcjMTQxYzI4JztcbiAgICBjdHgubGluZVdpZHRoID0gNztcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgY3R4LmFyYyhjeCwgNjYsIDIyLCBNYXRoLlBJLCAwKTtcbiAgICBjdHguc3Ryb2tlU3R5bGUgPSAnI2ZmZDgzYic7XG4gICAgY3R4LmxpbmVXaWR0aCA9IDEwO1xuICAgIGN0eC5zdHJva2UoKTtcbiAgICBjdHguZmlsbFN0eWxlID0gJyNmZmJkMmUnO1xuICAgIGN0eC5zdHJva2VTdHlsZSA9ICcjMTQxYzI4JztcbiAgICBjdHgubGluZVdpZHRoID0gNjtcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgY3R4LnJvdW5kUmVjdChjeCAtIDM0LCA2OCwgNjgsIDUyLCAxMCk7XG4gICAgY3R4LmZpbGwoKTtcbiAgICBjdHguc3Ryb2tlKCk7XG4gICAgY3R4LmZpbGxTdHlsZSA9ICcjMTQxYzI4JztcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgY3R4LmFyYyhjeCwgOTEsIDgsIDAsIE1hdGguUEkgKiAyKTtcbiAgICBjdHguZmlsbCgpO1xuICAgIGN0eC5maWxsUmVjdChjeCAtIDQsIDk0LCA4LCAxNCk7XG4gIH0gZWxzZSBpZiAob3B0cy5raW5kID09PSAnYXJzZW5hbCcpIHtcbiAgICAvLyBTdHlsaXplZCBndW4gc2lsaG91ZXR0ZVxuICAgIGN0eC5maWxsU3R5bGUgPSAnIzRhZDRmZic7XG4gICAgY3R4LnN0cm9rZVN0eWxlID0gJyMwZDIyMzgnO1xuICAgIGN0eC5saW5lV2lkdGggPSA2O1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHgucm91bmRSZWN0KGN4IC0gNTYsIDY4LCA5OCwgMjYsIDYpO1xuICAgIGN0eC5maWxsKCk7XG4gICAgY3R4LnN0cm9rZSgpO1xuICAgIGN0eC5maWxsUmVjdChjeCAtIDM0LCA5MiwgMTgsIDI4KTtcbiAgICBjdHguc3Ryb2tlUmVjdChjeCAtIDM0LCA5MiwgMTgsIDI4KTtcbiAgICBjdHguZmlsbFN0eWxlID0gJyNmZmUwNDcnO1xuICAgIGN0eC5maWxsUmVjdChjeCArIDM4LCA3NCwgMjIsIDE0KTtcbiAgICBjdHguc3Ryb2tlUmVjdChjeCArIDM4LCA3NCwgMjIsIDE0KTtcbiAgfVxuXG4gIGN0eC50ZXh0QWxpZ24gPSAnY2VudGVyJztcbiAgY3R4LnRleHRCYXNlbGluZSA9ICdtaWRkbGUnO1xuICBjdHguZm9udCA9ICdib2xkIDM0cHggTGlsaXRhT25lLCBzYW5zLXNlcmlmJztcbiAgY3R4LmxpbmVXaWR0aCA9IDc7XG4gIGN0eC5zdHJva2VTdHlsZSA9ICcjMTQxYzI4JztcblxuICBpZiAob3B0cy5raW5kID09PSAnYmVuY2gnIHx8IG9wdHMua2luZCA9PT0gJ2Fyc2VuYWwnKSB7XG4gICAgY3R4LmZvbnQgPSAnYm9sZCAzOHB4IExpbGl0YU9uZSwgc2Fucy1zZXJpZic7XG4gICAgY29uc3QgeVBvcyA9IG9wdHMua2luZCA9PT0gJ2Fyc2VuYWwnID8gMTcyIDogaCAqIDAuNTtcbiAgICBjdHguc3Ryb2tlVGV4dChvcHRzLmxhYmVsLCBjeCwgeVBvcyk7XG4gICAgY3R4LmZpbGxTdHlsZSA9ICcjZmZmZmZmJztcbiAgICBjdHguZmlsbFRleHQob3B0cy5sYWJlbCwgY3gsIHlQb3MpO1xuICAgIHJldHVybjtcbiAgfVxuXG4gIGlmIChvcHRzLm1heGVkKSB7XG4gICAgY3R4LnN0cm9rZVRleHQoJ01cdTAwQzFYJywgY3gsIDE5OCk7XG4gICAgY3R4LmZpbGxTdHlsZSA9ICcjZDRlMmY0JztcbiAgICBjdHguZmlsbFRleHQoJ01cdTAwQzFYJywgY3gsIDE5OCk7XG4gICAgcmV0dXJuO1xuICB9XG5cbiAgY29uc3QgeUNvc3QgPSAxOTg7XG4gIGN0eC5iZWdpblBhdGgoKTtcbiAgY3R4LmFyYyhjeCAtIDQwLCB5Q29zdCwgMTcsIDAsIE1hdGguUEkgKiAyKTtcbiAgY3R4LmZpbGxTdHlsZSA9ICcjZmZkNjMzJztcbiAgY3R4LmZpbGwoKTtcbiAgY3R4LmxpbmVXaWR0aCA9IDQ7XG4gIGN0eC5zdHJva2VTdHlsZSA9ICcjOGY1OTAwJztcbiAgY3R4LnN0cm9rZSgpO1xuXG4gIGN0eC5mb250ID0gJ2JvbGQgMzhweCBMaWxpdGFPbmUsIHNhbnMtc2VyaWYnO1xuICBjdHgubGluZVdpZHRoID0gNztcbiAgY3R4LnN0cm9rZVN0eWxlID0gJyMxNDFjMjgnO1xuICBjb25zdCB0eHQgPSBgJHtvcHRzLmNvc3R9YDtcbiAgY3R4LnN0cm9rZVRleHQodHh0LCBjeCArIDE2LCB5Q29zdCArIDIpO1xuICBjdHguZmlsbFN0eWxlID0gb3B0cy5hZmZvcmRhYmxlID8gJyNmZmZmZmYnIDogJyNmZmI4YjgnO1xuICBjdHguZmlsbFRleHQodHh0LCBjeCArIDE2LCB5Q29zdCArIDIpO1xuXG4gIGlmIChvcHRzLmxhYmVsKSB7XG4gICAgY3R4LmZvbnQgPSAnYm9sZCAyMnB4IFZhcmVsYVJvdW5kLCBzYW5zLXNlcmlmJztcbiAgICBjdHgubGluZVdpZHRoID0gNTtcbiAgICBjdHguc3Ryb2tlVGV4dChvcHRzLmxhYmVsLCBjeCwgMTUwKTtcbiAgICBjdHguZmlsbFN0eWxlID0gJyNmZmZmZmYnO1xuICAgIGN0eC5maWxsVGV4dChvcHRzLmxhYmVsLCBjeCwgMTUwKTtcbiAgfVxufVxuXG5leHBvcnQgZnVuY3Rpb24gY3JlYXRlQ29udGFjdFNoYWRvd01hdGVyaWFsKCk6IFRIUkVFLlNoYWRlck1hdGVyaWFsIHtcbiAgcmV0dXJuIG5ldyBUSFJFRS5TaGFkZXJNYXRlcmlhbCh7XG4gICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgcG9seWdvbk9mZnNldDogdHJ1ZSxcbiAgICBwb2x5Z29uT2Zmc2V0RmFjdG9yOiAtMSxcbiAgICB1bmlmb3JtczogeyB1T3BhY2l0eTogeyB2YWx1ZTogMC40NiB9IH0sXG4gICAgdmVydGV4U2hhZGVyOiBgXG4gICAgICB2YXJ5aW5nIHZlYzIgdlV2O1xuICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICB2VXYgPSB1djtcbiAgICAgICAgZ2xfUG9zaXRpb24gPSBwcm9qZWN0aW9uTWF0cml4ICogbW9kZWxWaWV3TWF0cml4ICogdmVjNChwb3NpdGlvbiwgMS4wKTtcbiAgICAgIH1cbiAgICBgLFxuICAgIGZyYWdtZW50U2hhZGVyOiBgXG4gICAgICB1bmlmb3JtIGZsb2F0IHVPcGFjaXR5O1xuICAgICAgdmFyeWluZyB2ZWMyIHZVdjtcbiAgICAgIHZvaWQgbWFpbigpIHtcbiAgICAgICAgZmxvYXQgZCA9IGxlbmd0aCh2VXYgLSAwLjUpICogMi4wO1xuICAgICAgICBmbG9hdCBhbHBoYSA9ICgxLjAgLSBzbW9vdGhzdGVwKDAuMTgsIDEuMCwgZCkpICogdU9wYWNpdHk7XG4gICAgICAgIGdsX0ZyYWdDb2xvciA9IHZlYzQoMC4wNCwgMC4wNiwgMC4xMCwgYWxwaGEpO1xuICAgICAgfVxuICAgIGAsXG4gIH0pO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gY3JlYXRlV2F0ZXJNYXRlcmlhbCgpOiBUSFJFRS5TaGFkZXJNYXRlcmlhbCB7XG4gIHJldHVybiBuZXcgVEhSRUUuU2hhZGVyTWF0ZXJpYWwoe1xuICAgIHVuaWZvcm1zOiB7XG4gICAgICB1VGltZTogeyB2YWx1ZTogMCB9LFxuICAgICAgdURlZXA6IHsgdmFsdWU6IG5ldyBUSFJFRS5Db2xvcignIzFjOWVlMCcpIH0sXG4gICAgICB1U2hhbGxvdzogeyB2YWx1ZTogbmV3IFRIUkVFLkNvbG9yKCcjNWNlMWZmJykgfSxcbiAgICB9LFxuICAgIHZlcnRleFNoYWRlcjogYFxuICAgICAgdmFyeWluZyB2ZWMyIHZVdjtcbiAgICAgIHZvaWQgbWFpbigpIHtcbiAgICAgICAgdlV2ID0gdXY7XG4gICAgICAgIGdsX1Bvc2l0aW9uID0gcHJvamVjdGlvbk1hdHJpeCAqIG1vZGVsVmlld01hdHJpeCAqIHZlYzQocG9zaXRpb24sIDEuMCk7XG4gICAgICB9XG4gICAgYCxcbiAgICBmcmFnbWVudFNoYWRlcjogYFxuICAgICAgdW5pZm9ybSBmbG9hdCB1VGltZTtcbiAgICAgIHVuaWZvcm0gdmVjMyB1RGVlcDtcbiAgICAgIHVuaWZvcm0gdmVjMyB1U2hhbGxvdztcbiAgICAgIHZhcnlpbmcgdmVjMiB2VXY7XG4gICAgICB2b2lkIG1haW4oKSB7XG4gICAgICAgIGZsb2F0IHcxID0gc2luKHZVdi54ICogMjYuMCArIHVUaW1lICogMi4yICsgc2luKHZVdi55ICogOC4wKSkgKiAwLjUgKyAwLjU7XG4gICAgICAgIGZsb2F0IHcyID0gc2luKHZVdi54ICogMTQuMCAtIHVUaW1lICogMS40ICsgdlV2LnkgKiAxMi4wKSAqIDAuNSArIDAuNTtcbiAgICAgICAgZmxvYXQgZm9hbSA9IHNtb290aHN0ZXAoMC43OCwgMC45NiwgdzEgKiAwLjYgKyB3MiAqIDAuNCk7XG4gICAgICAgIGZsb2F0IGVkZ2UgPSBzbW9vdGhzdGVwKDAuMzUsIDAuNSwgYWJzKHZVdi55IC0gMC41KSk7XG4gICAgICAgIHZlYzMgY29sID0gbWl4KHVEZWVwLCB1U2hhbGxvdywgZm9hbSAqIDAuNDUgKyBlZGdlICogMC4zNSk7XG4gICAgICAgIGdsX0ZyYWdDb2xvciA9IHZlYzQoY29sLCAxLjApO1xuICAgICAgICAjaW5jbHVkZSA8dG9uZW1hcHBpbmdfZnJhZ21lbnQ+XG4gICAgICAgICNpbmNsdWRlIDxjb2xvcnNwYWNlX2ZyYWdtZW50PlxuICAgICAgfVxuICAgIGAsXG4gIH0pO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gY3JlYXRlU2t5RG9tZU1hdGVyaWFsKCk6IFRIUkVFLlNoYWRlck1hdGVyaWFsIHtcbiAgcmV0dXJuIG5ldyBUSFJFRS5TaGFkZXJNYXRlcmlhbCh7XG4gICAgc2lkZTogVEhSRUUuQmFja1NpZGUsXG4gICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgdW5pZm9ybXM6IHtcbiAgICAgIHVaZW5pdGg6IHsgdmFsdWU6IG5ldyBUSFJFRS5Db2xvcignIzJkOGZkOCcpIH0sXG4gICAgICB1SG9yaXpvbjogeyB2YWx1ZTogbmV3IFRIUkVFLkNvbG9yKCcjYmZlOWZmJykgfSxcbiAgICAgIHVHcm91bmQ6IHsgdmFsdWU6IG5ldyBUSFJFRS5Db2xvcignIzczY2MzMycpIH0sXG4gICAgfSxcbiAgICB2ZXJ0ZXhTaGFkZXI6IGBcbiAgICAgIHZhcnlpbmcgdmVjMyB2RGlyO1xuICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICB2RGlyID0gbm9ybWFsaXplKHBvc2l0aW9uKTtcbiAgICAgICAgZ2xfUG9zaXRpb24gPSBwcm9qZWN0aW9uTWF0cml4ICogbW9kZWxWaWV3TWF0cml4ICogdmVjNChwb3NpdGlvbiwgMS4wKTtcbiAgICAgIH1cbiAgICBgLFxuICAgIGZyYWdtZW50U2hhZGVyOiBgXG4gICAgICB1bmlmb3JtIHZlYzMgdVplbml0aDtcbiAgICAgIHVuaWZvcm0gdmVjMyB1SG9yaXpvbjtcbiAgICAgIHVuaWZvcm0gdmVjMyB1R3JvdW5kO1xuICAgICAgdmFyeWluZyB2ZWMzIHZEaXI7XG4gICAgICB2b2lkIG1haW4oKSB7XG4gICAgICAgIGZsb2F0IGggPSBjbGFtcCh2RGlyLnksIC0xLjAsIDEuMCk7XG4gICAgICAgIHZlYzMgY29sID0gaCA+PSAwLjBcbiAgICAgICAgICA/IG1peCh1SG9yaXpvbiwgdVplbml0aCwgcG93KG1heChoLCAwLjAwMDEpLCAwLjYpKVxuICAgICAgICAgIDogbWl4KHVIb3Jpem9uLCB1R3JvdW5kLCBwb3cobWF4KC1oLCAwLjAwMDEpLCAwLjQpKTtcbiAgICAgICAgZ2xfRnJhZ0NvbG9yID0gdmVjNChjb2wsIDEuMCk7XG4gICAgICAgICNpbmNsdWRlIDx0b25lbWFwcGluZ19mcmFnbWVudD5cbiAgICAgICAgI2luY2x1ZGUgPGNvbG9yc3BhY2VfZnJhZ21lbnQ+XG4gICAgICB9XG4gICAgYCxcbiAgfSk7XG59XG4iLCAiaW1wb3J0ICogYXMgVEhSRUUgZnJvbSAndGhyZWUnO1xuaW1wb3J0IFJBUElFUiBmcm9tICdAZGltZm9yZ2UvcmFwaWVyM2QtY29tcGF0JztcbmltcG9ydCB7IGNyZWF0ZUJhcnJlbFRleHR1cmUsIGNyZWF0ZUNyYXRlVGV4dHVyZSB9IGZyb20gJy4vdGV4dHVyZXMnO1xuaW1wb3J0IHR5cGUgeyBXYWxsQUFCQiB9IGZyb20gJy4vd29ybGQnO1xuXG5leHBvcnQgdHlwZSBQcm9wS2luZCA9ICdjcmF0ZScgfCAnYmFycmVsJztcblxuZXhwb3J0IGludGVyZmFjZSBQaHlzaWNzUHJvcCB7XG4gIGlkOiBudW1iZXI7XG4gIGtpbmQ6IFByb3BLaW5kO1xuICBtZXNoOiBUSFJFRS5NZXNoO1xuICBtYXQ6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsO1xuICBib2R5OiBSQVBJRVIuUmlnaWRCb2R5O1xuICBjb2xsaWRlcjogUkFQSUVSLkNvbGxpZGVyO1xuICBocDogbnVtYmVyO1xuICBtYXhIcDogbnVtYmVyO1xuICByYWRpdXM6IG51bWJlcjtcbiAgaGl0Rmxhc2g6IG51bWJlcjtcbiAgZGVzdHJveWVkOiBib29sZWFuO1xufVxuXG5pbnRlcmZhY2UgUGh5c2ljc0RlYnJpcyB7XG4gIG1lc2g6IFRIUkVFLk1lc2g7XG4gIGJvZHk6IFJBUElFUi5SaWdpZEJvZHk7XG4gIGNvbGxpZGVyOiBSQVBJRVIuQ29sbGlkZXI7XG4gIGFnZTogbnVtYmVyO1xuICBtYXhBZ2U6IG51bWJlcjtcbiAgYmFzZVNjYWxlOiBudW1iZXI7XG59XG5cbmNvbnN0IEZJWEVEX0RUID0gMSAvIDYwO1xuY29uc3QgTUFYX0RFQlJJUyA9IDQyO1xuXG5leHBvcnQgY2xhc3MgUGh5c2ljc1dvcmxkIHtcbiAgcHVibGljIHJlYWRvbmx5IGdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHB1YmxpYyByZWFkb25seSBwcm9wczogUGh5c2ljc1Byb3BbXSA9IFtdO1xuICBwcml2YXRlIHdvcmxkITogUkFQSUVSLldvcmxkO1xuICBwcml2YXRlIGRlYnJpczogUGh5c2ljc0RlYnJpc1tdID0gW107XG4gIHByaXZhdGUgc3RhdGljV2FsbENvbGxpZGVyczogUkFQSUVSLkNvbGxpZGVyW10gPSBbXTtcbiAgcHJpdmF0ZSBkeW5hbWljR2F0ZUNvbGxpZGVycyA9IG5ldyBNYXA8c3RyaW5nLCBSQVBJRVIuQ29sbGlkZXI+KCk7XG4gIHByaXZhdGUgYWNjdW11bGF0b3IgPSAwO1xuICBwcml2YXRlIG5leHRQcm9wSWQgPSAxO1xuXG4gIC8vIFNoYXJlZCBnZW9tZXRyaWVzICYgbWF0ZXJpYWxzXG4gIHByaXZhdGUgY3JhdGVHZW8gPSBuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC45MiwgMC45MiwgMC45Mik7XG4gIHByaXZhdGUgYmFycmVsR2VvID0gbmV3IFRIUkVFLkN5bGluZGVyR2VvbWV0cnkoMC40MiwgMC40NCwgMS4wOCwgMTQpO1xuICBwcml2YXRlIGRlYnJpc0dlbyA9IG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgwLjMyLCAwLjMyLCAwLjMyKTtcbiAgcHJpdmF0ZSBjcmF0ZVRleCE6IFRIUkVFLkNhbnZhc1RleHR1cmU7XG4gIHByaXZhdGUgYmFycmVsVGV4ITogVEhSRUUuQ2FudmFzVGV4dHVyZTtcbiAgcHJpdmF0ZSBkZWJyaXNHcmVlbk1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweDI2YzczNiwgcm91Z2huZXNzOiAwLjU1IH0pO1xuICBwcml2YXRlIGRlYnJpc0RhcmtHcmVlbk1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweDE1N2EyOCwgcm91Z2huZXNzOiAwLjYgfSk7XG4gIHByaXZhdGUgZGVicmlzV29vZE1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweGM5ODQzZSwgcm91Z2huZXNzOiAwLjY1IH0pO1xuICBwcml2YXRlIGRlYnJpc1N0ZWVsTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4ZDkzNTJiLCByb3VnaG5lc3M6IDAuNCwgbWV0YWxuZXNzOiAwLjM1IH0pO1xuXG4gIHB1YmxpYyBhc3luYyBpbml0KCk6IFByb21pc2U8dm9pZD4ge1xuICAgIGF3YWl0IFJBUElFUi5pbml0KCk7XG4gICAgdGhpcy53b3JsZCA9IG5ldyBSQVBJRVIuV29ybGQoeyB4OiAwLCB5OiAtMTguNSwgejogMCB9KTtcbiAgICB0aGlzLmNyYXRlVGV4ID0gY3JlYXRlQ3JhdGVUZXh0dXJlKCk7XG4gICAgdGhpcy5iYXJyZWxUZXggPSBjcmVhdGVCYXJyZWxUZXh0dXJlKCk7XG5cbiAgICAvLyBJbmZpbml0ZS1saWtlIGZsYXQgZ3JvdW5kIHNsYWIgY29sbGlkZXJcbiAgICBjb25zdCBncm91bmREZXNjID0gUkFQSUVSLkNvbGxpZGVyRGVzYy5jdWJvaWQoOTAsIDAuNSwgOTApLnNldFRyYW5zbGF0aW9uKDAsIC0wLjUsIDApO1xuICAgIGdyb3VuZERlc2Muc2V0RnJpY3Rpb24oMC43NSk7XG4gICAgZ3JvdW5kRGVzYy5zZXRSZXN0aXR1dGlvbigwLjI1KTtcbiAgICB0aGlzLndvcmxkLmNyZWF0ZUNvbGxpZGVyKGdyb3VuZERlc2MpO1xuICB9XG5cbiAgcHVibGljIHN5bmNTdGF0aWNXYWxscyh3YWxsczogV2FsbEFBQkJbXSk6IHZvaWQge1xuICAgIGZvciAoY29uc3QgYyBvZiB0aGlzLnN0YXRpY1dhbGxDb2xsaWRlcnMpIHtcbiAgICAgIHRoaXMud29ybGQucmVtb3ZlQ29sbGlkZXIoYywgZmFsc2UpO1xuICAgIH1cbiAgICB0aGlzLnN0YXRpY1dhbGxDb2xsaWRlcnMubGVuZ3RoID0gMDtcblxuICAgIGZvciAoY29uc3QgdyBvZiB3YWxscykge1xuICAgICAgY29uc3QgaHggPSBNYXRoLm1heCgwLjEsICh3Lm1heFggLSB3Lm1pblgpICogMC41KTtcbiAgICAgIGNvbnN0IGh6ID0gTWF0aC5tYXgoMC4xLCAody5tYXhaIC0gdy5taW5aKSAqIDAuNSk7XG4gICAgICBjb25zdCBjeCA9ICh3Lm1pblggKyB3Lm1heFgpICogMC41O1xuICAgICAgY29uc3QgY3ogPSAody5taW5aICsgdy5tYXhaKSAqIDAuNTtcbiAgICAgIGNvbnN0IGNvbCA9IHRoaXMud29ybGQuY3JlYXRlQ29sbGlkZXIoXG4gICAgICAgIFJBUElFUi5Db2xsaWRlckRlc2MuY3Vib2lkKGh4LCAxLjQsIGh6KS5zZXRUcmFuc2xhdGlvbihjeCwgMS40LCBjeikuc2V0UmVzdGl0dXRpb24oMC4zKVxuICAgICAgKTtcbiAgICAgIHRoaXMuc3RhdGljV2FsbENvbGxpZGVycy5wdXNoKGNvbCk7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHNldER5bmFtaWNCYXJyaWVyKGtleTogc3RyaW5nLCBhYWJiOiBXYWxsQUFCQiB8IG51bGwpOiB2b2lkIHtcbiAgICBjb25zdCBleGlzdGluZyA9IHRoaXMuZHluYW1pY0dhdGVDb2xsaWRlcnMuZ2V0KGtleSk7XG4gICAgaWYgKGV4aXN0aW5nKSB7XG4gICAgICB0aGlzLndvcmxkLnJlbW92ZUNvbGxpZGVyKGV4aXN0aW5nLCBmYWxzZSk7XG4gICAgICB0aGlzLmR5bmFtaWNHYXRlQ29sbGlkZXJzLmRlbGV0ZShrZXkpO1xuICAgIH1cbiAgICBpZiAoYWFiYikge1xuICAgICAgY29uc3QgaHggPSBNYXRoLm1heCgwLjEsIChhYWJiLm1heFggLSBhYWJiLm1pblgpICogMC41KTtcbiAgICAgIGNvbnN0IGh6ID0gTWF0aC5tYXgoMC4xLCAoYWFiYi5tYXhaIC0gYWFiYi5taW5aKSAqIDAuNSk7XG4gICAgICBjb25zdCBjeCA9IChhYWJiLm1pblggKyBhYWJiLm1heFgpICogMC41O1xuICAgICAgY29uc3QgY3ogPSAoYWFiYi5taW5aICsgYWFiYi5tYXhaKSAqIDAuNTtcbiAgICAgIGNvbnN0IGNvbCA9IHRoaXMud29ybGQuY3JlYXRlQ29sbGlkZXIoXG4gICAgICAgIFJBUElFUi5Db2xsaWRlckRlc2MuY3Vib2lkKGh4LCAxLjQsIGh6KS5zZXRUcmFuc2xhdGlvbihjeCwgMS40LCBjeikuc2V0UmVzdGl0dXRpb24oMC4zKVxuICAgICAgKTtcbiAgICAgIHRoaXMuZHluYW1pY0dhdGVDb2xsaWRlcnMuc2V0KGtleSwgY29sKTtcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgc3Bhd25Qcm9wKGtpbmQ6IFByb3BLaW5kLCB4OiBudW1iZXIsIHo6IG51bWJlcik6IFBoeXNpY3NQcm9wIHtcbiAgICBjb25zdCBpc0JhcnJlbCA9IGtpbmQgPT09ICdiYXJyZWwnO1xuICAgIGNvbnN0IHkgPSBpc0JhcnJlbCA/IDAuNTUgOiAwLjQ3O1xuXG4gICAgY29uc3QgbWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgIG1hcDogaXNCYXJyZWwgPyB0aGlzLmJhcnJlbFRleCA6IHRoaXMuY3JhdGVUZXgsXG4gICAgICByb3VnaG5lc3M6IGlzQmFycmVsID8gMC40MiA6IDAuNzIsXG4gICAgICBtZXRhbG5lc3M6IGlzQmFycmVsID8gMC4zNSA6IDAuMDQsXG4gICAgfSk7XG4gICAgY29uc3QgbWVzaCA9IG5ldyBUSFJFRS5NZXNoKGlzQmFycmVsID8gdGhpcy5iYXJyZWxHZW8gOiB0aGlzLmNyYXRlR2VvLCBtYXQpO1xuICAgIG1lc2gucG9zaXRpb24uc2V0KHgsIHksIHopO1xuICAgIG1lc2guY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgbWVzaC5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgICB0aGlzLmdyb3VwLmFkZChtZXNoKTtcblxuICAgIGNvbnN0IGJvZHlEZXNjID0gUkFQSUVSLlJpZ2lkQm9keURlc2MuZHluYW1pYygpXG4gICAgICAuc2V0VHJhbnNsYXRpb24oeCwgeSwgeilcbiAgICAgIC5zZXRMaW5lYXJEYW1waW5nKDIuNilcbiAgICAgIC5zZXRBbmd1bGFyRGFtcGluZygyLjgpO1xuICAgIGNvbnN0IGJvZHkgPSB0aGlzLndvcmxkLmNyZWF0ZVJpZ2lkQm9keShib2R5RGVzYyk7XG5cbiAgICBjb25zdCBjb2xEZXNjID0gaXNCYXJyZWxcbiAgICAgID8gUkFQSUVSLkNvbGxpZGVyRGVzYy5jeWxpbmRlcigwLjU0LCAwLjQzKS5zZXREZW5zaXR5KDEuNCkuc2V0RnJpY3Rpb24oMC42NSkuc2V0UmVzdGl0dXRpb24oMC4yMilcbiAgICAgIDogUkFQSUVSLkNvbGxpZGVyRGVzYy5jdWJvaWQoMC40NiwgMC40NiwgMC40Nikuc2V0RGVuc2l0eSgxLjEpLnNldEZyaWN0aW9uKDAuNykuc2V0UmVzdGl0dXRpb24oMC4yKTtcbiAgICBjb25zdCBjb2xsaWRlciA9IHRoaXMud29ybGQuY3JlYXRlQ29sbGlkZXIoY29sRGVzYywgYm9keSk7XG5cbiAgICBjb25zdCBwcm9wOiBQaHlzaWNzUHJvcCA9IHtcbiAgICAgIGlkOiB0aGlzLm5leHRQcm9wSWQrKyxcbiAgICAgIGtpbmQsXG4gICAgICBtZXNoLFxuICAgICAgbWF0LFxuICAgICAgYm9keSxcbiAgICAgIGNvbGxpZGVyLFxuICAgICAgaHA6IGlzQmFycmVsID8gMjggOiAzNCxcbiAgICAgIG1heEhwOiBpc0JhcnJlbCA/IDI4IDogMzQsXG4gICAgICByYWRpdXM6IGlzQmFycmVsID8gMC40OCA6IDAuNTYsXG4gICAgICBoaXRGbGFzaDogMCxcbiAgICAgIGRlc3Ryb3llZDogZmFsc2UsXG4gICAgfTtcbiAgICB0aGlzLnByb3BzLnB1c2gocHJvcCk7XG4gICAgcmV0dXJuIHByb3A7XG4gIH1cblxuICBwdWJsaWMgc3Bhd25Jbml0aWFsUHJvcHMoKTogdm9pZCB7XG4gICAgdGhpcy5jbGVhclByb3BzKCk7XG4gICAgLy8gQWxvbmcgdGhlIEVzY2FwZSBTdHJlZXQgKG91dHNpZGUgc291dGgpXG4gICAgdGhpcy5zcGF3blByb3AoJ2NyYXRlJywgLTIuNiwgMTMuNSk7XG4gICAgdGhpcy5zcGF3blByb3AoJ2NyYXRlJywgMi44LCAxMS4yKTtcbiAgICB0aGlzLnNwYXduUHJvcCgnYmFycmVsJywgLTIuNSwgOS4yKTtcblxuICAgIC8vIEluc2lkZSBSb29tIDEgKFNtYWxsIFNhZmUgUm9vbSlcbiAgICB0aGlzLnNwYXduUHJvcCgnY3JhdGUnLCAtNC44LCAzLjYpO1xuICAgIHRoaXMuc3Bhd25Qcm9wKCdjcmF0ZScsIC00LjYsIDIuNSk7XG4gICAgdGhpcy5zcGF3blByb3AoJ2JhcnJlbCcsIDMuNCwgLTMuMik7XG4gICAgdGhpcy5zcGF3blByb3AoJ2NyYXRlJywgLTIuNCwgLTEuMik7XG5cbiAgICAvLyBJbnNpZGUgUm9vbSAyIChBcnNlbmFsIFJvb20pXG4gICAgdGhpcy5zcGF3blByb3AoJ2NyYXRlJywgOC4yLCAtMS42KTtcbiAgICB0aGlzLnNwYXduUHJvcCgnYmFycmVsJywgMTUuMiwgLTEuOCk7XG4gICAgdGhpcy5zcGF3blByb3AoJ2NyYXRlJywgMTUuNCwgMS44KTtcbiAgICB0aGlzLnNwYXduUHJvcCgnYmFycmVsJywgMTIuMiwgLTEuNCk7XG4gIH1cblxuICBwdWJsaWMgcHVzaFByb3BzRnJvbUNpcmNsZShjeDogbnVtYmVyLCBjejogbnVtYmVyLCByYWRpdXM6IG51bWJlciwgcHVzaFN0cmVuZ3RoOiBudW1iZXIpOiB2b2lkIHtcbiAgICBmb3IgKGNvbnN0IHAgb2YgdGhpcy5wcm9wcykge1xuICAgICAgaWYgKHAuZGVzdHJveWVkKSBjb250aW51ZTtcbiAgICAgIGNvbnN0IHQgPSBwLmJvZHkudHJhbnNsYXRpb24oKTtcbiAgICAgIGNvbnN0IGR4ID0gdC54IC0gY3g7XG4gICAgICBjb25zdCBkeiA9IHQueiAtIGN6O1xuICAgICAgY29uc3QgbWluRCA9IHJhZGl1cyArIHAucmFkaXVzO1xuICAgICAgY29uc3QgZFNxID0gZHggKiBkeCArIGR6ICogZHo7XG4gICAgICBpZiAoZFNxID4gMC4wMDAxICYmIGRTcSA8IG1pbkQgKiBtaW5EKSB7XG4gICAgICAgIGNvbnN0IGQgPSBNYXRoLnNxcnQoZFNxKTtcbiAgICAgICAgY29uc3QgbnggPSBkeCAvIGQ7XG4gICAgICAgIGNvbnN0IG56ID0gZHogLyBkO1xuICAgICAgICBjb25zdCBvdmVybGFwID0gbWluRCAtIGQ7XG4gICAgICAgIHAuYm9keS5hcHBseUltcHVsc2UoeyB4OiBueCAqIHB1c2hTdHJlbmd0aCAqICgwLjQgKyBvdmVybGFwICogMi4yKSwgeTogMC4zLCB6OiBueiAqIHB1c2hTdHJlbmd0aCAqICgwLjQgKyBvdmVybGFwICogMi4yKSB9LCB0cnVlKTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBwdWJsaWMgZGFtYWdlUHJvcChcbiAgICBwcm9wOiBQaHlzaWNzUHJvcCxcbiAgICBkbWc6IG51bWJlcixcbiAgICBpbXB1bHNlWDogbnVtYmVyLFxuICAgIGltcHVsc2VaOiBudW1iZXJcbiAgKTogeyBkZXN0cm95ZWQ6IGJvb2xlYW47IHg6IG51bWJlcjsgejogbnVtYmVyOyBraW5kOiBQcm9wS2luZCB9IHtcbiAgICBpZiAocHJvcC5kZXN0cm95ZWQpIHJldHVybiB7IGRlc3Ryb3llZDogZmFsc2UsIHg6IDAsIHo6IDAsIGtpbmQ6IHByb3Aua2luZCB9O1xuICAgIHByb3AuaHAgLT0gZG1nO1xuICAgIHByb3AuaGl0Rmxhc2ggPSAxLjA7XG4gICAgcHJvcC5ib2R5LmFwcGx5SW1wdWxzZSh7IHg6IGltcHVsc2VYLCB5OiAxLjIsIHo6IGltcHVsc2VaIH0sIHRydWUpO1xuICAgIHByb3AuYm9keS5hcHBseVRvcnF1ZUltcHVsc2UoXG4gICAgICB7IHg6IChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDEuNCwgeTogKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMS40LCB6OiAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAxLjQgfSxcbiAgICAgIHRydWVcbiAgICApO1xuXG4gICAgaWYgKHByb3AuaHAgPD0gMCkge1xuICAgICAgcHJvcC5kZXN0cm95ZWQgPSB0cnVlO1xuICAgICAgY29uc3QgdCA9IHByb3AuYm9keS50cmFuc2xhdGlvbigpO1xuICAgICAgdGhpcy5zcGF3bkRlYnJpc0J1cnN0KFxuICAgICAgICB0LngsXG4gICAgICAgIHQueSxcbiAgICAgICAgdC56LFxuICAgICAgICBwcm9wLmtpbmQgPT09ICdiYXJyZWwnID8gJ3N0ZWVsJyA6ICd3b29kJyxcbiAgICAgICAgcHJvcC5raW5kID09PSAnYmFycmVsJyA/IDYgOiA1LFxuICAgICAgICBpbXB1bHNlWCAqIDAuNSxcbiAgICAgICAgaW1wdWxzZVogKiAwLjVcbiAgICAgICk7XG4gICAgICB0aGlzLmdyb3VwLnJlbW92ZShwcm9wLm1lc2gpO1xuICAgICAgcHJvcC5tYXQuZGlzcG9zZSgpO1xuICAgICAgdGhpcy53b3JsZC5yZW1vdmVSaWdpZEJvZHkocHJvcC5ib2R5KTtcbiAgICAgIHJldHVybiB7IGRlc3Ryb3llZDogdHJ1ZSwgeDogdC54LCB6OiB0LnosIGtpbmQ6IHByb3Aua2luZCB9O1xuICAgIH1cbiAgICByZXR1cm4geyBkZXN0cm95ZWQ6IGZhbHNlLCB4OiAwLCB6OiAwLCBraW5kOiBwcm9wLmtpbmQgfTtcbiAgfVxuXG4gIHB1YmxpYyBhcHBseUV4cGxvc2lvbkltcHVsc2UoeDogbnVtYmVyLCB6OiBudW1iZXIsIHJhZGl1czogbnVtYmVyLCBzdHJlbmd0aDogbnVtYmVyKTogdm9pZCB7XG4gICAgZm9yIChjb25zdCBwIG9mIHRoaXMucHJvcHMpIHtcbiAgICAgIGlmIChwLmRlc3Ryb3llZCkgY29udGludWU7XG4gICAgICBjb25zdCB0ID0gcC5ib2R5LnRyYW5zbGF0aW9uKCk7XG4gICAgICBjb25zdCBkeCA9IHQueCAtIHg7XG4gICAgICBjb25zdCBkeiA9IHQueiAtIHo7XG4gICAgICBjb25zdCBkID0gTWF0aC5oeXBvdChkeCwgZHopO1xuICAgICAgaWYgKGQgPCByYWRpdXMgJiYgZCA+IDAuMDUpIHtcbiAgICAgICAgY29uc3QgZmFsbG9mZiA9IDEgLSBkIC8gcmFkaXVzO1xuICAgICAgICBwLmJvZHkuYXBwbHlJbXB1bHNlKFxuICAgICAgICAgIHsgeDogKGR4IC8gZCkgKiBzdHJlbmd0aCAqIGZhbGxvZmYsIHk6IDQuNSAqIGZhbGxvZmYsIHo6IChkeiAvIGQpICogc3RyZW5ndGggKiBmYWxsb2ZmIH0sXG4gICAgICAgICAgdHJ1ZVxuICAgICAgICApO1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyBzcGF3bkRlYnJpc0J1cnN0KFxuICAgIHg6IG51bWJlcixcbiAgICB5OiBudW1iZXIsXG4gICAgejogbnVtYmVyLFxuICAgIHN0eWxlOiAnem9tYmllJyB8ICdicnV0ZScgfCAnd29vZCcgfCAnc3RlZWwnLFxuICAgIGNvdW50OiBudW1iZXIsXG4gICAgZGlyWCA9IDAsXG4gICAgZGlyWiA9IDBcbiAgKTogdm9pZCB7XG4gICAgY29uc3QgbWF0ID1cbiAgICAgIHN0eWxlID09PSAnYnJ1dGUnXG4gICAgICAgID8gdGhpcy5kZWJyaXNEYXJrR3JlZW5NYXRcbiAgICAgICAgOiBzdHlsZSA9PT0gJ3pvbWJpZSdcbiAgICAgICAgICA/IHRoaXMuZGVicmlzR3JlZW5NYXRcbiAgICAgICAgICA6IHN0eWxlID09PSAnd29vZCdcbiAgICAgICAgICAgID8gdGhpcy5kZWJyaXNXb29kTWF0XG4gICAgICAgICAgICA6IHRoaXMuZGVicmlzU3RlZWxNYXQ7XG5cbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IGNvdW50OyBpKyspIHtcbiAgICAgIGlmICh0aGlzLmRlYnJpcy5sZW5ndGggPj0gTUFYX0RFQlJJUykge1xuICAgICAgICBjb25zdCBvbGRlc3QgPSB0aGlzLmRlYnJpcy5zaGlmdCgpITtcbiAgICAgICAgdGhpcy5ncm91cC5yZW1vdmUob2xkZXN0Lm1lc2gpO1xuICAgICAgICB0aGlzLndvcmxkLnJlbW92ZVJpZ2lkQm9keShvbGRlc3QuYm9keSk7XG4gICAgICB9XG5cbiAgICAgIGNvbnN0IHNjYWxlID0gKHN0eWxlID09PSAnYnJ1dGUnID8gMS4yNSA6IDAuODUpICogKDAuNzIgKyBNYXRoLnJhbmRvbSgpICogMC41NSk7XG4gICAgICBjb25zdCBtZXNoID0gbmV3IFRIUkVFLk1lc2godGhpcy5kZWJyaXNHZW8sIG1hdCk7XG4gICAgICBtZXNoLnNjYWxlLnNldFNjYWxhcihzY2FsZSk7XG4gICAgICBtZXNoLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgbWVzaC5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcblxuICAgICAgY29uc3Qgb3ggPSB4ICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMC41NTtcbiAgICAgIGNvbnN0IG95ID0gTWF0aC5tYXgoMC4zLCB5ICsgTWF0aC5yYW5kb20oKSAqIDAuNzUpO1xuICAgICAgY29uc3Qgb3ogPSB6ICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMC41NTtcbiAgICAgIG1lc2gucG9zaXRpb24uc2V0KG94LCBveSwgb3opO1xuICAgICAgdGhpcy5ncm91cC5hZGQobWVzaCk7XG5cbiAgICAgIGNvbnN0IGJvZHkgPSB0aGlzLndvcmxkLmNyZWF0ZVJpZ2lkQm9keShcbiAgICAgICAgUkFQSUVSLlJpZ2lkQm9keURlc2MuZHluYW1pYygpXG4gICAgICAgICAgLnNldFRyYW5zbGF0aW9uKG94LCBveSwgb3opXG4gICAgICAgICAgLnNldExpbmVhckRhbXBpbmcoMC41NSlcbiAgICAgICAgICAuc2V0QW5ndWxhckRhbXBpbmcoMC42KVxuICAgICAgKTtcbiAgICAgIGNvbnN0IGhhbGYgPSAwLjE2ICogc2NhbGU7XG4gICAgICBjb25zdCBjb2xsaWRlciA9IHRoaXMud29ybGQuY3JlYXRlQ29sbGlkZXIoXG4gICAgICAgIFJBUElFUi5Db2xsaWRlckRlc2MuY3Vib2lkKGhhbGYsIGhhbGYsIGhhbGYpLnNldERlbnNpdHkoMC45KS5zZXRSZXN0aXR1dGlvbigwLjQ1KS5zZXRGcmljdGlvbigwLjYpLFxuICAgICAgICBib2R5XG4gICAgICApO1xuXG4gICAgICBjb25zdCBhbmcgPSBNYXRoLnJhbmRvbSgpICogTWF0aC5QSSAqIDI7XG4gICAgICBjb25zdCBzcGQgPSAyLjUgKyBNYXRoLnJhbmRvbSgpICogNC41O1xuICAgICAgYm9keS5zZXRMaW52ZWwoXG4gICAgICAgIHtcbiAgICAgICAgICB4OiBNYXRoLmNvcyhhbmcpICogc3BkICsgZGlyWCAqIDEuNCxcbiAgICAgICAgICB5OiAzLjggKyBNYXRoLnJhbmRvbSgpICogNC40LFxuICAgICAgICAgIHo6IE1hdGguc2luKGFuZykgKiBzcGQgKyBkaXJaICogMS40LFxuICAgICAgICB9LFxuICAgICAgICB0cnVlXG4gICAgICApO1xuICAgICAgYm9keS5zZXRBbmd2ZWwoXG4gICAgICAgIHtcbiAgICAgICAgICB4OiAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAxNCxcbiAgICAgICAgICB5OiAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAxNCxcbiAgICAgICAgICB6OiAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAxNCxcbiAgICAgICAgfSxcbiAgICAgICAgdHJ1ZVxuICAgICAgKTtcblxuICAgICAgdGhpcy5kZWJyaXMucHVzaCh7XG4gICAgICAgIG1lc2gsXG4gICAgICAgIGJvZHksXG4gICAgICAgIGNvbGxpZGVyLFxuICAgICAgICBhZ2U6IDAsXG4gICAgICAgIG1heEFnZTogMi4wICsgTWF0aC5yYW5kb20oKSAqIDAuOSxcbiAgICAgICAgYmFzZVNjYWxlOiBzY2FsZSxcbiAgICAgIH0pO1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyBzdGVwKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICB0aGlzLmFjY3VtdWxhdG9yID0gTWF0aC5taW4odGhpcy5hY2N1bXVsYXRvciArIGR0LCBGSVhFRF9EVCAqIDQpO1xuICAgIHdoaWxlICh0aGlzLmFjY3VtdWxhdG9yID49IEZJWEVEX0RUKSB7XG4gICAgICB0aGlzLndvcmxkLnN0ZXAoKTtcbiAgICAgIHRoaXMuYWNjdW11bGF0b3IgLT0gRklYRURfRFQ7XG4gICAgfVxuXG4gICAgLy8gU3luYyBwcm9wc1xuICAgIGZvciAobGV0IGkgPSB0aGlzLnByb3BzLmxlbmd0aCAtIDE7IGkgPj0gMDsgaS0tKSB7XG4gICAgICBjb25zdCBwID0gdGhpcy5wcm9wc1tpXTtcbiAgICAgIGlmIChwLmRlc3Ryb3llZCkge1xuICAgICAgICB0aGlzLnByb3BzLnNwbGljZShpLCAxKTtcbiAgICAgICAgY29udGludWU7XG4gICAgICB9XG4gICAgICBjb25zdCB0ID0gcC5ib2R5LnRyYW5zbGF0aW9uKCk7XG4gICAgICBjb25zdCBxID0gcC5ib2R5LnJvdGF0aW9uKCk7XG4gICAgICBwLm1lc2gucG9zaXRpb24uc2V0KHQueCwgdC55LCB0LnopO1xuICAgICAgcC5tZXNoLnF1YXRlcm5pb24uc2V0KHEueCwgcS55LCBxLnosIHEudyk7XG5cbiAgICAgIGlmIChwLmhpdEZsYXNoID4gMCkge1xuICAgICAgICBwLmhpdEZsYXNoID0gTWF0aC5tYXgoMCwgcC5oaXRGbGFzaCAtIGR0ICogNik7XG4gICAgICAgIHAubWF0LmVtaXNzaXZlLnNldEhleCgweGZmZmZmZik7XG4gICAgICAgIHAubWF0LmVtaXNzaXZlSW50ZW5zaXR5ID0gcC5oaXRGbGFzaCAqIDAuNztcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBTeW5jIHBoeXNpY3MgZGVicmlzXG4gICAgZm9yIChsZXQgaSA9IHRoaXMuZGVicmlzLmxlbmd0aCAtIDE7IGkgPj0gMDsgaS0tKSB7XG4gICAgICBjb25zdCBkID0gdGhpcy5kZWJyaXNbaV07XG4gICAgICBkLmFnZSArPSBkdDtcbiAgICAgIGlmIChkLmFnZSA+PSBkLm1heEFnZSkge1xuICAgICAgICB0aGlzLmdyb3VwLnJlbW92ZShkLm1lc2gpO1xuICAgICAgICB0aGlzLndvcmxkLnJlbW92ZVJpZ2lkQm9keShkLmJvZHkpO1xuICAgICAgICB0aGlzLmRlYnJpcy5zcGxpY2UoaSwgMSk7XG4gICAgICAgIGNvbnRpbnVlO1xuICAgICAgfVxuICAgICAgY29uc3QgdCA9IGQuYm9keS50cmFuc2xhdGlvbigpO1xuICAgICAgY29uc3QgcSA9IGQuYm9keS5yb3RhdGlvbigpO1xuICAgICAgZC5tZXNoLnBvc2l0aW9uLnNldCh0LngsIHQueSwgdC56KTtcbiAgICAgIGQubWVzaC5xdWF0ZXJuaW9uLnNldChxLngsIHEueSwgcS56LCBxLncpO1xuXG4gICAgICAvLyBTaHJpbmsgZ2VudGx5IGluIGZpbmFsIDAuNXNcbiAgICAgIGlmIChkLmFnZSA+IGQubWF4QWdlIC0gMC41KSB7XG4gICAgICAgIGNvbnN0IGsgPSBNYXRoLm1heCgwLjA1LCAoZC5tYXhBZ2UgLSBkLmFnZSkgLyAwLjUpO1xuICAgICAgICBkLm1lc2guc2NhbGUuc2V0U2NhbGFyKGQuYmFzZVNjYWxlICogayk7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgcHVibGljIGNsZWFyUHJvcHMoKTogdm9pZCB7XG4gICAgZm9yIChjb25zdCBwIG9mIHRoaXMucHJvcHMpIHtcbiAgICAgIGlmICghcC5kZXN0cm95ZWQpIHtcbiAgICAgICAgdGhpcy5ncm91cC5yZW1vdmUocC5tZXNoKTtcbiAgICAgICAgcC5tYXQuZGlzcG9zZSgpO1xuICAgICAgICB0aGlzLndvcmxkLnJlbW92ZVJpZ2lkQm9keShwLmJvZHkpO1xuICAgICAgfVxuICAgIH1cbiAgICB0aGlzLnByb3BzLmxlbmd0aCA9IDA7XG5cbiAgICBmb3IgKGNvbnN0IGQgb2YgdGhpcy5kZWJyaXMpIHtcbiAgICAgIHRoaXMuZ3JvdXAucmVtb3ZlKGQubWVzaCk7XG4gICAgICB0aGlzLndvcmxkLnJlbW92ZVJpZ2lkQm9keShkLmJvZHkpO1xuICAgIH1cbiAgICB0aGlzLmRlYnJpcy5sZW5ndGggPSAwO1xuICB9XG59XG4iLCAiaW1wb3J0ICogYXMgVEhSRUUgZnJvbSAndGhyZWUnO1xuXG5leHBvcnQgaW50ZXJmYWNlIFdhcm11cE9wdGlvbnMge1xuICByZW5kZXJlcjogVEhSRUUuV2ViR0xSZW5kZXJlcjtcbiAgc2NlbmU6IFRIUkVFLlNjZW5lO1xuICBjYW1lcmE6IFRIUkVFLkNhbWVyYTtcbiAgZGVmZXJyZWRPYmplY3RzPzogVEhSRUUuT2JqZWN0M0RbXTtcbiAgdGV4dHVyZXM/OiBUSFJFRS5UZXh0dXJlW107XG59XG5cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiB3YXJtdXBTaGFkZXJzKHtcbiAgcmVuZGVyZXIsXG4gIHNjZW5lLFxuICBjYW1lcmEsXG4gIGRlZmVycmVkT2JqZWN0cyA9IFtdLFxuICB0ZXh0dXJlcyA9IFtdLFxufTogV2FybXVwT3B0aW9ucyk6IFByb21pc2U8dm9pZD4ge1xuICBjb25zdCBzYXZlZFN0YXRlOiBBcnJheTx7XG4gICAgb2JqOiBUSFJFRS5PYmplY3QzRDtcbiAgICB2aXNpYmxlOiBib29sZWFuO1xuICAgIGZydXN0dW1DdWxsZWQ6IGJvb2xlYW47XG4gIH0+ID0gW107XG5cbiAgY29uc3QgbGl2ZVZpc2libGVMaWdodHMgPSBuZXcgU2V0PFRIUkVFLkxpZ2h0PigpO1xuICBzY2VuZS50cmF2ZXJzZVZpc2libGUoKG9iaikgPT4ge1xuICAgIGlmIChvYmogaW5zdGFuY2VvZiBUSFJFRS5MaWdodCkgbGl2ZVZpc2libGVMaWdodHMuYWRkKG9iaik7XG4gIH0pO1xuXG4gIGNvbnN0IHN0YWdpbmdHcm91cCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICBzdGFnaW5nR3JvdXAubmFtZSA9ICdfU2hhZGVyV2FybXVwU3RhZ2luZyc7XG4gIGZvciAoY29uc3Qgb2JqIG9mIGRlZmVycmVkT2JqZWN0cykge1xuICAgIGlmICghb2JqLnBhcmVudCkgc3RhZ2luZ0dyb3VwLmFkZChvYmopO1xuICB9XG4gIGlmIChzdGFnaW5nR3JvdXAuY2hpbGRyZW4ubGVuZ3RoID4gMCkgc2NlbmUuYWRkKHN0YWdpbmdHcm91cCk7XG5cbiAgdHJ5IHtcbiAgICBzY2VuZS50cmF2ZXJzZSgob2JqKSA9PiB7XG4gICAgICBpZiAob2JqIGluc3RhbmNlb2YgVEhSRUUuTGlnaHQpIHtcbiAgICAgICAgaWYgKG9iai52aXNpYmxlICYmICFsaXZlVmlzaWJsZUxpZ2h0cy5oYXMob2JqKSkge1xuICAgICAgICAgIHNhdmVkU3RhdGUucHVzaCh7IG9iaiwgdmlzaWJsZTogb2JqLnZpc2libGUsIGZydXN0dW1DdWxsZWQ6IG9iai5mcnVzdHVtQ3VsbGVkIH0pO1xuICAgICAgICAgIG9iai52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgaWYgKG9iaiBpbnN0YW5jZW9mIFRIUkVFLkNhbWVyYSkgcmV0dXJuO1xuICAgICAgaWYgKCFvYmoudmlzaWJsZSB8fCBvYmouZnJ1c3R1bUN1bGxlZCkge1xuICAgICAgICBzYXZlZFN0YXRlLnB1c2goeyBvYmosIHZpc2libGU6IG9iai52aXNpYmxlLCBmcnVzdHVtQ3VsbGVkOiBvYmouZnJ1c3R1bUN1bGxlZCB9KTtcbiAgICAgICAgb2JqLnZpc2libGUgPSB0cnVlO1xuICAgICAgICBvYmouZnJ1c3R1bUN1bGxlZCA9IGZhbHNlO1xuICAgICAgfVxuICAgIH0pO1xuXG4gICAgZm9yIChjb25zdCB0ZXggb2YgdGV4dHVyZXMpIHJlbmRlcmVyLmluaXRUZXh0dXJlKHRleCk7XG4gICAgYXdhaXQgcmVuZGVyZXIuY29tcGlsZUFzeW5jKHNjZW5lLCBjYW1lcmEpO1xuICAgIHJlbmRlcmVyLnJlbmRlcihzY2VuZSwgY2FtZXJhKTtcbiAgICBhd2FpdCBuZXcgUHJvbWlzZTx2b2lkPigocmVzb2x2ZSkgPT4gcmVxdWVzdEFuaW1hdGlvbkZyYW1lKCgpID0+IHJlc29sdmUoKSkpO1xuICB9IGZpbmFsbHkge1xuICAgIGZvciAoY29uc3QgZW50cnkgb2Ygc2F2ZWRTdGF0ZSkge1xuICAgICAgZW50cnkub2JqLnZpc2libGUgPSBlbnRyeS52aXNpYmxlO1xuICAgICAgZW50cnkub2JqLmZydXN0dW1DdWxsZWQgPSBlbnRyeS5mcnVzdHVtQ3VsbGVkO1xuICAgIH1cbiAgICBpZiAoc3RhZ2luZ0dyb3VwLnBhcmVudCkge1xuICAgICAgZm9yIChjb25zdCBjaGlsZCBvZiBbLi4uc3RhZ2luZ0dyb3VwLmNoaWxkcmVuXSkgc3RhZ2luZ0dyb3VwLnJlbW92ZShjaGlsZCk7XG4gICAgICBzY2VuZS5yZW1vdmUoc3RhZ2luZ0dyb3VwKTtcbiAgICB9XG4gIH1cbn1cbiIsICJpbXBvcnQgKiBhcyBUSFJFRSBmcm9tICd0aHJlZSc7XG5pbXBvcnQgeyBXRUFQT05TLCB0eXBlIEdhbWVTdGF0ZVNuYXBzaG90LCB0eXBlIFdlYXBvbkRlZiwgdHlwZSBXZWFwb25JZCB9IGZyb20gJy4vdHlwZXMnO1xuaW1wb3J0IHsgQVJTRU5BTF9VTkxPQ0tfQ09TVCB9IGZyb20gJy4vd29ybGQnO1xuXG5pbnRlcmZhY2UgRmxvYXRpbmdQb3B1cCB7XG4gIGVsOiBIVE1MRGl2RWxlbWVudDtcbiAgd3g6IG51bWJlcjtcbiAgd3k6IG51bWJlcjtcbiAgd3o6IG51bWJlcjtcbiAgYWdlOiBudW1iZXI7XG4gIG1heEFnZTogbnVtYmVyO1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIFVJQ2FsbGJhY2tzIHtcbiAgb25TdGFydDogKCkgPT4gdm9pZDtcbiAgb25SZXN0YXJ0OiAoKSA9PiB2b2lkO1xuICBvblRvZ2dsZU11dGU6ICgpID0+IGJvb2xlYW47XG4gIG9uT3BlbkFybW9yeTogKCkgPT4gdm9pZDtcbiAgb25DbG9zZUFybW9yeTogKCkgPT4gdm9pZDtcbiAgb25TZWxlY3RPckJ1eVdlYXBvbjogKGlkOiBXZWFwb25JZCkgPT4gdm9pZDtcbiAgb25VcGdyYWRlRGFtYWdlOiAoKSA9PiB2b2lkO1xuICBvblVwZ3JhZGVGaXJlUmF0ZTogKCkgPT4gdm9pZDtcbn1cblxuZXhwb3J0IGNsYXNzIEdhbWVVSSB7XG4gIHByaXZhdGUgaHVkRWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkJykhO1xuICBwcml2YXRlIHdvcmxkVWlFbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd3b3JsZC11aScpITtcbiAgcHJpdmF0ZSBjb2luc0VsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2h1ZC1jb2lucycpITtcbiAgcHJpdmF0ZSBnZW1zRWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLWdlbXMnKSE7XG4gIHByaXZhdGUgYmlvbWVFbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdodWQtYmlvbWUnKSE7XG4gIHByaXZhdGUgd2F2ZUN1ckVsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2h1ZC13YXZlLWN1cicpITtcbiAgcHJpdmF0ZSB3YXZlTmV4dEVsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2h1ZC13YXZlLW5leHQnKSE7XG4gIHByaXZhdGUgd2F2ZUZpbGxFbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdodWQtd2F2ZS1maWxsJykhO1xuICBwcml2YXRlIHdhdmVMYWJlbEVsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2h1ZC13YXZlLWxhYmVsJykhO1xuICBwcml2YXRlIG1pc3Npb25QaWxsRWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLW1pc3Npb24tcGlsbCcpITtcbiAgcHJpdmF0ZSB3YXZlQmFubmVyRWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnd2F2ZS1iYW5uZXInKSE7XG4gIHByaXZhdGUgYXJtb3J5V3JhcEVsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2h1ZC1hcm1vcnktd3JhcCcpITtcbiAgcHJpdmF0ZSBhcm1vcnlEb3RFbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdhcm1vcnktZG90JykhO1xuICBwcml2YXRlIGJlbmNoUGFuZWxFbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd1cGdyYWRlLWJlbmNoLXBhbmVsJykhO1xuICBwcml2YXRlIGRtZ0NhcmRCdG4gPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLXVwZy1kYW1hZ2UnKSBhcyBIVE1MQnV0dG9uRWxlbWVudDtcbiAgcHJpdmF0ZSBmckNhcmRCdG4gPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLXVwZy1maXJlcmF0ZScpIGFzIEhUTUxCdXR0b25FbGVtZW50O1xuICBwcml2YXRlIGRtZ0x2bEVsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3VwZy1kbWctbHZsJykhO1xuICBwcml2YXRlIGRtZ0Nvc3RFbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd1cGctZG1nLWNvc3QnKSE7XG4gIHByaXZhdGUgZnJMdmxFbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd1cGctZnItbHZsJykhO1xuICBwcml2YXRlIGZyQ29zdEVsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3VwZy1mci1jb3N0JykhO1xuXG4gIHByaXZhdGUgdGl0bGVPdmVybGF5ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3RpdGxlLW92ZXJsYXknKSE7XG4gIHByaXZhdGUgc3RhcnRCdG4gPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLXN0YXJ0JykgYXMgSFRNTEJ1dHRvbkVsZW1lbnQ7XG4gIHByaXZhdGUgYXJtb3J5T3ZlcmxheSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdhcm1vcnktb3ZlcmxheScpITtcbiAgcHJpdmF0ZSBhcm1vcnlHcmlkID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2FybW9yeS1ncmlkJykhO1xuICBwcml2YXRlIGFybW9yeVByZXZpZXcgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYXJtb3J5LXByZXZpZXcnKSBhcyBIVE1MQ2FudmFzRWxlbWVudDtcbiAgcHJpdmF0ZSBhcm1vcnlXTmFtZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdhcm1vcnktdy1uYW1lJykhO1xuICBwcml2YXRlIGFybW9yeVdEbWcgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYXJtb3J5LXctZG1nJykhO1xuICBwcml2YXRlIGFybW9yeVdGciA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdhcm1vcnktdy1mcicpITtcbiAgcHJpdmF0ZSBhcm1vcnlXRGVzYyA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdhcm1vcnktdy1kZXNjJykhO1xuICBwcml2YXRlIGFybW9yeUFjdGlvbkJ0biA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tYXJtb3J5LWFjdGlvbicpIGFzIEhUTUxCdXR0b25FbGVtZW50O1xuXG4gIHByaXZhdGUgZ2FtZW92ZXJPdmVybGF5ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2dhbWVvdmVyLW92ZXJsYXknKSE7XG4gIHByaXZhdGUgZ29MZXZlbEVsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2dvLWxldmVsJykhO1xuICBwcml2YXRlIGdvS2lsbHNFbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnby1raWxscycpITtcbiAgcHJpdmF0ZSBnb0NvaW5zRWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ28tY29pbnMnKSE7XG5cbiAgcHJpdmF0ZSBzb3VuZE9uSWNvbiA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdpY29uLXNvdW5kLW9uJykhO1xuICBwcml2YXRlIHNvdW5kT2ZmSWNvbiA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdpY29uLXNvdW5kLW9mZicpITtcbiAgcHJpdmF0ZSBqb3lSaW5nID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2pveXN0aWNrLXJpbmcnKSE7XG4gIHByaXZhdGUgam95S25vYiA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdqb3lzdGljay1rbm9iJykhO1xuXG4gIHByaXZhdGUgcGxheWVySHBFbDogSFRNTERpdkVsZW1lbnQ7XG4gIHByaXZhdGUgcGxheWVySHBGaWxsOiBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSBnYXRlSHBFbHM6IEFycmF5PHsgcm9vdDogSFRNTERpdkVsZW1lbnQ7IGZpbGw6IEhUTUxEaXZFbGVtZW50IH0+ID0gW107XG4gIHByaXZhdGUgdG93ZXJCYWRnZXM6IEhUTUxEaXZFbGVtZW50W10gPSBbXTtcbiAgcHJpdmF0ZSBwb3B1cHM6IEZsb2F0aW5nUG9wdXBbXSA9IFtdO1xuICBwcml2YXRlIGJhbm5lclRpbWVyID0gMDtcblxuICBwcml2YXRlIHNlbGVjdGVkV2VhcG9uSWQ6IFdlYXBvbklkID0gJ3JpZmxlJztcbiAgcHJpdmF0ZSB0bXBWZWMgPSBuZXcgVEhSRUUuVmVjdG9yMygpO1xuXG4gIGNvbnN0cnVjdG9yKHByaXZhdGUgY2I6IFVJQ2FsbGJhY2tzKSB7XG4gICAgY29uc3QgaXNDb2Fyc2UgPSB3aW5kb3cubWF0Y2hNZWRpYT8uKCcocG9pbnRlcjogY29hcnNlKScpLm1hdGNoZXM7XG4gICAgaWYgKGlzQ29hcnNlKSB7XG4gICAgICBjb25zdCBub3RlID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3RpdGxlLWNvbnRyb2xzLW5vdGUnKTtcbiAgICAgIGNvbnN0IGhpbnQgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLWhpbnQnKTtcbiAgICAgIGlmIChub3RlKSBub3RlLnRleHRDb250ZW50ID0gJ0FycmFzdGUgbmEgdGVsYSBwYXJhIG1vdmVyIFx1MjAyMiBUaXJvIGF1dG9tXHUwMEUxdGljbyc7XG4gICAgICBpZiAoaGludCkgaGludC50ZXh0Q29udGVudCA9ICdBcnJhc3RlIHBhcmEgbW92ZXIgXHUyMDIyIFRpcm8gYXV0b21cdTAwRTF0aWNvJztcbiAgICB9XG5cbiAgICAvLyBQbGF5ZXIgZmxvYXRpbmcgSFAgYmFyXG4gICAgdGhpcy5wbGF5ZXJIcEVsID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnZGl2Jyk7XG4gICAgdGhpcy5wbGF5ZXJIcEVsLmNsYXNzTmFtZSA9ICd3b3JsZC1ocCc7XG4gICAgdGhpcy5wbGF5ZXJIcEZpbGwgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdkaXYnKTtcbiAgICB0aGlzLnBsYXllckhwRmlsbC5jbGFzc05hbWUgPSAnd29ybGQtaHAtZmlsbCc7XG4gICAgdGhpcy5wbGF5ZXJIcEVsLmFwcGVuZENoaWxkKHRoaXMucGxheWVySHBGaWxsKTtcbiAgICB0aGlzLnBsYXllckhwRWwuc3R5bGUuZGlzcGxheSA9ICdub25lJztcbiAgICB0aGlzLndvcmxkVWlFbC5hcHBlbmRDaGlsZCh0aGlzLnBsYXllckhwRWwpO1xuXG4gICAgLy8gMyBHYXRlIGZsb2F0aW5nIEhQIGJhcnNcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDM7IGkrKykge1xuICAgICAgY29uc3Qgcm9vdCA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2RpdicpO1xuICAgICAgcm9vdC5jbGFzc05hbWUgPSAnd29ybGQtaHAgZ2F0ZSc7XG4gICAgICBjb25zdCBmaWxsID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnZGl2Jyk7XG4gICAgICBmaWxsLmNsYXNzTmFtZSA9ICd3b3JsZC1ocC1maWxsJztcbiAgICAgIHJvb3QuYXBwZW5kQ2hpbGQoZmlsbCk7XG4gICAgICByb290LnN0eWxlLmRpc3BsYXkgPSAnbm9uZSc7XG4gICAgICB0aGlzLndvcmxkVWlFbC5hcHBlbmRDaGlsZChyb290KTtcbiAgICAgIHRoaXMuZ2F0ZUhwRWxzLnB1c2goeyByb290LCBmaWxsIH0pO1xuICAgIH1cblxuICAgIC8vIDMgVG93ZXIgbGV2ZWwgYmFkZ2VzXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCAzOyBpKyspIHtcbiAgICAgIGNvbnN0IGJhZGdlID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnZGl2Jyk7XG4gICAgICBiYWRnZS5jbGFzc05hbWUgPSAndG93ZXItYmFkZ2UnO1xuICAgICAgYmFkZ2Uuc3R5bGUuZGlzcGxheSA9ICdub25lJztcbiAgICAgIHRoaXMud29ybGRVaUVsLmFwcGVuZENoaWxkKGJhZGdlKTtcbiAgICAgIHRoaXMudG93ZXJCYWRnZXMucHVzaChiYWRnZSk7XG4gICAgfVxuXG4gICAgLy8gV2lyZSBidXR0b25zXG4gICAgdGhpcy5zdGFydEJ0bi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIGlmICh0aGlzLnN0YXJ0QnRuLmdldEF0dHJpYnV0ZSgnZGF0YS1nYXRlJykgIT09ICdyZWFkeScpIHJldHVybjtcbiAgICAgIHRoaXMuY2Iub25TdGFydCgpO1xuICAgIH0pO1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tcmVzdGFydCcpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHRoaXMuY2Iub25SZXN0YXJ0KCkpO1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tbXV0ZScpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIGNvbnN0IG11dGVkID0gdGhpcy5jYi5vblRvZ2dsZU11dGUoKTtcbiAgICAgIHRoaXMuc2V0TXV0ZWRJY29uKG11dGVkKTtcbiAgICB9KTtcbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLWFybW9yeScpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHRoaXMuY2Iub25PcGVuQXJtb3J5KCkpO1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tY2xvc2UtYXJtb3J5JykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4gdGhpcy5jYi5vbkNsb3NlQXJtb3J5KCkpO1xuICAgIHRoaXMuYXJtb3J5QWN0aW9uQnRuLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4gdGhpcy5jYi5vblNlbGVjdE9yQnV5V2VhcG9uKHRoaXMuc2VsZWN0ZWRXZWFwb25JZCkpO1xuICAgIHRoaXMuZG1nQ2FyZEJ0bi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHRoaXMuY2Iub25VcGdyYWRlRGFtYWdlKCkpO1xuICAgIHRoaXMuZnJDYXJkQnRuLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4gdGhpcy5jYi5vblVwZ3JhZGVGaXJlUmF0ZSgpKTtcbiAgfVxuXG4gIHB1YmxpYyBtYXJrUmVhZHkoKTogdm9pZCB7XG4gICAgdGhpcy5zdGFydEJ0bi5zZXRBdHRyaWJ1dGUoJ2RhdGEtZ2F0ZScsICdyZWFkeScpO1xuICAgIHRoaXMuc3RhcnRCdG4udGV4dENvbnRlbnQgPSAnSk9HQVInO1xuICB9XG5cbiAgcHVibGljIHNldE11dGVkSWNvbihtdXRlZDogYm9vbGVhbik6IHZvaWQge1xuICAgIHRoaXMuc291bmRPbkljb24uc3R5bGUuZGlzcGxheSA9IG11dGVkID8gJ25vbmUnIDogJ2Jsb2NrJztcbiAgICB0aGlzLnNvdW5kT2ZmSWNvbi5zdHlsZS5kaXNwbGF5ID0gbXV0ZWQgPyAnYmxvY2snIDogJ25vbmUnO1xuICB9XG5cbiAgcHVibGljIHNob3dUaXRsZSgpOiB2b2lkIHtcbiAgICB0aGlzLnRpdGxlT3ZlcmxheS5jbGFzc0xpc3QucmVtb3ZlKCdoaWRkZW4nKTtcbiAgICB0aGlzLmdhbWVvdmVyT3ZlcmxheS5jbGFzc0xpc3QuYWRkKCdoaWRkZW4nKTtcbiAgICB0aGlzLmFybW9yeU92ZXJsYXkuY2xhc3NMaXN0LmFkZCgnaGlkZGVuJyk7XG4gICAgdGhpcy5odWRFbC5jbGFzc0xpc3QucmVtb3ZlKCd2aXNpYmxlJyk7XG4gICAgdGhpcy5wbGF5ZXJIcEVsLnN0eWxlLmRpc3BsYXkgPSAnbm9uZSc7XG4gICAgZm9yIChjb25zdCBnIG9mIHRoaXMuZ2F0ZUhwRWxzKSBnLnJvb3Quc3R5bGUuZGlzcGxheSA9ICdub25lJztcbiAgICBmb3IgKGNvbnN0IGIgb2YgdGhpcy50b3dlckJhZGdlcykgYi5zdHlsZS5kaXNwbGF5ID0gJ25vbmUnO1xuICB9XG5cbiAgcHVibGljIHNob3dQbGF5aW5nKCk6IHZvaWQge1xuICAgIHRoaXMudGl0bGVPdmVybGF5LmNsYXNzTGlzdC5hZGQoJ2hpZGRlbicpO1xuICAgIHRoaXMuZ2FtZW92ZXJPdmVybGF5LmNsYXNzTGlzdC5hZGQoJ2hpZGRlbicpO1xuICAgIHRoaXMuaHVkRWwuY2xhc3NMaXN0LmFkZCgndmlzaWJsZScpO1xuICAgIHRoaXMucGxheWVySHBFbC5zdHlsZS5kaXNwbGF5ID0gJ2Jsb2NrJztcbiAgfVxuXG4gIHB1YmxpYyBzaG93R2FtZU92ZXIobGV2ZWw6IG51bWJlciwga2lsbHM6IG51bWJlciwgdG90YWxDb2luczogbnVtYmVyKTogdm9pZCB7XG4gICAgdGhpcy5nb0xldmVsRWwudGV4dENvbnRlbnQgPSBTdHJpbmcobGV2ZWwpO1xuICAgIHRoaXMuZ29LaWxsc0VsLnRleHRDb250ZW50ID0gU3RyaW5nKGtpbGxzKTtcbiAgICB0aGlzLmdvQ29pbnNFbC50ZXh0Q29udGVudCA9IFN0cmluZyh0b3RhbENvaW5zKTtcbiAgICB0aGlzLmFybW9yeU92ZXJsYXkuY2xhc3NMaXN0LmFkZCgnaGlkZGVuJyk7XG4gICAgdGhpcy5iZW5jaFBhbmVsRWwuY2xhc3NMaXN0LnJlbW92ZSgnc2hvdycpO1xuICAgIHRoaXMuZ2FtZW92ZXJPdmVybGF5LmNsYXNzTGlzdC5yZW1vdmUoJ2hpZGRlbicpO1xuICB9XG5cbiAgcHVibGljIHNob3dXYXZlQmFubmVyKHRleHQ6IHN0cmluZyk6IHZvaWQge1xuICAgIHRoaXMud2F2ZUJhbm5lckVsLnRleHRDb250ZW50ID0gdGV4dDtcbiAgICB0aGlzLndhdmVCYW5uZXJFbC5jbGFzc0xpc3QuYWRkKCdzaG93Jyk7XG4gICAgdGhpcy5iYW5uZXJUaW1lciA9IDIuNDtcbiAgfVxuXG4gIHB1YmxpYyBzZXRKb3lzdGlja1Zpc3VhbChhY3RpdmU6IGJvb2xlYW4sIG94OiBudW1iZXIsIG95OiBudW1iZXIsIGR4OiBudW1iZXIsIGR5OiBudW1iZXIpOiB2b2lkIHtcbiAgICBpZiAoIWFjdGl2ZSkge1xuICAgICAgdGhpcy5qb3lSaW5nLnN0eWxlLmRpc3BsYXkgPSAnbm9uZSc7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIHRoaXMuam95UmluZy5zdHlsZS5kaXNwbGF5ID0gJ2Jsb2NrJztcbiAgICB0aGlzLmpveVJpbmcuc3R5bGUubGVmdCA9IGAke294fXB4YDtcbiAgICB0aGlzLmpveVJpbmcuc3R5bGUudG9wID0gYCR7b3l9cHhgO1xuICAgIHRoaXMuam95S25vYi5zdHlsZS50cmFuc2Zvcm0gPSBgdHJhbnNsYXRlKGNhbGMoLTUwJSArICR7ZHh9cHgpLCBjYWxjKC01MCUgKyAke2R5fXB4KSlgO1xuICB9XG5cbiAgcHVibGljIHVwZGF0ZUh1ZChcbiAgICBzbmFwOiBHYW1lU3RhdGVTbmFwc2hvdCxcbiAgICB1bmxvY2tlZFdlYXBvbnM6IFdlYXBvbklkW10sXG4gICAgZG1nQ29zdDogbnVtYmVyLFxuICAgIGRtZ01heDogYm9vbGVhbixcbiAgICBmckNvc3Q6IG51bWJlcixcbiAgICBmck1heDogYm9vbGVhbixcbiAgICBzaG93QmVuY2g6IGJvb2xlYW5cbiAgKTogdm9pZCB7XG4gICAgdGhpcy5jb2luc0VsLnRleHRDb250ZW50ID0gU3RyaW5nKHNuYXAuY29pbnMpO1xuICAgIHRoaXMuZ2Vtc0VsLnRleHRDb250ZW50ID0gU3RyaW5nKHNuYXAuZ2Vtcyk7XG4gICAgdGhpcy5iaW9tZUVsLnRleHRDb250ZW50ID0gc25hcC5iaW9tZSA9PT0gJ2Rlc2VydCcgPyAnRGVzZXJ0bycgOiAnUGxhblx1MDBFRGNpZSc7XG4gICAgdGhpcy5iaW9tZUVsLmNsYXNzTGlzdC50b2dnbGUoJ2Rlc2VydCcsIHNuYXAuYmlvbWUgPT09ICdkZXNlcnQnKTtcblxuICAgIHRoaXMud2F2ZUN1ckVsLnRleHRDb250ZW50ID0gU3RyaW5nKHNuYXAubGV2ZWwpO1xuICAgIHRoaXMud2F2ZU5leHRFbC50ZXh0Q29udGVudCA9IFN0cmluZyhzbmFwLmxldmVsICsgMSk7XG4gICAgdGhpcy53YXZlTGFiZWxFbC50ZXh0Q29udGVudCA9XG4gICAgICBzbmFwLm1pc3Npb25QaGFzZSA9PT0gJ2VzY2FwZScgPyAnRnVnYSEnIDogYE9uZGEgJHtzbmFwLmxldmVsfWA7XG4gICAgY29uc3QgcGN0ID0gc25hcC53YXZlVG90YWwgPiAwID8gTWF0aC5taW4oMTAwLCAoc25hcC53YXZlS2lsbGVkIC8gc25hcC53YXZlVG90YWwpICogMTAwKSA6IDA7XG4gICAgdGhpcy53YXZlRmlsbEVsLnN0eWxlLndpZHRoID0gYCR7cGN0LnRvRml4ZWQoMSl9JWA7XG5cbiAgICAvLyBNaXNzaW9uIG9iamVjdGl2ZSBwaWxsXG4gICAgdGhpcy5taXNzaW9uUGlsbEVsLmNsYXNzTGlzdC5yZW1vdmUoJ2VzY2FwZScsICdyZWFkeScsICdhcnNlbmFsJyk7XG4gICAgaWYgKHNuYXAubWlzc2lvblBoYXNlID09PSAnZXNjYXBlJykge1xuICAgICAgdGhpcy5taXNzaW9uUGlsbEVsLnRleHRDb250ZW50ID0gJ0Z1amEgZG9zIHp1bWJpcyBlIGVudHJlIG5vIGFicmlnbyEnO1xuICAgICAgdGhpcy5taXNzaW9uUGlsbEVsLmNsYXNzTGlzdC5hZGQoJ2VzY2FwZScpO1xuICAgIH0gZWxzZSBpZiAoc25hcC5taXNzaW9uUGhhc2UgPT09ICdkZWZlbmRfcm9vbScpIHtcbiAgICAgIGlmIChzbmFwLmNvaW5zID49IEFSU0VOQUxfVU5MT0NLX0NPU1QpIHtcbiAgICAgICAgdGhpcy5taXNzaW9uUGlsbEVsLnRleHRDb250ZW50ID0gJ1Bpc2Ugbm8gcGFpbmVsIFx1MDBFMCBkaXJlaXRhIHBhcmEgYWJyaXIgbyBBcnNlbmFsISc7XG4gICAgICAgIHRoaXMubWlzc2lvblBpbGxFbC5jbGFzc0xpc3QuYWRkKCdyZWFkeScpO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgdGhpcy5taXNzaW9uUGlsbEVsLnRleHRDb250ZW50ID0gYE1hdGUgenVtYmlzIGUganVudGUgbW9lZGFzICgke3NuYXAuY29pbnN9LyR7QVJTRU5BTF9VTkxPQ0tfQ09TVH0pYDtcbiAgICAgIH1cbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5taXNzaW9uUGlsbEVsLnRleHRDb250ZW50ID0gJ0Fyc2VuYWwgbGliZXJhZG8hIENvbXByZSBhcm1hcyBlIGRlZmVuZGEgYSBiYXNlISc7XG4gICAgICB0aGlzLm1pc3Npb25QaWxsRWwuY2xhc3NMaXN0LmFkZCgnYXJzZW5hbCcpO1xuICAgIH1cblxuICAgIC8vIFNob3cgcXVpY2sgQXJtb3J5IGJ1dHRvbiBvbmx5IG9uY2UgQXJzZW5hbCBSb29tIGlzIHVubG9ja2VkXG4gICAgdGhpcy5hcm1vcnlXcmFwRWwuc3R5bGUuZGlzcGxheSA9IHNuYXAuYXJzZW5hbFVubG9ja2VkID8gJ2ZsZXgnIDogJ25vbmUnO1xuICAgIGNvbnN0IGNhbkJ1eUFueSA9IFdFQVBPTlMuc29tZShcbiAgICAgICh3KSA9PlxuICAgICAgICAhdW5sb2NrZWRXZWFwb25zLmluY2x1ZGVzKHcuaWQpICYmXG4gICAgICAgICh3LmN1cnJlbmN5ID09PSAnY29pbnMnID8gc25hcC5jb2lucyA+PSB3LmNvc3QgOiBzbmFwLmdlbXMgPj0gdy5jb3N0KVxuICAgICk7XG4gICAgdGhpcy5hcm1vcnlEb3RFbC5jbGFzc0xpc3QudG9nZ2xlKCdzaG93JywgY2FuQnV5QW55KTtcblxuICAgIC8vIFVwZ3JhZGUgYmVuY2ggY29udGV4dHVhbCBjYXJkc1xuICAgIHRoaXMuYmVuY2hQYW5lbEVsLmNsYXNzTGlzdC50b2dnbGUoJ3Nob3cnLCBzaG93QmVuY2ggJiYgc25hcC5zY3JlZW4gPT09ICdwbGF5aW5nJyAmJiAhc25hcC5hcm1vcnlPcGVuKTtcbiAgICBpZiAoc2hvd0JlbmNoKSB7XG4gICAgICB0aGlzLmRtZ0x2bEVsLnRleHRDb250ZW50ID0gYE5cdTAwRUR2ZWwgJHtzbmFwLmRhbWFnZUxldmVsfWA7XG4gICAgICB0aGlzLmRtZ0Nvc3RFbC50ZXh0Q29udGVudCA9IGRtZ01heCA/ICdNXHUwMEMxWElNTycgOiBgXHVEODNFXHVERTk5ICR7ZG1nQ29zdH1gO1xuICAgICAgdGhpcy5kbWdDb3N0RWwuY2xhc3NMaXN0LnRvZ2dsZSgnbWF4JywgZG1nTWF4KTtcbiAgICAgIHRoaXMuZG1nQ2FyZEJ0bi5jbGFzc0xpc3QudG9nZ2xlKCdkaXNhYmxlZCcsIGRtZ01heCB8fCBzbmFwLmNvaW5zIDwgZG1nQ29zdCk7XG5cbiAgICAgIHRoaXMuZnJMdmxFbC50ZXh0Q29udGVudCA9IGBOXHUwMEVEdmVsICR7c25hcC5maXJlUmF0ZUxldmVsfWA7XG4gICAgICB0aGlzLmZyQ29zdEVsLnRleHRDb250ZW50ID0gZnJNYXggPyAnTVx1MDBDMVhJTU8nIDogYFx1RDgzRVx1REU5OSAke2ZyQ29zdH1gO1xuICAgICAgdGhpcy5mckNvc3RFbC5jbGFzc0xpc3QudG9nZ2xlKCdtYXgnLCBmck1heCk7XG4gICAgICB0aGlzLmZyQ2FyZEJ0bi5jbGFzc0xpc3QudG9nZ2xlKCdkaXNhYmxlZCcsIGZyTWF4IHx8IHNuYXAuY29pbnMgPCBmckNvc3QpO1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyBvcGVuQXJtb3J5KHNuYXA6IEdhbWVTdGF0ZVNuYXBzaG90LCB1bmxvY2tlZDogV2VhcG9uSWRbXSk6IHZvaWQge1xuICAgIHRoaXMuc2VsZWN0ZWRXZWFwb25JZCA9IHNuYXAuZXF1aXBwZWRXZWFwb247XG4gICAgdGhpcy5hcm1vcnlPdmVybGF5LmNsYXNzTGlzdC5yZW1vdmUoJ2hpZGRlbicpO1xuICAgIHRoaXMucmVuZGVyQXJtb3J5KHNuYXAsIHVubG9ja2VkKTtcbiAgfVxuXG4gIHB1YmxpYyBjbG9zZUFybW9yeSgpOiB2b2lkIHtcbiAgICB0aGlzLmFybW9yeU92ZXJsYXkuY2xhc3NMaXN0LmFkZCgnaGlkZGVuJyk7XG4gIH1cblxuICBwdWJsaWMgcmVuZGVyQXJtb3J5KHNuYXA6IEdhbWVTdGF0ZVNuYXBzaG90LCB1bmxvY2tlZDogV2VhcG9uSWRbXSk6IHZvaWQge1xuICAgIGNvbnN0IGRlZiA9IFdFQVBPTlMuZmluZCgodykgPT4gdy5pZCA9PT0gdGhpcy5zZWxlY3RlZFdlYXBvbklkKSA/PyBXRUFQT05TWzBdO1xuICAgIHRoaXMuYXJtb3J5V05hbWUudGV4dENvbnRlbnQgPSBkZWYubmFtZTtcbiAgICB0aGlzLmFybW9yeVdEbWcudGV4dENvbnRlbnQgPSBTdHJpbmcoTWF0aC5yb3VuZChkZWYuZGFtYWdlICogKDEgKyAoc25hcC5kYW1hZ2VMZXZlbCAtIDEpICogMC4yMikpKTtcbiAgICB0aGlzLmFybW9yeVdGci50ZXh0Q29udGVudCA9IGAkeyhkZWYuZmlyZVJhdGUgKiAoMSArIChzbmFwLmZpcmVSYXRlTGV2ZWwgLSAxKSAqIDAuMTQpKS50b0ZpeGVkKDEpfS9zYDtcbiAgICB0aGlzLmFybW9yeVdEZXNjLnRleHRDb250ZW50ID0gZGVmLmRlc2M7XG5cbiAgICBjb25zdCBpc093bmVkID0gdW5sb2NrZWQuaW5jbHVkZXMoZGVmLmlkKTtcbiAgICBjb25zdCBpc0VxdWlwcGVkID0gc25hcC5lcXVpcHBlZFdlYXBvbiA9PT0gZGVmLmlkO1xuICAgIGNvbnN0IGNhbkFmZm9yZCA9IGRlZi5jdXJyZW5jeSA9PT0gJ2NvaW5zJyA/IHNuYXAuY29pbnMgPj0gZGVmLmNvc3QgOiBzbmFwLmdlbXMgPj0gZGVmLmNvc3Q7XG5cbiAgICB0aGlzLmFybW9yeUFjdGlvbkJ0bi5jbGFzc05hbWUgPSAnd2VhcG9uLWFjdGlvbi1idG4nO1xuICAgIGlmIChpc0VxdWlwcGVkKSB7XG4gICAgICB0aGlzLmFybW9yeUFjdGlvbkJ0bi5jbGFzc0xpc3QuYWRkKCdlcXVpcHBlZCcpO1xuICAgICAgdGhpcy5hcm1vcnlBY3Rpb25CdG4udGV4dENvbnRlbnQgPSAnRVFVSVBBREEnO1xuICAgIH0gZWxzZSBpZiAoaXNPd25lZCkge1xuICAgICAgdGhpcy5hcm1vcnlBY3Rpb25CdG4uY2xhc3NMaXN0LmFkZCgnZXF1aXAnKTtcbiAgICAgIHRoaXMuYXJtb3J5QWN0aW9uQnRuLnRleHRDb250ZW50ID0gJ0VRVUlQQVInO1xuICAgIH0gZWxzZSBpZiAoY2FuQWZmb3JkKSB7XG4gICAgICB0aGlzLmFybW9yeUFjdGlvbkJ0bi5jbGFzc0xpc3QuYWRkKGRlZi5jdXJyZW5jeSA9PT0gJ2dlbXMnID8gJ2J1eS1nZW0nIDogJ2J1eScpO1xuICAgICAgdGhpcy5hcm1vcnlBY3Rpb25CdG4udGV4dENvbnRlbnQgPSBgREVTQkxPUVVFQVIgKCR7ZGVmLmN1cnJlbmN5ID09PSAnZ2VtcycgPyAnXHVEODNEXHVEQzhFJyA6ICdcdUQ4M0VcdURFOTknfSAke2RlZi5jb3N0fSlgO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLmFybW9yeUFjdGlvbkJ0bi5jbGFzc0xpc3QuYWRkKCdsb2NrZWQnKTtcbiAgICAgIHRoaXMuYXJtb3J5QWN0aW9uQnRuLnRleHRDb250ZW50ID0gYFBSRUNJU0EgJHtkZWYuY3VycmVuY3kgPT09ICdnZW1zJyA/ICdcdUQ4M0RcdURDOEUnIDogJ1x1RDgzRVx1REU5OSd9ICR7ZGVmLmNvc3R9YDtcbiAgICB9XG5cbiAgICB0aGlzLmRyYXdBcm1vcnlDaGFyYWN0ZXJQcmV2aWV3KGRlZik7XG5cbiAgICB0aGlzLmFybW9yeUdyaWQuaW5uZXJIVE1MID0gJyc7XG4gICAgZm9yIChjb25zdCB3IG9mIFdFQVBPTlMpIHtcbiAgICAgIGNvbnN0IG93bmVkID0gdW5sb2NrZWQuaW5jbHVkZXMody5pZCk7XG4gICAgICBjb25zdCBlcSA9IHNuYXAuZXF1aXBwZWRXZWFwb24gPT09IHcuaWQ7XG4gICAgICBjb25zdCBidG4gPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdidXR0b24nKTtcbiAgICAgIGJ0bi5jbGFzc05hbWUgPSAnd2VhcG9uLXNsb3QnO1xuICAgICAgaWYgKHcuaWQgPT09IHRoaXMuc2VsZWN0ZWRXZWFwb25JZCkgYnRuLmNsYXNzTGlzdC5hZGQoJ3NlbGVjdGVkJyk7XG4gICAgICBpZiAoZXEpIGJ0bi5jbGFzc0xpc3QuYWRkKCdlcXVpcHBlZC1tYXJrJyk7XG4gICAgICBjb25zdCBpY29uRW1vamkgPVxuICAgICAgICB3LmlkID09PSAncmlmbGUnID8gJ1x1RDgzRFx1REQyQicgOiB3LmlkID09PSAnc2hvdGd1bicgPyAnXHVEODNEXHVEQ0E1JyA6IHcuaWQgPT09ICdzbWcnID8gJ1x1MjZBMScgOiB3LmlkID09PSAnZmxhbWV0aHJvd2VyJyA/ICdcdUQ4M0RcdUREMjUnIDogJ1x1RDgzRFx1REU4MCc7XG4gICAgICBidG4uaW5uZXJIVE1MID0gYFxuICAgICAgICA8ZGl2IHN0eWxlPVwiZm9udC1zaXplOjI4cHg7bGluZS1oZWlnaHQ6MVwiPiR7b3duZWQgPyBpY29uRW1vamkgOiAnXHVEODNEXHVERDEyJ308L2Rpdj5cbiAgICAgICAgPGRpdiBjbGFzcz1cIndlYXBvbi1zbG90LW5hbWVcIj4ke3cubmFtZX08L2Rpdj5cbiAgICAgICAgPGRpdiBjbGFzcz1cIndlYXBvbi1zbG90LXRhZyAke293bmVkID8gJ293bmVkJyA6ICcnfVwiPiR7ZXEgPyAnRW0gdXNvJyA6IG93bmVkID8gJ0xpYmVyYWRhJyA6ICh3LmN1cnJlbmN5ID09PSAnZ2VtcycgPyAnXHVEODNEXHVEQzhFICcgOiAnXHVEODNFXHVERTk5ICcpICsgdy5jb3N0fTwvZGl2PlxuICAgICAgYDtcbiAgICAgIGJ0bi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgdGhpcy5zZWxlY3RlZFdlYXBvbklkID0gdy5pZDtcbiAgICAgICAgdGhpcy5yZW5kZXJBcm1vcnkoc25hcCwgdW5sb2NrZWQpO1xuICAgICAgfSk7XG4gICAgICB0aGlzLmFybW9yeUdyaWQuYXBwZW5kQ2hpbGQoYnRuKTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIGRyYXdBcm1vcnlDaGFyYWN0ZXJQcmV2aWV3KHdlYXBvbjogV2VhcG9uRGVmKTogdm9pZCB7XG4gICAgY29uc3QgY3R4ID0gdGhpcy5hcm1vcnlQcmV2aWV3LmdldENvbnRleHQoJzJkJykhO1xuICAgIGNvbnN0IHcgPSB0aGlzLmFybW9yeVByZXZpZXcud2lkdGg7XG4gICAgY29uc3QgaCA9IHRoaXMuYXJtb3J5UHJldmlldy5oZWlnaHQ7XG4gICAgY3R4LmNsZWFyUmVjdCgwLCAwLCB3LCBoKTtcblxuICAgIGN0eC5maWxsU3R5bGUgPSAncmdiYSgwLDAsMCwwLjIyKSc7XG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgIGN0eC5lbGxpcHNlKHcgKiAwLjQ1LCBoICogMC44NSwgNDIsIDEyLCAwLCAwLCBNYXRoLlBJICogMik7XG4gICAgY3R4LmZpbGwoKTtcblxuICAgIGN0eC5maWxsU3R5bGUgPSAnIzE0OWVmZic7XG4gICAgY3R4LnN0cm9rZVN0eWxlID0gJyMwYTVjYTgnO1xuICAgIGN0eC5saW5lV2lkdGggPSA0O1xuXG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgIGN0eC5yb3VuZFJlY3QoNzQsIDEzNCwgMTgsIDQ4LCA5KTtcbiAgICBjdHgucm91bmRSZWN0KDEwMiwgMTM0LCAxOCwgNDgsIDkpO1xuICAgIGN0eC5maWxsKCk7XG4gICAgY3R4LnN0cm9rZSgpO1xuXG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgIGN0eC5yb3VuZFJlY3QoNzIsIDgyLCA1MCwgNjIsIDIyKTtcbiAgICBjdHguZmlsbCgpO1xuICAgIGN0eC5zdHJva2UoKTtcblxuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHguYXJjKDk3LCA1NiwgMjQsIDAsIE1hdGguUEkgKiAyKTtcbiAgICBjdHguZmlsbCgpO1xuICAgIGN0eC5zdHJva2UoKTtcblxuICAgIGN0eC5maWxsU3R5bGUgPSAncmdiYSgyNTUsMjU1LDI1NSwwLjM4KSc7XG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgIGN0eC5lbGxpcHNlKDkwLCA0OCwgOCwgNSwgLTAuNCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgIGN0eC5maWxsKCk7XG5cbiAgICBjdHguc2F2ZSgpO1xuICAgIGN0eC50cmFuc2xhdGUoMTA1LCAxMDgpO1xuICAgIGN0eC5maWxsU3R5bGUgPSB3ZWFwb24uY29sb3I7XG4gICAgY3R4LnN0cm9rZVN0eWxlID0gJyMxODIwMmMnO1xuICAgIGN0eC5saW5lV2lkdGggPSAzLjU7XG4gICAgaWYgKHdlYXBvbi5pZCA9PT0gJ3JvY2tldCcpIHtcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5yb3VuZFJlY3QoLTE4LCAtMTQsIDkwLCAyMiwgNik7XG4gICAgICBjdHguZmlsbCgpO1xuICAgICAgY3R4LnN0cm9rZSgpO1xuICAgICAgY3R4LmZpbGxTdHlsZSA9ICcjZmZlMDQ3JztcbiAgICAgIGN0eC5maWxsUmVjdCg2MiwgLTE2LCAxNCwgMjYpO1xuICAgIH0gZWxzZSBpZiAod2VhcG9uLmlkID09PSAnZmxhbWV0aHJvd2VyJykge1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4LnJvdW5kUmVjdCgtMTAsIC04LCA3NiwgMTQsIDUpO1xuICAgICAgY3R4LmZpbGwoKTtcbiAgICAgIGN0eC5zdHJva2UoKTtcbiAgICAgIGN0eC5maWxsU3R5bGUgPSAnIzRhYTY0Mic7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHgucm91bmRSZWN0KDgsIDQsIDM0LCAxNiwgNik7XG4gICAgICBjdHguZmlsbCgpO1xuICAgICAgY3R4LnN0cm9rZSgpO1xuICAgIH0gZWxzZSB7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHgucm91bmRSZWN0KC0xMiwgLTEwLCA2OCwgMTYsIDUpO1xuICAgICAgY3R4LmZpbGwoKTtcbiAgICAgIGN0eC5zdHJva2UoKTtcbiAgICAgIGN0eC5maWxsU3R5bGUgPSAnIzJkMzc0OCc7XG4gICAgICBjdHguZmlsbFJlY3QoNDYsIC03LCAzMiwgOCk7XG4gICAgICBjdHguZmlsbFJlY3QoMTYsIDQsIDEyLCAxOCk7XG4gICAgfVxuICAgIGN0eC5yZXN0b3JlKCk7XG5cbiAgICBjdHguZmlsbFN0eWxlID0gJyMxNDllZmYnO1xuICAgIGN0eC5zdHJva2VTdHlsZSA9ICcjMGE1Y2E4JztcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgY3R4LnJvdW5kUmVjdCg4NCwgOTYsIDM2LCAxNSwgNyk7XG4gICAgY3R4LmZpbGwoKTtcbiAgICBjdHguc3Ryb2tlKCk7XG4gIH1cblxuICBwdWJsaWMgc3Bhd25Qb3B1cChcbiAgICB3eDogbnVtYmVyLFxuICAgIHd5OiBudW1iZXIsXG4gICAgd3o6IG51bWJlcixcbiAgICB0ZXh0OiBzdHJpbmcsXG4gICAgdmFyaWFudDogJ2NvaW4nIHwgJ2dlbScgfCAnaGVhbCcgfCAnaW5mbycgPSAnY29pbidcbiAgKTogdm9pZCB7XG4gICAgLy8gTWVyZ2UgcmFwaWQgK04gY29pbi9nZW0gcGlja3VwcyBpbnRvIGEgc2luZ2xlIGNsZWFuIGFjY3VtdWxhdGluZyBwb3B1cFxuICAgIGlmICh2YXJpYW50ID09PSAnY29pbicgfHwgdmFyaWFudCA9PT0gJ2dlbScpIHtcbiAgICAgIGNvbnN0IG0gPSB0ZXh0Lm1hdGNoKC9eXFwrKFxcZCspLyk7XG4gICAgICBpZiAobSkge1xuICAgICAgICBjb25zdCBhZGRWYWwgPSBwYXJzZUludChtWzFdLCAxMCk7XG4gICAgICAgIGNvbnN0IGV4aXN0aW5nID0gdGhpcy5wb3B1cHMuZmluZCgocCkgPT4gcC5lbC5jbGFzc0xpc3QuY29udGFpbnModmFyaWFudCkgJiYgcC5hZ2UgPCAwLjU1KTtcbiAgICAgICAgaWYgKGV4aXN0aW5nKSB7XG4gICAgICAgICAgY29uc3QgcHJldk1hdGNoID0gZXhpc3RpbmcuZWwudGV4dENvbnRlbnQ/Lm1hdGNoKC9eXFwrKFxcZCspLyk7XG4gICAgICAgICAgY29uc3QgdG90YWwgPSAocHJldk1hdGNoID8gcGFyc2VJbnQocHJldk1hdGNoWzFdLCAxMCkgOiAwKSArIGFkZFZhbDtcbiAgICAgICAgICBleGlzdGluZy5lbC50ZXh0Q29udGVudCA9IHZhcmlhbnQgPT09ICdnZW0nID8gYCske3RvdGFsfSBcdUQ4M0RcdURDOEVgIDogYCske3RvdGFsfWA7XG4gICAgICAgICAgZXhpc3Rpbmcud3ggPSB3eDtcbiAgICAgICAgICBleGlzdGluZy53eiA9IHd6O1xuICAgICAgICAgIGV4aXN0aW5nLmFnZSA9IDA7XG4gICAgICAgICAgcmV0dXJuO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuXG4gICAgaWYgKHRoaXMucG9wdXBzLmxlbmd0aCA+IDE4KSB7XG4gICAgICBjb25zdCBvbGRlc3QgPSB0aGlzLnBvcHVwcy5zaGlmdCgpITtcbiAgICAgIG9sZGVzdC5lbC5yZW1vdmUoKTtcbiAgICB9XG5cbiAgICAvLyBPZmZzZXQgY29pbiB2cyBnZW0gcG9wdXBzIGhvcml6b250YWxseSBzbyBzaW11bHRhbmVvdXMgcGlja3VwcyBuZXZlciBvdmVybGFwXG4gICAgY29uc3Qgb2Zmc2V0WCA9IHZhcmlhbnQgPT09ICdjb2luJyA/IC0wLjkgOiB2YXJpYW50ID09PSAnZ2VtJyA/IDEuMTUgOiAwO1xuICAgIGxldCBhZGp1c3RlZFkgPSB3eTtcbiAgICBmb3IgKGNvbnN0IHAgb2YgdGhpcy5wb3B1cHMpIHtcbiAgICAgIGlmIChNYXRoLmh5cG90KHAud3ggLSAod3ggKyBvZmZzZXRYKSwgcC53eiAtIHd6KSA8IDIuMikge1xuICAgICAgICBhZGp1c3RlZFkgPSBNYXRoLm1heChhZGp1c3RlZFksIHAud3kgKyAxLjM1KTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBjb25zdCBlbCA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2RpdicpO1xuICAgIGVsLmNsYXNzTmFtZSA9IGBmbG9hdC1wb3B1cCAke3ZhcmlhbnR9YDtcbiAgICBlbC50ZXh0Q29udGVudCA9IHRleHQ7XG4gICAgdGhpcy53b3JsZFVpRWwuYXBwZW5kQ2hpbGQoZWwpO1xuICAgIHRoaXMucG9wdXBzLnB1c2goeyBlbCwgd3g6IHd4ICsgb2Zmc2V0WCwgd3k6IGFkanVzdGVkWSwgd3osIGFnZTogMCwgbWF4QWdlOiAwLjc4IH0pO1xuICB9XG5cbiAgcHVibGljIHVwZGF0ZVdvcmxkT3ZlcmxheXMoXG4gICAgZHQ6IG51bWJlcixcbiAgICBjYW1lcmE6IFRIUkVFLlBlcnNwZWN0aXZlQ2FtZXJhLFxuICAgIHBsYXllclBvczogVEhSRUUuVmVjdG9yMyxcbiAgICBwbGF5ZXJIcDogbnVtYmVyLFxuICAgIHBsYXllck1heEhwOiBudW1iZXIsXG4gICAgZ2F0ZXM6IEFycmF5PHsgeDogbnVtYmVyOyB6OiBudW1iZXI7IGhwOiBudW1iZXI7IG1heEhwOiBudW1iZXI7IGJyb2tlbjogYm9vbGVhbiB9PixcbiAgICB0b3dlcnM6IEFycmF5PHsgeDogbnVtYmVyOyB6OiBudW1iZXI7IGxldmVsOiBudW1iZXI7IGJ1aWx0OiBib29sZWFuIH0+XG4gICk6IHZvaWQge1xuICAgIGNvbnN0IHcgPSB3aW5kb3cuaW5uZXJXaWR0aDtcbiAgICBjb25zdCBoID0gd2luZG93LmlubmVySGVpZ2h0O1xuXG4gICAgaWYgKHRoaXMuYmFubmVyVGltZXIgPiAwKSB7XG4gICAgICB0aGlzLmJhbm5lclRpbWVyIC09IGR0O1xuICAgICAgaWYgKHRoaXMuYmFubmVyVGltZXIgPD0gMCkgdGhpcy53YXZlQmFubmVyRWwuY2xhc3NMaXN0LnJlbW92ZSgnc2hvdycpO1xuICAgIH1cblxuICAgIGNvbnN0IHByb2plY3QgPSAoeDogbnVtYmVyLCB5OiBudW1iZXIsIHo6IG51bWJlcikgPT4ge1xuICAgICAgdGhpcy50bXBWZWMuc2V0KHgsIHksIHopLnByb2plY3QoY2FtZXJhKTtcbiAgICAgIHJldHVybiB7XG4gICAgICAgIHN4OiAodGhpcy50bXBWZWMueCAqIDAuNSArIDAuNSkgKiB3LFxuICAgICAgICBzeTogKC10aGlzLnRtcFZlYy55ICogMC41ICsgMC41KSAqIGgsXG4gICAgICAgIGluRnJvbnQ6IHRoaXMudG1wVmVjLnogPCAxLFxuICAgICAgfTtcbiAgICB9O1xuXG4gICAgY29uc3QgcFByb2ogPSBwcm9qZWN0KHBsYXllclBvcy54LCAyLjI1LCBwbGF5ZXJQb3Mueik7XG4gICAgaWYgKHBQcm9qLmluRnJvbnQgJiYgdGhpcy5odWRFbC5jbGFzc0xpc3QuY29udGFpbnMoJ3Zpc2libGUnKSkge1xuICAgICAgdGhpcy5wbGF5ZXJIcEVsLnN0eWxlLmRpc3BsYXkgPSAnYmxvY2snO1xuICAgICAgdGhpcy5wbGF5ZXJIcEVsLnN0eWxlLmxlZnQgPSBgJHtwUHJvai5zeH1weGA7XG4gICAgICB0aGlzLnBsYXllckhwRWwuc3R5bGUudG9wID0gYCR7cFByb2ouc3l9cHhgO1xuICAgICAgdGhpcy5wbGF5ZXJIcEZpbGwuc3R5bGUud2lkdGggPSBgJHtNYXRoLm1heCgwLCBNYXRoLm1pbigxMDAsIChwbGF5ZXJIcCAvIHBsYXllck1heEhwKSAqIDEwMCkpfSVgO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLnBsYXllckhwRWwuc3R5bGUuZGlzcGxheSA9ICdub25lJztcbiAgICB9XG5cbiAgICBnYXRlcy5mb3JFYWNoKChnLCBpZHgpID0+IHtcbiAgICAgIGNvbnN0IGVsID0gdGhpcy5nYXRlSHBFbHNbaWR4XTtcbiAgICAgIGlmICghZWwpIHJldHVybjtcbiAgICAgIGlmICghZy5icm9rZW4gJiYgZy5ocCA8IGcubWF4SHAgJiYgdGhpcy5odWRFbC5jbGFzc0xpc3QuY29udGFpbnMoJ3Zpc2libGUnKSkge1xuICAgICAgICBjb25zdCBncCA9IHByb2plY3QoZy54LCAyLjQ1LCBnLnopO1xuICAgICAgICBlbC5yb290LnN0eWxlLmRpc3BsYXkgPSBncC5pbkZyb250ID8gJ2Jsb2NrJyA6ICdub25lJztcbiAgICAgICAgZWwucm9vdC5zdHlsZS5sZWZ0ID0gYCR7Z3Auc3h9cHhgO1xuICAgICAgICBlbC5yb290LnN0eWxlLnRvcCA9IGAke2dwLnN5fXB4YDtcbiAgICAgICAgZWwuZmlsbC5zdHlsZS53aWR0aCA9IGAke01hdGgubWF4KDAsIChnLmhwIC8gZy5tYXhIcCkgKiAxMDApfSVgO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgZWwucm9vdC5zdHlsZS5kaXNwbGF5ID0gJ25vbmUnO1xuICAgICAgfVxuICAgIH0pO1xuXG4gICAgdG93ZXJzLmZvckVhY2goKHQsIGlkeCkgPT4ge1xuICAgICAgY29uc3QgYmFkZ2UgPSB0aGlzLnRvd2VyQmFkZ2VzW2lkeF07XG4gICAgICBpZiAoIWJhZGdlKSByZXR1cm47XG4gICAgICBpZiAodC5idWlsdCAmJiB0aGlzLmh1ZEVsLmNsYXNzTGlzdC5jb250YWlucygndmlzaWJsZScpKSB7XG4gICAgICAgIGNvbnN0IHRwID0gcHJvamVjdCh0LngsIDMuMzUsIHQueik7XG4gICAgICAgIGJhZGdlLnN0eWxlLmRpc3BsYXkgPSB0cC5pbkZyb250ID8gJ2Jsb2NrJyA6ICdub25lJztcbiAgICAgICAgYmFkZ2Uuc3R5bGUubGVmdCA9IGAke3RwLnN4fXB4YDtcbiAgICAgICAgYmFkZ2Uuc3R5bGUudG9wID0gYCR7dHAuc3l9cHhgO1xuICAgICAgICBiYWRnZS50ZXh0Q29udGVudCA9IFN0cmluZyh0LmxldmVsKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGJhZGdlLnN0eWxlLmRpc3BsYXkgPSAnbm9uZSc7XG4gICAgICB9XG4gICAgfSk7XG5cbiAgICBjb25zdCBtaW5Qb3B1cFRvcCA9IHRoaXMuYmFubmVyVGltZXIgPiAwID8gKGggPCA0NTAgPyAxNjQgOiAxODUpIDogMTE1O1xuICAgIGZvciAobGV0IGkgPSB0aGlzLnBvcHVwcy5sZW5ndGggLSAxOyBpID49IDA7IGktLSkge1xuICAgICAgY29uc3QgcCA9IHRoaXMucG9wdXBzW2ldO1xuICAgICAgcC5hZ2UgKz0gZHQ7XG4gICAgICBpZiAocC5hZ2UgPj0gcC5tYXhBZ2UpIHtcbiAgICAgICAgcC5lbC5yZW1vdmUoKTtcbiAgICAgICAgdGhpcy5wb3B1cHMuc3BsaWNlKGksIDEpO1xuICAgICAgICBjb250aW51ZTtcbiAgICAgIH1cbiAgICAgIGNvbnN0IHQgPSBwLmFnZSAvIHAubWF4QWdlO1xuICAgICAgY29uc3QgcHJvaiA9IHByb2plY3QocC53eCwgcC53eSArIHQgKiAxLjEsIHAud3opO1xuICAgICAgcC5lbC5zdHlsZS5sZWZ0ID0gYCR7cHJvai5zeH1weGA7XG4gICAgICBwLmVsLnN0eWxlLnRvcCA9IGAke01hdGgubWF4KG1pblBvcHVwVG9wLCBwcm9qLnN5KX1weGA7XG4gICAgICBwLmVsLnN0eWxlLm9wYWNpdHkgPSBTdHJpbmcoMSAtIHQgKiB0KTtcbiAgICB9XG4gIH1cbn1cbiIsICJpbXBvcnQgKiBhcyBUSFJFRSBmcm9tICd0aHJlZSc7XG5pbXBvcnQgdHlwZSB7IEJpb21lVHlwZSB9IGZyb20gJy4vdHlwZXMnO1xuaW1wb3J0IHtcbiAgY3JlYXRlQXJzZW5hbEZsb29yVGV4dHVyZSxcbiAgY3JlYXRlQXNwaGFsdFRleHR1cmUsXG4gIGNyZWF0ZUNoYWluTGlua1RleHR1cmUsXG4gIGNyZWF0ZUNvbmNyZXRlVGV4dHVyZSxcbiAgY3JlYXRlSGF6YXJkU3RyaXBlVGV4dHVyZSxcbiAgY3JlYXRlU2t5RG9tZU1hdGVyaWFsLFxuICBjcmVhdGVUZXJyYWluVGV4dHVyZSxcbiAgY3JlYXRlV2F0ZXJNYXRlcmlhbCxcbiAgZHJhd1BhZENhbnZhcyxcbiAgdHlwZSBQYWRWaXN1YWxPcHRpb25zLFxufSBmcm9tICcuL3RleHR1cmVzJztcblxuZXhwb3J0IGludGVyZmFjZSBXYWxsQUFCQiB7XG4gIG1pblg6IG51bWJlcjtcbiAgbWF4WDogbnVtYmVyO1xuICBtaW5aOiBudW1iZXI7XG4gIG1heFo6IG51bWJlcjtcbn1cblxuZXhwb3J0IGludGVyZmFjZSBHYXRlRW50aXR5IHtcbiAgaWQ6IHN0cmluZztcbiAgeDogbnVtYmVyO1xuICB6OiBudW1iZXI7XG4gIHJvdGF0aW9uWTogbnVtYmVyO1xuICB3aWR0aDogbnVtYmVyO1xuICBocDogbnVtYmVyO1xuICBtYXhIcDogbnVtYmVyO1xuICBsZXZlbDogbnVtYmVyO1xuICBicm9rZW46IGJvb2xlYW47XG4gIGdyb3VwOiBUSFJFRS5Hcm91cDtcbiAgcGxhbmtzOiBUSFJFRS5NZXNoW107XG4gIGhpdEZsYXNoOiBudW1iZXI7XG4gIHNwYXduRGlyWDogbnVtYmVyO1xuICBzcGF3bkRpclo6IG51bWJlcjtcbiAgYWFiYjogV2FsbEFBQkI7XG4gIHJlcXVpcmVzQXJzZW5hbD86IGJvb2xlYW47XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgRmxvb3JQYWQge1xuICBpZDogc3RyaW5nO1xuICBraW5kOiAndG93ZXInIHwgJ3VwZ3JhZGVfdG93ZXInIHwgJ2dhdGUnIHwgJ2JlbmNoJyB8ICdoZWFsJyB8ICd1bmxvY2tfcm9vbScgfCAnYXJzZW5hbCc7XG4gIHg6IG51bWJlcjtcbiAgejogbnVtYmVyO1xuICByYWRpdXM6IG51bWJlcjtcbiAgY29zdDogbnVtYmVyO1xuICBsYWJlbDogc3RyaW5nO1xuICBwcm9ncmVzczogbnVtYmVyO1xuICBtYXhlZDogYm9vbGVhbjtcbiAgaGlkZGVuPzogYm9vbGVhbjtcbiAgcmVxdWlyZXNBcnNlbmFsPzogYm9vbGVhbjtcbiAgdGFyZ2V0SW5kZXg6IG51bWJlcjtcbiAgbWVzaDogVEhSRUUuTWVzaDtcbiAgY2FudmFzOiBIVE1MQ2FudmFzRWxlbWVudDtcbiAgdGV4dHVyZTogVEhSRUUuQ2FudmFzVGV4dHVyZTtcbiAgbGFzdEtleTogc3RyaW5nO1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIEVudlByb3BUZW1wbGF0ZXMge1xuICBwaW5lOiBUSFJFRS5PYmplY3QzRDtcbiAgcm9jazogVEhSRUUuT2JqZWN0M0Q7XG4gIGNhY3R1czogVEhSRUUuT2JqZWN0M0Q7XG4gIGJlbmNoOiBUSFJFRS5PYmplY3QzRDtcbn1cblxuZXhwb3J0IGNvbnN0IFJPT00xX01JTl9YID0gLTYuNTtcbmV4cG9ydCBjb25zdCBST09NMV9NQVhfWCA9IDYuNTtcbmV4cG9ydCBjb25zdCBST09NMV9NSU5fWiA9IC01LjU7XG5leHBvcnQgY29uc3QgUk9PTTFfTUFYX1ogPSA2LjU7XG5cbmV4cG9ydCBjb25zdCBST09NMl9NSU5fWCA9IDYuNTtcbmV4cG9ydCBjb25zdCBST09NMl9NQVhfWCA9IDE3LjU7XG5leHBvcnQgY29uc3QgUk9PTTJfTUlOX1ogPSAtNS41O1xuZXhwb3J0IGNvbnN0IFJPT00yX01BWF9aID0gNi41O1xuXG5leHBvcnQgY29uc3QgQVJTRU5BTF9VTkxPQ0tfQ09TVCA9IDYwO1xuXG5leHBvcnQgY2xhc3MgR2FtZVdvcmxkIHtcbiAgcHVibGljIHJlYWRvbmx5IGdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHB1YmxpYyByZWFkb25seSB3YWxsczogV2FsbEFBQkJbXSA9IFtdO1xuICBwdWJsaWMgcmVhZG9ubHkgZ2F0ZXM6IEdhdGVFbnRpdHlbXSA9IFtdO1xuICBwdWJsaWMgcmVhZG9ubHkgcGFkczogRmxvb3JQYWRbXSA9IFtdO1xuICBwdWJsaWMgcmVhZG9ubHkgdG93ZXJQb3NpdGlvbnM6IEFycmF5PHsgeDogbnVtYmVyOyB6OiBudW1iZXI7IHJlcXVpcmVzQXJzZW5hbDogYm9vbGVhbiB9PiA9IFtcbiAgICB7IHg6IC00LjIsIHo6IC0zLjgsIHJlcXVpcmVzQXJzZW5hbDogZmFsc2UgfSxcbiAgICB7IHg6IDkuMCwgejogLTMuOCwgcmVxdWlyZXNBcnNlbmFsOiB0cnVlIH0sXG4gICAgeyB4OiAxNS4wLCB6OiAtMy44LCByZXF1aXJlc0Fyc2VuYWw6IHRydWUgfSxcbiAgXTtcblxuICAvLyBEeW5hbWljIHNsaWRpbmcgc2VjdXJpdHkgZG9vcnNcbiAgcHVibGljIGVudHJhbmNlR2F0ZUNsb3NlZCA9IGZhbHNlO1xuICBwdWJsaWMgYXJzZW5hbFVubG9ja2VkID0gZmFsc2U7XG4gIHB1YmxpYyByZWFkb25seSBlbnRyYW5jZUdhdGVBQUJCOiBXYWxsQUFCQiA9IHsgbWluWDogLTIuMiwgbWF4WDogMi4yLCBtaW5aOiA2LjE1LCBtYXhaOiA2Ljg1IH07XG4gIHB1YmxpYyByZWFkb25seSBhcnNlbmFsRG9vckFBQkI6IFdhbGxBQUJCID0geyBtaW5YOiA2LjE1LCBtYXhYOiA2Ljg1LCBtaW5aOiAtMS4yLCBtYXhaOiAyLjYgfTtcblxuICBwcml2YXRlIGVudHJhbmNlRG9vclBhbmVsITogVEhSRUUuR3JvdXA7XG4gIHByaXZhdGUgZW50cmFuY2VCZWFjb25NYXQhOiBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbDtcbiAgcHJpdmF0ZSBlbnRyYW5jZUNsb3NlQW5pbSA9IDA7IC8vIDAgPSBvcGVuLCAxID0gY2xvc2VkXG5cbiAgcHJpdmF0ZSBhcnNlbmFsRG9vclBhbmVsITogVEhSRUUuR3JvdXA7XG4gIHByaXZhdGUgYXJzZW5hbEJlYWNvbk1hdCE6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsO1xuICBwcml2YXRlIGFyc2VuYWxWZWlsTWVzaCE6IFRIUkVFLk1lc2g7XG4gIHByaXZhdGUgYXJzZW5hbE9wZW5BbmltID0gMDsgLy8gMCA9IGxvY2tlZCwgMSA9IG9wZW5cblxuICBwcml2YXRlIGd1aWRlQXJyb3dzOiBUSFJFRS5NZXNoW10gPSBbXTtcbiAgcHJpdmF0ZSBhcnNlbmFsTGlnaHQhOiBUSFJFRS5Qb2ludExpZ2h0O1xuXG4gIHByaXZhdGUgZ3Jhc3NUZXg6IFRIUkVFLkNhbnZhc1RleHR1cmU7XG4gIHByaXZhdGUgZGVzZXJ0VGV4OiBUSFJFRS5DYW52YXNUZXh0dXJlO1xuICBwcml2YXRlIHRlcnJhaW5NYXQ6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsO1xuICBwcml2YXRlIHdhdGVyTWF0OiBUSFJFRS5TaGFkZXJNYXRlcmlhbDtcbiAgcHJpdmF0ZSBza3lNYXQ6IFRIUkVFLlNoYWRlck1hdGVyaWFsO1xuICBwcml2YXRlIGdyYXNzUHJvcHMgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgcHJpdmF0ZSBkZXNlcnRQcm9wcyA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICBwcml2YXRlIHJpdmVyTWVzaDogVEhSRUUuTWVzaDtcbiAgcHJpdmF0ZSBvYXNpc01lc2g6IFRIUkVFLk1lc2g7XG4gIHByaXZhdGUgY3VycmVudEJpb21lOiBCaW9tZVR5cGUgPSAnZ3Jhc3MnO1xuXG4gIGNvbnN0cnVjdG9yKHRlbXBsYXRlczogRW52UHJvcFRlbXBsYXRlcykge1xuICAgIHRoaXMuZ3Jhc3NUZXggPSBjcmVhdGVUZXJyYWluVGV4dHVyZSgnZ3Jhc3MnKTtcbiAgICB0aGlzLmRlc2VydFRleCA9IGNyZWF0ZVRlcnJhaW5UZXh0dXJlKCdkZXNlcnQnKTtcbiAgICB0aGlzLndhdGVyTWF0ID0gY3JlYXRlV2F0ZXJNYXRlcmlhbCgpO1xuICAgIHRoaXMuc2t5TWF0ID0gY3JlYXRlU2t5RG9tZU1hdGVyaWFsKCk7XG5cbiAgICAvLyBTa3kgZG9tZVxuICAgIGNvbnN0IHNreSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5TcGhlcmVHZW9tZXRyeSgxMzAsIDI0LCAxNiksIHRoaXMuc2t5TWF0KTtcbiAgICB0aGlzLmdyb3VwLmFkZChza3kpO1xuXG4gICAgLy8gT3V0ZXIgdGVycmFpbiBwbGFuZVxuICAgIHRoaXMudGVycmFpbk1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBtYXA6IHRoaXMuZ3Jhc3NUZXgsXG4gICAgICByb3VnaG5lc3M6IDAuODgsXG4gICAgICBtZXRhbG5lc3M6IDAuMCxcbiAgICB9KTtcbiAgICBjb25zdCB0ZXJyYWluID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLlBsYW5lR2VvbWV0cnkoMTgwLCAxODApLCB0aGlzLnRlcnJhaW5NYXQpO1xuICAgIHRlcnJhaW4ucm90YXRpb24ueCA9IC1NYXRoLlBJIC8gMjtcbiAgICB0ZXJyYWluLnBvc2l0aW9uLnkgPSAtMC4wMztcbiAgICB0ZXJyYWluLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgIHRoaXMuZ3JvdXAuYWRkKHRlcnJhaW4pO1xuXG4gICAgLy8gUml2ZXIgKGZ1cnRoZXIgbm9ydGggc28gaXQgZnJhbWVzIHRoZSBiYXR0bGVmaWVsZCBuaWNlbHkpXG4gICAgdGhpcy5yaXZlck1lc2ggPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeSgxNjAsIDYuMiksIHRoaXMud2F0ZXJNYXQpO1xuICAgIHRoaXMucml2ZXJNZXNoLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gICAgdGhpcy5yaXZlck1lc2gucG9zaXRpb24uc2V0KDUsIDAuMCwgLTIzLjUpO1xuICAgIHRoaXMuZ3JvdXAuYWRkKHRoaXMucml2ZXJNZXNoKTtcblxuICAgIC8vIERlc2VydCBvYXNpcyBwb25kXG4gICAgY29uc3Qgb2FzaXNHZW8gPSBuZXcgVEhSRUUuQ2lyY2xlR2VvbWV0cnkoNi41LCAyNCk7XG4gICAgb2FzaXNHZW8uc2NhbGUoMS42LCAwLjg1LCAxKTtcbiAgICB0aGlzLm9hc2lzTWVzaCA9IG5ldyBUSFJFRS5NZXNoKG9hc2lzR2VvLCB0aGlzLndhdGVyTWF0KTtcbiAgICB0aGlzLm9hc2lzTWVzaC5yb3RhdGlvbi54ID0gLU1hdGguUEkgLyAyO1xuICAgIHRoaXMub2FzaXNNZXNoLnBvc2l0aW9uLnNldCgtMTQsIDAuMDEsIC0yMS4wKTtcbiAgICB0aGlzLm9hc2lzTWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5ncm91cC5hZGQodGhpcy5vYXNpc01lc2gpO1xuXG4gICAgLy8gRXNjYXBlIFN0cmVldCAoQXNwaGFsdCBwYXRoIGxlYWRpbmcgTm9ydGggaW50byBSb29tIDEpXG4gICAgdGhpcy5idWlsZEVzY2FwZVN0cmVldCgpO1xuXG4gICAgLy8gUm9vbSAxIENvbmNyZXRlIEZsb29yIFNsYWJcbiAgICBjb25zdCBjb25jcmV0ZVRleCA9IGNyZWF0ZUNvbmNyZXRlVGV4dHVyZSgpO1xuICAgIGNvbnN0IHNsYWIxTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgIG1hcDogY29uY3JldGVUZXgsXG4gICAgICByb3VnaG5lc3M6IDAuNzYsXG4gICAgICBtZXRhbG5lc3M6IDAuMDQsXG4gICAgfSk7XG4gICAgY29uc3Qgc2xhYjEgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMTMuMCwgMC4xNiwgMTIuMCksIHNsYWIxTWF0KTtcbiAgICBzbGFiMS5wb3NpdGlvbi5zZXQoMCwgLTAuMDgsIDAuNSk7XG4gICAgc2xhYjEucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgdGhpcy5ncm91cC5hZGQoc2xhYjEpO1xuXG4gICAgLy8gUm9vbSAyIEFyc2VuYWwgVGFjdGljYWwgTWV0YWwgRmxvb3IgU2xhYlxuICAgIGNvbnN0IGFyc2VuYWxUZXggPSBjcmVhdGVBcnNlbmFsRmxvb3JUZXh0dXJlKCk7XG4gICAgY29uc3Qgc2xhYjJNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgbWFwOiBhcnNlbmFsVGV4LFxuICAgICAgcm91Z2huZXNzOiAwLjUyLFxuICAgICAgbWV0YWxuZXNzOiAwLjI4LFxuICAgIH0pO1xuICAgIGNvbnN0IHNsYWIyID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KDExLjAsIDAuMTYsIDEyLjApLCBzbGFiMk1hdCk7XG4gICAgc2xhYjIucG9zaXRpb24uc2V0KDEyLjAsIC0wLjA4LCAwLjUpO1xuICAgIHNsYWIyLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgIHRoaXMuZ3JvdXAuYWRkKHNsYWIyKTtcblxuICAgIC8vIEJ1aWxkIGFsbCB3YWxscywgZmVuY2VzLCBicmVha2FibGUgZ2F0ZXMsIGFuZCBzbGlkaW5nIHNlY3VyaXR5IGRvb3JzXG4gICAgdGhpcy5idWlsZENvbXBvdW5kV2FsbHNBbmREb29ycygpO1xuXG4gICAgLy8gQnVpbGQgQXJzZW5hbCBSb29tIGludGVyaW9yIChXZWFwb24gRGlzcGxheSBSYWNrICsgVXBncmFkZSBCZW5jaCArIExpZ2h0aW5nKVxuICAgIHRoaXMuYnVpbGRBcnNlbmFsSW50ZXJpb3IodGVtcGxhdGVzKTtcblxuICAgIC8vIEJ1aWxkIEZsb29yIFBhZHNcbiAgICB0aGlzLmJ1aWxkRmxvb3JQYWRzKCk7XG5cbiAgICAvLyBFeHRlcmlvciBwcm9wcyBmb3IgR3Jhc3MgJiBEZXNlcnQgYmlvbWVzXG4gICAgdGhpcy5idWlsZEJpb21lUHJvcHModGVtcGxhdGVzKTtcbiAgfVxuXG4gIHByaXZhdGUgYnVpbGRFc2NhcGVTdHJlZXQoKTogdm9pZCB7XG4gICAgY29uc3QgYXNwaGFsdFRleCA9IGNyZWF0ZUFzcGhhbHRUZXh0dXJlKCk7XG4gICAgY29uc3Qgcm9hZE1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBtYXA6IGFzcGhhbHRUZXgsXG4gICAgICByb3VnaG5lc3M6IDAuODUsXG4gICAgICBtZXRhbG5lc3M6IDAuMDUsXG4gICAgfSk7XG4gICAgY29uc3Qgcm9hZCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSg3LjgsIDAuMSwgMjEuMCksIHJvYWRNYXQpO1xuICAgIHJvYWQucG9zaXRpb24uc2V0KDAsIC0wLjA1LCAxNy4wKTtcbiAgICByb2FkLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgIHRoaXMuZ3JvdXAuYWRkKHJvYWQpO1xuXG4gICAgLy8gQ29uY3JldGUgY3VyYnMgZmxhbmtpbmcgdGhlIHN0cmVldFxuICAgIGNvbnN0IGN1cmJNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHhiOWI2YWIsIHJvdWdobmVzczogMC44IH0pO1xuICAgIGZvciAoY29uc3Qgc3ggb2YgWy00LjE1LCA0LjE1XSkge1xuICAgICAgY29uc3QgY3VyYiA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgwLjUsIDAuMjQsIDIxLjApLCBjdXJiTWF0KTtcbiAgICAgIGN1cmIucG9zaXRpb24uc2V0KHN4LCAwLjEyLCAxNy4wKTtcbiAgICAgIGN1cmIuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICBjdXJiLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgdGhpcy5ncm91cC5hZGQoY3VyYik7XG4gICAgfVxuXG4gICAgLy8gU3RyZWV0bGFtcHMgYWxvbmcgdGhlIGVzY2FwZSByb2FkXG4gICAgY29uc3QgcG9sZU1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweDNiNDY1NCwgcm91Z2huZXNzOiAwLjQsIG1ldGFsbmVzczogMC42NSB9KTtcbiAgICBjb25zdCBidWxiTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiAweGZmZjBiMyxcbiAgICAgIGVtaXNzaXZlOiAweGZmZDI1YSxcbiAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAxLjYsXG4gICAgfSk7XG4gICAgZm9yIChjb25zdCBbbHgsIGx6XSBvZiBbXG4gICAgICBbLTQuNiwgMTAuNV0sXG4gICAgICBbNC42LCAxMC41XSxcbiAgICAgIFstNC42LCAxOC41XSxcbiAgICAgIFs0LjYsIDE4LjVdLFxuICAgIF0pIHtcbiAgICAgIGNvbnN0IGxhbXBHcm91cCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgICAgbGFtcEdyb3VwLnBvc2l0aW9uLnNldChseCwgMCwgbHopO1xuICAgICAgY29uc3QgcG9sZSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5DeWxpbmRlckdlb21ldHJ5KDAuMDksIDAuMTIsIDMuOCwgOCksIHBvbGVNYXQpO1xuICAgICAgcG9sZS5wb3NpdGlvbi55ID0gMS45O1xuICAgICAgcG9sZS5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgIGNvbnN0IGFybSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgxLjEsIDAuMSwgMC4xKSwgcG9sZU1hdCk7XG4gICAgICBhcm0ucG9zaXRpb24uc2V0KGx4IDwgMCA/IDAuNSA6IC0wLjUsIDMuNywgMCk7XG4gICAgICBjb25zdCBoZWFkID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KDAuNSwgMC4xNiwgMC4yOCksIGJ1bGJNYXQpO1xuICAgICAgaGVhZC5wb3NpdGlvbi5zZXQobHggPCAwID8gMC45NSA6IC0wLjk1LCAzLjYyLCAwKTtcbiAgICAgIGxhbXBHcm91cC5hZGQocG9sZSwgYXJtLCBoZWFkKTtcbiAgICAgIHRoaXMuZ3JvdXAuYWRkKGxhbXBHcm91cCk7XG4gICAgfVxuXG4gICAgLy8gR2xvd2luZyBncmVlbiBkaXJlY3Rpb25hbCBjaGV2cm9ucyBvbiB0aGUgc3RyZWV0IGd1aWRpbmcgcGxheWVyIGludG8gUm9vbSAxXG4gICAgY29uc3QgYXJyb3dTaGFwZSA9IG5ldyBUSFJFRS5TaGFwZSgpO1xuICAgIGFycm93U2hhcGUubW92ZVRvKDAsIDAuOSk7XG4gICAgYXJyb3dTaGFwZS5saW5lVG8oMC44NSwgLTAuMzUpO1xuICAgIGFycm93U2hhcGUubGluZVRvKDAuNDUsIC0wLjM1KTtcbiAgICBhcnJvd1NoYXBlLmxpbmVUbygwLCAwLjMpO1xuICAgIGFycm93U2hhcGUubGluZVRvKC0wLjQ1LCAtMC4zNSk7XG4gICAgYXJyb3dTaGFwZS5saW5lVG8oLTAuODUsIC0wLjM1KTtcbiAgICBhcnJvd1NoYXBlLmNsb3NlUGF0aCgpO1xuICAgIGNvbnN0IGFycm93R2VvID0gbmV3IFRIUkVFLlNoYXBlR2VvbWV0cnkoYXJyb3dTaGFwZSk7XG4gICAgYXJyb3dHZW8ucm90YXRlWCgtTWF0aC5QSSAvIDIpO1xuXG4gICAgZm9yIChjb25zdCBheiBvZiBbMTQuMiwgMTEuNCwgOC42XSkge1xuICAgICAgY29uc3QgbWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgICAgY29sb3I6IDB4M2RmZjdhLFxuICAgICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgICAgb3BhY2l0eTogMC43OCxcbiAgICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICB9KTtcbiAgICAgIGNvbnN0IG0gPSBuZXcgVEhSRUUuTWVzaChhcnJvd0dlbywgbWF0KTtcbiAgICAgIG0ucG9zaXRpb24uc2V0KDAsIDAuMDMsIGF6KTtcbiAgICAgIHRoaXMuZ3JvdXAuYWRkKG0pO1xuICAgICAgdGhpcy5ndWlkZUFycm93cy5wdXNoKG0pO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgYnVpbGRDb21wb3VuZFdhbGxzQW5kRG9vcnMoKTogdm9pZCB7XG4gICAgY29uc3Qgd2FsbE1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweGM4YzJiMCwgcm91Z2huZXNzOiAwLjcyLCBtZXRhbG5lc3M6IDAuMDQgfSk7XG4gICAgY29uc3QgY2FwTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4OGQ5N2E1LCByb3VnaG5lc3M6IDAuNSwgbWV0YWxuZXNzOiAwLjM1IH0pO1xuICAgIGNvbnN0IHBvc3RNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHg3Yzg3OTYsIHJvdWdobmVzczogMC40MiwgbWV0YWxuZXNzOiAwLjU1IH0pO1xuICAgIGNvbnN0IGZlbmNlVGV4ID0gY3JlYXRlQ2hhaW5MaW5rVGV4dHVyZSgpO1xuICAgIGNvbnN0IGZlbmNlTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgIG1hcDogZmVuY2VUZXgsXG4gICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgIGFscGhhVGVzdDogMC4xNSxcbiAgICAgIHNpZGU6IFRIUkVFLkRvdWJsZVNpZGUsXG4gICAgICByb3VnaG5lc3M6IDAuMzgsXG4gICAgICBtZXRhbG5lc3M6IDAuNSxcbiAgICB9KTtcbiAgICBjb25zdCBoYXphcmRUZXggPSBjcmVhdGVIYXphcmRTdHJpcGVUZXh0dXJlKCk7XG4gICAgY29uc3QgaGF6YXJkTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgbWFwOiBoYXphcmRUZXgsIHJvdWdobmVzczogMC42IH0pO1xuXG4gICAgY29uc3QgYWRkV2FsbFNlZ21lbnQgPSAoY3g6IG51bWJlciwgY3o6IG51bWJlciwgc3g6IG51bWJlciwgc3o6IG51bWJlciwgd2l0aEZlbmNlID0gdHJ1ZSkgPT4ge1xuICAgICAgY29uc3QgaCA9IDAuODI7XG4gICAgICBjb25zdCB3YWxsID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KHN4LCBoLCBzeiksIHdhbGxNYXQpO1xuICAgICAgd2FsbC5wb3NpdGlvbi5zZXQoY3gsIGggKiAwLjUsIGN6KTtcbiAgICAgIHdhbGwuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICB3YWxsLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgdGhpcy5ncm91cC5hZGQod2FsbCk7XG5cbiAgICAgIC8vIEFyY2hpdGVjdHVyYWwgY29waW5nIGNhcCBvbiB0b3Agb2YgY29uY3JldGUgd2FsbFxuICAgICAgY29uc3QgY2FwID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KHN4ICsgMC4wOCwgMC4xLCBzeiArIDAuMDgpLCBjYXBNYXQpO1xuICAgICAgY2FwLnBvc2l0aW9uLnNldChjeCwgaCArIDAuMDUsIGN6KTtcbiAgICAgIGNhcC5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgIHRoaXMuZ3JvdXAuYWRkKGNhcCk7XG5cbiAgICAgIGlmICh3aXRoRmVuY2UpIHtcbiAgICAgICAgY29uc3QgbGVuID0gTWF0aC5tYXgoc3gsIHN6KTtcbiAgICAgICAgY29uc3QgZmVuY2VIID0gMS4yNTtcbiAgICAgICAgY29uc3QgZlRleCA9IGZlbmNlVGV4LmNsb25lKCk7XG4gICAgICAgIGZUZXgubmVlZHNVcGRhdGUgPSB0cnVlO1xuICAgICAgICBmVGV4LnJlcGVhdC5zZXQoTWF0aC5tYXgoMSwgTWF0aC5yb3VuZChsZW4gKiAwLjkpKSwgMSk7XG4gICAgICAgIGNvbnN0IGZNYXQgPSBmZW5jZU1hdC5jbG9uZSgpO1xuICAgICAgICBmTWF0Lm1hcCA9IGZUZXg7XG4gICAgICAgIGNvbnN0IGZlbmNlID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLlBsYW5lR2VvbWV0cnkobGVuLCBmZW5jZUgpLCBmTWF0KTtcbiAgICAgICAgZmVuY2UucG9zaXRpb24uc2V0KGN4LCBoICsgMC4xICsgZmVuY2VIICogMC41LCBjeik7XG4gICAgICAgIGlmIChzeiA+IHN4KSBmZW5jZS5yb3RhdGlvbi55ID0gTWF0aC5QSSAqIDAuNTtcbiAgICAgICAgdGhpcy5ncm91cC5hZGQoZmVuY2UpO1xuXG4gICAgICAgIC8vIFJlaW5mb3JjZWQgZW5kIHBvc3RzXG4gICAgICAgIGNvbnN0IHBHZW8gPSBuZXcgVEhSRUUuQ3lsaW5kZXJHZW9tZXRyeSgwLjExLCAwLjEyLCBoICsgZmVuY2VIICsgMC4yNSwgOCk7XG4gICAgICAgIGNvbnN0IGR4ID0gc3ggPiBzeiA/IHN4ICogMC41IDogMDtcbiAgICAgICAgY29uc3QgZHogPSBzeiA+IHN4ID8gc3ogKiAwLjUgOiAwO1xuICAgICAgICBmb3IgKGNvbnN0IHMgb2YgWy0xLCAxXSkge1xuICAgICAgICAgIGNvbnN0IHBvc3QgPSBuZXcgVEhSRUUuTWVzaChwR2VvLCBwb3N0TWF0KTtcbiAgICAgICAgICBwb3N0LnBvc2l0aW9uLnNldChjeCArIGR4ICogcywgKGggKyBmZW5jZUggKyAwLjEpICogMC41LCBjeiArIGR6ICogcyk7XG4gICAgICAgICAgcG9zdC5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgICB0aGlzLmdyb3VwLmFkZChwb3N0KTtcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICB0aGlzLndhbGxzLnB1c2goe1xuICAgICAgICBtaW5YOiBjeCAtIHN4ICogMC41LFxuICAgICAgICBtYXhYOiBjeCArIHN4ICogMC41LFxuICAgICAgICBtaW5aOiBjeiAtIHN6ICogMC41LFxuICAgICAgICBtYXhaOiBjeiArIHN6ICogMC41LFxuICAgICAgfSk7XG4gICAgfTtcblxuICAgIGNvbnN0IHQgPSAwLjU1O1xuXG4gICAgLy8gLS0tIFJPT00gMSAoU21hbGwgU2FmZSBSb29tOiB4IFx1MjIwOCBbLTYuNSwgNi41XSwgeiBcdTIyMDggWy01LjUsIDYuNV0pIC0tLVxuICAgIC8vIE5vcnRoIHdhbGwgKGdhcCBhdCB4IFx1MjIwOCBbLTIuMSwgMi4xXSBmb3IgZ2F0ZV8wKVxuICAgIGFkZFdhbGxTZWdtZW50KC00LjMsIC01LjUsIDQuNCwgdCk7XG4gICAgYWRkV2FsbFNlZ21lbnQoNC4zLCAtNS41LCA0LjQsIHQpO1xuICAgIC8vIFdlc3Qgd2FsbCAoc29saWQpXG4gICAgYWRkV2FsbFNlZ21lbnQoLTYuNSwgMC41LCB0LCAxMi41KTtcbiAgICAvLyBTb3V0aCB3YWxsIChnYXAgYXQgeCBcdTIyMDggWy0yLjIsIDIuMl0gZm9yIFNvdXRoIEVudHJhbmNlIFNlY3VyaXR5IEdhdGUpXG4gICAgYWRkV2FsbFNlZ21lbnQoLTQuMzUsIDYuNSwgNC4zLCB0KTtcbiAgICBhZGRXYWxsU2VnbWVudCg0LjM1LCA2LjUsIDQuMywgdCk7XG5cbiAgICAvLyBFYXN0IFBhcnRpdGlvbiBXYWxsIGJldHdlZW4gUm9vbSAxICYgUm9vbSAyIChnYXAgYXQgeiBcdTIyMDggWy0xLjIsIDIuNl0gZm9yIEFyc2VuYWwgRG9vcilcbiAgICBhZGRXYWxsU2VnbWVudCg2LjUsIC0zLjM1LCB0LCA0LjMpO1xuICAgIGFkZFdhbGxTZWdtZW50KDYuNSwgNC41NSwgdCwgMy45KTtcblxuICAgIC8vIC0tLSBST09NIDIgKEFyc2VuYWwgUm9vbTogeCBcdTIyMDggWzYuNSwgMTcuNV0sIHogXHUyMjA4IFstNS41LCA2LjVdKSAtLS1cbiAgICAvLyBOb3J0aCB3YWxsIChnYXAgYXQgeCBcdTIyMDggWzkuOSwgMTQuMV0gZm9yIGdhdGVfMSlcbiAgICBhZGRXYWxsU2VnbWVudCg4LjIsIC01LjUsIDMuNCwgdCk7XG4gICAgYWRkV2FsbFNlZ21lbnQoMTUuOCwgLTUuNSwgMy40LCB0KTtcbiAgICAvLyBTb3V0aCB3YWxsIChzb2xpZClcbiAgICBhZGRXYWxsU2VnbWVudCgxMi4wLCA2LjUsIDExLjUsIHQpO1xuICAgIC8vIEVhc3Qgd2FsbCAoZ2FwIGF0IHogXHUyMjA4IFstMS40LCAyLjRdIGZvciBnYXRlXzIpXG4gICAgYWRkV2FsbFNlZ21lbnQoMTcuNSwgLTMuNDUsIHQsIDQuMSk7XG4gICAgYWRkV2FsbFNlZ21lbnQoMTcuNSwgNC40NSwgdCwgNC4xKTtcblxuICAgIC8vIEhhemFyZCB0aHJlc2hvbGQgc3RyaXBzIGF0IGRvb3J3YXlzXG4gICAgY29uc3QgaFN0cmlwMSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5QbGFuZUdlb21ldHJ5KDQuNCwgMC42NSksIGhhemFyZE1hdCk7XG4gICAgaFN0cmlwMS5yb3RhdGlvbi54ID0gLU1hdGguUEkgLyAyO1xuICAgIGhTdHJpcDEucG9zaXRpb24uc2V0KDAsIDAuMDIsIDYuNSk7XG4gICAgdGhpcy5ncm91cC5hZGQoaFN0cmlwMSk7XG5cbiAgICBjb25zdCBoU3RyaXAyID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLlBsYW5lR2VvbWV0cnkoMy44LCAwLjY1KSwgaGF6YXJkTWF0KTtcbiAgICBoU3RyaXAyLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gICAgaFN0cmlwMi5yb3RhdGlvbi56ID0gTWF0aC5QSSAqIDAuNTtcbiAgICBoU3RyaXAyLnBvc2l0aW9uLnNldCg2LjUsIDAuMDIsIDAuNyk7XG4gICAgdGhpcy5ncm91cC5hZGQoaFN0cmlwMik7XG5cbiAgICAvLyAtLS0gU09VVEggRU5UUkFOQ0UgU0VDVVJJVFkgR0FURSAoU3RhcnRzIE9QRU4sIHNsYW1zIFNIVVQgd2hlbiBwbGF5ZXIgZW50ZXJzIFJvb20gMSkgLS0tXG4gICAgY29uc3QgZW50RnJhbWUgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICBlbnRGcmFtZS5wb3NpdGlvbi5zZXQoMCwgMCwgNi41KTtcbiAgICBjb25zdCBzdGVlbE1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweDM4NDY1Nywgcm91Z2huZXNzOiAwLjQsIG1ldGFsbmVzczogMC42NSB9KTtcbiAgICBjb25zdCBlbnRQb3N0TCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgwLjMyLCAyLjQsIDAuNDIpLCBzdGVlbE1hdCk7XG4gICAgZW50UG9zdEwucG9zaXRpb24uc2V0KC0yLjIsIDEuMiwgMCk7XG4gICAgZW50UG9zdEwuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgY29uc3QgZW50UG9zdFIgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4zMiwgMi40LCAwLjQyKSwgc3RlZWxNYXQpO1xuICAgIGVudFBvc3RSLnBvc2l0aW9uLnNldCgyLjIsIDEuMiwgMCk7XG4gICAgZW50UG9zdFIuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgY29uc3QgZW50QmVhbSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSg0LjgsIDAuMjgsIDAuNDYpLCBzdGVlbE1hdCk7XG4gICAgZW50QmVhbS5wb3NpdGlvbi5zZXQoMCwgMi4zOCwgMCk7XG4gICAgZW50QmVhbS5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICB0aGlzLmVudHJhbmNlQmVhY29uTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiAweDNkZmY3YSxcbiAgICAgIGVtaXNzaXZlOiAweDI2ZTg2MCxcbiAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAxLjgsXG4gICAgfSk7XG4gICAgY29uc3QgZW50QmVhY29uID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KDEuNCwgMC4xOCwgMC4yOCksIHRoaXMuZW50cmFuY2VCZWFjb25NYXQpO1xuICAgIGVudEJlYWNvbi5wb3NpdGlvbi5zZXQoMCwgMi42LCAwKTtcbiAgICBlbnRGcmFtZS5hZGQoZW50UG9zdEwsIGVudFBvc3RSLCBlbnRCZWFtLCBlbnRCZWFjb24pO1xuICAgIHRoaXMuZ3JvdXAuYWRkKGVudEZyYW1lKTtcblxuICAgIC8vIFNsaWRpbmcgc3RlZWwgZG9vciBwYW5lbCAoc3RhcnRzIHNsaWQgdG8gdGhlIGxlZnQgYXQgeCA9IC00LjIsIGNsb3NlcyB0byB4ID0gMClcbiAgICB0aGlzLmVudHJhbmNlRG9vclBhbmVsID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gICAgY29uc3QgZG9vclNsYWIgPSBuZXcgVEhSRUUuTWVzaChcbiAgICAgIG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSg0LjE1LCAyLjEsIDAuMjIpLFxuICAgICAgbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4NGI1YzcwLCByb3VnaG5lc3M6IDAuNDUsIG1ldGFsbmVzczogMC41NSB9KVxuICAgICk7XG4gICAgZG9vclNsYWIucG9zaXRpb24ueSA9IDEuMDU7XG4gICAgZG9vclNsYWIuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgZG9vclNsYWIucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgY29uc3QgZG9vclN0cmlwZSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSg0LjE4LCAwLjM0LCAwLjI2KSwgaGF6YXJkTWF0KTtcbiAgICBkb29yU3RyaXBlLnBvc2l0aW9uLnkgPSAwLjQyO1xuICAgIHRoaXMuZW50cmFuY2VEb29yUGFuZWwuYWRkKGRvb3JTbGFiLCBkb29yU3RyaXBlKTtcbiAgICB0aGlzLmVudHJhbmNlRG9vclBhbmVsLnBvc2l0aW9uLnNldCgtNC4xLCAwLCA2LjUpO1xuICAgIHRoaXMuZ3JvdXAuYWRkKHRoaXMuZW50cmFuY2VEb29yUGFuZWwpO1xuXG4gICAgLy8gLS0tIEVBU1QgQVJTRU5BTCBMT0NLRUQgRE9PUiAoU3RhcnRzIENMT1NFRCwgb3BlbnMgd2hlbiBwbGF5ZXIgYnV5cyBVbmxvY2sgUGFkKSAtLS1cbiAgICBjb25zdCBhcnNGcmFtZSA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgIGFyc0ZyYW1lLnBvc2l0aW9uLnNldCg2LjUsIDAsIDAuNyk7XG4gICAgY29uc3QgYXJzUG9zdE4gPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC40MiwgMi40NSwgMC4zMiksIHN0ZWVsTWF0KTtcbiAgICBhcnNQb3N0Ti5wb3NpdGlvbi5zZXQoMCwgMS4yMiwgLTEuOSk7XG4gICAgYXJzUG9zdE4uY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgY29uc3QgYXJzUG9zdFMgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC40MiwgMi40NSwgMC4zMiksIHN0ZWVsTWF0KTtcbiAgICBhcnNQb3N0Uy5wb3NpdGlvbi5zZXQoMCwgMS4yMiwgMS45KTtcbiAgICBhcnNQb3N0Uy5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICBjb25zdCBhcnNCZWFtID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KDAuNDYsIDAuMywgNC4yKSwgc3RlZWxNYXQpO1xuICAgIGFyc0JlYW0ucG9zaXRpb24uc2V0KDAsIDIuNCwgMCk7XG4gICAgYXJzQmVhbS5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICB0aGlzLmFyc2VuYWxCZWFjb25NYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IDB4ZmZjODJlLFxuICAgICAgZW1pc3NpdmU6IDB4ZmY5ZjFhLFxuICAgICAgZW1pc3NpdmVJbnRlbnNpdHk6IDEuOCxcbiAgICB9KTtcbiAgICBjb25zdCBhcnNCZWFjb24gPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4yOCwgMC4yLCAxLjUpLCB0aGlzLmFyc2VuYWxCZWFjb25NYXQpO1xuICAgIGFyc0JlYWNvbi5wb3NpdGlvbi5zZXQoMCwgMi42MiwgMCk7XG4gICAgYXJzRnJhbWUuYWRkKGFyc1Bvc3ROLCBhcnNQb3N0UywgYXJzQmVhbSwgYXJzQmVhY29uKTtcbiAgICB0aGlzLmdyb3VwLmFkZChhcnNGcmFtZSk7XG5cbiAgICAvLyBMb2NrZWQgc3RlZWwgZG9vciBwYW5lbCBpbiBFYXN0IGRvb3J3YXlcbiAgICB0aGlzLmFyc2VuYWxEb29yUGFuZWwgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICBjb25zdCBhcnNTbGFiID0gbmV3IFRIUkVFLk1lc2goXG4gICAgICBuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4yNCwgMi4xNSwgMy42NSksXG4gICAgICBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHgyZjQzNWEsIHJvdWdobmVzczogMC40LCBtZXRhbG5lc3M6IDAuNiB9KVxuICAgICk7XG4gICAgYXJzU2xhYi5wb3NpdGlvbi55ID0gMS4wNzU7XG4gICAgYXJzU2xhYi5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICBjb25zdCBhcnNTdHJpcGUgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4yOCwgMC4zOCwgMy42OCksIGhhemFyZE1hdCk7XG4gICAgYXJzU3RyaXBlLnBvc2l0aW9uLnkgPSAxLjA1O1xuICAgIHRoaXMuYXJzZW5hbERvb3JQYW5lbC5hZGQoYXJzU2xhYiwgYXJzU3RyaXBlKTtcbiAgICB0aGlzLmFyc2VuYWxEb29yUGFuZWwucG9zaXRpb24uc2V0KDYuNSwgMCwgMC43KTtcbiAgICB0aGlzLmdyb3VwLmFkZCh0aGlzLmFyc2VuYWxEb29yUGFuZWwpO1xuXG4gICAgLy8gU3VidGxlIGRhcmsgbG9ja2VkIHZlaWwgb3ZlciBSb29tIDIgdW50aWwgdW5sb2NrZWRcbiAgICB0aGlzLmFyc2VuYWxWZWlsTWVzaCA9IG5ldyBUSFJFRS5NZXNoKFxuICAgICAgbmV3IFRIUkVFLlBsYW5lR2VvbWV0cnkoMTAuNiwgMTEuNiksXG4gICAgICBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgICAgICBjb2xvcjogMHgwYjE2MjYsXG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICBvcGFjaXR5OiAwLjM4LFxuICAgICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICAgIH0pXG4gICAgKTtcbiAgICB0aGlzLmFyc2VuYWxWZWlsTWVzaC5yb3RhdGlvbi54ID0gLU1hdGguUEkgLyAyO1xuICAgIHRoaXMuYXJzZW5hbFZlaWxNZXNoLnBvc2l0aW9uLnNldCgxMi4wLCAwLjA1LCAwLjUpO1xuICAgIHRoaXMuZ3JvdXAuYWRkKHRoaXMuYXJzZW5hbFZlaWxNZXNoKTtcblxuICAgIC8vIC0tLSAzIEJSRUFLQUJMRSBERUZFTlNFIEdBVEVTIC0tLVxuICAgIHRoaXMuY3JlYXRlR2F0ZSgnZ2F0ZV9ub3J0aF8xJywgMCwgLTUuNSwgMCwgNC4yLCAwLCAtMSwgZmFsc2UpO1xuICAgIHRoaXMuY3JlYXRlR2F0ZSgnZ2F0ZV9ub3J0aF8yJywgMTIuMCwgLTUuNSwgMCwgNC4yLCAwLCAtMSwgdHJ1ZSk7XG4gICAgdGhpcy5jcmVhdGVHYXRlKCdnYXRlX2Vhc3RfMicsIDE3LjUsIDAuNSwgTWF0aC5QSSAqIDAuNSwgMy44LCAxLCAwLCB0cnVlKTtcbiAgfVxuXG4gIHByaXZhdGUgYnVpbGRBcnNlbmFsSW50ZXJpb3IodGVtcGxhdGVzOiBFbnZQcm9wVGVtcGxhdGVzKTogdm9pZCB7XG4gICAgLy8gMS4gVGFjdGljYWwgV2VhcG9uIFJhY2sgLyBUZXJtaW5hbCBpbiBSb29tIDIgKHggPSAxMS44LCB6ID0gNS4xKVxuICAgIGNvbnN0IHJhY2sgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICByYWNrLnBvc2l0aW9uLnNldCgxMS44LCAwLCA1LjE1KTtcblxuICAgIGNvbnN0IGJhc2VNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHgyMjMyNDQsIHJvdWdobmVzczogMC40MiwgbWV0YWxuZXNzOiAwLjU4IH0pO1xuICAgIGNvbnN0IHRyaW1NYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHgzOGI2ZmYsIGVtaXNzaXZlOiAweDE2ODhlMCwgZW1pc3NpdmVJbnRlbnNpdHk6IDEuNCB9KTtcbiAgICBjb25zdCB0YWJsZSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgzLjIsIDAuODgsIDEuMTUpLCBiYXNlTWF0KTtcbiAgICB0YWJsZS5wb3NpdGlvbi55ID0gMC40NDtcbiAgICB0YWJsZS5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICB0YWJsZS5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcblxuICAgIGNvbnN0IG5lb25CYXIgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMy4xLCAwLjEsIDEuMDUpLCB0cmltTWF0KTtcbiAgICBuZW9uQmFyLnBvc2l0aW9uLnNldCgwLCAwLjkxLCAwKTtcblxuICAgIC8vIFN0eWxpemVkIHdlYXBvbiBzaWxob3VldHRlcyBkaXNwbGF5ZWQgZmxhdC9hbmdsZWQgb24gdG9wIG9mIHRoZSBBcnNlbmFsIGNvdW50ZXJcbiAgICBjb25zdCBndW5Cb2R5TWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4ZmZhODI0LCByb3VnaG5lc3M6IDAuMzIsIG1ldGFsbmVzczogMC40NSB9KTtcbiAgICBjb25zdCBndW5CYXJyZWxNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHgxZTI2MzMsIHJvdWdobmVzczogMC4yOCwgbWV0YWxuZXNzOiAwLjcyIH0pO1xuICAgIGZvciAoY29uc3QgW2d4LCBnel0gb2YgW1xuICAgICAgWy0wLjc4LCAtMC4xXSxcbiAgICAgIFswLjc4LCAtMC4xXSxcbiAgICBdKSB7XG4gICAgICBjb25zdCBnQm9keSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgwLjk1LCAwLjE2LCAwLjI0KSwgZ3VuQm9keU1hdCk7XG4gICAgICBnQm9keS5wb3NpdGlvbi5zZXQoZ3gsIDEuMDYsIGd6KTtcbiAgICAgIGdCb2R5LmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgY29uc3QgZ0JhcnJlbCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgwLjQ4LCAwLjEsIDAuMSksIGd1bkJhcnJlbE1hdCk7XG4gICAgICBnQmFycmVsLnBvc2l0aW9uLnNldChneCArIDAuNjIsIDEuMDYsIGd6IC0gMC4wNCk7XG4gICAgICByYWNrLmFkZChnQm9keSwgZ0JhcnJlbCk7XG4gICAgfVxuXG4gICAgcmFjay5hZGQodGFibGUsIG5lb25CYXIpO1xuICAgIHRoaXMuZ3JvdXAuYWRkKHJhY2spO1xuICAgIHRoaXMud2FsbHMucHVzaCh7IG1pblg6IDEwLjEsIG1heFg6IDEzLjUsIG1pblo6IDQuNSwgbWF4WjogNS44IH0pO1xuXG4gICAgLy8gMi4gVXBncmFkZSBCZW5jaCBpbiBSb29tIDIgc291dGgtZWFzdCBjb3JuZXJcbiAgICBjb25zdCBiZW5jaCA9IHRlbXBsYXRlcy5iZW5jaC5jbG9uZSh0cnVlKTtcbiAgICBiZW5jaC5wb3NpdGlvbi5zZXQoMTUuMiwgMCwgNS4xKTtcbiAgICBiZW5jaC5yb3RhdGlvbi55ID0gTWF0aC5QSTtcbiAgICBiZW5jaC50cmF2ZXJzZSgobykgPT4ge1xuICAgICAgaWYgKG8gaW5zdGFuY2VvZiBUSFJFRS5NZXNoKSB7XG4gICAgICAgIG8uY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICAgIG8ucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICB9XG4gICAgfSk7XG4gICAgdGhpcy5ncm91cC5hZGQoYmVuY2gpO1xuICAgIHRoaXMud2FsbHMucHVzaCh7IG1pblg6IDEzLjgsIG1heFg6IDE2LjYsIG1pblo6IDQuNCwgbWF4WjogNS45IH0pO1xuXG4gICAgLy8gMy4gRGVkaWNhdGVkIEFyc2VuYWwgUm9vbSBhdG1vc3BoZXJpYyBhY2NlbnQgbGlnaHQgKGtlcHQgdmlzaWJsZT10cnVlLCBpbnRlbnNpdHkgdG9nZ2xlZClcbiAgICB0aGlzLmFyc2VuYWxMaWdodCA9IG5ldyBUSFJFRS5Qb2ludExpZ2h0KDB4NGZkMmZmLCAwLCAxNCwgMS42KTtcbiAgICB0aGlzLmFyc2VuYWxMaWdodC5wb3NpdGlvbi5zZXQoMTIuMCwgMy40LCAyLjIpO1xuICAgIHRoaXMuZ3JvdXAuYWRkKHRoaXMuYXJzZW5hbExpZ2h0KTtcbiAgfVxuXG4gIHByaXZhdGUgY3JlYXRlR2F0ZShcbiAgICBpZDogc3RyaW5nLFxuICAgIHg6IG51bWJlcixcbiAgICB6OiBudW1iZXIsXG4gICAgcm90WTogbnVtYmVyLFxuICAgIHdpZHRoOiBudW1iZXIsXG4gICAgc3Bhd25EaXJYOiBudW1iZXIsXG4gICAgc3Bhd25EaXJaOiBudW1iZXIsXG4gICAgcmVxdWlyZXNBcnNlbmFsOiBib29sZWFuXG4gICk6IHZvaWQge1xuICAgIGNvbnN0IGcgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICBnLnBvc2l0aW9uLnNldCh4LCAwLCB6KTtcbiAgICBnLnJvdGF0aW9uLnkgPSByb3RZO1xuXG4gICAgY29uc3QgZnJhbWVNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHg5ZTRiMTIsIHJvdWdobmVzczogMC41NSB9KTtcbiAgICBjb25zdCBwbGFua01hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweGYyOGQxZSwgcm91Z2huZXNzOiAwLjUgfSk7XG5cbiAgICBjb25zdCBwb3N0R2VvID0gbmV3IFRIUkVFLkJveEdlb21ldHJ5KDAuMjYsIDIuMSwgMC4zKTtcbiAgICBjb25zdCBwTCA9IG5ldyBUSFJFRS5NZXNoKHBvc3RHZW8sIGZyYW1lTWF0KTtcbiAgICBwTC5wb3NpdGlvbi5zZXQoLXdpZHRoICogMC41ICsgMC4xMywgMS4wNSwgMCk7XG4gICAgcEwuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgY29uc3QgcFIgPSBuZXcgVEhSRUUuTWVzaChwb3N0R2VvLCBmcmFtZU1hdCk7XG4gICAgcFIucG9zaXRpb24uc2V0KHdpZHRoICogMC41IC0gMC4xMywgMS4wNSwgMCk7XG4gICAgcFIuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgY29uc3QgdG9wQmVhbSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSh3aWR0aCwgMC4yNCwgMC4zKSwgZnJhbWVNYXQpO1xuICAgIHRvcEJlYW0ucG9zaXRpb24uc2V0KDAsIDIuMDIsIDApO1xuICAgIHRvcEJlYW0uY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgZy5hZGQocEwsIHBSLCB0b3BCZWFtKTtcblxuICAgIGNvbnN0IHBsYW5rczogVEhSRUUuTWVzaFtdID0gW107XG4gICAgZm9yIChjb25zdCBweSBvZiBbMC40NiwgMC45NiwgMS40Nl0pIHtcbiAgICAgIGNvbnN0IHBsYW5rID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KHdpZHRoIC0gMC4zMiwgMC4zMiwgMC4xOCksIHBsYW5rTWF0LmNsb25lKCkpO1xuICAgICAgcGxhbmsucG9zaXRpb24uc2V0KDAsIHB5LCAwKTtcbiAgICAgIHBsYW5rLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgcGxhbmsucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICBnLmFkZChwbGFuayk7XG4gICAgICBwbGFua3MucHVzaChwbGFuayk7XG4gICAgfVxuXG4gICAgdGhpcy5ncm91cC5hZGQoZyk7XG5cbiAgICBjb25zdCBpc0hvcml6b250YWwgPSBNYXRoLmFicyhyb3RZKSA8IDAuMjtcbiAgICBjb25zdCBoYWxmWCA9IGlzSG9yaXpvbnRhbCA/IHdpZHRoICogMC41IDogMC4zNTtcbiAgICBjb25zdCBoYWxmWiA9IGlzSG9yaXpvbnRhbCA/IDAuMzUgOiB3aWR0aCAqIDAuNTtcblxuICAgIHRoaXMuZ2F0ZXMucHVzaCh7XG4gICAgICBpZCxcbiAgICAgIHgsXG4gICAgICB6LFxuICAgICAgcm90YXRpb25ZOiByb3RZLFxuICAgICAgd2lkdGgsXG4gICAgICBocDogMTgwLFxuICAgICAgbWF4SHA6IDE4MCxcbiAgICAgIGxldmVsOiAxLFxuICAgICAgYnJva2VuOiBmYWxzZSxcbiAgICAgIGdyb3VwOiBnLFxuICAgICAgcGxhbmtzLFxuICAgICAgaGl0Rmxhc2g6IDAsXG4gICAgICBzcGF3bkRpclgsXG4gICAgICBzcGF3bkRpclosXG4gICAgICByZXF1aXJlc0Fyc2VuYWwsXG4gICAgICBhYWJiOiB7XG4gICAgICAgIG1pblg6IHggLSBoYWxmWCxcbiAgICAgICAgbWF4WDogeCArIGhhbGZYLFxuICAgICAgICBtaW5aOiB6IC0gaGFsZlosXG4gICAgICAgIG1heFo6IHogKyBoYWxmWixcbiAgICAgIH0sXG4gICAgfSk7XG4gIH1cblxuICBwcml2YXRlIGJ1aWxkRmxvb3JQYWRzKCk6IHZvaWQge1xuICAgIC8vIDEuIFVubG9jayBBcnNlbmFsIFJvb20gUGFkIChpbnNpZGUgUm9vbSAxLCByaWdodCBuZXh0IHRvIHRoZSBsb2NrZWQgRWFzdCBkb29yISlcbiAgICB0aGlzLmNyZWF0ZVBhZCh7XG4gICAgICBpZDogJ3BhZF91bmxvY2tfYXJzZW5hbCcsXG4gICAgICBraW5kOiAndW5sb2NrX3Jvb20nLFxuICAgICAgeDogNC41LFxuICAgICAgejogMC43LFxuICAgICAgcmFkaXVzOiAxLjU1LFxuICAgICAgY29zdDogQVJTRU5BTF9VTkxPQ0tfQ09TVCxcbiAgICAgIGxhYmVsOiAnQVJTRU5BTCcsXG4gICAgICB0YXJnZXRJbmRleDogLTEsXG4gICAgICByZXF1aXJlc0Fyc2VuYWw6IGZhbHNlLFxuICAgIH0pO1xuXG4gICAgLy8gMi4gU2VudHJ5IFRvd2VyIFBhZHNcbiAgICBjb25zdCB0b3dlckNvc3RzID0gWzQ1LCA2NSwgOTVdO1xuICAgIHRoaXMudG93ZXJQb3NpdGlvbnMuZm9yRWFjaCgocG9zLCBpZHgpID0+IHtcbiAgICAgIHRoaXMuY3JlYXRlUGFkKHtcbiAgICAgICAgaWQ6IGBwYWRfdG93ZXJfJHtpZHh9YCxcbiAgICAgICAga2luZDogJ3Rvd2VyJyxcbiAgICAgICAgeDogcG9zLngsXG4gICAgICAgIHo6IHBvcy56ICsgMS41NSxcbiAgICAgICAgcmFkaXVzOiAxLjM4LFxuICAgICAgICBjb3N0OiB0b3dlckNvc3RzW2lkeF0sXG4gICAgICAgIGxhYmVsOiAnVG9ycmUnLFxuICAgICAgICB0YXJnZXRJbmRleDogaWR4LFxuICAgICAgICByZXF1aXJlc0Fyc2VuYWw6IHBvcy5yZXF1aXJlc0Fyc2VuYWwsXG4gICAgICB9KTtcbiAgICB9KTtcblxuICAgIC8vIDMuIEdhdGUgUmVwYWlyIC8gRm9ydGlmeSBQYWRzXG4gICAgY29uc3QgZ2F0ZVBhZENvb3JkcyA9IFtcbiAgICAgIHsgeDogMCwgejogLTMuNywgcmVxdWlyZXNBcnNlbmFsOiBmYWxzZSB9LFxuICAgICAgeyB4OiAxMi4wLCB6OiAtMy43LCByZXF1aXJlc0Fyc2VuYWw6IHRydWUgfSxcbiAgICAgIHsgeDogMTUuOCwgejogMC41LCByZXF1aXJlc0Fyc2VuYWw6IHRydWUgfSxcbiAgICBdO1xuICAgIGdhdGVQYWRDb29yZHMuZm9yRWFjaCgocCwgaWR4KSA9PiB7XG4gICAgICB0aGlzLmNyZWF0ZVBhZCh7XG4gICAgICAgIGlkOiBgcGFkX2dhdGVfJHtpZHh9YCxcbiAgICAgICAga2luZDogJ2dhdGUnLFxuICAgICAgICB4OiBwLngsXG4gICAgICAgIHo6IHAueixcbiAgICAgICAgcmFkaXVzOiAxLjMyLFxuICAgICAgICBjb3N0OiAzNSxcbiAgICAgICAgbGFiZWw6ICdQb3J0XHUwMEUzbycsXG4gICAgICAgIHRhcmdldEluZGV4OiBpZHgsXG4gICAgICAgIHJlcXVpcmVzQXJzZW5hbDogcC5yZXF1aXJlc0Fyc2VuYWwsXG4gICAgICB9KTtcbiAgICB9KTtcblxuICAgIC8vIDQuIEFyc2VuYWwgV2VhcG9uIFNob3AgUGFkIChpbnNpZGUgUm9vbSAyKVxuICAgIHRoaXMuY3JlYXRlUGFkKHtcbiAgICAgIGlkOiAncGFkX2Fyc2VuYWwnLFxuICAgICAga2luZDogJ2Fyc2VuYWwnLFxuICAgICAgeDogMTEuOCxcbiAgICAgIHo6IDMuMSxcbiAgICAgIHJhZGl1czogMS42LFxuICAgICAgY29zdDogMCxcbiAgICAgIGxhYmVsOiAnQVJTRU5BTCcsXG4gICAgICB0YXJnZXRJbmRleDogLTEsXG4gICAgICByZXF1aXJlc0Fyc2VuYWw6IHRydWUsXG4gICAgfSk7XG5cbiAgICAvLyA1LiBVcGdyYWRlIEJlbmNoIFBhZCAoaW5zaWRlIFJvb20gMilcbiAgICB0aGlzLmNyZWF0ZVBhZCh7XG4gICAgICBpZDogJ3BhZF9iZW5jaCcsXG4gICAgICBraW5kOiAnYmVuY2gnLFxuICAgICAgeDogMTUuMixcbiAgICAgIHo6IDMuMSxcbiAgICAgIHJhZGl1czogMS41LFxuICAgICAgY29zdDogMCxcbiAgICAgIGxhYmVsOiAnTUVMSE9SQVInLFxuICAgICAgdGFyZ2V0SW5kZXg6IC0xLFxuICAgICAgcmVxdWlyZXNBcnNlbmFsOiB0cnVlLFxuICAgIH0pO1xuXG4gICAgLy8gNi4gTWVka2l0IEhlYWwgUGFkIChpbnNpZGUgUm9vbSAyKVxuICAgIHRoaXMuY3JlYXRlUGFkKHtcbiAgICAgIGlkOiAncGFkX2hlYWwnLFxuICAgICAga2luZDogJ2hlYWwnLFxuICAgICAgeDogOC42LFxuICAgICAgejogNC41LFxuICAgICAgcmFkaXVzOiAxLjM4LFxuICAgICAgY29zdDogMjUsXG4gICAgICBsYWJlbDogJ0N1cmFyJyxcbiAgICAgIHRhcmdldEluZGV4OiAtMSxcbiAgICAgIHJlcXVpcmVzQXJzZW5hbDogdHJ1ZSxcbiAgICB9KTtcbiAgfVxuXG4gIHByaXZhdGUgY3JlYXRlUGFkKGNmZzoge1xuICAgIGlkOiBzdHJpbmc7XG4gICAga2luZDogRmxvb3JQYWRbJ2tpbmQnXTtcbiAgICB4OiBudW1iZXI7XG4gICAgejogbnVtYmVyO1xuICAgIHJhZGl1czogbnVtYmVyO1xuICAgIGNvc3Q6IG51bWJlcjtcbiAgICBsYWJlbDogc3RyaW5nO1xuICAgIHRhcmdldEluZGV4OiBudW1iZXI7XG4gICAgcmVxdWlyZXNBcnNlbmFsOiBib29sZWFuO1xuICB9KTogdm9pZCB7XG4gICAgY29uc3QgY2FudmFzID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnY2FudmFzJyk7XG4gICAgY2FudmFzLndpZHRoID0gMjU2O1xuICAgIGNhbnZhcy5oZWlnaHQgPSAyNTY7XG4gICAgY29uc3QgdGV4dHVyZSA9IG5ldyBUSFJFRS5DYW52YXNUZXh0dXJlKGNhbnZhcyk7XG4gICAgdGV4dHVyZS5jb2xvclNwYWNlID0gVEhSRUUuU1JHQkNvbG9yU3BhY2U7XG4gICAgY29uc3QgbWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgIG1hcDogdGV4dHVyZSxcbiAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICBwb2x5Z29uT2Zmc2V0OiB0cnVlLFxuICAgICAgcG9seWdvbk9mZnNldEZhY3RvcjogLTIsXG4gICAgfSk7XG4gICAgY29uc3Qgc2l6ZSA9IGNmZy5yYWRpdXMgKiAxLjg1O1xuICAgIGNvbnN0IG1lc2ggPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeShzaXplLCBzaXplKSwgbWF0KTtcbiAgICBtZXNoLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gICAgbWVzaC5wb3NpdGlvbi5zZXQoY2ZnLngsIDAuMDMsIGNmZy56KTtcbiAgICB0aGlzLmdyb3VwLmFkZChtZXNoKTtcblxuICAgIGNvbnN0IHBhZDogRmxvb3JQYWQgPSB7XG4gICAgICBpZDogY2ZnLmlkLFxuICAgICAga2luZDogY2ZnLmtpbmQsXG4gICAgICB4OiBjZmcueCxcbiAgICAgIHo6IGNmZy56LFxuICAgICAgcmFkaXVzOiBjZmcucmFkaXVzLFxuICAgICAgY29zdDogY2ZnLmNvc3QsXG4gICAgICBsYWJlbDogY2ZnLmxhYmVsLFxuICAgICAgcHJvZ3Jlc3M6IDAsXG4gICAgICBtYXhlZDogZmFsc2UsXG4gICAgICBoaWRkZW46IGZhbHNlLFxuICAgICAgcmVxdWlyZXNBcnNlbmFsOiBjZmcucmVxdWlyZXNBcnNlbmFsLFxuICAgICAgdGFyZ2V0SW5kZXg6IGNmZy50YXJnZXRJbmRleCxcbiAgICAgIG1lc2gsXG4gICAgICBjYW52YXMsXG4gICAgICB0ZXh0dXJlLFxuICAgICAgbGFzdEtleTogJycsXG4gICAgfTtcbiAgICB0aGlzLnJlZnJlc2hQYWRWaXN1YWwocGFkLCBmYWxzZSk7XG4gICAgdGhpcy5wYWRzLnB1c2gocGFkKTtcbiAgfVxuXG4gIHB1YmxpYyByZWZyZXNoUGFkVmlzdWFsKHBhZDogRmxvb3JQYWQsIGFmZm9yZGFibGU6IGJvb2xlYW4pOiB2b2lkIHtcbiAgICBwYWQubWVzaC52aXNpYmxlID0gIXBhZC5oaWRkZW47XG4gICAgaWYgKHBhZC5oaWRkZW4pIHJldHVybjtcbiAgICBjb25zdCBwcm9nQnVja2V0ID0gTWF0aC5yb3VuZChwYWQucHJvZ3Jlc3MgKiAyMCk7XG4gICAgY29uc3Qga2V5ID0gYCR7cGFkLmtpbmR9fCR7cGFkLmxhYmVsfXwke3BhZC5jb3N0fXwke3Byb2dCdWNrZXR9fCR7YWZmb3JkYWJsZX18JHtwYWQubWF4ZWR9YDtcbiAgICBpZiAoa2V5ID09PSBwYWQubGFzdEtleSkgcmV0dXJuO1xuICAgIHBhZC5sYXN0S2V5ID0ga2V5O1xuXG4gICAgY29uc3Qgb3B0czogUGFkVmlzdWFsT3B0aW9ucyA9IHtcbiAgICAgIGtpbmQ6IHBhZC5raW5kLFxuICAgICAgbGFiZWw6IHBhZC5sYWJlbCxcbiAgICAgIGNvc3Q6IHBhZC5jb3N0LFxuICAgICAgcHJvZ3Jlc3M6IHBhZC5wcm9ncmVzcyxcbiAgICAgIGFmZm9yZGFibGUsXG4gICAgICBtYXhlZDogcGFkLm1heGVkLFxuICAgIH07XG4gICAgZHJhd1BhZENhbnZhcyhwYWQuY2FudmFzLCBvcHRzKTtcbiAgICBwYWQudGV4dHVyZS5uZWVkc1VwZGF0ZSA9IHRydWU7XG4gIH1cblxuICBwdWJsaWMgY2xvc2VFbnRyYW5jZUdhdGUoKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuZW50cmFuY2VHYXRlQ2xvc2VkKSByZXR1cm47XG4gICAgdGhpcy5lbnRyYW5jZUdhdGVDbG9zZWQgPSB0cnVlO1xuICAgIHRoaXMuZW50cmFuY2VCZWFjb25NYXQuY29sb3Iuc2V0SGV4KDB4ZmY1MjQ1KTtcbiAgICB0aGlzLmVudHJhbmNlQmVhY29uTWF0LmVtaXNzaXZlLnNldEhleCgweGU4MjQxYSk7XG4gICAgZm9yIChjb25zdCBhIG9mIHRoaXMuZ3VpZGVBcnJvd3MpIGEudmlzaWJsZSA9IGZhbHNlO1xuICB9XG5cbiAgcHVibGljIHVubG9ja0Fyc2VuYWxSb29tKCk6IHZvaWQge1xuICAgIGlmICh0aGlzLmFyc2VuYWxVbmxvY2tlZCkgcmV0dXJuO1xuICAgIHRoaXMuYXJzZW5hbFVubG9ja2VkID0gdHJ1ZTtcbiAgICB0aGlzLmFyc2VuYWxCZWFjb25NYXQuY29sb3Iuc2V0SGV4KDB4M2RmZjdhKTtcbiAgICB0aGlzLmFyc2VuYWxCZWFjb25NYXQuZW1pc3NpdmUuc2V0SGV4KDB4MjZlODYwKTtcbiAgICB0aGlzLmFyc2VuYWxWZWlsTWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5hcnNlbmFsTGlnaHQuaW50ZW5zaXR5ID0gMTAuMDtcbiAgICBjb25zdCB1bmxvY2tQYWQgPSB0aGlzLnBhZHMuZmluZCgocCkgPT4gcC5pZCA9PT0gJ3BhZF91bmxvY2tfYXJzZW5hbCcpO1xuICAgIGlmICh1bmxvY2tQYWQpIHtcbiAgICAgIHVubG9ja1BhZC5oaWRkZW4gPSB0cnVlO1xuICAgICAgdW5sb2NrUGFkLm1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgYnVpbGRCaW9tZVByb3BzKHRlbXBsYXRlczogRW52UHJvcFRlbXBsYXRlcyk6IHZvaWQge1xuICAgIGNvbnN0IHRyZWVDb29yZHM6IEFycmF5PFtudW1iZXIsIG51bWJlciwgbnVtYmVyXT4gPSBbXG4gICAgICBbLTEzLCAtMTIsIDEuMTVdLFxuICAgICAgWy05LCAtMTUsIDAuOTVdLFxuICAgICAgWzYsIC0xNCwgMS4xXSxcbiAgICAgIFsxOCwgLTEzLCAxLjI1XSxcbiAgICAgIFsyMywgLTgsIDEuMTVdLFxuICAgICAgWy0xNCwgLTIsIDEuMV0sXG4gICAgICBbLTE1LCA3LCAxLjNdLFxuICAgICAgWy0xMSwgMTQsIDEuMDVdLFxuICAgICAgWy0xMCwgMjEsIDEuMTVdLFxuICAgICAgWzEwLCAxMywgMS4xXSxcbiAgICAgIFsxMiwgMjAsIDEuMl0sXG4gICAgICBbMjMsIDIsIDEuMl0sXG4gICAgICBbMjIsIDEwLCAxLjE1XSxcbiAgICAgIFstNywgLTI5LCAxLjI1XSxcbiAgICAgIFs2LCAtMzAsIDEuM10sXG4gICAgICBbMTksIC0yOCwgMS4xXSxcbiAgICBdO1xuXG4gICAgY29uc3Qgcm9ja0Nvb3JkczogQXJyYXk8W251bWJlciwgbnVtYmVyLCBudW1iZXJdPiA9IFtcbiAgICAgIFstMTEsIC04LCAwLjldLFxuICAgICAgWzE1LCAtMTAsIDEuMV0sXG4gICAgICBbLTExLCA0LCAxLjJdLFxuICAgICAgWzIxLCA2LCAxLjBdLFxuICAgICAgWzIsIC0xNi41LCAwLjg1XSxcbiAgICAgIFstNywgMTUsIDAuOTVdLFxuICAgICAgWzgsIDE2LCAxLjFdLFxuICAgIF07XG5cbiAgICBmb3IgKGNvbnN0IFt4LCB6LCBzXSBvZiB0cmVlQ29vcmRzKSB7XG4gICAgICBjb25zdCBwaW5lID0gdGVtcGxhdGVzLnBpbmUuY2xvbmUodHJ1ZSk7XG4gICAgICBwaW5lLnBvc2l0aW9uLnNldCh4LCAwLCB6KTtcbiAgICAgIHBpbmUuc2NhbGUuc2V0U2NhbGFyKHMpO1xuICAgICAgcGluZS5yb3RhdGlvbi55ID0gKHggKiAxLjcgKyB6KSAlIDYuMjg7XG4gICAgICBwaW5lLnRyYXZlcnNlKChvKSA9PiB7XG4gICAgICAgIGlmIChvIGluc3RhbmNlb2YgVEhSRUUuTWVzaCkge1xuICAgICAgICAgIG8uY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICAgICAgby5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgfVxuICAgICAgfSk7XG4gICAgICB0aGlzLmdyYXNzUHJvcHMuYWRkKHBpbmUpO1xuXG4gICAgICBjb25zdCBjYWN0dXMgPSB0ZW1wbGF0ZXMuY2FjdHVzLmNsb25lKHRydWUpO1xuICAgICAgY2FjdHVzLnBvc2l0aW9uLnNldCh4LCAwLCB6KTtcbiAgICAgIGNhY3R1cy5zY2FsZS5zZXRTY2FsYXIocyAqIDAuOTUpO1xuICAgICAgY2FjdHVzLnJvdGF0aW9uLnkgPSAoeCAqIDIuMSArIHopICUgNi4yODtcbiAgICAgIGNhY3R1cy50cmF2ZXJzZSgobykgPT4ge1xuICAgICAgICBpZiAobyBpbnN0YW5jZW9mIFRIUkVFLk1lc2gpIHtcbiAgICAgICAgICBvLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgICAgIG8ucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICAgIH1cbiAgICAgIH0pO1xuICAgICAgdGhpcy5kZXNlcnRQcm9wcy5hZGQoY2FjdHVzKTtcbiAgICB9XG5cbiAgICBmb3IgKGNvbnN0IFt4LCB6LCBzXSBvZiByb2NrQ29vcmRzKSB7XG4gICAgICBjb25zdCByMSA9IHRlbXBsYXRlcy5yb2NrLmNsb25lKHRydWUpO1xuICAgICAgcjEucG9zaXRpb24uc2V0KHgsIDAsIHopO1xuICAgICAgcjEuc2NhbGUuc2V0U2NhbGFyKHMpO1xuICAgICAgcjEucm90YXRpb24ueSA9IHggKyB6O1xuICAgICAgcjEudHJhdmVyc2UoKG8pID0+IHtcbiAgICAgICAgaWYgKG8gaW5zdGFuY2VvZiBUSFJFRS5NZXNoKSB7XG4gICAgICAgICAgby5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgICBvLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgICB9XG4gICAgICB9KTtcbiAgICAgIHRoaXMuZ3Jhc3NQcm9wcy5hZGQocjEpO1xuXG4gICAgICBjb25zdCByMiA9IHRlbXBsYXRlcy5yb2NrLmNsb25lKHRydWUpO1xuICAgICAgcjIucG9zaXRpb24uc2V0KHgsIDAsIHopO1xuICAgICAgcjIuc2NhbGUuc2V0U2NhbGFyKHMgKiAxLjEpO1xuICAgICAgcjIucm90YXRpb24ueSA9IHggLSB6O1xuICAgICAgcjIudHJhdmVyc2UoKG8pID0+IHtcbiAgICAgICAgaWYgKG8gaW5zdGFuY2VvZiBUSFJFRS5NZXNoKSB7XG4gICAgICAgICAgby5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgICBvLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgICB9XG4gICAgICB9KTtcbiAgICAgIHRoaXMuZGVzZXJ0UHJvcHMuYWRkKHIyKTtcbiAgICB9XG5cbiAgICB0aGlzLmRlc2VydFByb3BzLnZpc2libGUgPSBmYWxzZTtcbiAgICB0aGlzLmdyb3VwLmFkZCh0aGlzLmdyYXNzUHJvcHMsIHRoaXMuZGVzZXJ0UHJvcHMpO1xuICB9XG5cbiAgcHVibGljIHNldEJpb21lKGJpb21lOiBCaW9tZVR5cGUsIHNjZW5lRm9nOiBUSFJFRS5Gb2cpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5jdXJyZW50QmlvbWUgPT09IGJpb21lKSByZXR1cm47XG4gICAgdGhpcy5jdXJyZW50QmlvbWUgPSBiaW9tZTtcbiAgICBjb25zdCBpc0Rlc2VydCA9IGJpb21lID09PSAnZGVzZXJ0JztcbiAgICB0aGlzLnRlcnJhaW5NYXQubWFwID0gaXNEZXNlcnQgPyB0aGlzLmRlc2VydFRleCA6IHRoaXMuZ3Jhc3NUZXg7XG4gICAgdGhpcy50ZXJyYWluTWF0Lm5lZWRzVXBkYXRlID0gdHJ1ZTtcbiAgICB0aGlzLmdyYXNzUHJvcHMudmlzaWJsZSA9ICFpc0Rlc2VydDtcbiAgICB0aGlzLmRlc2VydFByb3BzLnZpc2libGUgPSBpc0Rlc2VydDtcbiAgICB0aGlzLnJpdmVyTWVzaC52aXNpYmxlID0gIWlzRGVzZXJ0O1xuICAgIHRoaXMub2FzaXNNZXNoLnZpc2libGUgPSBpc0Rlc2VydDtcblxuICAgIGlmIChpc0Rlc2VydCkge1xuICAgICAgdGhpcy5za3lNYXQudW5pZm9ybXMudVplbml0aC52YWx1ZS5zZXQoJyM0YWFlZjAnKTtcbiAgICAgIHRoaXMuc2t5TWF0LnVuaWZvcm1zLnVIb3Jpem9uLnZhbHVlLnNldCgnI2ZmZTRhOCcpO1xuICAgICAgdGhpcy5za3lNYXQudW5pZm9ybXMudUdyb3VuZC52YWx1ZS5zZXQoJyNlNWM5NzMnKTtcbiAgICAgIHNjZW5lRm9nLmNvbG9yLnNldCgnI2Y1ZTJiNScpO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLnNreU1hdC51bmlmb3Jtcy51WmVuaXRoLnZhbHVlLnNldCgnIzJkOGZkOCcpO1xuICAgICAgdGhpcy5za3lNYXQudW5pZm9ybXMudUhvcml6b24udmFsdWUuc2V0KCcjYmZlOWZmJyk7XG4gICAgICB0aGlzLnNreU1hdC51bmlmb3Jtcy51R3JvdW5kLnZhbHVlLnNldCgnIzczY2MzMycpO1xuICAgICAgc2NlbmVGb2cuY29sb3Iuc2V0KCcjYmZlOWZmJyk7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHVwZGF0ZShkdDogbnVtYmVyLCBlbGFwc2VkOiBudW1iZXIpOiB2b2lkIHtcbiAgICB0aGlzLndhdGVyTWF0LnVuaWZvcm1zLnVUaW1lLnZhbHVlID0gZWxhcHNlZDtcblxuICAgIC8vIEFuaW1hdGUgU291dGggRW50cmFuY2UgR2F0ZSBzbGlkaW5nIHNodXRcbiAgICBjb25zdCB0YXJnZXRDbG9zZSA9IHRoaXMuZW50cmFuY2VHYXRlQ2xvc2VkID8gMSA6IDA7XG4gICAgdGhpcy5lbnRyYW5jZUNsb3NlQW5pbSArPSAodGFyZ2V0Q2xvc2UgLSB0aGlzLmVudHJhbmNlQ2xvc2VBbmltKSAqIE1hdGgubWluKDEsIGR0ICogMTEpO1xuICAgIHRoaXMuZW50cmFuY2VEb29yUGFuZWwucG9zaXRpb24ueCA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKC00LjE1LCAwLCB0aGlzLmVudHJhbmNlQ2xvc2VBbmltKTtcblxuICAgIC8vIEFuaW1hdGUgRWFzdCBBcnNlbmFsIERvb3Igc2xpZGluZyBvcGVuIChzbGlkZXMgZG93bi9ub3J0aCBpbnRvIHdhbGwgcG9ja2V0KVxuICAgIGNvbnN0IHRhcmdldE9wZW4gPSB0aGlzLmFyc2VuYWxVbmxvY2tlZCA/IDEgOiAwO1xuICAgIHRoaXMuYXJzZW5hbE9wZW5BbmltICs9ICh0YXJnZXRPcGVuIC0gdGhpcy5hcnNlbmFsT3BlbkFuaW0pICogTWF0aC5taW4oMSwgZHQgKiA4KTtcbiAgICB0aGlzLmFyc2VuYWxEb29yUGFuZWwucG9zaXRpb24ueiA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKDAuNywgLTMuMTUsIHRoaXMuYXJzZW5hbE9wZW5BbmltKTtcblxuICAgIC8vIFB1bHNlIGRpcmVjdGlvbmFsIHN0cmVldCBhcnJvd3MgZHVyaW5nIFBoYXNlIDFcbiAgICBpZiAoIXRoaXMuZW50cmFuY2VHYXRlQ2xvc2VkKSB7XG4gICAgICB0aGlzLmd1aWRlQXJyb3dzLmZvckVhY2goKG0sIGlkeCkgPT4ge1xuICAgICAgICBtLnZpc2libGUgPSB0cnVlO1xuICAgICAgICBjb25zdCBtYXQgPSBtLm1hdGVyaWFsIGFzIFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsO1xuICAgICAgICBtYXQub3BhY2l0eSA9IDAuNDUgKyAwLjQ1ICogTWF0aC5zaW4oZWxhcHNlZCAqIDYgLSBpZHggKiAxLjEpO1xuICAgICAgfSk7XG4gICAgfVxuXG4gICAgZm9yIChjb25zdCBnYXRlIG9mIHRoaXMuZ2F0ZXMpIHtcbiAgICAgIGlmIChnYXRlLmhpdEZsYXNoID4gMCkge1xuICAgICAgICBnYXRlLmhpdEZsYXNoID0gTWF0aC5tYXgoMCwgZ2F0ZS5oaXRGbGFzaCAtIGR0ICogNSk7XG4gICAgICAgIGZvciAoY29uc3QgcGxhbmsgb2YgZ2F0ZS5wbGFua3MpIHtcbiAgICAgICAgICBjb25zdCBtYXQgPSBwbGFuay5tYXRlcmlhbCBhcyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbDtcbiAgICAgICAgICBtYXQuZW1pc3NpdmUuc2V0SGV4KDB4ZmZmZmZmKTtcbiAgICAgICAgICBtYXQuZW1pc3NpdmVJbnRlbnNpdHkgPSBnYXRlLmhpdEZsYXNoICogMC42NTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgICAgY29uc3QgcmF0aW8gPSBnYXRlLmhwIC8gZ2F0ZS5tYXhIcDtcbiAgICAgIGdhdGUucGxhbmtzWzBdLnZpc2libGUgPSAhZ2F0ZS5icm9rZW4gJiYgcmF0aW8gPiAwO1xuICAgICAgZ2F0ZS5wbGFua3NbMV0udmlzaWJsZSA9ICFnYXRlLmJyb2tlbiAmJiByYXRpbyA+IDAuMzQ7XG4gICAgICBnYXRlLnBsYW5rc1syXS52aXNpYmxlID0gIWdhdGUuYnJva2VuICYmIHJhdGlvID4gMC42NztcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgcmVzb2x2ZUNpcmNsZUNvbGxpc2lvbnMoXG4gICAgeDogbnVtYmVyLFxuICAgIHo6IG51bWJlcixcbiAgICByYWRpdXM6IG51bWJlcixcbiAgICBpbmNsdWRlSW50YWN0R2F0ZXM6IGJvb2xlYW5cbiAgKTogeyB4OiBudW1iZXI7IHo6IG51bWJlciB9IHtcbiAgICBsZXQgcnggPSB4O1xuICAgIGxldCByeiA9IHo7XG5cbiAgICBjb25zdCBwdXNoT3V0ID0gKGJveDogV2FsbEFBQkIpID0+IHtcbiAgICAgIGNvbnN0IGNsb3Nlc3RYID0gTWF0aC5tYXgoYm94Lm1pblgsIE1hdGgubWluKHJ4LCBib3gubWF4WCkpO1xuICAgICAgY29uc3QgY2xvc2VzdFogPSBNYXRoLm1heChib3gubWluWiwgTWF0aC5taW4ocnosIGJveC5tYXhaKSk7XG4gICAgICBjb25zdCBkeCA9IHJ4IC0gY2xvc2VzdFg7XG4gICAgICBjb25zdCBkeiA9IHJ6IC0gY2xvc2VzdFo7XG4gICAgICBjb25zdCBkaXN0U3EgPSBkeCAqIGR4ICsgZHogKiBkejtcbiAgICAgIGlmIChkaXN0U3EgPCByYWRpdXMgKiByYWRpdXMpIHtcbiAgICAgICAgY29uc3QgZGlzdCA9IE1hdGguc3FydChkaXN0U3EpO1xuICAgICAgICBpZiAoZGlzdCA+IDAuMDAwMSkge1xuICAgICAgICAgIGNvbnN0IHB1c2ggPSByYWRpdXMgLSBkaXN0O1xuICAgICAgICAgIHJ4ICs9IChkeCAvIGRpc3QpICogcHVzaDtcbiAgICAgICAgICByeiArPSAoZHogLyBkaXN0KSAqIHB1c2g7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgY29uc3QgZExlZnQgPSBNYXRoLmFicyhyeCAtIGJveC5taW5YKTtcbiAgICAgICAgICBjb25zdCBkUmlnaHQgPSBNYXRoLmFicyhib3gubWF4WCAtIHJ4KTtcbiAgICAgICAgICBjb25zdCBkVG9wID0gTWF0aC5hYnMocnogLSBib3gubWluWik7XG4gICAgICAgICAgY29uc3QgZEJvdCA9IE1hdGguYWJzKGJveC5tYXhaIC0gcnopO1xuICAgICAgICAgIGNvbnN0IG0gPSBNYXRoLm1pbihkTGVmdCwgZFJpZ2h0LCBkVG9wLCBkQm90KTtcbiAgICAgICAgICBpZiAobSA9PT0gZExlZnQpIHJ4ID0gYm94Lm1pblggLSByYWRpdXM7XG4gICAgICAgICAgZWxzZSBpZiAobSA9PT0gZFJpZ2h0KSByeCA9IGJveC5tYXhYICsgcmFkaXVzO1xuICAgICAgICAgIGVsc2UgaWYgKG0gPT09IGRUb3ApIHJ6ID0gYm94Lm1pblogLSByYWRpdXM7XG4gICAgICAgICAgZWxzZSByeiA9IGJveC5tYXhaICsgcmFkaXVzO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfTtcblxuICAgIGZvciAoY29uc3QgdyBvZiB0aGlzLndhbGxzKSBwdXNoT3V0KHcpO1xuICAgIGlmICh0aGlzLmVudHJhbmNlR2F0ZUNsb3NlZCkgcHVzaE91dCh0aGlzLmVudHJhbmNlR2F0ZUFBQkIpO1xuICAgIGlmICghdGhpcy5hcnNlbmFsVW5sb2NrZWQpIHB1c2hPdXQodGhpcy5hcnNlbmFsRG9vckFBQkIpO1xuXG4gICAgaWYgKGluY2x1ZGVJbnRhY3RHYXRlcykge1xuICAgICAgZm9yIChjb25zdCBnIG9mIHRoaXMuZ2F0ZXMpIHtcbiAgICAgICAgaWYgKCFnLmJyb2tlbikgcHVzaE91dChnLmFhYmIpO1xuICAgICAgfVxuICAgIH1cbiAgICByZXR1cm4geyB4OiByeCwgejogcnogfTtcbiAgfVxuXG4gIHB1YmxpYyBpc0luc2lkZUFjdGl2ZUNvbXBvdW5kKHg6IG51bWJlciwgejogbnVtYmVyKTogYm9vbGVhbiB7XG4gICAgY29uc3QgaW5Sb29tMSA9XG4gICAgICB4ID4gUk9PTTFfTUlOX1ggKyAwLjQgJiYgeCA8IFJPT00xX01BWF9YIC0gMC40ICYmIHogPiBST09NMV9NSU5fWiArIDAuNCAmJiB6IDwgUk9PTTFfTUFYX1ogLSAwLjQ7XG4gICAgaWYgKGluUm9vbTEpIHJldHVybiB0cnVlO1xuICAgIGlmICh0aGlzLmFyc2VuYWxVbmxvY2tlZCkge1xuICAgICAgY29uc3QgaW5Sb29tMiA9XG4gICAgICAgIHggPiBST09NMl9NSU5fWCAtIDAuMyAmJiB4IDwgUk9PTTJfTUFYX1ggLSAwLjQgJiYgeiA+IFJPT00yX01JTl9aICsgMC40ICYmIHogPCBST09NMl9NQVhfWiAtIDAuNDtcbiAgICAgIGlmIChpblJvb20yKSByZXR1cm4gdHJ1ZTtcbiAgICB9XG4gICAgcmV0dXJuIGZhbHNlO1xuICB9XG5cbiAgcHVibGljIHJlc2V0V29ybGQoKTogdm9pZCB7XG4gICAgdGhpcy5lbnRyYW5jZUdhdGVDbG9zZWQgPSBmYWxzZTtcbiAgICB0aGlzLmVudHJhbmNlQ2xvc2VBbmltID0gMDtcbiAgICB0aGlzLmVudHJhbmNlRG9vclBhbmVsLnBvc2l0aW9uLnggPSAtNC4xNTtcbiAgICB0aGlzLmVudHJhbmNlQmVhY29uTWF0LmNvbG9yLnNldEhleCgweDNkZmY3YSk7XG4gICAgdGhpcy5lbnRyYW5jZUJlYWNvbk1hdC5lbWlzc2l2ZS5zZXRIZXgoMHgyNmU4NjApO1xuICAgIGZvciAoY29uc3QgYSBvZiB0aGlzLmd1aWRlQXJyb3dzKSBhLnZpc2libGUgPSB0cnVlO1xuXG4gICAgdGhpcy5hcnNlbmFsVW5sb2NrZWQgPSBmYWxzZTtcbiAgICB0aGlzLmFyc2VuYWxPcGVuQW5pbSA9IDA7XG4gICAgdGhpcy5hcnNlbmFsRG9vclBhbmVsLnBvc2l0aW9uLnogPSAwLjc7XG4gICAgdGhpcy5hcnNlbmFsQmVhY29uTWF0LmNvbG9yLnNldEhleCgweGZmYzgyZSk7XG4gICAgdGhpcy5hcnNlbmFsQmVhY29uTWF0LmVtaXNzaXZlLnNldEhleCgweGZmOWYxYSk7XG4gICAgdGhpcy5hcnNlbmFsVmVpbE1lc2gudmlzaWJsZSA9IHRydWU7XG4gICAgdGhpcy5hcnNlbmFsTGlnaHQuaW50ZW5zaXR5ID0gMDtcblxuICAgIGNvbnN0IHVubG9ja1BhZCA9IHRoaXMucGFkcy5maW5kKChwKSA9PiBwLmlkID09PSAncGFkX3VubG9ja19hcnNlbmFsJyk7XG4gICAgaWYgKHVubG9ja1BhZCkge1xuICAgICAgdW5sb2NrUGFkLmhpZGRlbiA9IGZhbHNlO1xuICAgICAgdW5sb2NrUGFkLm1lc2gudmlzaWJsZSA9IHRydWU7XG4gICAgICB1bmxvY2tQYWQucHJvZ3Jlc3MgPSAwO1xuICAgICAgdW5sb2NrUGFkLmxhc3RLZXkgPSAnJztcbiAgICB9XG5cbiAgICBmb3IgKGNvbnN0IGcgb2YgdGhpcy5nYXRlcykge1xuICAgICAgZy5sZXZlbCA9IDE7XG4gICAgICBnLm1heEhwID0gMTgwO1xuICAgICAgZy5ocCA9IDE4MDtcbiAgICAgIGcuYnJva2VuID0gZmFsc2U7XG4gICAgICBnLmhpdEZsYXNoID0gMDtcbiAgICB9XG4gIH1cbn1cbiJdLAogICJtYXBwaW5ncyI6ICI7QUFBQSxZQUFZQSxZQUFXO0FBQ3ZCLFNBQVMsa0JBQWtCO0FBQzNCLFNBQVMsdUJBQXVCOzs7QUMwRGhDLElBQU0sMEJBQTBCO0FBR2hDLElBQU0sbUJBQW1CLG9CQUFJLFFBQTJCO0FBRXhELFNBQVMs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O0FBQ2pCLHFCQUFlO0FBQUEsSUFDakI7QUFBQSxJQUNBLFFBQVE7QUFDTixlQUFTO0FBQUEsSUFDWDtBQUFBLElBQ0EsU0FBUztBQUNQLGVBQVM7QUFBQSxJQUNYO0FBQUEsSUFDQSxZQUFZO0FBQ1YsVUFBSSxXQUFXLFFBQVMsV0FBVTtBQUFBLElBQ3BDO0FBQUEsSUFDQSxPQUFPLEdBQVcsR0FBVztBQUMzQixlQUFTLFVBQVU7QUFDbkIsZUFBUyxVQUFVO0FBQ25CLGVBQVMsc0JBQXNCLE9BQU8sQ0FBQztBQUN2QyxxQkFBZTtBQUFBLElBQ2pCO0FBQUEsSUFDQSxZQUFZLEdBQVcsSUFBSSxHQUFHO0FBQzVCLGVBQVM7QUFDVCxjQUFRO0FBQ1IscUJBQWU7QUFBQSxJQUNqQjtBQUFBLEVBQ0Y7QUFFQSxRQUFNLGNBQWM7QUFBQSxJQUNsQjtBQUFBLElBQ0E7QUFBQSxJQUNBO0FBQUEsSUFDQSxpQkFBaUIsQ0FBQyxnQkFBZ0IsT0FBTyxnQkFBZ0IsUUFBUSxnQkFBZ0IsTUFBTSxnQkFBZ0IsR0FBRztBQUFBLEVBQzVHLENBQUM7QUFFRCxLQUFHLFVBQVU7QUFDYixLQUFHLFVBQVU7QUFFYixRQUFNLFFBQVEsSUFBVSxhQUFNO0FBQzlCLFdBQVMsUUFBUSxNQUFxQjtBQUNwQywwQkFBc0IsT0FBTztBQUM3QixVQUFNLE9BQU8sSUFBSTtBQUNqQixVQUFNLEtBQUssS0FBSyxJQUFJLE1BQU0sU0FBUyxHQUFHLElBQUk7QUFFMUMsbUJBQWUsRUFBRTtBQUNqQixpQkFBYSxFQUFFO0FBRWYsVUFBTSxPQUFPLGNBQWM7QUFDM0IsT0FBRztBQUFBLE1BQ0Q7QUFBQSxNQUNBO0FBQUEsTUFDQSxXQUFXO0FBQUEsTUFDWCxlQUFlO0FBQUEsTUFDZixVQUFVO0FBQUEsTUFDVixpQkFBaUI7QUFBQSxNQUNqQjtBQUFBLElBQ0Y7QUFDQSxPQUFHO0FBQUEsTUFDRDtBQUFBLE1BQ0E7QUFBQSxNQUNBLFNBQVMsWUFBWTtBQUFBLE1BQ3JCLFNBQVM7QUFBQSxNQUNULFNBQVM7QUFBQSxNQUNULE1BQU07QUFBQSxNQUNOLFNBQVM7QUFBQSxJQUNYO0FBRUEsYUFBUyxPQUFPLE9BQU8sTUFBTTtBQUFBLEVBQy9CO0FBQ0Esd0JBQXNCLE9BQU87QUFDL0I7QUFFQSxLQUFLLEVBQUUsTUFBTSxDQUFDLFFBQVE7QUFDcEIsVUFBUSxNQUFNLHdDQUFxQyxHQUFHO0FBQ3hELENBQUM7IiwKICAibmFtZXMiOiBbIlRIUkVFIiwgIlRIUkVFIiwgIlRIUkVFIiwgIlRIUkVFIiwgIlRIUkVFIiwgIlRIUkVFIl0KfQo=
