/*
 * Offline trainer for PoseTrack's kNN and tiny MLP phase classifiers.
 *
 * Run from the project root:  node tools/train_model.js
 * Or use samples you captured in the app:
 *   node tools/train_model.js --samples posetrack-training-....json
 *   node tools/train_model.js --samples file.json --out-dir models/snapshots/2026-11-25
 *
 * Requires only Node.js. Writes models/knn.json and models/mlp.json by default.
 * Uses the exact same feature code as the browser (../classifiers.js).
 */
"use strict";

const fs = require("fs");
const path = require("path");
const Classifiers = require("../classifiers.js");

const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const MODELS_DIR = path.join(ROOT, "models");
const LABELS_FILE = path.join(__dirname, "starter-labels.json");

const INPUT = Classifiers.FEATURE_COUNT;
const HIDDEN = 16;
const VARIANTS = 14; // original + 13 jittered versions per real sample
const EPOCHS = 1200;
const LEARNING_RATE = 0.012;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--samples") args.samples = argv[++i];
    else if (argv[i] === "--out-dir") args.outDir = argv[++i];
    else if (argv[i] === "--variants") args.variants = Number(argv[++i]);
    else if (argv[i] === "--epochs") args.epochs = Number(argv[++i]);
  }
  return args;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function random() {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(random) {
  const u = Math.max(random(), 1e-9);
  const v = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function readStarterSamples() {
  const labels = JSON.parse(fs.readFileSync(LABELS_FILE, "utf8"));
  const samples = [];

  for (const file of fs.readdirSync(DATA_DIR).filter((name) => /^\d+\.json$/.test(name))) {
    const key = path.basename(file, ".json");
    const label = labels[key];
    if (label !== "up" && label !== "down") continue;

    const payload = JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), "utf8"));
    for (const capture of payload.capturedDots || []) {
      const points = capture.points || [];
      if (points.length >= 33) samples.push({ label, points });
    }
  }

  return samples;
}

function readExportedSamples(file) {
  const payload = JSON.parse(fs.readFileSync(path.resolve(ROOT, file), "utf8"));
  const samples = [];
  for (const sample of payload.trainingSamples || []) {
    const label = sample.label;
    const points = sample.points || [];
    if ((label === "up" || label === "down") && points.length >= 33) {
      samples.push({ label, points });
    }
  }
  return samples;
}

function augment(points, variant, random) {
  if (variant === 0) return points;

  const centerIndex = 11;
  const cx = points[centerIndex].x;
  const cy = points[centerIndex].y;
  const angle = gaussian(random) * 0.055; // ±~6° typical
  const scale = 1 + gaussian(random) * 0.06; // ±~6% typical
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);

  return points.map((point) => {
    const dx = (point.x - cx) * scale;
    const dy = (point.y - cy) * scale;
    return {
      x: cx + dx * cos - dy * sin + gaussian(random) * 0.0035,
      y: cy + dx * sin + dy * cos + gaussian(random) * 0.0035,
      z: point.z || 0,
      visibility: point.visibility == null ? 1 : point.visibility,
    };
  });
}

function buildFeatureSamples(rawSamples, variants, seed) {
  const random = mulberry32(seed);
  const features = [];

  for (const sample of rawSamples) {
    for (let variant = 0; variant < variants; variant += 1) {
      const points = augment(sample.points, variant, random);
      const vector = Classifiers.extractFeatures(points);
      if (!vector) continue;
      features.push({ f: vector.map((value) => Math.round(value * 10000) / 10000), label: sample.label });
    }
  }

  return features;
}

