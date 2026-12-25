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
    g.bass.gain.setTargetAtTime(bass, now, 0.05);
    const boost = Math.max(1, Math.min(3, Number(settings.boost) || 1));
    // The browser adds 1.65 dB on its own when this limiter is on; take it back so modes sound equally loud.
    const guard = settings.level !== "loud" && boost === 1 && (bass > 0 || !isFlat(settings.mix));
    // Leave some headroom for the boost; the limiter below catches the rest.
    g.gain.gain.setTargetAtTime(levelGain(settings.level) * norm * boost * Math.pow(10, (-0.3 * bass - (guard ? 1.65 : 0)) / 20), now, 0.05);
    const limit = settings.level === "loud" || boost > 1 || guard;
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
        if (!on) tell("");
        else if (state !== "ready") tell(state === "failed" ? "filter" : "loading");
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

  // Streams an element through the network and plays the two stems back, about a second later.
  // It always remembers the last seconds, so turning a mode on has music to work with at once.
  const separator = (ctx, input, el) => {
    const SIZE = 4096, MARGIN = 2 * SIZE, LAG = 6144, WINDOW = 1024 * 255; // LAG and WINDOW match separator.js
    const tap = ctx.createScriptProcessor(SIZE, 2, 4);
    const output = ctx.createChannelSplitter(4);
    const pair = (a, b) => {
      const merge = ctx.createChannelMerger(2);
      output.connect(merge, a, 0);
      output.connect(merge, b, 1);
      return merge;
    };
    const past = [new Float32Array(WINDOW), new Float32Array(WINDOW)];
    let wanted = false, able = false, linked = false, known = 0;
    let id = "", block = null, filled = 0, queue = [], offset = 0, cushion = MARGIN, waiting = MARGIN, fed = 0, played = 0, misses = [];
    let route = "live", starved = false;
    let onRoute = () => {}, onLevel = () => {};
    // live: untouched path. hold: silent until the stems of a new song or position arrive. stems: separated.
    const setRoute = next => {
      if (route === next) return;
      route = next;
      onRoute(next);
      if (!wanted || !able) return;
      const on = next === "stems";
      const delay = on ? Math.round(((fed + filled - played + LAG) / RATE) * 1000) : 0;
      if (isTop) brain.tell(on ? "ai" : "loading", delay);
      else remote({ tell: on ? "ai" : "loading", delay });
    };
    const clear = () => {
      if (id) {
        separators.delete(id);
        drop(id);
      }
      id = "";
      block = null;
      filled = fed = played = offset = 0;
      queue = [];
      waiting = cushion;
    };
    const jump = () => {
      clear();
      past.forEach(p => p.fill(0));
      known = 0;
      setRoute(wanted && able ? "hold" : "live");
    };
    const receive = stems => queue.push(stems);
    const send = (left, right) => {
      if (!id) {
        id = Math.random().toString(36).slice(2) + Date.now();
        separators.set(id, receive);
      }
      feed(id, left, right, receive);
      fed += BLOCK;
    };
    tap.onaudioprocess = e => {
      const outs = [0, 1, 2, 3].map(c => e.outputBuffer.getChannelData(c));
      outs.forEach(o => o.fill(0));
      if (el.paused && !el.ended) return;
      const ins = [0, 1].map(c => e.inputBuffer.getChannelData(c));
      past.forEach((p, c) => {
        p.copyWithin(0, SIZE);
        p.set(ins[c], WINDOW - SIZE);
      });
      known += SIZE;
      if (!wanted || !able) return;
      if (!id) {
        if (known < BLOCK) return;
        send(past[0].slice(), past[1].slice());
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
      if (!queue.length) {
        // A gap grows the cushion. Only many in a row mean the graphics card can't keep up.
        if (route === "stems" && !starved) {
          const now = ctx.currentTime;
          misses = misses.filter(at => now - at < 20).concat(now);
          cushion = Math.min(cushion + 2 * SIZE, BLOCK);
          if (misses.length >= 6) return isTop ? brain.failed() : remote({ failed: true });
        }
        starved = true;
        waiting = cushion;
        return;
      }
      if (waiting > 0) {
        waiting -= SIZE;
        return;
      }
      starved = false;
      outs.forEach((o, c) => o.set(queue[0][c].subarray(offset, offset + SIZE)));
      onLevel(outs);
      offset += SIZE;
      played += SIZE;
      if (offset >= BLOCK) {
        queue.shift();
        offset = 0;
      }
      setRoute("stems");
    };
    const refresh = () => {
      if (linked !== able) {
        linked = able;
        if (able) {
          input.connect(tap);
          tap.connect(output);
        } else {
          input.disconnect(tap);
          tap.disconnect(output);
          known = 0;
        }
      }
      if (!wanted || !able) {
        clear();
        setRoute("live");
      }
    };
    el.addEventListener("seeking", jump);
    el.addEventListener("loadstart", () => {
      misses = [];
      if (!el.ended) jump();
    });
    return {
      voice: pair(0, 1),
      rest: pair(2, 3),
      want(on) { if (wanted !== on) { wanted = on; refresh(); } },
      available(on) { if (able !== on) { able = on; refresh(); } },
      routed(f) { onRoute = f; },
      metered(f) { onLevel = f; },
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
    const plain = mixer(ctx, input);
    const net = separator(ctx, input, el);
    const gain = (value, from, to) => {
      const n = ctx.createGain();
      n.gain.value = value;
      from.connect(n);
      if (to) n.connect(to);
      return n;
    };
    const output = ctx.createGain();
    const live = gain(1, plain.output, output);
    const late = ctx.createGain();
    late.gain.value = 0;
    late.connect(output);
    const bus = ctx.createGain();
    const makeup = gain(1, bus, late);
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
    let whole = 0, kept = 0, frames = 0, top = 1, last = "";
    net.metered(([vl, vr, rl, rr]) => {
      let before = 0, after = 0;
      for (let i = 0; i < vl.length; i++) before += (vl[i] + rl[i]) ** 2 + (vr[i] + rr[i]) ** 2;
      for (const m of meters) {
        m.getFloatTimeDomainData(wave);
        for (const x of wave) after += x * x;
      }
      before *= top * top;
      // Silences, such as the pauses between verses, say nothing about loudness.
      if (after < before * 0.01 || before < 1e-3) return;
      const keep = Math.min(++frames, 60);
      whole += (before - whole) / keep;
      kept += (after - kept) / keep;
      if (frames > 2) makeup.gain.setTargetAtTime(Math.max(1, Math.min(2.8, Math.sqrt(whole / kept))), ctx.currentTime, 0.25);
    });
    net.routed(route => {
      live.gain.setTargetAtTime(route === "live" ? 1 : 0, ctx.currentTime, 0.03);
      late.gain.setTargetAtTime(route === "stems" ? 1 : 0, ctx.currentTime, 0.03);
    });
    const set = levels => {
      plain.set(levels);
      const level = i => Math.max(0, Math.min(1.5, Number.isFinite(levels[i]) ? levels[i] : 1));
      voice.gain.setTargetAtTime(level(0), ctx.currentTime, 0.04);
      rest.set([level(1), level(1), level(2), level(3)]);
      top = Math.max(0.05, level(0), level(1), level(2), level(3));
      const key = levels.join();
      if (key !== last) whole = kept = frames = 0;
      last = key;
      net.want(!isFlat(levels));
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
      const bass = ctx.createBiquadFilter();
      bass.type = "lowshelf";
      bass.frequency.value = 110;
      bass.gain.value = 0;
      const gain = ctx.createGain();
      const fader = ctx.createGain();
      const limiter = ctx.createDynamicsCompressor();
      limiter.knee.value = 0;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.15;
      const mix = separated(ctx, source, el);
      let node = mix.output.connect(mono);
      for (const f of filters) node = node.connect(f);
      node.connect(bass).connect(gain).connect(limiter).connect(fader).connect(ctx.destination);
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
      else if (m.tell) brain.tell(m.tell, m.delay);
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
