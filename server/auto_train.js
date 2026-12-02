/*
 * Server-side auto training for PoseTrack.
 *
 * Turns collected dot events into labeled samples, retrains both classifiers with
 * the same trainer used offline, saves a dated snapshot and publishes the new
 * models to the site's models folder. Requires only Node.js.
 */
"use strict";

const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const { spawn } = require("node:child_process");
const Trainer = require("../tools/train_model.js");

const ROOT = path.resolve(__dirname, "..");
const TRAINER_FILE = path.join(ROOT, "tools", "train_model.js");
const DAY_DIR_PATTERN = /^dots-(\d{4}-\d{2}-\d{2}|unknown)$/;
const LEGACY_FILE_PATTERN = /^dots-\d{4}-\d{2}-\d{2}\.json$/;
const SESSION_FILE_PATTERN = /^[A-Za-z0-9_-]{1,128}\.json$/;
const MODEL_FILES = ["knn.json", "mlp.json"];

/** Which collected events carry a usable UP/DOWN label. */
function labelFromEvent(event) {
  if (!event) return null;
  if (event.label === "up" || event.label === "down") return event.label;
  if (event.event === "push_down") return "down";
  if (event.event === "push_up") return "up";
  return null;
}

function pointsFromDots(dots) {
  if (!Array.isArray(dots) || dots.length < 33) return null;

  const points = dots.slice(0, 33).map((dot) => ({
    x: Number(dot && dot.x),
    y: Number(dot && dot.y),
    z: Number(dot && dot.z) || 0,
    visibility: dot && dot.visibility == null ? 1 : Number(dot.visibility),
  }));

  return points.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y))
    ? points
    : null;
}

function sampleKey(label, points) {
  const coords = points.map((point) => `${Math.round(point.x * 1000)},${Math.round(point.y * 1000)}`);
  return `${label}|${coords.join(";")}`;
}

async function eventFiles(dataDir) {
  const files = [];
  let entries;
  try {
    entries = await fsp.readdir(dataDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return files;
    throw error;
  }

  for (const entry of entries) {
    if (entry.isFile() && LEGACY_FILE_PATTERN.test(entry.name)) {
      files.push(path.join(dataDir, entry.name));
      continue;
    }
    if (!entry.isDirectory() || !DAY_DIR_PATTERN.test(entry.name)) continue;

    const dayDir = path.join(dataDir, entry.name);
    const sessionEntries = await fsp.readdir(dayDir, { withFileTypes: true });
    for (const session of sessionEntries) {
      if (session.isFile() && SESSION_FILE_PATTERN.test(session.name)) {
        files.push(path.join(dayDir, session.name));
      }
    }
  }

  return files;
}

function addToGroup(groups, sessionId, sample) {
  const key = String(sessionId || "unknown");
  if (!groups.has(key)) groups.set(key, { up: [], down: [] });
  groups.get(key)[sample.label].push(sample);
}

/**
 * Read labeled samples from every collected session, deduplicate and balance
 * them across sessions and phases. Starter poses are mixed in as one extra
 * "session" so a small early dataset still has both classes.
 */
async function collectLabeledSamples(dataDir, { maxSamples = 400, includeStarter = true } = {}) {
  const groups = new Map();
  const seen = new Set();
  let eventsScanned = 0;

  if (includeStarter) {
    try {
      for (const sample of Trainer.readStarterSamples()) {
        const key = sampleKey(sample.label, sample.points);
        if (seen.has(key)) continue;
        seen.add(key);
        addToGroup(groups, "starter", sample);
      }
    } catch (error) {
      console.warn(`Auto-train: could not read starter poses: ${error.message}`);
    }
  }

  for (const file of await eventFiles(dataDir)) {
    let payload;
    try {
      payload = JSON.parse(await fsp.readFile(file, "utf8"));
    } catch (error) {
      console.warn(`Auto-train: could not read ${file}: ${error.message}`);
      continue;
    }
    if (!Array.isArray(payload)) continue;

    for (const event of payload) {
      eventsScanned += 1;
      const label = labelFromEvent(event);
      if (!label) continue;

      const points = pointsFromDots(event.dots || event.points);
      if (!points) continue;

      const key = sampleKey(label, points);
      if (seen.has(key)) continue;
      seen.add(key);

      addToGroup(groups, event.sessionId, {
        label,
        points,
        capturedAt: event.sentAt || event.receivedAt || null,
      });
    }
  }

  const samples = [];
  const phases = ["up", "down"];
  let progress = true;
  while (samples.length < maxSamples && progress) {
    progress = false;
    for (const group of groups.values()) {
      for (const phase of phases) {
        const sample = group[phase].shift();
        if (!sample) continue;
        samples.push(sample);
        progress = true;
        if (samples.length >= maxSamples) break;
      }
      if (samples.length >= maxSamples) break;
    }
  }

  const counts = {
    up: samples.filter((sample) => sample.label === "up").length,
    down: samples.filter((sample) => sample.label === "down").length,
  };

  return {
    samples,
    counts,
    sessions: groups.size,
    eventsScanned,
  };
}

function snapshotStamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

function runTrainer(samplesFile, snapshotDir, { variants, epochs, timeoutMs = 600000 }) {
  return new Promise((resolve, reject) => {
    const args = [
      TRAINER_FILE,
      "--samples",
      samplesFile,
      "--out-dir",
      snapshotDir,
      "--variants",
      String(variants),
      "--epochs",
      String(epochs),
    ];
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new Error(`Trainer timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`Trainer exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
    });
  });
}

