// Splits music into voice and everything else with a neural network on the graphics card.
// Protocol: {load} -> {ready|failed}; {id, left, right} -> {id, stems: [vL, vR, rL, rR]}; {drop: id}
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
  const voice = synthesise(await infer(s.left, s.right), from, count);
  const stems = [0, 1, 2, 3].map(() => new Float32Array(BLOCK));
  for (let c = 0; c < 2; c++) {
    const whole = c ? s.right : s.left, v = voice[c];
    for (let i = 0; i < BLOCK; i++) {
      if (i < FADE) {
        const w = i / FADE;
        v[i] = v[i] * w + (s.tail ? s.tail[c][i] : v[i]) * (1 - w);
      }
      stems[c][i] = v[i];
      stems[2 + c][i] = whole[from + i] - v[i];
    }
  }
  s.tail = voice.map(v => v.slice(BLOCK));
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