function round(value, digits = 6) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function writeKnn(samples, outFile = path.join(MODELS_DIR, "knn.json")) {
  const scored = samples.map((sample, index) => {
    let nearest = Infinity;
    for (let other = 0; other < samples.length; other += 1) {
      if (other === index) continue;
      nearest = Math.min(nearest, squareDistance(sample.f, samples[other].f));
    }
    return { index, distance: Number.isFinite(nearest) ? nearest : 1 };
  });

  const distances = scored.map((entry) => entry.distance).sort((a, b) => a - b);
  const percentile = distances.length ? distances[Math.floor(distances.length * 0.95)] : 1;
  // Generated variants sit very close together, so use a generous fixed floor.
  // Leave-one-pose-out distances on the starter data reach ~1.6.
  const maxDistance = round(Math.min(2.5, Math.max(1.6, percentile * 4)), 4);

  const model = {
    format: "posetrack-knn",
    version: 1,
    featureCount: INPUT,
    k: Math.min(5, samples.length),
    maxDistance,
    samples: samples.map((sample) => ({ label: sample.label, f: sample.f })),
    trainedAt: new Date().toISOString(),
    sourceSamples: samples.length,
  };

  if (outFile) fs.writeFileSync(outFile, JSON.stringify(model));
  return model;
}

function squareDistance(a, b) {
  let total = 0;
  for (let i = 0; i < INPUT; i += 1) {
    const delta = a[i] - b[i];
    total += delta * delta;
  }
  return Math.sqrt(total);
}

