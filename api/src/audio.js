(() => {
  const FREQS = [60, 150, 400, 1000, 2400, 15000];
  const SDK = "https://sdk.scdn.co";

  const isTop = window === window.top;
  if (!isTop && location.origin !== SDK) return;

  let settings = { eq: false, bands: [0, 0, 0, 0, 0, 0], level: "normal", mono: false, fade: 0, quality: "very_high", normalize: true, mix: [1, 1, 1, 1], bass: 0, boost: 1 };
  const gains = new Map();
  const trackGains = new Map();
  let trackGain = 0;
  let fetchedGain = null;
  let currentTrack = "";

  const pick = list => {
    if (!Array.isArray(list)) return list;
    list.forEach(f => f && f.file_id && typeof f.gain_db === "number" && gains.set(f.file_id, f.gain_db));
    if (settings.quality !== "high") return list;
    const lower = list.filter(f => f && f.audio_quality !== "VERY_HIGH");
    return lower.length ? lower : list;
  };

  const rewrite = data => {
    for (const track of (data && data.state_machine && data.state_machine.tracks) || []) {
      const manifest = track && track.manifest;
      if (!manifest) continue;
      for (const key of Object.keys(manifest)) manifest[key] = pick(manifest[key]);
      const file = Object.values(manifest).flat().find(f => f && typeof f.gain_db === "number");
      const meta = track.metadata || {};
      if (file) for (const uri of [meta.uri, meta.linked_from_uri]) uri && trackGains.set(uri, file.gain_db);
    }
    return data;
  };

  const rewriteText = text => {
    if (typeof text !== "string" || !text.includes("state_machine")) return text;
    try {
      const data = JSON.parse(text);
      for (const payload of data.payloads || []) rewrite(payload);
      if (data.state_machine) rewrite(data);
      return JSON.stringify(data);
    } catch (e) {
      return text;
    }
  };

  if (!isTop) {
  const WS = window.WebSocket;
  const wrapEvent = e => (typeof e.data === "string" && e.data.includes("state_machine") ? new MessageEvent("message", { data: rewriteText(e.data), origin: e.origin }) : e);
  class Socket extends WS {
    addEventListener(type, listener, options) {
      if (type !== "message" || typeof listener !== "function") return super.addEventListener(type, listener, options);
      return super.addEventListener(type, e => listener.call(this, wrapEvent(e)), options);
    }
    set onmessage(fn) {
      super.onmessage = typeof fn === "function" ? e => fn.call(this, wrapEvent(e)) : fn;
    }
    get onmessage() {
      return super.onmessage;
    }
  }
  window.WebSocket = Socket;

  const fetch0 = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const audio = url.match(/\/audio\/([0-9a-f]{40})/);
    if (audio && gains.has(audio[1])) fetchedGain = gains.get(audio[1]);
    const pending = fetch0.apply(this, arguments);
    if (!url.includes("/track-playback/v1/")) return pending;
    return pending.then(res => {
      if (!res.ok || res.status === 204) return res;
      return res.clone().text().then(text => {
        if (!text.includes("state_machine")) return res;
        try {
          return new Response(JSON.stringify(rewrite(JSON.parse(text))), { status: res.status, statusText: res.statusText, headers: res.headers });
        } catch (e) {
          return res;
        }
      }, () => res);
    });
  };
  }
  const graphs = [];

  const levelGain = level => (level === "loud" ? 1.6 : level === "quiet" ? 0.6 : 1.0);

  const tune = g => {
    const now = g.ctx.currentTime;
    g.mix(settings.mix || [1, 1, 1, 1]);
    g.filters.forEach((f, i) => f.gain.setTargetAtTime(settings.eq ? Math.max(-12, Math.min(12, settings.bands[i] || 0)) : 0, now, 0.03));
    const norm = settings.normalize ? Math.pow(10, Math.max(-12, Math.min(12, trackGain)) / 20) : 1;
    const bass = Math.max(0, Math.min(15, Number(settings.bass) || 0));
    const boost = Math.max(1, Math.min(3, Number(settings.boost) || 1));
    const loudness = levelGain(settings.level) * norm * boost;
    g.gain.gain.setTargetAtTime(loudness, now, 0.05);
    // The extra bass runs beside the song with its own limiter: however much there is, the voice stays put.
    g.bass.gain.setTargetAtTime(loudness * (Math.pow(10, bass / 20) - 1), now, 0.05);
    const limit = settings.level === "loud" || boost > 1;
    g.limiter.threshold.setValueAtTime(limit ? -3 : 0, now);
    g.limiter.ratio.setValueAtTime(limit ? 12 : 1, now);
    g.mono.channelCount = settings.mono ? 1 : 2;
    g.mono.channelCountMode = settings.mono ? "explicit" : "max";
  };

  // Neural separation. The worker lives in the top page; Spotify's frame reaches it with messages.
  const BLOCK = 32768;
  const RATE = 44100;
  const isFlat = levels => [0, 1, 2, 3].every(i => Math.abs((levels && Number.isFinite(levels[i]) ? levels[i] : 1) - 1) < 0.01);
  const brain = (() => {
    const sinks = new Map();
    let worker = null, state = "", mixing = false, failedAt = 0, reason = "";
    const tell = (engine, delay) => window.ipc && window.ipc.postMessage(JSON.stringify({ type: "mix", engine, delay: delay || 0, reason: engine === "filter" ? reason : "" }));
    const receive = (id, stems) => {
      const sink = sinks.get(id);
      if (typeof sink === "function") sink(stems);
      else if (sink) try { sink.postMessage({ rustifyStems: { id, stems } }, SDK, stems.map(s => s.buffer)); } catch (e) {}
    };
    const setState = next => {
      state = next;
      if (next === "failed") failedAt = Date.now();
      if (mixing && next !== "ready") tell(next === "loading" ? "loading" : "filter");
      announce();
    };
    const announce = () => {
      graphs.forEach(g => g.separator && g.separator.available(state === "ready"));
      for (const frame of document.querySelectorAll("iframe")) {
        try { frame.contentWindow.postMessage({ rustifyBrain: state }, SDK); } catch (e) {}
      }
    };
    const stop = () => {
      if (worker) worker.terminate();
      worker = null;
    };
    const load = () => {
      setState("loading");
      worker = new Worker("/webplayer/separator.js");
      worker.onmessage = ({ data }) => {
        if (data.ready) return setState("ready");
        if (data.stems) return receive(data.id, data.stems);
        reason = data.ms ? `${data.failed} ${data.ms} ms` : String(data.failed);
        stop();
        setState("failed");
      };
      worker.onerror = e => {
        reason = String(e.message || "worker");
        stop();
        setState("failed");
      };
      worker.postMessage({ load: "webgpu" });
    };
    return {
      announce,
      tell,
      // Loaded as soon as the player opens and kept: it only uses the graphics card while mixing.
      want(on) {
        if (on === mixing && (state === "ready" || state === "loading")) return;
        mixing = on;
        const retry = on && state === "failed" && Date.now() - failedAt > 3000;
        if (!worker && (state === "" || retry)) load();
        if (on && state !== "ready") tell(state === "failed" ? "filter" : "loading");
      },
      feed(sink, id, left, right) {
        if (!worker || state !== "ready") return;
        sinks.set(id, sink);
        worker.postMessage({ id, left, right }, [left.buffer, right.buffer]);
      },
      drop(id) {
        sinks.delete(id);
        if (worker) worker.postMessage({ drop: id });
      },
      failed() { reason = "gaps"; stop(); setState("failed"); },
    };
  })();
  const remote = message => window.parent.postMessage({ rustifyBrain: message }, "*");
  const feed = (id, left, right, sink) => (isTop ? brain.feed(sink, id, left, right) : window.parent.postMessage({ rustifyBrain: { id, left, right } }, "*", [left.buffer, right.buffer]));
  const drop = id => (isTop ? brain.drop(id) : remote({ drop: id }));
  const separators = new Map();

  // Everything heard goes through here, read from a memory of the last seconds. The network needs
  // about a second of music in advance, so on Normal the song is read 1% slower until it has it: too
  // little to hear, and without a single cut. By then every mode, Normal included, plays from the same
  // point and switching between them never moves the song.
  // It runs on the browser's audio thread: a busy page or a heavy full screen can't make it stutter.
  const READER = `const TAPS = 32, PHASES = 1024;
  const SINC = Array.from({ length: PHASES }, (_, p) => {
    const taps = Float32Array.from({ length: TAPS }, (_, k) => {
      const x = k - TAPS / 2 + 1 - p / PHASES, w = 0.5 + 0.5 * Math.cos((Math.PI * x) / (TAPS / 2));
      return Math.abs(x) >= TAPS / 2 ? 0 : (x ? Math.sin(Math.PI * x) / (Math.PI * x) : 1) * w;
    });
    const sum = taps.reduce((a, b) => a + b);
    return taps.map(t => t / sum);
  });
  registerProcessor("nocta-reader", class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.wanted = this.able = this.paused = false;
      this.only = this.used = "";
      this.L = new Float32Array(RING);
      this.R = new Float32Array(RING);
      this.one = this.make(6);
      this.two = this.make(6);
      this.at = 0;
      this.spare = this.energy = 0;
      this.stream = 0;
      this.clear(0);
      this.port.onmessage = ({ data }) => this.receive(data);
    }
    make(n) { return Array.from({ length: n }, () => new Float32Array(SIZE)); }
    clear(lag) {
      this.L.fill(0);
      this.R.fill(0);
      this.head = RING;
      this.known = 0;
      this.lag = lag;
      this.slow = 0;
      this.onStems = false;
      this.quit();
    }
    quit() {
      if (this.live) this.port.postMessage({ drop: this.stream });
      this.live = false;
      this.stream++;
      this.filled = 0;
      this.stems = [];
      this.misses = [];
    }
    receive(m) {
      if (m.stems) {
        if (m.stream !== this.stream) return;
        this.stems.push({ from: this.next, data: m.stems });
        this.next += BLOCK;
        return;
      }
      if (m.jump) this.clear(this.wanted && this.able ? ROOM + this.spare : m.lag || 0);
      if ("lag" in m && !m.jump && !this.known) this.lag = m.lag;
      if ("wanted" in m) { this.wanted = m.wanted; this.only = m.only; }
      if ("able" in m) this.able = m.able;
      if ("paused" in m && m.paused !== this.paused) {
        this.paused = m.paused;
        // The page tells of a pause a moment late: forget the silence recorded meanwhile.
        if (m.paused) {
          const most = this.live ? this.filled : Math.min(this.known, 8192);
          let n = 0;
          while (n < most && !this.L[(this.head - 1 - n) & MASK] && !this.R[(this.head - 1 - n) & MASK]) n++;
          n -= n % SIZE;
          this.head -= n;
          this.known -= Math.min(n, this.known);
          if (this.live) this.filled -= n;
          this.lag = Math.max(0, this.lag - n);
        }
      }
      this.tell();
    }
    tell() {
      const engine = !this.wanted || !this.able ? "" : this.onStems ? "ai" : "loading";
      if (engine === this.engine && (this.lag === this.toldLag || (this.slow && Math.abs(this.lag - this.toldLag) < 4410))) return;
      this.engine = engine;
      this.toldLag = this.lag;
      this.port.postMessage({ engine, lag: Math.ceil(this.lag) });
    }
    copy(from, count) {
      const l = new Float32Array(count), r = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        l[i] = this.L[(from + i) & MASK];
        r[i] = this.R[(from + i) & MASK];
      }
      return [l, r];
    }
    readPast(from, into) {
      for (let i = 0; i < SIZE; i++) {
        into[0][i] = this.L[(from + i) & MASK];
        into[1][i] = this.R[(from + i) & MASK];
      }
    }
    // Voice into channels 2 and 3, the rest into 4 and 5.
    readStems(from, into) {
      const { used } = this;
      let done = 0;
      while (done < SIZE) {
        const b = this.stems.find(b => from + done >= b.from && from + done < b.from + BLOCK);
        if (!b) return false;
        const at = from + done - b.from, n = Math.min(SIZE - done, BLOCK - at);
        const pick = (c, part) => into[c].set(b.data[part].subarray(at, at + n), done);
        pick(2, used === "voice" ? 2 : 0);
        pick(3, used === "voice" ? 3 : 1);
        if (used === "music") { pick(4, 4); pick(5, 5); }
        done += n;
      }
      if (used !== "music") {
        const k = used === "voice" ? 0 : 1;
        for (let i = 0; i < SIZE; i++) {
          into[4][i] = this.L[(from + i) & MASK] - k * into[2][i];
          into[5][i] = this.R[(from + i) & MASK] - k * into[3][i];
        }
      }
      return true;
    }
    render(from, into) {
      for (const o of into) o.fill(0);
      if (this.wanted && this.able && this.readStems(from, into)) return true;
      for (const o of into) o.fill(0);
      this.readPast(from, into);
      return false;
    }
    // Reads slightly slower than recorded, between samples.
    readSlow(into, slow) {
      const { L, R } = this;
      let pos = this.head - SIZE - this.lag;
      const step = (slow - this.slow) / SIZE;
      for (let i = 0; i < SIZE; i++) {
        const whole = Math.floor(pos), taps = SINC[Math.floor((pos - whole) * PHASES)];
        let l = 0, r = 0;
        for (let k = 0; k < TAPS; k++) {
          const at = (whole + k - TAPS / 2 + 1) & MASK;
          l += L[at] * taps[k];
          r += R[at] * taps[k];
        }
        into[0][i] = l;
        into[1][i] = r;
        this.slow += step;
        pos += 1 - this.slow;
      }
      this.lag = this.head - pos;
    }
    next1024() {
      const on = this.wanted && this.able;
      if (!on && this.live) this.quit();
      if (on && !this.live && this.known >= BLOCK) {
        this.live = true;
        this.filled = 0;
        this.next = this.head - BLOCK - LATE;
        const past = this.copy(this.head - WINDOW, WINDOW);
        this.port.postMessage({ feed: past, stream: this.stream }, past.map(p => p.buffer));
      } else if (this.live) {
        this.filled += SIZE;
        if (this.filled === BLOCK) {
          this.filled = 0;
          const block = this.copy(this.head - BLOCK, BLOCK);
          this.port.postMessage({ feed: block, stream: this.stream }, block.map(p => p.buffer));
        }
      }
      const { one, two } = this;
      const from = this.head - SIZE - this.lag;
      while (this.stems.length && this.stems[0].from + BLOCK <= from - SIZE) this.stems.shift();
      const room = ROOM + this.spare;
      if (!on && this.able && this.known > RATE * 2 && this.lag < room - TAPS) {
        // Eases in, and out again just before getting there.
        const slow = Math.min(0.01, this.slow + 0.0005, Math.max(0.0005, (room - this.lag) / RATE));
        for (const o of two) o.fill(0);
        this.readSlow(two, slow);
        this.used = this.only;
        this.onStems = false;
        this.after(on, false);
        return;
      }
      this.slow = 0;
      // Whole samples again from here on.
      const back = this.lag < room && (on || this.lag >= room - TAPS) && this.able ? room - this.lag : Math.ceil(this.lag) - this.lag;
      const was = this.onStems, before = this.used, turned = this.only !== before;
      this.used = this.only;
      this.onStems = this.render(from - back, two);
      if (back || was !== this.onStems || (turned && was)) {
        // The old point through the old route, faded into the new.
        this.used = before;
        for (const o of one) o.fill(0);
        if (!was || !this.readStems(from, one)) {
          for (const o of one) o.fill(0);
          this.readPast(from, one);
        }
        this.used = this.only;
        for (let c = 0; c < 6; c++) for (let i = 0; i < SIZE; i++) two[c][i] = one[c][i] + (two[c][i] - one[c][i]) * (i / SIZE);
      }
      if (back) {
        this.lag = Math.round(this.lag + back);
      }
      this.after(on, was);
    }
    after(on, was) {
      if (on && was && !this.onStems) {
        // Late once: the plain filter covers it and the margin grows. Late all the time: give up.
        this.misses = this.misses.filter(at => this.head - at < RATE * 20);
        this.misses.push(this.head);
        this.spare = Math.min(this.spare + 8 * 1024, BLOCK);
        if (this.misses.length >= 6) this.port.postMessage({ failed: true });
      }
      const covered = on && !(this.had = on && (this.had || this.onStems));
      if (covered !== !!this.covered) {
        this.covered = covered;
        const b = this.stems[0];
        let energy = null;
        // Energies of the first separated second: the song, its voice and the rest.
        if (!covered && this.had && b) {
          const sum = list => list.reduce((t, d) => { for (const x of d) t += x * x; return t; }, 0);
          energy = [sum(this.copy(b.from, BLOCK)), sum(b.data.slice(0, 2)), sum(b.data.slice(4, 6))];
        }
        this.port.postMessage({ covered, energy });
      }
      const at = this.head - SIZE - Math.round(this.lag);
      for (let i = 0; i < SIZE; i++) this.energy += this.L[(at + i) & MASK] ** 2 + this.R[(at + i) & MASK] ** 2;
      if (!((this.head / SIZE) % 4)) {
        if (this.wanted) this.port.postMessage({ level: this.energy });
        this.energy = 0;
      }
      this.tell();
    }
    process([input], [output]) {
      if (this.paused) return true;
      const l = input[0], r = input[1] || l, n = output[0].length;
      for (let i = 0; i < n; i++) {
        const k = (this.head + this.at + i) & MASK;
        this.L[k] = l ? l[i] : 0;
        this.R[k] = r ? r[i] : 0;
      }
      for (let c = 0; c < 6; c++) output[c].set(this.two[c].subarray(this.at, this.at + n));
      this.at += n;
      if (this.at === SIZE) {
        this.at = 0;
        this.head += SIZE;
        this.known += SIZE;
        this.next1024();
      }
      return true;
    }
  });`;
  let ended = { at: -1e9, lag: 0 }, serial = 0;
  const separator = (ctx, input, el) => {
    const names = { SIZE: 1024, RING: 262144, MASK: 262143, WINDOW: 1024 * 255, LATE: 6144, BLOCK, RATE, ROOM: BLOCK + 6144 + 16 * 1024 }; // WINDOW and LATE match separator.js
    const code = Object.entries(names).map(([k, v]) => `const ${k} = ${v};`).join("") + READER;
    const pair = () => ctx.createGain();
    const plain = pair(), voice = pair(), rest = pair();
    // Straight through until the reader is ready, or for good if it can't be made.
    input.connect(plain);
    let node = null, wish = { wanted: false, only: "" }, able = false, lag = 0;
    let onLevel = () => {}, onCover = () => {};
    const post = m => node && node.port.postMessage(m);
    const recent = () => performance.now() - ended.at < 1500;
    const pause = () => post({ paused: el.paused && !el.ended });
    const key = `${Math.random().toString(36).slice(2)}-${++serial}-`;
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    ctx.audioWorklet.addModule(url).then(() => {
      node = new AudioWorkletNode(ctx, "nocta-reader", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [6], channelCount: 2, channelCountMode: "explicit" });
      node.port.onmessage = ({ data: m }) => {
        if (m.feed) {
          const id = key + m.stream;
          const sink = stems => post({ stems, stream: m.stream });
          separators.set(id, sink);
          feed(id, m.feed[0], m.feed[1], sink);
        } else if ("drop" in m) {
          separators.delete(key + m.drop);
          drop(key + m.drop);
        } else if ("engine" in m) {
          lag = m.lag;
          // A failed network is announced by the page that runs it.
          if (wish.wanted && !able) return;
          const delay = Math.round((lag / RATE) * 1000);
          if (isTop) brain.tell(m.engine, delay);
          else remote({ tell: m.engine || "normal", delay });
        } else if ("level" in m) onLevel(m.level);
        else if ("covered" in m) onCover(m.covered, m.energy);
        else if (m.failed) isTop ? brain.failed() : remote({ failed: true });
      };
      const split = ctx.createChannelSplitter(6);
      node.connect(split);
      [plain, voice, rest].forEach((to, k) => {
        const merge = ctx.createChannelMerger(2);
        split.connect(merge, 2 * k, 0);
        split.connect(merge, 2 * k + 1, 1);
        merge.connect(to);
      });
      input.connect(node);
      input.disconnect(plain);
      post({ ...wish, able, lag: recent() ? ended.lag : 0 });
      pause();
    }).catch(() => (isTop ? brain.failed() : remote({ failed: true }))).finally(() => URL.revokeObjectURL(url));

    // Another song or another position. The memory is silent, so any delay is heard as a short wait.
    const jump = () => recent() || post({ jump: true });
    el.addEventListener("ended", () => (ended = { at: performance.now(), lag }));
    el.addEventListener("seeking", jump);
    el.addEventListener("loadstart", jump);
    el.addEventListener("play", () => {
      if (recent()) post({ lag: ended.lag });
    });
    for (const e of ["play", "playing", "pause", "ended"]) el.addEventListener(e, pause);
    return {
      plain,
      voice,
      rest,
      want(wanted, only) { post((wish = { wanted, only })); },
      available(on) { post({ able: (able = on) }); },
      metered(f) { onLevel = f; },
      covering(f) { onCover = f; },
    };
  };

  // Fallback while the network loads or when the graphics card can't run it. Lead vocals usually sit in the center of a stereo mix, so mid/side plus a
  // crossover gives four faders: voice (center mids), instruments (sides), bass and percussion.
  const LOW = 170;
  const HIGH = 6000;
  const mixer = (ctx, input) => {
    const node = (gain, ...from) => {
      const n = ctx.createGain();
      n.gain.value = gain;
      from.forEach(f => f.connect(n));
      return n;
    };
    const split = (type, frequency, from) => {
      for (let i = 0; i < 2; i++) {
        const f = ctx.createBiquadFilter();
        f.type = type;
        f.frequency.value = frequency;
        f.Q.value = -3.0103;
        from.connect(f);
        from = f;
      }
      return from;
    };
    const stereo = node(1, input);
    stereo.channelCount = 2;
    stereo.channelCountMode = "explicit";
    const channels = ctx.createChannelSplitter(2);
    stereo.connect(channels);
    const mono = gain => {
      const n = node(gain);
      n.channelCount = 1;
      n.channelCountMode = "explicit";
      return n;
    };
    const mid = mono(1), side = mono(1);
    const half = (channel, gain, to) => {
      const n = mono(gain);
      channels.connect(n, channel);
      n.connect(to);
    };
    half(0, 0.5, mid);
    half(1, 0.5, mid);
    half(0, 0.5, side);
    half(1, -0.5, side);
    const upper = split("highpass", LOW, mid);
    const voice = node(1, split("lowpass", HIGH, upper));
    const percussion = node(1, split("highpass", HIGH, upper));
    const bass = node(1, split("lowpass", LOW, mid));
    const instruments = node(1, side);
    const center = node(1, voice, percussion, bass);
    const merge = ctx.createChannelMerger(2);
    center.connect(merge, 0, 0);
    center.connect(merge, 0, 1);
    instruments.connect(merge, 0, 0);
    node(-1, instruments).connect(merge, 0, 1);
    const dry = node(1, input);
    const wet = node(0, merge);
    const set = levels => {
      const now = ctx.currentTime;
      const level = i => Math.max(0, Math.min(1.5, Number.isFinite(levels[i]) ? levels[i] : 1));
      const flat = [0, 1, 2, 3].every(i => Math.abs(level(i) - 1) < 0.01);
      [voice, instruments, bass, percussion].forEach((n, i) => n.gain.setTargetAtTime(level(i), now, 0.04));
      dry.gain.setTargetAtTime(flat ? 1 : 0, now, 0.04);
      wet.gain.setTargetAtTime(flat ? 0 : 1, now, 0.04);
    };
    return { output: node(1, dry, wet), set };
  };

  const separated = (ctx, input, el) => {
    const net = separator(ctx, input, el);
    const plain = mixer(ctx, net.plain);
    const gain = (value, from, to) => {
      const n = ctx.createGain();
      n.gain.value = value;
      from.connect(n);
      if (to) n.connect(to);
      return n;
    };
    const output = ctx.createGain();
    const bus = gain(1, plain.output);
    const makeup = gain(1, bus, output);
    const voice = gain(1, net.voice, bus);
    const rest = mixer(ctx, net.rest);
    rest.output.connect(bus);
    // Taking parts away leaves the music quieter: bring what is left back to the song's own loudness.
    const sides = ctx.createChannelSplitter(2);
    bus.connect(sides);
    const meters = [0, 1].map(c => {
      const a = ctx.createAnalyser();
      a.fftSize = 4096;
      sides.connect(a, c);
      return a;
    });
    const wave = new Float32Array(4096);
    let wish = [1, 1, 1, 1], untouched = false;
    const known = new Map();
    let whole = 0, kept = 0, frames = 0, top = 1, last = "", flat = true;
    net.metered(before => {
      let after = 0;
      for (const m of meters) {
        m.getFloatTimeDomainData(wave);
        for (const x of wave) after += x * x;
      }
      if (flat || untouched) return;
      before *= top * top;
      // Silences, such as the pauses between verses, say nothing about loudness.
      if (after < before * 0.01 || before < 1e-3) return;
      const keep = Math.min(++frames, 60);
      whole += (before - whole) / keep;
      kept += (after - kept) / keep;
      if (frames < 2) return;
      const lift = Math.max(1, Math.min(2.8, Math.sqrt(whole / kept)));
      known.set(last, lift);
      makeup.gain.setTargetAtTime(lift, ctx.currentTime, frames < 12 ? 0.05 : 0.25);
    });
    net.covering((on, energy) => {
      plain.set((untouched = on) ? [1, 1, 1, 1] : wish);
      if (!energy) return;
      whole = kept = frames = 0;
      const [all, sung, played] = energy;
      const left = wish[0] ** 2 * sung + Math.max(wish[1], wish[2], wish[3]) ** 2 * played;
      const lift = known.get(last) || Math.max(1, Math.min(2.8, Math.sqrt((all * top * top) / Math.max(left, 1e-9))));
      makeup.gain.setTargetAtTime(sung + played > all * 0.01 ? lift : 1, ctx.currentTime, 0.01);
    });
    const set = levels => {
      wish = levels;
      plain.set(untouched ? [1, 1, 1, 1] : levels);
      const level = i => Math.max(0, Math.min(1.5, Number.isFinite(levels[i]) ? levels[i] : 1));
      voice.gain.setTargetAtTime(level(0), ctx.currentTime, 0.04);
      rest.set([level(1), level(1), level(2), level(3)]);
      top = Math.max(0.05, level(0), level(1), level(2), level(3));
      const key = levels.join();
      flat = isFlat(levels);
      if (key !== last) {
        whole = kept = frames = 0;
        // Start from what this mode needed the last time.
        makeup.gain.setTargetAtTime(flat || !known.has(key) ? 1 : known.get(key), ctx.currentTime, 0.02);
      }
      last = key;
      net.want(!flat, level(0) < 0.01 ? "music" : Math.max(level(1), level(2), level(3)) < 0.01 ? "voice" : "");
    };
    return { output, set, separator: net };
  };

  const adopt = gain => {
    if (typeof gain !== "number" || gain === trackGain) return;
    trackGain = gain;
    graphs.forEach(tune);
  };

  const follow = uri => {
    currentTrack = uri || "";
    adopt(trackGains.get(currentTrack));
  };

  const wire = el => {
    if (el.__rustify) return;
    el.__rustify = true;
    el.addEventListener("loadstart", () => {
      adopt(fetchedGain);
      setTimeout(() => adopt(trackGains.get(currentTrack)), 400);
    });
    try {
      const ctx = new AudioContext({ latencyHint: "playback", sampleRate: RATE });
      const source = ctx.createMediaElementSource(el);
      const mono = ctx.createGain();
      mono.channelInterpretation = "speakers";
      const filters = FREQS.map((frequency, i) => {
        const f = ctx.createBiquadFilter();
        f.type = i === 0 ? "lowshelf" : i === FREQS.length - 1 ? "highshelf" : "peaking";
        f.frequency.value = frequency;
        f.Q.value = 1.0;
        f.gain.value = 0;
        return f;
      });
      const lows = ctx.createBiquadFilter();
      lows.type = "lowpass";
      lows.frequency.value = 110;
      const bass = ctx.createGain();
      bass.gain.value = 0;
      const bassLimiter = ctx.createDynamicsCompressor();
      bassLimiter.threshold.value = -9;
      bassLimiter.knee.value = 0;
      bassLimiter.ratio.value = 12;
      bassLimiter.attack.value = 0.003;
      bassLimiter.release.value = 0.12;
      // Rounds off only the peaks that would not fit, instead of turning everything down.
      const REACH = 6;
      const shrink = ctx.createGain();
      shrink.gain.value = 1 / REACH;
      const soft = ctx.createWaveShaper();
      soft.curve = Float32Array.from({ length: 24577 }, (_, i) => {
        const x = (i / 12288 - 1) * REACH, a = Math.abs(x);
        return a < 0.8 ? x : Math.sign(x) * (0.8 + 0.2 * Math.tanh((a - 0.8) / 0.2));
      });
      soft.oversample = "2x";
      const gain = ctx.createGain();
      const fader = ctx.createGain();
      const limiter = ctx.createDynamicsCompressor();
      limiter.knee.value = 0;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.15;
      const mix = separated(ctx, source, el);
      let node = mix.output.connect(mono);
      for (const f of filters) node = node.connect(f);
      node.connect(gain).connect(limiter).connect(shrink);
      node.connect(lows).connect(bass).connect(bassLimiter).connect(shrink);
      shrink.connect(soft).connect(fader).connect(ctx.destination);
      el.addEventListener("timeupdate", () => {
        const fade = Math.max(0, Math.min(12, Number(settings.fade) || 0));
        if (!fade || !isFinite(el.duration) || el.duration < fade * 3) {
          fader.gain.setTargetAtTime(1, ctx.currentTime, 0.05);
          return;
        }
        const left = el.duration - el.currentTime;
        const level = Math.min(1, el.currentTime / Math.min(2, fade), left / fade);
        fader.gain.setTargetAtTime(Math.max(0, level), ctx.currentTime, 0.08);
      });
      const g = { ctx, bass, filters, gain, limiter, mono, mix: mix.set, separator: mix.separator };
      graphs.push(g);
      if (isTop) brain.announce();
      else remote({ hello: true });
      if (!isTop && typeof fetchedGain === "number") trackGain = fetchedGain;
      tune(g);
      el.addEventListener("play", () => ctx.state !== "running" && ctx.resume());
    } catch (e) {}
  };

  if (isTop) {
    let current = null;
    let playing = "";
    const post = message => {
      for (const frame of document.querySelectorAll("iframe")) {
        try {
          frame.contentWindow.postMessage(message, SDK);
        } catch (e) {}
      }
    };
    const broadcast = () => {
      if (current) post({ rustifyAudio: current });
      if (playing) post({ rustifyTrack: playing });
    };
    window.addEventListener("message", e => {
      if (e.origin !== SDK || !e.data) return;
      if (e.data.rustifyAudioHello) broadcast();
      const m = e.data.rustifyBrain;
      if (!m) return;
      if (m.hello) brain.announce();
      else if (m.drop) brain.drop(m.drop);
      else if (m.failed) brain.failed();
      else if (m.tell) brain.tell(m.tell === "normal" ? "" : m.tell, m.delay);
      else if (m.left) brain.feed(e.source, m.id, m.left, m.right);
    });
    window.rustifyAudio = {
      apply(next) {
        current = next;
        settings = Object.assign(settings, next);
        graphs.forEach(tune);
        broadcast();
        const mixing = !isFlat(settings.mix);
        brain.want(mixing);
      },
      track(uri) {
        if (uri === playing) return;
        playing = uri || "";
        post({ rustifyTrack: playing });
      },
    };
  } else {
    window.addEventListener("message", e => {
      if (e.source !== window.parent || !e.data) return;
      if (e.data.rustifyAudio) {
        settings = Object.assign(settings, e.data.rustifyAudio);
        graphs.forEach(tune);
      }
      if (e.data.rustifyBrain !== undefined) graphs.forEach(g => g.separator.available(e.data.rustifyBrain === "ready"));
      if (e.data.rustifyStems) {
        const sink = separators.get(e.data.rustifyStems.id);
        if (sink) sink(e.data.rustifyStems.stems);
      }
      if (typeof e.data.rustifyTrack === "string") follow(e.data.rustifyTrack);
    });
  }

  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    wire(this);
    return play.apply(this, arguments);
  };
  if (!isTop) window.parent.postMessage({ rustifyAudioHello: true }, "*");
})();
