/*
 * PoseTrack pose-phase classifiers.
 *
 * Shared by the browser (window.PoseClassifiers) and tools/train_model.js
 * (module.exports) so live features and training features are identical.
 * No dependencies, no build step.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PoseClassifiers = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const FEATURE_COUNT = 23; // 21 pairwise distances + 2 elbow angles
  const MIN_VISIBILITY = 0.15;
  const MAX_FEATURE_VALUE = 8;

  // Rotation-invariant pairwise distances (in torso/arm-normalized image space)
  // plus the two elbow angles. Nothing here depends on camera zoom or tilt.
  const PAIRS = [
    [11, 13], // left shoulder → elbow
    [13, 15], // left elbow → wrist
    [11, 15], // left shoulder → wrist
    [12, 14], // right shoulder → elbow
    [14, 16], // right elbow → wrist
    [12, 16], // right shoulder → wrist
    [0, 11], // nose → left shoulder
    [0, 12], // nose → right shoulder
    [0, 13], // nose → left elbow
    [0, 14], // nose → right elbow
    [0, 15], // nose → left wrist
    [0, 16], // nose → right wrist
    [11, 12], // shoulder width
    [13, 14], // elbow width
    [15, 16], // wrist width
    [11, 16], // cross: left shoulder → right wrist
    [12, 15], // cross: right shoulder → left wrist
    [11, 14], // cross: left shoulder → right elbow
    [12, 13], // cross: right shoulder → left elbow
    [13, 16], // cross: left elbow → right wrist
    [14, 15], // cross: right elbow → left wrist
  ];

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function isValid(point) {
    return Boolean(
      point &&
        Number.isFinite(point.x) &&
        Number.isFinite(point.y) &&
        (point.visibility == null || point.visibility >= MIN_VISIBILITY),
    );
  }

  function dist(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function angleAt(start, joint, end) {
    const a = Math.atan2(start.y - joint.y, start.x - joint.x);
    const b = Math.atan2(end.y - joint.y, end.x - joint.x);
    let difference = Math.abs(a - b) * (180 / Math.PI);
    if (difference > 180) difference = 360 - difference;
    return difference / 180;
  }

  function computeScale(points, leftOk, rightOk) {
    let scale = 0;

    if (isValid(points[11]) && isValid(points[12])) {
      scale = Math.max(scale, dist(points[11], points[12]));
    }
    if (leftOk) {
      scale = Math.max(scale, (dist(points[11], points[13]) + dist(points[13], points[15])) * 0.72);
    }
    if (rightOk) {
      scale = Math.max(scale, (dist(points[12], points[14]) + dist(points[14], points[16])) * 0.72);
    }
    if (isValid(points[23]) && isValid(points[24])) {
      const shoulder =
        isValid(points[11]) && isValid(points[12])
          ? { x: (points[11].x + points[12].x) / 2, y: (points[11].y + points[12].y) / 2 }
          : isValid(points[11])
            ? points[11]
            : points[12];
      const hip = { x: (points[23].x + points[24].x) / 2, y: (points[23].y + points[24].y) / 2 };
      scale = Math.max(scale, dist(shoulder, hip));
    }

    return scale;
  }

  /**
   * Convert 33 MediaPipe landmarks into a fixed-length feature vector.
   * Returns null when the pose is too incomplete to classify safely.
   */
  function extractFeatures(landmarks) {
    if (!Array.isArray(landmarks) || landmarks.length < 33) return null;
    if (!isValid(landmarks[0]) || !isValid(landmarks[11]) || !isValid(landmarks[12])) return null;

    const leftOk = isValid(landmarks[13]) && isValid(landmarks[15]);
    const rightOk = isValid(landmarks[14]) && isValid(landmarks[16]);
    if (!leftOk && !rightOk) return null;

    const scale = computeScale(landmarks, leftOk, rightOk);
    if (!Number.isFinite(scale) || scale <= 1e-6) return null;

    const features = new Array(FEATURE_COUNT);
    for (let i = 0; i < PAIRS.length; i += 1) {
      const [a, b] = PAIRS[i];
      const value = isValid(landmarks[a]) && isValid(landmarks[b]) ? dist(landmarks[a], landmarks[b]) : 0;
      features[i] = clamp(value / scale, 0, MAX_FEATURE_VALUE);
    }
    features[FEATURE_COUNT - 2] = leftOk
      ? angleAt(landmarks[11], landmarks[13], landmarks[15])
      : 0;
    features[FEATURE_COUNT - 1] = rightOk
      ? angleAt(landmarks[12], landmarks[14], landmarks[16])
      : 0;

    if (features.some((value) => !Number.isFinite(value))) return null;
    return features;
  }

  function labelIsDown(label) {
    return label === "down" || label === 1 || label === "1";
  }

  function squaredDistance(a, b) {
    let total = 0;
    for (let i = 0; i < FEATURE_COUNT; i += 1) {
      const delta = a[i] - b[i];
      total += delta * delta;
    }
    return total;
  }

  /** k-nearest-neighbors classifier over labeled feature vectors. */
  function createKnn(model) {
    if (!model || model.format !== "posetrack-knn" || !Array.isArray(model.samples) || !model.samples.length) {
      throw new Error("Not a PoseTrack kNN model.");
    }

    const samples = model.samples
      .filter((sample) => sample && Array.isArray(sample.f) && sample.f.length === FEATURE_COUNT)
      .map((sample) => ({ f: sample.f, down: labelIsDown(sample.label) }));
    if (!samples.length) throw new Error("kNN model has no usable samples.");

    const k = clamp(Math.round(model.k) || 5, 1, samples.length);
    const maxDistance = Number.isFinite(model.maxDistance) && model.maxDistance > 0 ? model.maxDistance : Infinity;

    return {
      k,
      sampleCount: samples.length,
      predict(features) {
        if (!features || features.length !== FEATURE_COUNT) {
          return { pDown: 0.5, valid: false, distance: Infinity };
        }

        const scored = samples.map((sample) => ({
          distance: squaredDistance(features, sample.f),
          down: sample.down,
        }));
        scored.sort((a, b) => a.distance - b.distance);

        let downWeight = 0;
        let upWeight = 0;
        for (let i = 0; i < k; i += 1) {
          const weight = 1 / (Math.sqrt(scored[i].distance) + 0.05);
          if (scored[i].down) downWeight += weight;
          else upWeight += weight;
        }

        const total = downWeight + upWeight;
        const distance = Math.sqrt(scored[0].distance);
        return {
          pDown: total > 0 ? downWeight / total : 0.5,
          valid: distance <= maxDistance,
          distance,
        };
      },
    };
  }

  /** Tiny 23→16→2 MLP with ReLU + softmax, evaluated in plain JS. */
  function createMlp(model) {
    if (
      !model ||
      model.format !== "posetrack-mlp" ||
      !Array.isArray(model.w1) ||
      !Array.isArray(model.b1) ||
      !Array.isArray(model.w2) ||
      !Array.isArray(model.b2)
    ) {
      throw new Error("Not a PoseTrack MLP model.");
    }

    const input = model.featureCount || FEATURE_COUNT;
    const hidden = model.hidden || 16;
    if (input !== FEATURE_COUNT) throw new Error("MLP feature count does not match this app.");
    if (model.w1.length !== input * hidden || model.b1.length !== hidden) {
      throw new Error("MLP layer 1 has an invalid shape.");
    }
    if (model.w2.length !== hidden * 2 || model.b2.length !== 2) {
      throw new Error("MLP layer 2 has an invalid shape.");
    }

    const mean = Array.isArray(model.mean) && model.mean.length === input ? model.mean : new Array(input).fill(0);
    const std = Array.isArray(model.std) && model.std.length === input ? model.std : new Array(input).fill(1);

    return {
      hidden,
      sampleCount: model.samples || 0,
      predict(features) {
        if (!features || features.length !== input) return { pDown: 0.5, valid: false };

        const x = new Array(input);
        for (let i = 0; i < input; i += 1) {
          const divisor = std[i] > 1e-6 ? std[i] : 1;
          x[i] = (features[i] - mean[i]) / divisor;
        }

        const h = new Array(hidden);
        for (let j = 0; j < hidden; j += 1) {
          let sum = model.b1[j];
          const offset = j * input;
          for (let i = 0; i < input; i += 1) sum += x[i] * model.w1[offset + i];
          h[j] = sum > 0 ? sum : 0;
        }

        let up = model.b2[0];
        let down = model.b2[1];
        for (let j = 0; j < hidden; j += 1) {
          up += h[j] * model.w2[j];
          down += h[j] * model.w2[hidden + j];
        }

        const peak = Math.max(up, down);
        const expUp = Math.exp(up - peak);
        const expDown = Math.exp(down - peak);
        return { pDown: expDown / (expUp + expDown), valid: true };
      },
    };
  }

  return {
    FEATURE_COUNT,
    PAIRS: PAIRS.slice(),
    extractFeatures,
    createKnn,
    createMlp,
  };
});
