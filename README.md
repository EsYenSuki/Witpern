# PoseTrack

A static, client-side automatic push-up counter.

## Run it

Camera access requires `https` or `localhost`. From this folder:

```bash
git clone https://github.com/EsYenSuki/Witpern.git Witpern
cd Witpern
python3 serve.py
```

Then open <http://localhost:8000> and allow camera access.

`serve.py` is a small wrapper around Python's static server. It always sends
`styles.css` as `text/css` (some systems misreport the type, which makes
browsers drop the stylesheet) and disables caching so edits show up on reload.
Plain `python3 -m http.server 8000` also works from this folder; if the page
looks unstyled or stale, do a hard refresh (Ctrl+Shift+R).

The camera starts automatically when the page opens. Camera controls are available under the video:

- **Open camera / Camera open** — starts or shows the camera state.
- **Close camera** — stops the camera track and resets the counter.
- **Front / Back** — switches camera direction and restarts the camera if it is open.

A **Down probability** bar under the video fills as your average elbow angle moves from the UP threshold toward the DOWN threshold (0% at ≥152°, 100% at ≤125°). It is smoothed frame to frame and resets when tracking is lost or the camera closes.

## Raw dots, export and import

In the push-up counter card:

- **Capture dots** saves a snapshot of the current 33 raw landmark positions (`x`, `y`, `z`, `visibility`). Up to 20 snapshots are kept.
- Saved snapshots appear in a list with checkboxes. Use **Select all / Select none** and **Download selected** to download only the captures you choose.
- **Download contents** selects other data groups the exported JSON file contains:
  - All data
  - Calibration (fixed threshold values)
  - Reps
  - Latest dots
  - Captured dots
  - Recent dot frames
- **Export** downloads the selected JSON file.
- **Import** loads a previous PoseTrack JSON file. Imported dots and snapshots are restored for further export; the rep count is restored if present.

## Sending dots to your server (ngrok)

The counter can post dot data to your own server while you exercise:

1. In `server/`, run `node server.js`. No npm install needed.
2. In another terminal, run `ngrok http 8787` (or your configured `PORT`). Cloudflare Tunnel works too — see `server/README.md`.
3. On the page, paste the ngrok URL with `/collect` appended, e.g.
   `https://your-name.ngrok-free.app/collect`, into **Send dots to server → Server URL**.
4. Tick **Enabled** (or press **Test send** to check it). The URL is saved in browser storage.

Dot data is sent as JSON events, each carrying all 33 dot positions, the elapsed rep count, the
active detection `mode`, and current metrics and threshold values:

- `push_down` / `push_up` with `value: 1` — the two existing per-rep events (`source: "phase"`).
- `dots` with `source: "frame"` — every stored dot frame (every 3rd camera frame, roughly 10/s).
- `dots` with `source: "capture"` — each **Capture dots** press, with `captureId`.
- `dots` with `source: "training"` — each manual **Capture UP / Capture DOWN** press, with `label`
  and `captureId`.
- `dots` with `source: "training"` and `auto: true` — each **Auto-label from heuristic** sample, with
  its `label`. These are sent so the collector can retrain from every visitor's labeled frames.
- `perf` with `source: "model"` — model timing, sent once every 10 kNN/MLP inferences. It contains
  the dot frame, `pDown`, model size and a `perf` object with feature-extraction time,
  prediction time, total inference time, max inference time, average interval between inferences,
  and an estimated CPU share.

Events are sent in FIFO order through a queue (up to 200) so rep events keep their order. If a send
fails, events stay queued and can be retried with **Retry queued**. Frame events can add meaningful
traffic (~10 events/s), so use a stable connection and watch the counter card's send status.

The `perf` numbers are measured with `performance.now()`. Heuristic mode has no model inference, so
it sends no `perf` events. Browsers do not expose true process CPU usage, so `cpuEstimatePct` is the
average inference time divided by the average time between inferences
(`inferenceMs / frameIntervalMs × 100`, capped at 100). It is a share-of-frame estimate, not an OS
CPU percentage. `hardwareConcurrency` is included for context.

The collector stores events as JSON arrays in `server/data/dots-YYYY-MM-DD/<sessionId>.json`, with
the newest event in `server/data/latest.json`. `POST /collect` needs no login; viewing the data pages
requires the username/password from `server/.env` (see `.env.example`). See `server/README.md` for
details.

## Automatic server training

When the collector receives enough labeled events, it retrains both models automatically and
replaces the files the website serves. No manual step is needed after setup:

1. Visitors send labeled `dots` events (manual captures, auto-labels) and `push_down` / `push_up`
   rep events to `POST /collect`.
2. The collector deduplicates them, balances UP/DOWN across sessions, mixes in the starter poses,
   then runs `tools/train_model.js` in a child process.
3. Each successful run is saved as a dated snapshot in `models/snapshots/<timestamp>/` (`knn.json`
   and `mlp.json`), then atomically copied over `models/knn.json` and `models/mlp.json`.
4. `models/training-status.json` records the snapshot, counts and log. `GET /model/status` exposes
   it, and `GET /model/{knn,mlp}.json` serves the active models with CORS.

By default training starts after 40 new labeled events, at most every 5 minutes. Tune with
`AUTO_TRAIN_MIN_SAMPLES`, `AUTO_TRAIN_MAX_SAMPLES`, `AUTO_TRAIN_MIN_INTERVAL_MS`,
`AUTO_TRAIN_DEBOUNCE_MS`, `AUTO_TRAIN_VARIANTS`, `AUTO_TRAIN_EPOCHS` in `server/.env`, or set
`AUTO_TRAIN=0` to disable it. `MODELS_DIR` points at the website's `models/` folder (defaults to
the project's `models/`).