function trainMlp(samples, epochs, seed, outFile = path.join(MODELS_DIR, "mlp.json")) {
  const random = mulberry32(seed + 1);
  const count = samples.length;
  const mean = new Array(INPUT).fill(0);
  const std = new Array(INPUT).fill(0);

  for (const sample of samples) {
    for (let i = 0; i < INPUT; i += 1) mean[i] += sample.f[i];
  }
  for (let i = 0; i < INPUT; i += 1) mean[i] /= count;
  for (const sample of samples) {
    for (let i = 0; i < INPUT; i += 1) {
      const delta = sample.f[i] - mean[i];
      std[i] += delta * delta;
    }
  }
  for (let i = 0; i < INPUT; i += 1) std[i] = Math.max(0.02, Math.sqrt(std[i] / count));

  const xs = samples.map((sample) =>
    sample.f.map((value, i) => (value - mean[i]) / std[i]),
  );
  const targets = samples.map((sample) => (sample.label === "down" ? 1 : 0));

  function initialWeight(inSize, outSize) {
    const limit = Math.sqrt(6 / (inSize + outSize));
    return Array.from({ length: inSize * outSize }, () => (random() * 2 - 1) * limit);
  }

  const w1 = initialWeight(INPUT, HIDDEN);
  const b1 = new Array(HIDDEN).fill(0);
  const w2 = initialWeight(HIDDEN, 2);
  const b2 = [0, 0];

  const mW1 = new Array(w1.length).fill(0);
  const vW1 = new Array(w1.length).fill(0);
  const mB1 = new Array(b1.length).fill(0);
  const vB1 = new Array(b1.length).fill(0);
  const mW2 = new Array(w2.length).fill(0);
  const vW2 = new Array(w2.length).fill(0);
  const mB2 = new Array(b2.length).fill(0);
  const vB2 = new Array(b2.length).fill(0);

  const beta1 = 0.9;
  const beta2 = 0.999;
  const eps = 1e-8;

  function adamStep(param, grad, m, v, step) {
    for (let i = 0; i < param.length; i += 1) {
      m[i] = beta1 * m[i] + (1 - beta1) * grad[i];
      v[i] = beta2 * v[i] + (1 - beta2) * grad[i] * grad[i];
      const mHat = m[i] / (1 - beta1 ** step);
      const vHat = v[i] / (1 - beta2 ** step);
      param[i] -= LEARNING_RATE * (mHat / (Math.sqrt(vHat) + eps));
    }
  }

  let accuracy = 0;
  for (let epoch = 1; epoch <= epochs; epoch += 1) {
    const gW1 = new Array(w1.length).fill(0);
    const gB1 = new Array(b1.length).fill(0);
    const gW2 = new Array(w2.length).fill(0);
    const gB2 = [0, 0];
    let correct = 0;

    for (let n = 0; n < count; n += 1) {
      const x = xs[n];
      const h = new Array(HIDDEN);
      for (let j = 0; j < HIDDEN; j += 1) {
        let sum = b1[j];
        const offset = j * INPUT;
        for (let i = 0; i < INPUT; i += 1) sum += x[i] * w1[offset + i];
        h[j] = sum > 0 ? sum : 0;
      }

      let up = b2[0];
      let down = b2[1];
      for (let j = 0; j < HIDDEN; j += 1) {
        up += h[j] * w2[j];
        down += h[j] * w2[HIDDEN + j];
      }
      const peak = Math.max(up, down);
      const expUp = Math.exp(up - peak);
      const expDown = Math.exp(down - peak);
      const pDown = expDown / (expUp + expDown);
      if ((pDown >= 0.5 ? 1 : 0) === targets[n]) correct += 1;

      const dDown = (pDown - targets[n]) / count;
      const dUp = -dDown;
      gB2[0] += dUp;
      gB2[1] += dDown;
      for (let j = 0; j < HIDDEN; j += 1) {
        gW2[j] += dUp * h[j];
        gW2[HIDDEN + j] += dDown * h[j];

        if (h[j] > 0) {
          const dh = dUp * w2[j] + dDown * w2[HIDDEN + j];
          gB1[j] += dh;
          const offset = j * INPUT;
          for (let i = 0; i < INPUT; i += 1) gW1[offset + i] += dh * x[i];
        }
      }
    }

    adamStep(w1, gW1, mW1, vW1, epoch);
    adamStep(b1, gB1, mB1, vB1, epoch);
    adamStep(w2, gW2, mW2, vW2, epoch);
    adamStep(b2, gB2, mB2, vB2, epoch);
    accuracy = correct / count;
  }

  const model = {
    format: "posetrack-mlp",
    version: 1,
    featureCount: INPUT,
    hidden: HIDDEN,
    mean: mean.map((value) => round(value)),
    std: std.map((value) => round(value)),
    w1: w1.map((value) => round(value)),
    b1: b1.map((value) => round(value)),
    w2: w2.map((value) => round(value)),
    b2: b2.map((value) => round(value)),
    samples: count,
    epochs,
    trainedAt: new Date().toISOString(),
  };

  if (outFile) fs.writeFileSync(outFile, JSON.stringify(model));
  return { accuracy, model };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const variants = Number.isFinite(args.variants) && args.variants > 0 ? args.variants : VARIANTS;
  const epochs = Number.isFinite(args.epochs) && args.epochs > 0 ? args.epochs : EPOCHS;

  const rawSamples = args.samples ? readExportedSamples(args.samples) : readStarterSamples();
  if (!rawSamples.length) {
    throw new Error("No labeled samples found. Capture samples in the app or check tools/starter-labels.json.");
  }

  const samples = buildFeatureSamples(rawSamples, variants, 20261125);
  if (!samples.length) throw new Error("Feature extraction failed for every sample.");

  const downCount = samples.filter((sample) => sample.label === "down").length;
  const upCount = samples.length - downCount;
  if (!downCount || !upCount) throw new Error("Training needs both UP and DOWN samples.");

  const outDir = args.outDir ? path.resolve(ROOT, args.outDir) : MODELS_DIR;
  const knnFile = path.join(outDir, "knn.json");
  const mlpFile = path.join(outDir, "mlp.json");
  fs.mkdirSync(outDir, { recursive: true });
  const knn = writeKnn(samples, knnFile);
  const mlp = trainMlp(samples, epochs, 20261125, mlpFile);

  console.log(`Samples: ${rawSamples.length} real → ${samples.length} feature vectors (up ${upCount}, down ${downCount})`);
  console.log(`kNN: k=${knn.k}, maxDistance=${knn.maxDistance}`);
  console.log(`MLP: ${INPUT}→${HIDDEN}→2, training accuracy=${(mlp.accuracy * 100).toFixed(1)}%`);
  console.log(`Wrote ${knnFile} and ${mlpFile}`);
}

module.exports = {
  readStarterSamples,
  readExportedSamples,
  buildFeatureSamples,
  trainMlp,
  writeKnn,
  squareDistance,
};

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`Training failed: ${error.message || error}`);
    process.exitCode = 1;
  }
}