async function publishSnapshot(snapshotDir, modelsDir, meta) {
  await fsp.mkdir(modelsDir, { recursive: true });

  for (const name of MODEL_FILES) {
    const source = path.join(snapshotDir, name);
    const destination = path.join(modelsDir, name);
    const temp = `${destination}.${process.pid}.${Date.now()}.tmp`;
    await fsp.copyFile(source, temp);
    await fsp.rename(temp, destination);
  }

  const status = {
    ok: true,
    ...meta,
    publishedAt: new Date().toISOString(),
    activeFiles: MODEL_FILES.map((name) => path.join(modelsDir, name)),
  };
  await fsp.writeFile(
    path.join(modelsDir, "training-status.json"),
    `${JSON.stringify(status, null, 2)}\n`,
    "utf8",
  );
  return status;
}

/** Full cycle: collect → train into a dated snapshot → publish to models/. */
async function runAutoTrain({
  dataDir,
  modelsDir,
  minPerLabel = 20,
  maxSamples = 400,
  variants = 6,
  epochs = 500,
  includeStarter = true,
}) {
  const collected = await collectLabeledSamples(dataDir, { maxSamples, includeStarter });
  if (collected.counts.up < minPerLabel || collected.counts.down < minPerLabel) {
    return {
      ok: false,
      reason: `need ${minPerLabel} UP and ${minPerLabel} DOWN samples (have ${collected.counts.up} UP, ${collected.counts.down} DOWN)`,
      counts: collected.counts,
      sessions: collected.sessions,
    };
  }

  const stamp = snapshotStamp();
  const snapshotDir = path.join(modelsDir, "snapshots", stamp);
  await fsp.mkdir(snapshotDir, { recursive: true });

  const samplesFile = path.join(dataDir, "auto-train-samples.json");
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.writeFile(
    samplesFile,
    `${JSON.stringify({ format: "posetrack-training-samples", trainingSamples: collected.samples }, null, 2)}\n`,
    "utf8",
  );

  const log = await runTrainer(samplesFile, snapshotDir, { variants, epochs });
  const status = await publishSnapshot(snapshotDir, modelsDir, {
    snapshot: stamp,
    snapshotDir,
    sourceSamples: collected.samples.length,
    counts: collected.counts,
    sessions: collected.sessions,
    eventsScanned: collected.eventsScanned,
    variants,
    epochs,
    log: log.trim(),
  });

  return { ok: true, ...status };
}

async function readStatus(modelsDir) {
  try {
    const text = await fsp.readFile(path.join(modelsDir, "training-status.json"), "utf8");
    return JSON.parse(text);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

module.exports = {
  labelFromEvent,
  pointsFromDots,
  collectLabeledSamples,
  snapshotStamp,
  runAutoTrain,
  readStatus,
};
