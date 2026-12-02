# PoseTrack dot collector

Tiny Node.js server (no npm install) that receives push-up dot events, writes them to JSON files and
can automatically retrain the kNN/MLP models from the labeled events it receives.

## Run

```bash
cd server
node server.js
```

It listens on port `8787` by default. Settings come from `server/.env` (already created); shell
environment variables override the file. Copy `.env.example` if you need to recreate it. `.env`
is gitignored.

## Login for data pages

`POST /collect` is deliberately open so the browser can send dots without credentials. Viewing the
data requires HTTP Basic auth:

- Pages: `/`, `/data`, `/data/dots-YYYY-MM-DD/<sessionId>.json`
- Username / password: `COLLECT_USER` / `COLLECT_PASS` in `server/.env`
- Open the URL in a browser and enter the credentials in the browser prompt.

`/health` stays open for tunnel checks. If either credential is missing from `.env`, auth is
disabled and a warning is printed at startup.

Start ngrok in another terminal:

```bash
ngrok http 8787
```

Copy the `https://...ngrok-free.app` URL, append `/collect`, and paste the full URL into
**Send dots to server → Server URL** on the PoseTrack page. Tick **Enabled**.
Use **Test send** to confirm the event appears in the server log.

The ngrok URL changes when ngrok restarts, so update the page URL if that happens. It is saved in
your browser's local storage, so you only need to enter it again when it changes.

## Cloudflare Tunnel instead of ngrok

No server change is needed. Install `cloudflared` first:
<https://developers.cloudflare.com/tunnel/downloads/>.

### Quick test (no Cloudflare account or domain)

```bash
cloudflared tunnel --url http://localhost:8787
```

Copy the printed `https://something.trycloudflare.com` URL, append `/collect`, and paste it into
the page. This URL changes every time you restart `cloudflared`, so it behaves like a free ngrok
URL. Quick Tunnels are intended for testing only. The current URL is also stored as
`CLOUDFLARE_URL` in `.env`; the server prints the full POST URL at startup and shows it on its
index page. Update that value when the tunnel URL changes.

### Stable URL with your own domain

Requires a domain added to Cloudflare. One-time setup:

```bash
cloudflared tunnel login
cloudflared tunnel create posetrack-dots
cloudflared tunnel route dns posetrack-dots dots.example.com
```

Create `~/.cloudflared/config.yml` (replace the tunnel ID and credentials path with the values
printed by `cloudflared tunnel create`):

```yaml
tunnel: YOUR_TUNNEL_ID
credentials-file: /home/YOUR_USER/.cloudflared/YOUR_TUNNEL_ID.json
ingress:
  - hostname: dots.example.com
    service: http://localhost:8787
  - service: http_status:404
```

Then start it, with the collector already running:

```bash
cloudflared tunnel run posetrack-dots
```

Use `https://dots.example.com/collect` on the PoseTrack page. The hostname stays the same after
restarts. Check `cloudflared tunnel info posetrack-dots` if it does not connect.

Do not enable Cloudflare Access email OTP on this hostname: that flow needs an interactive browser
login, while the page posts in the background with `fetch`.

## Endpoints

| Request | What it does |
| --- | --- |
| `POST /collect` | Saves one JSON event |
| `GET /` | Simple file listing page |
| `GET /data` | Lists JSON files and event counts, including sessions |
| `GET /data/dots-YYYY-MM-DD/<sessionId>.json` | Returns one session's events for a day |
| `GET /data/dots-YYYY-MM-DD.json` | Returns the older all-sessions file for a day, if present |
| `GET /health` | Health check |
| `GET /model/status` | Latest auto-training snapshot and pending labeled-event count |
| `GET /model/knn.json`, `GET /model/mlp.json` | Active model files, with CORS for cross-origin pages |
| `POST /model/train` | Trigger a training run now (needs the data-page login if enabled) |

## What gets saved

Each POST is appended to `server/data/dots-YYYY-MM-DD/<sessionId>.json` as an array of events, so
each browser session has its own file per day. Events without a usable `sessionId` go to
`unknown.json`. The newest event across all sessions is also written to
`server/data/latest.json`. These files are gitignored.

Older `server/data/dots-YYYY-MM-DD.json` files are left in place and are still listed and served;
new events are no longer added to them.

The page sends two events per push-up (`push_down` / `push_up`, `value: 1`) plus a `dots` event for
every stored dot frame (about 10/s), every **Capture dots** press (`source: "capture"`) and every
manual **Capture UP / DOWN** press (`source: "training"`, with `label`), and each
**Auto-label from heuristic** sample (`source: "training"`, `label`, `auto: true`). All events carry
the 33 MediaPipe dot positions plus calibration values and count state. They also include `source`
and `mode` (`heuristic`, `knn` or `mlp`) and `classifier: { source, pDown, valid }`, so you can tell
which detector and which collection path produced each event. Older events without these fields
still load normally.

