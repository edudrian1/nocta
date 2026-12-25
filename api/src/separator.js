// Splits music into voice and everything else with a neural network on the graphics card.
// Protocol: {load} -> {ready|failed}; {drop: id}; {id, left, right} -> {id, stems}, where stems are three
// stereo pairs: the voice, the voice alone with less music in it, and the music with less voice in it.
importScripts("/webplayer/ort.webgpu.min.js");

const HOP = 1024, FRAMES = 256, N = 4096, BINS = 2048;
const BLOCK = 32768, AHEAD = 4096, FADE = 2048;
const WINDOW = HOP * (FRAMES - 1);
const TOO_SLOW = 650; // One block lasts 743 ms

const hann = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
const cos = Float64Array.from({ length: N / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / N));
const sin = Float64Array.from({ length: N / 2 }, (_, i) => Math.sin((2 * Math.PI * i) / N));
const flip = Uint16Array.from({ length: N }, (_, i) => {
  let r = 0;
  for (let b = 0; b < 12; b++) r |= ((i >> b) & 1) << (11 - b);
  return r;
});

// In-place complex FFT. Swapping the two arrays gives the (unscaled) inverse.
function fft(re, im) {
  for (let i = 0; i < N; i++) {
    const j = flip[i];
    if (j > i) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let size = 2; size <= N; size *= 2) {
    const half = size / 2, step = N / size;
    for (let start = 0; start < N; start += size) {
      for (let k = 0; k < half; k++) {
        const c = cos[k * step], s = -sin[k * step], a = start + k, b = a + half;
        const x = re[b] * c - im[b] * s, y = re[b] * s + im[b] * c;
        re[b] = re[a] - x; im[b] = im[a] - y;
        re[a] += x; im[a] += y;
      }
    }
  }
}

const re = new Float64Array(N), im = new Float64Array(N);
const spectrum = new Float32Array(4 * BINS * FRAMES);

// Left and right travel as the real and imaginary parts of a single transform.
function analyse(left, right) {
  const at = i => (i < 0 ? -i : i >= WINDOW ? 2 * WINDOW - 2 - i : i);
  for (let t = 0; t < FRAMES; t++) {
    const from = t * HOP - N / 2;
    for (let i = 0; i < N; i++) {
      const j = at(from + i);
      re[i] = left[j] * hann[i];
      im[i] = right[j] * hann[i];
    }
    fft(re, im);
    for (let k = 0; k < BINS; k++) {
      const m = (N - k) % N, at = k * FRAMES + t;
      spectrum[at] = (re[k] + re[m]) / 2;
      spectrum[BINS * FRAMES + at] = (im[k] - im[m]) / 2;
      spectrum[2 * BINS * FRAMES + at] = (im[k] + im[m]) / 2;
      spectrum[3 * BINS * FRAMES + at] = (re[m] - re[k]) / 2;
    }
  }
}

// Rebuilds only samples [from, from + count) of the window.
function synthesise(out, from, count) {
  const left = new Float32Array(count), right = new Float32Array(count), weight = new Float32Array(count);
  const P = BINS * FRAMES;
  for (let t = 0; t < FRAMES; t++) {
    const start = t * HOP - N / 2 - from;
    if (start + N <= 0 || start >= count) continue;
    re.fill(0);
    im.fill(0);
    for (let k = 0; k < BINS; k++) {
      const at = k * FRAMES + t, a = out[at], b = k ? out[P + at] : 0, c = out[2 * P + at], d = k ? out[3 * P + at] : 0;
      re[k] = a - d;
      im[k] = b + c;
      if (k) {
        re[N - k] = a + d;
        im[N - k] = c - b;
      }
    }
    fft(im, re);
    for (let i = Math.max(0, -start); i < N && start + i < count; i++) {
      left[start + i] += (re[i] / N) * hann[i];
      right[start + i] += (im[i] / N) * hann[i];
      weight[start + i] += hann[i] * hann[i];
    }
  }
  for (let i = 0; i < count; i++) {
    const w = Math.max(weight[i], 1e-6);
    left[i] /= w;
    right[i] /= w;
  }
  return [left, right];
}

let session = null;

