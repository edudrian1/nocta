(() => {
  const FREQS = [60, 150, 400, 1000, 2400, 15000];
  const SDK = "https://sdk.scdn.co";

  const isTop = window === window.top;
  if (!isTop && location.origin !== SDK) return;

  let settings = { eq: false, bands: [0, 0, 0, 0, 0, 0], level: "normal", mono: false, fade: 0, quality: "very_high", normalize: true, mix: [1, 1, 1, 1], bass: 0 };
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
    const bass = Math.max(0, Math.min(12, Number(settings.bass) || 0));
    g.bass.gain.setTargetAtTime(bass, now, 0.05);
    // Leave some headroom for the boost; the limiter below catches the rest.
    g.gain.gain.setTargetAtTime(levelGain(settings.level) * norm * Math.pow(10, (-0.35 * bass) / 20), now, 0.05);
    const limit = settings.level === "loud" || bass > 0;
    g.limiter.threshold.setValueAtTime(limit ? -3 : 0, now);
    g.limiter.ratio.setValueAtTime(limit ? 12 : 1, now);
    g.mono.channelCount = settings.mono ? 1 : 2;
    g.mono.channelCountMode = settings.mono ? "explicit" : "max";
  };

  // Live mixer. Lead vocals usually sit in the center of a stereo mix, so mid/side plus a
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
      const ctx = new AudioContext({ latencyHint: "playback" });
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
      const mix = mixer(ctx, source);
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
      const g = { ctx, bass, filters, gain, limiter, mono, mix: mix.set };
      graphs.push(g);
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
      if (e.origin === SDK && e.data && e.data.rustifyAudioHello) broadcast();
    });
    window.rustifyAudio = {
      apply(next) {
        current = next;
        settings = Object.assign(settings, next);
        graphs.forEach(tune);
        broadcast();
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