Pages load `models/*.json` with `cache: "no-store"`, so a refresh after publication picks up the
new weights. Users who imported their own model keep it until they click **Use bundled models**.
Auto-labels inherit the heuristic's blind spots, so keep manual captures in the mix and validate
new snapshots with `node tools/validate_model.js`.

## How it works

No calibration is needed. The counter uses fixed thresholds derived from sample pose data. Angles and proximity are smoothed frame to frame before these checks run:

1. The page opens the camera automatically.
2. Counting is enabled when the head, shoulders, elbows and wrists are visible, and the body is in a push-up stance: head level with shoulders, not standing upright, and hands near or below hip level. The hip may be briefly occluded at the bottom of a rep.
3. **Elbow angle** (shoulder–elbow–wrist) is the primary signal, averaged across both visible arms. The DOWN and UP tests are mutually exclusive:
   - **DOWN** — average angle ≤ 125°, or ≤ 118° on its own (unambiguous bend from a side/angled view)
   - **UP** — average angle ≥ 152°
   - The 125–152° band is a deadband, except for the unambiguous-bend and proximity cases below.
4. **Wrist-to-ear proximity** (distance from each wrist to the ear midpoint, divided by a stable body scale) confirms the angle:
   - **DOWN** — proximity ≤ 1.05 with angle ≤ 125°, or proximity ≤ 0.92 with angle ≤ 145° (tucked-elbow front push-up)
   - **UP** — proximity ≥ 1.15 with angle ≥ 152°, or proximity ≥ 1.0 with angle ≥ 162°
5. **Mirror check** — when both arms are visible, their elbow angles must differ by no more than 70°.
6. **Hands-below-hips** — the average wrist position must sit no more than 0.18 body-scale units above the hips. A torso-vertical ratio below 0.90 blocks standing poses from counting.
7. A rep is armed by holding the **DOWN** pose for 80 ms, then counted after returning to and holding the **UP** pose for 80 ms. A 250 ms minimum gap between reps prevents double counts.
8. An 850 ms time-based **grace period** preserves the current rep state through brief tracking dropouts; hips can stay occluded for up to 2500 ms while a rep is armed.

The overlay shows:
- arm bones drawn shoulder→elbow→wrist, colored by angle zone (green = down, cyan = up, amber = between)
- a large filled arc at each elbow spanning the measured shoulder–elbow–wrist angle, with a larger degree label beside it; both glow when the angle passes a DOWN or UP threshold
- dashed line from ear midpoint to each wrist, colored by proximity zone
- proximity value and mirror check status near the ear

## Detection modes

The **Tracking → Detection mode** selector switches only the UP/DOWN decision. The rep state machine
(80 ms holds, arming at the bottom, counting at the top, 250 ms gap, grace periods) is shared by all
three modes, so switching mid-set keeps your count and clears only the armed/timer state.

- **Heuristic** (default) — the fixed elbow-angle, proximity, mirror and hands-below-hips rules
  described below. No model files needed.
- **kNN** — a distance-weighted vote over labeled pose feature vectors. Pure JS, k=5, no dependency.
- **Tiny MLP** — a `23 → 16 → 2` neural net with ReLU + softmax, also evaluated in plain JS.

Both learned modes use the same 23 rotation- and scale-invariant features (pairwise joint distances
plus elbow angles), require a valid push-up pose from the existing tracker, and fall back to the
heuristic if the model is missing or the features are unreliable. The DOWN probability bar shows the
classifier probability in learned modes. The starter models work out of the box but are trained on
only 14 recorded poses, so capture your own samples for best results.

## Training your own models

In the push-up counter card:

- **Capture DOWN / Capture UP** save labeled landmark snapshots (up to 600) while you hold each pose.
- **Auto-label from heuristic** records a sample every 150 ms whenever Heuristic mode is confident,
  and sends it to the collector as a labeled training event when sending is enabled.
- **Download: Training samples** exports them in the PoseTrack JSON format.
- **Load model** loads a `posetrack-knn` or `posetrack-mlp` JSON file and remembers it in browser storage.
  **Use bundled models** clears stored models and restores the shipped ones.

To train from an export (Node.js only, no npm install):

```bash
node tools/train_model.js --samples posetrack-training-....json
node tools/validate_model.js
```

Without `--samples`, the trainer uses the 14 labeled snapshots in `data/` and the mapping in
`tools/starter-labels.json`. It writes `models/knn.json` and `models/mlp.json`. The browser and the
trainer share `classifiers.js`, so features always match. `tools/validate_model.js` reports
leave-one-pose-out accuracy for both models.

Server events include `mode` and `classifier: { source, pDown, valid }` in addition to the existing
fields. The trainer also accepts `--out-dir <folder>` so a run can write to a dated snapshot folder
instead of overwriting the active models.

## Notes

- No build step and no package install. The page itself needs no backend; the optional collector
  server can auto-train models.
- Plain HTML, CSS, JavaScript, and CDN-loaded MediaPipe Pose.
- Video frames are processed in the browser and are not uploaded.
- Phones default to the back camera; the full pose model is used on all devices.
- An internet connection is needed to load the MediaPipe model files the first time.
- The learned classifiers are pure JS (~35 KB kNN, ~4 KB MLP) and add no download beyond the tiny
  model JSON files, which matters on mobile. MediaPipe Pose itself remains the main cost.