async function infer(left, right) {
  analyse(left, right);
  const input = new ort.Tensor("float32", spectrum, [1, 4, BINS, FRAMES]);
  const output = (await session.run({ [session.inputNames[0]]: input }))[session.outputNames[0]];
  const data = await output.getData();
  output.dispose();
  return data;
}

async function load(provider) {
  if (provider === "webgpu") {
    const adapter = navigator.gpu && (await navigator.gpu.requestAdapter({ powerPreference: "high-performance" }));
    if (!adapter) throw new Error("no webgpu");
    ort.env.webgpu.powerPreference = "high-performance";
  }
  ort.env.wasm.wasmPaths = "/webplayer/";
  ort.env.wasm.numThreads = 1;
  session = await ort.InferenceSession.create("/webplayer/voz.onnx", { executionProviders: [provider] });
  const silent = new Float32Array(WINDOW);
  let ms = Infinity;
  // The first runs also compile the shaders, so the best one counts.
  for (let i = 0; i < 3; i++) {
    const at = performance.now();
    await infer(silent, silent);
    ms = Math.min(ms, performance.now() - at);
  }
  return ms;
}

// Wherever one side is louder at some pitch and moment, take the other side down there.
const CLEAN = 2;
const alone = new Float32Array(4 * BINS * FRAMES), music = new Float32Array(4 * BINS * FRAMES);
function clean(voice, from, count) {
  const P = BINS * FRAMES;
  const first = Math.max(0, Math.floor((from - N / 2) / HOP)), last = Math.min(FRAMES - 1, Math.ceil((from + count + N / 2) / HOP));
  for (const c of [0, 2 * P]) {
    for (let k = 0; k < BINS; k++) {
      for (let t = first; t <= last; t++) {
        const a = c + k * FRAMES + t, b = a + P;
        const vr = voice[a], vi = voice[b], mr = spectrum[a] - vr, mi = spectrum[b] - vi;
        const v = vr * vr + vi * vi, m = mr * mr + mi * mi;
        const keepVoice = v / (v + CLEAN * m + 1e-9), keepMusic = m / (m + CLEAN * v + 1e-9);
        alone[a] = vr * keepVoice;
        alone[b] = vi * keepVoice;
        music[a] = mr * keepMusic;
        music[b] = mi * keepMusic;
      }
    }
  }
}

const streams = new Map();

async function separate({ id, left, right }) {
  let s = streams.get(id);
  if (!s) {
    s = { left: new Float32Array(WINDOW), right: new Float32Array(WINDOW), tail: null };
    streams.set(id, s);
  }
  // The first message of a stream brings a whole window of music already played.
  for (const [whole, block] of [[s.left, left], [s.right, right]]) {
    if (block.length === WINDOW) {
      whole.set(block);
      continue;
    }
    whole.copyWithin(0, BLOCK);
    whole.set(block, WINDOW - BLOCK);
  }
  // Fades live between blocks, so the output runs AHEAD + FADE behind the input.
  const from = WINDOW - BLOCK - AHEAD - FADE, count = BLOCK + FADE;
  const voice = await infer(s.left, s.right);
  clean(voice, from, count);
  const parts = [voice, alone, music].flatMap(spec => synthesise(spec, from, count));
  if (s.tail) {
    parts.forEach((p, c) => {
      for (let i = 0; i < FADE; i++) p[i] = s.tail[c][i] + (p[i] - s.tail[c][i]) * (i / FADE);
    });
  }
  s.tail = parts.map(p => p.slice(BLOCK));
  const stems = parts.map(p => p.slice(0, BLOCK));
  return stems;
}

let chain = Promise.resolve();
onmessage = ({ data }) => {
  chain = chain.then(async () => {
    if (data.load) {
      const ms = await load(data.load);
      const fast = ms < (data.limit || TOO_SLOW);
      postMessage(fast ? { ready: Math.round(ms) } : { failed: "slow", ms: Math.round(ms) });
    } else if (data.drop) {
      streams.delete(data.drop);
    } else {
      const stems = await separate(data);
      postMessage({ id: data.id, stems }, stems.map(s => s.buffer));
    }
  }).catch(e => postMessage({ failed: String((e && e.message) || e) }));
};