The page also sends one `perf` event every 10 kNN/MLP inferences (`source: "model"`). It carries the
same dot frame and a `perf` object:

```json
{
  "event": "perf",
  "source": "model",
  "mode": "mlp",
  "perf": {
    "samples": 10,
    "featureMs": 0.18,
    "predictMs": 0.04,
    "inferenceMs": 0.22,
    "maxInferenceMs": 0.41,
    "frameIntervalMs": 33.4,
    "cpuEstimatePct": 0.66,
    "cpuEstimateSource": "inferenceMs / frameIntervalMs",
    "rawPDown": 0.81,
    "firstFrame": 410,
    "lastFrame": 428,
    "dotCount": 33,
    "modelSamples": 196,
    "featureCount": 23,
    "hardwareConcurrency": 8
  }
}
```

`cpuEstimatePct` is a frame-share estimate, not OS CPU usage: browsers do not expose process CPU
time. Each `perf` event covers `samples` inferences, so divide the reported values by `samples` only
if you need per-inference numbers (the times are already averages).

Example event:

```json
{
  "format": "posetrack-dot-events",
  "version": 1,
  "event": "push_down",
  "value": 1,
  "sessionId": "0e6d...",
  "sentAt": "2026-11-24T12:00:00.000Z",
  "repCount": 1,
  "mode": "knn",
  "classifier": { "source": "knn", "pDown": 0.98, "valid": true },
  "calibration": {
    "downAngle": 92.4,
    "upAngle": 158.1,
    "downReach": 0.91,
    "upReach": 0.97
  },
  "dotCount": 33,
  "dots": [
    { "index": 0, "x": 0.51, "y": 0.12, "z": -0.02, "visibility": 0.99 }
  ],
  "id": "9a1c...",
  "receivedAt": "2026-11-24T12:00:00.120Z"
}
```

## Automatic model training

Enabled by default. After enough labeled events arrive, the server trains both classifiers in a
child process (`tools/train_model.js`, no npm) and publishes the result.

- **Training data:** `dots` events with `source: "training"` (manual captures and heuristic
  auto-labels, using their `label`) and `push_down` / `push_up` rep events. Unlabeled `frame` events
  are not used. Samples are deduplicated by pose, balanced across UP/DOWN and across sessions, then
  mixed with the starter poses in `data/`.
- **Snapshot:** each successful run writes `models/snapshots/<timestamp>/knn.json` and `mlp.json`,
  where the timestamp is ISO with `:` and `.` replaced by `-`, for example
  `2026-11-25T04-24-49-759Z`. Nothing in previous snapshots is overwritten.
- **Publish:** those two files are atomically copied over `models/knn.json` and `models/mlp.json`,
  the files the website fetches. `models/training-status.json` keeps the snapshot name, sample
  counts and trainer log. Pages use `cache: "no-store"`, so refreshing picks up the new weights.
- **Settings** (in `.env`, or as shell variables):

  | Variable | Default | Meaning |
  | --- | --- | --- |
  | `AUTO_TRAIN` | `1` | `0` disables training entirely |
  | `MODELS_DIR` | project `models/` | Folder to write snapshots and active models into |
  | `AUTO_TRAIN_MIN_SAMPLES` | `40` | New labeled events before a run is considered |
  | `AUTO_TRAIN_MIN_INTERVAL_MS` | `300000` | Minimum time between runs (5 min) |
  | `AUTO_TRAIN_DEBOUNCE_MS` | `20000` | Quiet period after the last triggering event |
  | `AUTO_TRAIN_MAX_SAMPLES` | `400` | Max raw samples used per run |
  | `AUTO_TRAIN_VARIANTS` | `6` | Jittered variants generated per raw sample |
  | `AUTO_TRAIN_EPOCHS` | `500` | MLP training epochs |

- If the site is served from a different machine or folder, point `MODELS_DIR` at the folder the web
  server serves, or sync it after each run. The collector also serves the active files at
  `GET /model/knn.json` and `GET /model/mlp.json`.
- `GET /model/status` reports whether training is enabled, how many labeled events are waiting and
  the last published snapshot. `POST /model/train` forces a run (uses the data-page login when
  configured).
- Auto-labels can inherit the heuristic's blind spots. Keep manual captures in the mix, and run
  `node tools/validate_model.js` on a snapshot before relying on it.

## Notes

- Frame-level `dots` events add roughly 10 events/s while tracking, so daily JSON files grow much
  faster than with rep events alone. Prune old `server/data/` files if needed.
- CORS is open (`*`) so a page on `localhost` can post to the ngrok URL.
- Request bodies are capped at 1 MB (`MAX_BODY_BYTES` to change).
- Failed sends stay queued in the page (up to 200) and can be retried with **Retry queued**.
