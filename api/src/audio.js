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
  // about a second of music in advance, so on Normal the reading point slips back a little at a time,
  // repeating tiny stretches where the wave matches itself. By then every mode, Normal included,
  // plays from the same point and switching between them never moves the song.
  let ended = { at: -1e9, lag: 0 };
  const separator = (ctx, input, el) => {
    const SIZE = 4096, FADE = 1024, LATE = 6144, WINDOW = 1024 * 255; // LATE and WINDOW match separator.js
    const ROOM = BLOCK + LATE + 4 * SIZE;
    const tap = ctx.createScriptProcessor(SIZE, 2, 6);
    const output = ctx.createChannelSplitter(6);
    const pair = (a, b) => {
      const merge = ctx.createChannelMerger(2);
      output.connect(merge, a, 0);
      output.connect(merge, b, 1);
      return merge;
    };
    const past = [new Float32Array(WINDOW), new Float32Array(WINDOW)];
    let wanted = false, able = false;
    let head = 0, lag = 0, spare = 0, spliced = 0;
    let id = "", block = null, filled = 0, next = 0, stems = [];
    let onStems = false, misses = [], told = "", onLevel = () => {};
    let only = "", used = "", had = false, covered = false, onCover = () => {};

    const report = () => {
      const engine = !wanted || !able ? "" : onStems ? "ai" : "loading";
      const delay = Math.round(lag / RATE * 1000);
      const now = `${engine} ${Math.round(delay / 100)}`;
      // A failed network is announced by the page that runs it.
      if (now === told || (wanted && !able)) return;
      told = now;
      if (isTop) brain.tell(engine, delay);
      else remote({ tell: engine || "normal", delay });
    };
    const quit = () => {
      if (id) {
        separators.delete(id);
        drop(id);
      }
      id = "";
      block = null;
      filled = 0;
      stems = [];
      misses = [];
    };
    // Another song or another position. The memory is silent, so any delay is heard as a short wait.
    const jump = () => {
      const follows = performance.now() - ended.at < 1500;
      quit();
      if (!follows) past.forEach(p => p.fill(0));
      if (!follows) {
        head = 0;
        lag = wanted && able ? ROOM + spare : 0;
      }
      onStems = false;
    };
    const receive = data => {
      stems.push({ from: next, data });
      next += BLOCK;
    };
    const send = (left, right) => {
      if (!id) {
        id = Math.random().toString(36).slice(2) + Date.now();
        separators.set(id, receive);
        next = head - BLOCK - LATE;
      }
      feed(id, left, right, receive);
    };
    // Copies SIZE samples starting at a point of the song.
    const readPast = (from, into) => {
      const at = WINDOW - (head - from);
      past.forEach((p, c) => into[c].set(p.subarray(at, at + SIZE)));
    };
    const readStems = (from, into) => {
      let done = 0;
      while (done < SIZE) {
        const b = stems.find(b => from + done >= b.from && from + done < b.from + BLOCK);
        if (!b) return false;
        const at = from + done - b.from, n = Math.min(SIZE - done, BLOCK - at);
        const pick = (c, part) => into[c].set(b.data[part].subarray(at, at + n), done);
        for (const c of [0, 1]) {
          pick(c, used === "voice" ? 2 + c : c);
          if (used === "music") pick(2 + c, 4 + c);
        }
        done += n;
      }
      if (used !== "music") {
        const at = WINDOW - (head - from);
        for (const c of [0, 1]) for (let i = 0; i < SIZE; i++) into[2 + c][i] = past[c][at + i] - (used === "voice" ? 0 : into[c][i]);
      }
      return true;
    };
    const make = n => Array.from({ length: n }, () => new Float32Array(SIZE));
    const one = make(6), two = make(6);
    const render = (from, into) => {
      into.forEach(o => o.fill(0));
      if (wanted && able && readStems(from, into.slice(2))) return true;
      readPast(from, into);
      return false;
    };
    // The step back, 15 to 50 ms, after which the music looks most like it does now.
    const match = from => {
      const at = WINDOW - (head - from), N = 256, HOP = 4;
      const wave = k => past[0][k] + past[1][k];
      let best = 0, step = 0, energy = 0;
      for (let i = 0; i < N; i++) energy += wave(at + i * HOP) ** 2;
      if (energy < 1e-4) return { best: 1, step: 2048 };
      const score = d => {
        let cross = 0, own = 1e-9;
        for (let i = 0; i < N; i++) {
          const b = wave(at - d + i * HOP);
          cross += wave(at + i * HOP) * b;
          own += b * b;
        }
        return cross / Math.sqrt(energy * own);
      };
      const look = (a, b, by) => {
        for (let d = a; d <= b; d += by) {
          const s = score(d);
          if (s > best) { best = s; step = d; }
        }
      };
      look(662, 2205, 4);
      look(step - 3, step + 3, 1);
      return { best, step };
    };

    tap.onaudioprocess = e => {
      const outs = [0, 1, 2, 3, 4, 5].map(c => e.outputBuffer.getChannelData(c));
      if (el.paused && !el.ended) return outs.forEach(o => o.fill(0));
      const ins = [0, 1].map(c => e.inputBuffer.getChannelData(c));
      if (!head && !lag && performance.now() - ended.at < 1500) lag = ended.lag; // The last song is still finishing.
      past.forEach((p, c) => {
        p.copyWithin(0, SIZE);
        p.set(ins[c], WINDOW - SIZE);
      });
      head += SIZE;

      const on = wanted && able;
      if (!on && id) quit();
      if (on) {
        if (!id) {
          if (head >= BLOCK) send(past[0].slice(), past[1].slice());
        } else {
          if (!block) block = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
          block.forEach((b, c) => b.set(ins[c], filled));
          filled += SIZE;
          if (filled === BLOCK) {
            filled = 0;
            send(block[0], block[1]);
            block = null;
          }
        }
      }

      const from = head - SIZE - lag;
      stems = stems.filter(b => b.from + BLOCK > from - SIZE);
      let back = 0;
      const room = ROOM + spare;
      if (able && lag < room) {
        if (on) back = room - lag;
        else if (head > WINDOW / 4 && head - spliced > RATE * 0.7) {
          const m = match(from);
          if (m.best > (head - spliced > RATE * 3 ? 0.8 : 0.93)) back = Math.min(m.step, room - lag);
        }
      }
      const was = onStems;
      const before = used;
      const turned = only !== used;
      used = only;
      onStems = render(from - back, two);
      if (back > 0 || was !== onStems || (turned && onStems)) {
        used = before;
        // Same point through the old route, or the old point: either way, fade across.
        if (was && !readStems(from, one.slice(2))) readPast(from, one);
        else {
          one.forEach((o, c) => (was ? c < 2 : true) && o.fill(0));
          if (!was) readPast(from, one);
        }
        for (let c = 0; c < 6; c++) for (let i = 0; i < FADE; i++) two[c][i] = one[c][i] + (two[c][i] - one[c][i]) * (i / FADE);
        used = only;
      }
      if (back) {
        lag += back;
        spliced = head;
      }
      if (on && was && !onStems) {
        // Late once: the plain filter covers it and the margin grows. Late all the time: give up.
        const now = ctx.currentTime;
        misses = misses.filter(at => now - at < 20).concat(now);
        spare = Math.min(spare + 2 * SIZE, BLOCK);
        if (misses.length >= 6) isTop ? brain.failed() : remote({ failed: true });
      }
      outs.forEach((o, c) => o.set(two[c]));
      had = on && (had || onStems);
      if (covered !== (on && !had)) {
        // Energies of the first separated second: the song, its voice and the rest.
        const sum = list => list.reduce((t, d) => t + d.reduce((e, x) => e + x * x, 0), 0);
        const b = stems.find(b => b.data);
        covered = !covered;
        onCover(covered, !covered && had && b ? [sum([0, 1].map(c => past[c].subarray(WINDOW - (head - b.from), WINDOW - (head - b.from) + BLOCK))), sum(b.data.slice(0, 2)), sum(b.data.slice(4, 6))] : null);
      }
      let energy = 0;
      const start = WINDOW - (head - (head - SIZE - lag));
      for (const p of past) for (let i = 0; i < SIZE; i++) energy += p[start + i] ** 2;
      onLevel(energy);
      report();
    };
    input.connect(tap);
    tap.connect(output);

    el.addEventListener("ended", () => (ended = { at: performance.now(), lag }));
    el.addEventListener("seeking", jump);
    el.addEventListener("loadstart", jump);
    return {
      plain: pair(0, 1),
      voice: pair(2, 3),
      rest: pair(4, 5),
      want(on, side) { wanted = on; only = side; },
      available(on) { able = on; },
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
