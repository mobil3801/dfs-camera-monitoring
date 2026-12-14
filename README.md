# DFS Camera Monitoring

An AI security camera monitoring console for one or more sites. It connects to DVRs, NVRs and IP cameras
(RTSP, ONVIF, brand URL templates, HTTP MJPEG/snapshot), shows live grids in the browser, and uses any
vision model on [OpenRouter](https://openrouter.ai), or straight from an OpenAI-compatible server, Google Gemini
or Anthropic Claude with their own keys, to describe scenes, raise alerts from plain-language
rules, search past footage by description, and answer questions about the cameras. Face recognition runs
locally on the server PC: it lists everyone the cameras see and alerts on a face watchlist.

The layout follows the Lookout/Spacture-style console: left rail (Monitor / Investigate / System), widget
dashboard, live view, playback of marked alerts, alerts with snapshot and verdict, AI search, case
management, watchlist, faces, vehicles, analytics, alert rules and settings.

## Quick start

```powershell
npm install
npm start
```

Open http://localhost:8080 and create the administrator account (see *Security*). Requirements: Node.js 20+ (the `ffmpeg-static` package downloads its own ffmpeg
binary during `npm install`; if your npm blocks install scripts, run `npm install-scripts approve ffmpeg-static`
and `npm rebuild ffmpeg-static`). Face recognition uses `onnxruntime-node` (about 300 MB installed, prebuilt for
Windows, macOS and Linux); its install script only fetches optional Linux GPU files, so it is denied in
`allowScripts` and is not needed.

For smooth live video, also run `npm run get-go2rtc` (Windows; on other systems put the go2rtc binary in `bin/`
or on `PATH`) and restart. Without it, live view still works with JPEG frames.

1. **DVR / NVR & Cameras → Add DVR / NVR** (also on **Live View**): pick the brand (or *Auto-detect* / *Any ONVIF device*), enter IP,
   RTSP port, user and password, press **Test connection**, then **Save and scan channels** and import the
   channels that show video (tick **Turn on AI for the imported cameras** to start AI right away). Only the phone
   app's cloud ID (UID) of a Tigersecu DVR? Pick *Tigersecu by cloud ID* and enter the UID instead (Windows). No hardware
   yet? Use **Add a test-pattern camera** (test patterns are hidden from every camera view and picker once a real
   camera is on; DVR / NVR & Cameras still lists them). For a recorder reached over the internet (port forward,
   DDNS), also enter its **HTTP (web) port** and import with AI frames from **recorder snapshots** (see *AI over remote
   DVR/NVR links* below).
2. **Settings → AI models**: paste your OpenRouter API key, pick the **default vision model** from the dropdown (it
   asks whether the AI agents should use it too), **Test key and default model**, save. The **AI agents** are in
   automatic mode: the system uses as many as your cameras need and splits the cameras between them (see *AI agents*
   below).
3. **DVR / NVR & Cameras → Cameras**: turn **AI analysis** on for the cameras to watch (if not done on import).
4. **Alert Rules**: enable rules or write your own ("A person is carrying a gas can away from the pumps").

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address (use `127.0.0.1` to keep it local) |
| `DATA_DIR` | `./data` | The app folder (start lock, go2rtc files, `app.log`, `storage.json`); also the storage folder unless **Settings → Local storage** picks another (see *Local storage*) |
| `OPENROUTER_API_KEY` | | Used by every site that has no key saved in its Settings |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | Any OpenAI-compatible endpoint (proxy, gateway, local mock) |
| `APP_PASSWORD` | | Asked for once, as proof of ownership, when the first administrator account is created (see *Security*); not used after that |
| `FFMPEG_PATH` | the `ffmpeg-static` package's binary | The ffmpeg every module runs (`FFMPEG` in `server/config.js`); the Docker image sets Debian's `/usr/bin/ffmpeg` |
| `AUTO_UPDATE` | on | `0` turns off the automatic update after a `git push` (see *Automatic updates*); on a rented server it goes in `.env` |
| `GO2RTC_BIN` | `bin/go2rtc(.exe)`, then `PATH` | go2rtc binary for smooth live video |

## How it works

```
DVR / NVR / IP camera ──RTSP──► go2rtc (127.0.0.1) ──fMP4──► WebSocket /live (one per tile) ─► browser <video> (MSE)
                      ──RTSP──► ffmpeg (one per camera+profile) ──JPEG frames──┬─► WebSocket /ws ─► browser (fallback tiles)
                                                                                └─► AI worker (1 fps, motion gate)
                                the AI's ffmpeg also passes the camera's own video on, not decoded ──► pre-roll of the alert clips
DVR / NVR HTTP snapshot ──JPEG every 5 s (Basic/Digest login)──────────────────────► AI worker (remote/slow links)
AI worker ──frame + active rules──► free AI agent (1 of up to 20) ──► OpenRouter vision model ──JSON──► observation (+ alerts) ──► SSE to every browser (one result for all), webhook, Telegram
ffmpeg 'face' profile (1 fps, 1280 px) ──► face worker thread (YuNet + SFace, local) ──► people, watchlist alerts ──► same channels
```

- **Streams** (`server/stream.js`): each camera/profile pair runs at most one ffmpeg process that turns any
  source into JPEG frames; browsers, snapshots and the AI share it. Profiles: `sub` (sub-stream, 640 px, 6 fps: live grid tiles in SD, the default; cash tracking; alert clips of a source that is not RTSP),
  `main` (the main stream: live grid tiles in HD and the focused (double-clicked) live view, 1280 px, 15 fps), `ai` (at most 1 fps; from an RTSP stream it decodes only the keyframes, so main-stream AI frames cost about half the CPU of decoding every frame, and a frame is up to one keyframe gap old), `face` (face recognition: the main or sub stream as set on the
  Faces page, 1280 px, 1 fps; recorder snapshots when the camera's AI uses them), `rec` (no pictures: only the
  compressed video for alert clips, see below). **The camera's own video for alert clips**: an RTSP camera's
  H.264/H.265 video is passed on as it came, without decoding a frame (`COPY_ARGS`: a second output of the same
  ffmpeg, MPEG-TS on pipe 4; `-skip_frame nokey` only tells the decoder what to skip, the copy carries every frame;
  each packet is taken apart into its units and put together again on the way, `filter_units`, so the piece of a
  picture a connection can begin with is dropped instead of ending ffmpeg: seen on half the starts of a recorder's
  H.265 main stream).
  `videoProfile` says which pipeline carries it: the `ai` pipeline when the camera's AI reads the stream its site's
  clips are cut from (the default: both the sub-stream), so the AI and the clips of a camera share **one connection
  to the recorder and one ffmpeg**; else a `rec` pipeline that only copies. A stream ffmpeg cannot repack (three
  failed starts in a row with the camera reachable: a codec other than H.264/H.265) goes on without the copy
  (`noCopy`, until the camera is saved or the server restarts): the AI keeps its pictures, that camera's clips are
  made of JPEG frames as for a source that is not RTSP, and the log says so. A pipeline is started anew when the settings it was started for change (`checkPlan`:
  the site's clips switched on, off or to the other stream). The `ai` and `sub` pipelines also
  write each frame as a small grayscale picture on a second pipe (`PROFILES gray`: the AI's 64×36 motion grid, the
  tracker's 480×270 picture), so the server never decodes their JPEGs in JavaScript: with 20+ AI cameras that
  decoding kept its main thread busy and every page and API call waited seconds. Idle pipelines stop after 15 s;
  failed ones restart with backoff (2 s doubling to 30 s). A pipeline with no frame for 30 s (the recorder keeps
  the connection open but stops sending video) is killed and restarts the same way. Snapshot-URL cameras back
  off the same way after a failed request, so a wrong password does not trip the recorder's login lockout.
  HTTP snapshots log in with Basic or Digest auth (MD5/SHA-256), whichever the device asks for; the first request
  goes without credentials, so learning the scheme never counts as a failed login. Full-size snapshots for the
  AI are scaled to the AI frame width (`server/motion.js`).
  ffmpeg errors are translated into plain advice (wrong password, wrong path, unreachable host), including the
  bare error numbers Windows builds of ffmpeg print for network failures ("Error number -107" = refused).
- **Smooth live video** (`server/relay.js`): when go2rtc is installed (`npm run get-go2rtc` puts it in `bin/`;
  the Docker image includes it), the server starts it on a random 127.0.0.1 port with only its API
  enabled and one stream per RTSP camera profile (`sub`, `main`; UDP-transport cameras excluded). Within 5 s of a
  camera change it adds, removes or replaces only the changed streams through go2rtc's API, so viewers of other
  cameras keep playing (an API failure restarts go2rtc). If go2rtc exits it starts again after 5 s (30 s after a
  failed start); one that is slow to answer is checked again every 5 s. A go2rtc left over from a hard-killed
  server is stopped on start (`data/go2rtc.pid`). `/live?cam=…&profile=…` checks the login and bridges the tile to go2rtc's MSE
  WebSocket. go2rtc only connects to the recorder while someone watches. Without go2rtc everything uses JPEG.
- **Browser video** (`public/js/video.js`): a tile plays the relay with Media Source Extensions when the server
  offers it for that camera (`camera.relay` in the API) and the browser decodes the codec. It falls back to
  JPEG frames on any failure (H.265 in a browser without HEVC support, recorder unreachable: the JPEG path then
  shows the plain-language error) and retries the relay after 2 minutes. A playing tile that loses its relay
  (go2rtc restarted, network blip, no video for 10 s) reconnects; it falls back to JPEG only after 6 reconnects in a
  row that never play. JPEG tiles share one WebSocket, so a
  16-camera grid does not hit the 6-connections-per-host limit. A hidden browser tab streams nothing.
  MJPEG, snapshot, window, file and test-pattern sources always use JPEG.
- **DVR/NVR templates** (`server/brands.js`): Hikvision/ANNKE/LTS/HiLook, Dahua/Amcrest/Lorex, Uniview,
  Reolink, Hanwha/Wisenet, Axis, XMeye/Xiongmai, Tigersecu, generic `chNN/0`, ONVIF and custom templates
  (`{auth} {user} {pass} {host} {port} {http} {ch} {ch0} {ch2}`). *Auto-detect* tries every template on channel 1.
  HTTP snapshot templates (for the AI over remote links) exist for Hikvision, Dahua, Reolink, Hanwha and Axis;
  any recorder can set its own **Snapshot URL template**, which replaces the brand's.
  The console does not play a DVR/NVR's own recording. The host field also accepts `host:port`, which
  sets the RTSP port, and refuses a phone app's cloud (P2P) device ID such as `5XA75FDJ1TXB63P6111A`
  (Tigersecu, XMeye, TUTK/Kalay apps) for RTSP brands: that closed cloud protocol is not supported, so the error
  lists the brand's remote-access steps instead (a Tigersecu DVR can use its UID through the cloud recorder type
  below). Every brand has those steps (`remoteSteps` in `brands.js`), shown on the
  recorder form under **Connecting from outside the store**: a fixed IP, DDNS, router port forwarding of RTSP 554
  (and the HTTP port for AI snapshots), or this app on a store PC. Channel scans of Hikvision/ANNKE DVRs also look
  for IP cameras numbered after the analog inputs (N+1…) or from 33, and list them when they have video.
- **Tigersecu** (from the Tigersecu Super HD DVR manual): RTSP `rtsp://user:pass@host:554/main_N` and `/sub_N`
  with N = channel − 1 (0–15), TCP only; no documented HTTP snapshot, so remote AI uses the sub stream. The phone
  app's UID/QR login is Tigersecu's closed P2P cloud. For remote access the DVR enables DDNS with the free
  SwiftConn.com service (Network → DDNS, user and password empty), which gives it a `*.swiftconn.com` hostname,
  and the store router forwards TCP 554 to the DVR; that hostname is then the recorder's host here.
- **Cloud (UID) recorders** (`brands.js` `viewer`, `server/viewer.js`, Windows only): brand *Tigersecu by cloud
  ID (UID), through TIGERSECU CMS on this PC*. Host = the phone app's UID, Port = the app's port (80). The app
  runs Tigersecu's own PC viewer, TIGERSECU CMS, which logs in by the UID through Tigersecu's cloud and shows the
  channels in a grid; each channel's camera captures its tile (the window source below, tile =
  `ceil(√channels)` columns, 16 channels = 4 × 4), with the bar CMS draws across the bottom of each tile (the
  channel's name and its record, search and sound icons): CMS paints it into the picture and has no setting to hide
  it. For pictures without it, stream the DVR directly instead ("Tigersecu Super HD DVR" over RTSP, below).
  `viewer.js`:
  - installs CMS once into `bin/viewers/tigersecu/` from `https://download.tigersecu.com/cms-win.zip` and keeps it
    only when its exe has a valid code signature from its maker (Definitely Win Corp.);
  - finds the window (processes `TIGERSECU CMS*`; logged in = title `<alias> - TIGERSECU_CMS …`, matched by the
    recorder's name as alias, or the only logged-in window when there is one such recorder) and saves its title
    on the recorder (`windowTitle`), restarting the cameras when it changes;
  - at the login screen, with the recorder's password saved, fills Host, Port, User, Password and Alias (= the
    recorder name) and presses Connect (`scripts/viewer-window.ps1`: Win32 `WM_SETTEXT` / `BM_CLICK`; the
    password goes over stdin, never a command line); a failed automatic login is retried at most every 10
    minutes, *Reconnect* retries now;
  - every 20 s, for recorders with enabled cameras: starts CMS when it is closed, logs in, restores the window
    when minimized (`SW_SHOWNOACTIVATE`, the focus stays where it is), and on the next round grows a window
    smaller than its screen to the screen (`fill`: top left on the screen's corner, as big as Windows allows, no
    focus or z-order change) and restarts that recorder's cameras so they crop the bigger tiles (16 channels on
    1920 × 1080: about 480 × 265 px a tile instead of 340 × 192 at CMS's own size);
  - a logged-in CMS whose window shows only black for a minute (`wincap.js blankFor`) is closed, started and logged
    in again when the recorder's password is saved, at most once per 10 minutes (`close` in
    `scripts/viewer-window.ps1`); without a saved password the recorder's status says to close it and log in.
  The DVR password should be saved on the recorder: without it the app cannot log CMS in after it was closed.
  *Test connection* starts and logs in the viewer and captures the window; *Scan channels* captures each tile and
  marks tiles that are about 80 % near black (CMS's logo placeholder for a channel without a camera,
  `motion.js darkShare` > 60 %) as "No camera". The recorder card shows the viewer's state and a *Reconnect*
  button (`POST /api/recorders/:id/connect`). The CMS video stream itself (`/cgi-bin/net_video.cgi` through its
  local tunnel) is scrambled by the DVR's encryption chip, so window capture is the way in.
- **Window capture** (`sourceType: 'window'`, Windows only): for a recorder that only its maker's app can reach,
  the camera captures the maker's PC viewer window on this PC (cloud recorders above build this source for
  their channels; a camera can also use it directly with a window title and crop). `server/wincap.js` runs one
  capture helper per window title (`scripts/window-capture.ps1`: Win32 `PrintWindow` with `PW_RENDERFULLCONTENT`,
  client area, JPEG frames on stdout) and every camera of that window shares it, so a 16-channel viewer is captured
  once, at the highest rate any of its cameras' profiles needs (AI 1 fps, grid 6, HD 15; at most 15). Each camera's
  ffmpeg gets the whole-window JPEGs on stdin and keeps one channel's tile: `camera.crop` = `{x, y, w, h}` in
  percent of the window (a 4×4 grid tile is 25 × 25). Other windows may cover the viewer; it must stay open and not
  minimized (the camera then shows "Window not found" or "The window is minimized"), and the server must run in
  the logged-in desktop session (not as a service). A window that is all black for 20 s (checked every 5 s,
  `motion.js darkShare`) counts as showing no picture: its cameras report that as an error and get no frames, so
  live view, the AI and faces never work on black pictures; frames resume by themselves when a picture is back.
  Quality is the viewer's tile size (cloud recorders keep the viewer as big as the screen, above). Live view, snapshots and the AI all use
  the capture.
- **ONVIF** (`server/onvif.js`): WS-Discovery on the LAN and stream URI lookup with WS-Security digest auth;
  multi-channel NVRs are grouped by video source (largest profile = main, smallest = sub). Stream URIs are
  pointed at the configured host and, if set, a forwarded RTSP port; snapshot URIs (`GetSnapshotUri`, when the
  device has them) at the host and ONVIF/HTTP port. Editing the recorder updates the login and address of its
  imported cameras.
- **One AI engine, on the server** (`server/analyzer.js`, `server/shared.js`, `server/events.js`): every AI call
  is made by the server and none by a browser, so what the AI costs depends on the cameras (their movement and
  interval) and never on how many users, browsers, tabs or devices are open.
  - *One worker per camera*: `reconcile` keeps exactly one worker and one `ai` stream for each AI camera (and
    never a second one), started with the server and running whether or not anyone is signed in. One server per
    data folder (`server/instance.js`), so a restart or a second start never analyzes a camera twice; alert
    cooldowns are read from the stored alerts, so a restart does not repeat an alert.
  - *One result for everyone*: each look's observation, alerts, marks and face sightings are made once and sent
    to every connected browser over the event stream (`/api/events`, `broadcast`), the same record to all, each
    by its permissions and camera scope. A browser that connects (or reconnects) later gets each camera's newest
    observation of the last 10 minutes at once, from memory, with no AI call.
  - *No call twice* (`once` in `server/shared.js`, the one guard): the same request asked again while it runs
    gets the running call's answer, and some answers are kept a short while. It covers every AI call (`chat` in
    `server/openrouter.js`: identical model, prompt and pictures), **Analyze now** (one look per camera for
    everyone who presses it at that moment or within 5 s), AI Search's re-rank (same search over the same frames:
    1 minute), an alert's incident report (one per alert), a rule text's reading (1 hour), the model list, and a
    one-off frame grab (2 s). The Settings page counts what this saved.
  - *Settings in one place*: AI settings, cameras and rules are stored and applied on the server. Every change
    to them (`/api/settings`, `cameras`, `rules`, `plates`, `recorders`, `sites`) goes out as a `config` event;
    each open page then loads them and draws itself again (`syncConfig` in `public/js/app.js`), after the user
    has finished what they were editing. The tab that made the change is named on the event (`X-Client`) and
    skips it.
  - *Health*: every 5 s `reconcile` checks each worker. A look that has not ended after 15 minutes is given up
    (`stuck`), and a worker whose AI stream has sent no frame for 2 minutes gets a new stream (`restarts`);
    a stream that fails or stalls is already restarted by `server/stream.js` with a backoff. Both counts are in
    `/api/status` per camera, with the engine's summary (`ai.engine`: workers, browsers connected, `joined`,
    `reused`), which **Settings → AI models** shows under the agents.
- **AI worker** (`server/analyzer.js`): detection runs in stages, the free one first. For each AI camera it decodes a 1 fps
  stream (or polls a snapshot every 5 s) and measures motion on this PC (`MotionGate` in `server/motion.js`): each
  frame is a 64×36 grid of mean brightness, compared with a background the gate keeps per camera. A cell counts as
  moving only when it differs from the background by clearly more than that cell's own usual noise (night grain,
  compression, a flickering screen and a swaying branch raise their cells' bar), after the whole picture's
  brightness shift is taken out (auto exposure, a cloud), and when neighbouring cells move too; a picture that
  changes all over (lights on or off) is one event and becomes the new background. *Motion sensitivity*
  (`SENSITIVITY`: low, normal, high) scales how far a cell must differ to count. A camera's first frame is the
  background, not movement, so starting the server costs no AI call. At most every *interval*
  seconds the worker sends a frame, only if at least *Motion threshold* percent of the picture moved since the
  last look or a heartbeat is set and due (`heartbeatSec`, 0 = off, the default: a still camera makes no AI call).
  The interval is also the wait between two looks while a camera keeps moving. The frame it sends is the one of the strongest movement since the last look
  (up to 30 s old, `PEAK_MAX_MS`: a quick crossing is gone from the newest frame by the time the look is due),
  and the observation and any alert carry that frame's time; a heartbeat look, and one the cash tracker asked for,
  use the newest frame. While the last look saw a person or something a rule cares about, the
  smallest real movement (0.12% of the picture: a hand, an arm) is enough, whatever the threshold. A frame with no
  usable picture (`blankFrame`: one even surface, or a broken frame the decoder filled with one flat color, and a
  frame that cannot be decoded at all) is never sent before the heartbeat (in continuous mode with no heartbeat
  set: every 5 minutes) and is not learned as background. A
  reply of the model that cannot be read (cut off, not JSON) is a failed analysis, shown as the camera's AI error:
  it stores no observation and does not count as a look that saw nobody. A look whose AI call failed (API error,
  rate limit, unreadable reply) is made again with the same frame at the camera's next interval, up to 2 times
  (`RETRIES`) while that frame is under a minute old, so the movement is not lost and a still camera does not keep
  calling a failing API. Not when the provider refused the picture or its own answer for its content (`REFUSED`: a
  content filter's words in the error): the same frame is refused again, and every try is a paid call.
  While the looks at a moving picture keep finding nobody, no vehicle and nothing a rule cares about, the camera's
  interval grows with every such look (up to 30 s; strong movement is looked at at once), and a camera no alert
  rule is watching right now (and whose site has no plate watchlist) is looked at every `noRuleIntervalSec`
  (30 s) at most. When the movement was in one part of the picture the prompt says where, so small or distant
  people are not overlooked. The first look does not think when a second look checks its matches or the camera has
  no rules (*Fast first look*, `settings.analysis.fastFirstLook`: about half the time and fewer tokens per frame).
  The model returns a description, people/vehicle counts, objects with boxes (each tied to the
  rules it is evidence for), search tags
  and a verdict per active rule. A rule's text is followed as written: when it is saved, the AI reads it once in
  the background, so saving never waits on the model (`readRuleText` in `server/analyzer.js`, the chat model; the
  result reaches the browser as a `rule` event, and until then the rule is pending and its whole text is the condition) into what to detect, what to mark on the video, which
  channels to notify and whether to alert at all (`rule.actions`, kept with the text it was read from and shown in
  the rule form as "The AI understood"). Channels named in a rule replace the notification settings for its
  alerts and ignore their minimum severity; "no alert" rules only mark. Without a key or on a failed reading the
  whole text is the condition and the defaults apply. Rules go to the model as R1, R2... with what to detect, any
  marking instruction and, for built-in
  rules, what counts and what does not (`RULE_GUIDES` in `server/rules-catalog.js`, looked up by the rule's key at
  run time, so older installs get them too); the prompt also carries the descriptions of the camera's last 3
  observations (up to 10 minutes), for rules that show over time (loitering, abandoned item, concealment), but
  never their rule verdicts: a model that reads its own earlier guess takes it as evidence. The model writes
  evidence before each verdict, naming the decisive act or object, on a fixed confidence scale; a person's look,
  clothing or posture is never evidence. With a match the model (and the second look) also writes a `summary`: one
  sentence of 20 words at most for the operator. That is the alert's text (AI finding, alert list, notifications);
  without one the evidence is cut to its first sentences, about 200 characters (`brief` in `server/analyzer.js`).
  An older alert's long finding shows three lines until clicked. Matches above
  the rule's confidence, outside its per-camera cooldown, get a second look when *Double-check alerts*
  (`settings.analysis.verifyMatches`, on by default) is set: that one rule goes to the same model as a skeptical
  reviewer with the flagged frame in a short sequence, the camera's frames from about 6 s and 3 s before it
  (each worker keeps the frames from 9 s before the oldest frame a look can use, about 39 s) and, for rules that show over time (every rule but those whose guide
  says `history: false`, such as weapon or fire, which never wait), about 3 s and 6 s after it, so an alert of
  those rules comes up to about 7 s after its frame. The second look thinks when the site's *Let the model think*
  is on. Besides its verdict the reviewer answers `seen`: whether the decisive act or object is itself visible,
  not concluded from a pose, from what is missing or from the first look's words; a match without it is turned
  down. What the reviewer turns down is remembered per rule and camera (`rejections`): the next looks' prompts
  quote it for 15 minutes, and further matches of that rule on that camera are not reviewed again for 45 s,
  doubling with every rejection in a row up to 10 minutes, unless the first look is at least 90% sure (so a scene
  that keeps looking like a match is not paid for again and again; `verifyHeld` in `/api/status`).
  The reviewer must name the most likely harmless explanation
  and rejects the match when that fits as well as the rule; only a confirmed match becomes an alert at the rule's
  severity (*Analyze now* has no sequence and reviews the one frame). A second-look call that fails (network, rate
  limit, unreadable reply) is tried once more; when that fails too, or when the reviewer agrees but is less sure
  than the rule asks for, the alert is raised as **Needs review** (`alert.review` holds the reason): severity
  `info`, marked in the alert list and on the alert page, notified only as the notification settings say for that
  severity (the rule's own channels do not apply), and nothing goes into the rejection memory.
  `/api/status` counts rejected matches (`verifyRejected`) and gives per camera the AI call's `error`, and apart
  from it the AI stream's `streamError` (cleared when the stream is live again) and `lastFrameAt`; Devices shows
  "AI stream: no pictures for N s" when that is more than 15 s ago.
  **Fewer false alarms**: the reading of a rule's text keeps only the situation that should alert (things to do
  all the time, such as marking cars or storing plates, and behaviour the operator calls normal are never the
  condition; "alert only when X" makes X the condition). Readings carry a version (`READ_V`); enabled rules read
  by an older version are read again once after the start. Each rule's text in the prompt, and in the second look,
  also carries what earlier alerts of that rule on that camera taught (`alertMemory`): alerts the operator marked
  *not suspicious* in the last 7 days (the newest 3) describe what does not count, and an alert sent in the last
  30 minutes is not raised again for the same unchanged situation. The model is told that something it cannot see
  is not proof of absence and that the recent frames are context, not evidence.
  **Zones** (`server/zones.js`): a rule can carry, per camera, one or more areas of the picture to look at
  (`rule.zones`: `{ camId: [[[x, y], ...], ...] }`, polygons with corners as fractions of the picture, up to 8 per
  camera), drawn on the camera's current picture in the rule form (the picture the AI sees: its pipeline's last
  frame up to a minute old, else a quick grab from the AI's stream; every camera of the rule is fetched once when
  the form opens, so switching cameras is instant). For a camera with zones the model gets a copy
  of the frame with them outlined (each distinct set of zones in its own color, drawn in a worker thread,
  `server/image-worker.js`, since decoding and encoding the frame takes about half a second; stored frames and clips stay
  unmarked) and the rule's text says to judge it only by what is inside that outline; the second look gets the
  same. A camera without zones is judged on its whole picture. The description, counts, objects, tags and plates
  always cover the whole frame.
  For every vehicle the model is asked for its license plate (`objects[].plate`), only when every character is
  certain and never as a guess; a reading of 4-10 letters and digits is kept, normalized (`normPlate`), on the
  observation's object, unless it is a stand-in for a plate (`plausiblePlate`: UNREADABLE, UNKNOWN, made-up runs
  such as X123456C), which the Vehicles page also leaves out of older observations. In the analyzed frame (*Frame width sent to AI*) a plate is only a few dozen pixels, so with **Zoomed plate
  reading** on (**Settings → AI models → Monitoring**, `settings.analysis.plateZoom`, on by default) each vehicle
  the look found is cut out of the camera's full-size main picture (`grabOnce` with `region`, its box plus a
  margin, at least 1024 px wide, taken at the next keyframe) and the model reads the plate from that close-up alone (`zoomPlates` in
  `server/analyzer.js`); that reading replaces the first one, also when it is "cannot read". At most 2 vehicles a
  look (the largest), one extra AI call each; a vehicle that stays in place keeps its reading for 10 minutes (3
  when it could not be read). The close-up is taken some seconds after the analyzed frame, so a vehicle driving
  through may have left it: then, and when the zoom fails, the first reading stays. The gain is the camera's own
  resolution over the analyzed frame's (1.5x for a 1080p camera at 1280 px). Glare and darkness still limit what can be read. That is the one record of plates seen:
  the **Vehicles** page (`/api/vehicles`, `/api/vehicles/:plate`) groups the observations' plates, so plates last
  as long as the observations (AI retention). Each read plate (or, from older models, the object's attributes) is
  also matched against the plate watchlist (`plateWatch`). Plates are read on every AI camera's look, whatever its
  rules say.
- **Tracked marks** (`server/track.js`, rules whose guide has `track` in `server/rules-catalog.js`; today
  *Suspicious cash movement*): the AI is asked to mark every visible piece of cash (US dollar bills, single or in a
  stack, roll or fan) as its own object labeled `cash`, tied to the rule, whatever the rule's verdict (unless the
  rule's text says to mark nothing or names other things to mark; other labels the model uses for it, such as
  money or banknote, are renamed `cash`). After each look the server follows those marks on the camera's `sub` frames
  (5 a second, a 480×270 gray picture made by the `sub` pipeline's ffmpeg, normalized cross-correlation of the mark's template within 48 px of its last
  place; at most 4 marks per camera, dropped after 4 frames without a match or 90 s without the AI seeing them
  again) and broadcasts their positions (`track` event); the live view draws them in place of that label's last
  AI marks (`marksOf` in `public/js/video.js`), so the mark moves with the cash. A mark that moves 12 % of the
  frame width from where the AI saw it, or disappears after moving 4 %, makes the camera's next frame a look at
  once (at most one per 8 s, past the interval and the motion gate), with the movement in the prompt ("the cash
  marked at the middle left ... moved to ...") as the reason for the look only, not as evidence: the AI judges the frame by the rules, and a match is an alert
  with the usual second look, cooldown and notifications. The AI only sees the cash as well as the picture shows
  it: on a recorder viewer's grid tile a bill is a few pixels, so marks and tracking are rough there.
- **AI agents** (`settings.agents`, 20 fixed slots made in `server/db.js`): each agent is one model (empty = the
  default vision model) with *calls at once*. Two modes (`settings.agents.mode`):
  - **Automatic** (default, `autoPlan` in `server/analyzer.js`): agents 1, 2, 3… are added until they can analyze
    every AI camera at its interval with all of them in motion, plus 25% spare, at each agent's measured speed
    (6 s a call assumed before it has run), up to *Most agents to use* (`maxAgents`). The AI cameras are dealt out
    to those agents in turn as their lead agent. Re-planned every minute, after a settings save and when a camera
    turns AI on or off. The settings page shows each agent as *In use* or *Standby* with the cameras it leads.
  - **Manual**: each agent's own on/off and camera ticks (none ticked = every AI camera) decide.

  A due frame goes to a free agent for its camera: its lead agent (automatic) or an agent that ticks it (manual)
  first, then the least busy, then the fastest (`pickAgent`). An agent that gets a rate-limit error rests 60 s and the camera's
  next frame goes to another agent, so agents on different free models spread OpenRouter's per-model limits.
  `/api/status` reports each agent's runs, average call time, errors and rest; each observation records its agent.
  The settings page shows the agents' capacity (frames a minute) against what the AI cameras ask for (in manual mode
  also the AI cameras no agent covers). The default vision model and each agent's model are dropdowns of
  the live model list of every provider with a saved key (direct providers first, then OpenRouter: vision free,
  vision paid with prices, text-only). **Copy to…** gives one
  agent's model to the agents ticked in a dialog; picking a new default vision model opens the same dialog to set
  the agents to *Default*. Upgrading from a single model turns agent 1 on with the
  old *Max AI calls at the same time* as its calls at once.
- **AI over remote DVR/NVR links**: a camera's *AI frames from* setting (`camera.ai.stream`) is `sub`, `main` or
  `snapshot`. With `snapshot` the AI polls the recorder's HTTP JPEG snapshot every 5 s (no ffmpeg, no RTSP
  session) and the motion gate compares consecutive snapshots: one JPEG per channel per 5 s instead of a
  continuous stream, and it works when only the recorder's web port is forwarded. The snapshot URL comes from
  the recorder's brand or own template (DVR/NVR channels), the ONVIF snapshot URI or a typed-in *HTTP snapshot
  URL* (RTSP cameras); a camera without one cannot be saved with `snapshot`. **Test connection** and channel
  scans also try the snapshot, so a recorder whose RTSP port is unreachable still lists its channels
  ("Snapshot only"); Analyze now and Ask AI then take their frame from the snapshot too.
- **AI client** (`server/openrouter.js` `chat()`, every AI call goes through it): an error (not an empty
  observation) when a reply has no text, with the reason (reply limit used up), usage tracking, and one model list
  (`listModels`) for every dropdown and for **Browse models**: only the providers the site has a key for, each
  read live with that key (OpenRouter's models need an OpenRouter key; with no key at all the list is empty and
  says so), with price, context and reply limit per model. A model id `openai:…`, `google:…` or `anthropic:…` goes straight to that
  provider with its own key (**Settings → AI models → Other AI providers**, `settings.providers`, `server/providers.js`,
  each with a **Test** button that lists its models); any other id is an OpenRouter model.
  - **OpenRouter**: chat completions with `image_url` data URLs, cost from OpenRouter, live model list with vision
    filter and prices. Reasoning ("thinking") models are set per site in **Settings → AI models → Reply
    options**: the **Let the model think** switch and the **Thinking limit (tokens)** field (128–4096, default 512;
    `settings.openrouter.thinking`, `thinkingTokens`). On sends `reasoning: {max_tokens: <limit>, exclude: true}`
    with the limit added to `max_tokens`; off sends `reasoning: {enabled: false}`. Some models ignore an effort hint and would think for thousands of paid tokens
    per frame, or spend the whole reply limit and answer nothing.
  - **OpenAI-compatible** (OpenAI, Groq, Ollama, LM Studio, vLLM… by base URL; a local server needs no key): chat
    completions with `image_url` data URLs; the server's `/models` list, vision guessed from the model name.
  - **Google Gemini**: native `generateContent` with inline JPEG data and `responseMimeType: application/json`.
  - **Anthropic Claude**: the official `@anthropic-ai/sdk` Messages API with base64 images, `effort: low` (retried
    without it on models that lack it), no temperature (current Claude models reject it), and the server-side
    refusal fallback (`fallbacks: "default"`) on the models that take it; a declined frame is an error that names
    the reason.
  - Both OpenAI-compatible calls (OpenRouter and the direct server) send `response_format: json_object` and
    `max_tokens`, and are retried without JSON mode, with `max_completion_tokens`, without `temperature` or without
    `reasoning` when a model refuses one of them (`sendOpenAI`). Every provider gets at least 4096 output tokens (`replyRoom` in
    `providers.js`, whatever **Max output tokens** says), as thinking models think inside that limit and would
    otherwise cut the answer off: a frame's cash box or rule verdicts missing. Models that do not think stop at the
    end of their answer, so the extra room costs nothing. No direct provider's API lists prices: a Google, Anthropic or OpenAI model that is also in
    OpenRouter's public list takes its list price, vision flag and missing limits from there (`withListInfo`, shown
    as "list price"), any other model shows "your plan". The usage page counts direct providers' tokens and calls,
    not dollars.
- **Face recognition** (`server/faces.js`, `server/face-worker.js`): off until turned on in **Faces**. Needs no
  AI key and sends nothing out: the models (OpenCV Zoo YuNet face detector and SFace recognizer, Apache-2.0,
  about 40 MB) are downloaded once from GitHub into the storage folder's `models/` and checked by SHA-256. Each watched camera
  (picked in Faces → Settings; all ticked, the default, = every enabled camera, including ones added later) feeds its `face` frames to a pool of worker threads (*Worker threads*, 0 =
  a quarter of the CPU cores, 1-4; a camera always uses the same thread), which keep only the newest frame per camera, skips scenes that did not change (re-checked every 10 s), finds faces, aligns each one on its
  eyes, nose and mouth, and turns it into a 128-number signature. Faces narrower than *Smallest face* (40 px) are
  ignored, and so is any detection not laid out like a face (`faceShape`: with the eyes level, head tilt under 45°,
  eye distance 0.2-0.8 of the box width, nose below and between the eyes, mouth below the nose, every landmark
  inside the box), and any detection the detector does not find again, with the same confidence, in a second look
  at the area around it zoomed to 320 px (`verify`). Together they drop the tops of heads, hands, lights and
  patterns the detector sometimes takes for faces in small or overhead pictures. A signature whose cosine similarity to a known person reaches *Match strictness* (0.40) is a sighting
  of that person (the same camera within 60 s is the same visit; a watchlist person who reaches it wins over a closer
  entry that is not on the watchlist, so an unmerged duplicate never hides a match); otherwise a clear face (detector confidence 0.1 above the setting, turned no further
  than 60 % of the way to a profile) starts a new *Person #N*. The saved picture of a visit and a person's cover
  are the most confident, biggest and most front-facing face seen.
  Each person keeps up to 12 signatures (new angles and light) plus any uploaded reference photos, a cover crop and
  up to 300 sightings. A person on the watchlist raises an alert with the frame (severity set per person, one per
  person per *alert cooldown*, 300 s) through the usual channels. **Add photo to watchlist** enrolls the largest
  face of an uploaded photo. On a person's page you name them, set the list (Banned, Shoplifter...) and note,
  merge two entries of the same person, or remove a sighting that is someone else (its signatures go too).
  After an error (a failed model download, a crashed worker) it tries again every minute.
  The Faces page warns when a camera's frames are narrower than 16 smallest faces (640 px at the default 40 px):
  a recorder viewer's grid tiles (cloud recorders) show faces only at about 15-30 px, so set *Smallest face* to 20
  for such cameras (faces then
  come mostly from cameras at head height; overhead cameras rarely see one).
- **Alert video clips** (`server/clips.js`, on by default, **Settings → Local storage → Alert video clips**):
  every camera that can raise an alert (AI on, or watched by face recognition: `faceCameraIds` in
  `server/faces.js`) keeps a pre-roll buffer in memory: the last seconds a recording starts before the alert (`clipPlan`), plus 120 s because an alert is raised
  only after the AI looked at its frame, which can itself be 30 s old. What the buffer holds (`openBuffer`): for an
  **RTSP camera** its own compressed video (H.264/H.265 in MPEG-TS packets, from the pipeline `videoProfile` in
  `server/stream.js` names, see *Streams*): nothing is decoded while no alert is raised, the video keeps the
  camera's own pictures and sharpness, and it takes about 0.1–0.6 MB a second of memory; for **any other
  source** (MJPEG, a file, a captured window, the test pattern, or a stream whose video ffmpeg cannot pass on) the JPEG frames of the shared `sub` (6 fps) or `main`
  (15 fps) pipeline. At most 450 MB per camera and 2 GB for all cameras together, shared equally: JPEG frames too
  big for their share are kept at fewer pictures a second, so the buffer still reaches back to the alert's moment
  and only the clip's first seconds are less smooth; the server log says so. Compressed video can only be cut at a
  keyframe: `tsItems` finds the packets that start one (and the stream's tables, which every cut begins with), and
  `tsCut` starts a cut at the keyframe before the first second asked for; ffmpeg then skips to that second while it
  encodes, at an even 15 pictures a second whatever the camera sends (some recorders send a main stream of one
  picture every few seconds: the clip then shows each until the next). Every alert (AI rule, watchlist plate,
  watchlist face; `makeAlert` in `server/alerts.js`) gets two videos cut from one recording: the **alert clip**,
  *Alert clip length* (15–30 s, default 20) of the incident starting *Seconds before the alert* (default 10) before
  the alert's frame, saved as soon as its seconds are recorded; and, with *Save the extended video* on (the
  default), the **extended video**, *Extended video length* (45–60 s, default 60) of the full incident: the alert
  clip with the same time added before and after it. Compressed video carries its own timing; JPEG frames are laid on an even timeline at the stream's rate first (`evenFrames`:
  frames arrive in bursts or fewer than the rate from a busy DVR or PC, so a gap repeats the frame before it and the
  video plays at the speed things happened). ffmpeg encodes each cut to H.264 MP4, at most 640 px wide from the sub-stream and 1280 px from the main stream (CRF 20, a keyframe every 2 s so seeking is instant; `videos/<camera>/<time>.mp4` and `<time>-full.mp4`
  on the local storage folder, written to a temporary file and renamed, never over a file). Another alert on the same camera while it records joins that recording: it gets its own alert clip and shares the extended video, which stretches to cover it
  (by at most one alert clip's length); a video that came out shorter than asked, froze where the camera's stream stalled, or starts after the alert's moment says so in the alert's activity log; an alert with no video in its own seconds (the stream stalled) gets the video the recording does have as its clip, and only with none at all the clip fails, with a reason that says what is known (nothing recorded and the stream's state, or which seconds the recording holds); the alert list marks such an alert "no video"; at most 4 cameras record at once. `alert.clip` holds the state (recording, saved,
  failed with the reason, deleted; a clip cut off by a restart is marked failed on start; `clip.extended` once the extended video is saved) and an `alert-update`
  event refreshes the alert page, which shows one player: the alert clip with the alert's snapshot as its thumbnail
  (the snapshot alone while it records or when there is none; served at `/clips/` with seeking), an **Extended video** button that switches the player to the extended video and back, and a download of the video shown;
  Playback shows the same player for a marked alert (`clipView` / `clipMarks` in `public/js/core.js`, used by the
  alert list both pages share). Clips older than *Keep clips* (30 days, counted from the alert's time; fixed at 30 on a rented server by `CLIP_DAYS`) are deleted hourly,
  as are clip files no alert points to (a deleted alert's) after an hour. Each video keeps the camera's marks while it
  recorded (`clip.marks` and `clip.extended.marks`: the AI's rule marks and tracked marks such as cash where they were at each moment, up to
  600 snapshots, from `marksBetween` in `server/track.js`); the player draws them over the video as it plays, each
  for at most 2 s.
- **No around-the-clock recording**: the app saves alert video clips only (above); a DVR/NVR keeps its own recording.
  A `recordings/` folder left in the storage folder by an earlier version is not used, listed or cleaned up any more:
  delete it by hand when its files are no longer wanted.
- **System health** (`server/metrics.js`, **Admin Panel → System**, permission `security.view`): every 10 s the
  server measures itself: CPU and load, memory (the host's and its own), free space on the storage disk, how long
  its one thread was held up (`monitorEventLoopDelay`: under 50 ms is smooth; at 250 ms pages and video feel it),
  network in and out (Linux), every video stream (delivering or not, pictures a second, reconnects and stalls since
  the start: `streamCounts` in `server/stream.js`), connected browsers and their video, and each site's AI calls,
  failures, cost and call time today. It keeps the last hour (`GET /api/admin/system`; streams and AI of the sites
  the user may see), says in plain words what needs attention (`warnings`: CPU, memory, disk, a slow thread, streams
  that deliver nothing, failing AI calls), writes a `[health]` line to the log when that changes and a summary line
  every 10 minutes. **Browsers report their own trouble** (`report` in `public/js/core.js`, `POST
  /api/client-report`): a script error, or smooth video that did not start or kept stopping on a phone, tablet or
  PC, with the user, page and browser; at most 10 a page load and 20 a minute per user, the newest 100 are shown on
  the System tab and each goes to the log as `[browser]`. Neither request keeps an idle session alive.
- **Storage** (`server/db.js`, `server/storage.js`, see *Local storage*): JSON files in `database/` with debounced
  atomic writes (`faces.json` holds the people and their signatures). Frames and observations older than the
  retention period are deleted hourly; frames referenced by alerts are kept. Face crops live in
  `images/faces/<person>/`: each is the face alone (the detected face box plus 10 % on each side, forehead to chin)
  zoomed to 224 px square (`face-worker.js thumb`); watchlist face alerts keep the whole camera frame as their
  snapshot; sightings of people who are neither named nor
  on the watchlist go after *Keep unknown faces* (30 days), and such a person goes with their last sighting.
- **One copy per data folder** (`server/instance.js`): the server records its PID, port and a random id in
  `data/server.pid`, and a second copy started on the same `DATA_DIR` exits with the address of the running one,
  before it loads or writes any data (two copies would overwrite each other's `db.json` and stop each other's
  go2rtc). The lock counts only if that PID is a node process whose server answers `/api/setup/whoami` with the
  same id (it gets about 15 s to start listening), so a lock left by a force-killed server never blocks the
  start, even when Windows has given its PID to another program. A port
  already in use also stops the start with a plain message. If the browser loses the server (stopped or
  restarting), requests say "Cannot reach the DFS server" instead of the browser's bare "Failed to fetch". A request
  the server does not know (its code changed on disk but it was not restarted) says to restart the app instead of
  showing a bare "HTTP 404".

## Sites are independent

A site (the site button at the top of the sidebar, for example *MOBIL 24/26*) is a project of its own. Everything
is kept per site, and every page shows and changes the selected site only:

| Per site | Where it lives |
|---|---|
| DVR/NVRs, cameras, alerts, cases, AI observations (AI Search, Vehicles, Analytics) | each record's `siteId` |
| Alert rules and watchlist plates | `siteId` on each rule and plate in `db.json`; a rule watches cameras of its own site only |
| People and the face watchlist | `siteId` on each person in `faces.json`; a face is matched only against people of the camera's site |
| Settings: AI keys, providers and models, AI agents, analysis, face recognition, alert video clips, notifications | `siteSettings[<siteId>]` in `db.json` |
| AI usage counters (calls, tokens, cost) | `siteUsage[<siteId>]` in `db.json` |

- **One accessor.** Every server module reads settings through `siteSettings(siteId)` in `server/db.js`, with the
  site of the camera (analysis, agents, faces, clips), of the alert (notifications) or of the request
  (the API). `settings.x` elsewhere in this README means that site's `x` settings.
- **One way to save.** Every settings form saves through `saveSettings` in `public/js/core.js` (`PUT /api/settings`
  in `server/api.js`). The server checks the values (numbers are kept inside `SETTING_LIMITS` in `server/db.js`; an
  empty or unreadable one leaves the saved value), stores them, writes `db.json` at once (`commitDb`) and only then
  applies them and answers. When the write fails, the old settings are put back and the save is answered with the
  error, so the page never says "saved" for something that is not on disk. Each site's settings carry a revision
  (`rev`): a save made from a page that loaded older settings (another tab or device saved since) is refused and
  the page shows the current ones. Every other open page is told of the change (`config` event) and loads the new
  settings by itself, see *One AI engine, on the server*. The answer is the settings as stored plus `applied` (`applyReport` in
  `server/analyzer.js`): how many AI cameras run with them now, and why each of the others does not. The page
  names every value the server stored differently from what was entered (`storedDiff`). A camera save
  (`PUT /api/cameras/:id`, the bulk AI switch) is written and confirmed the same way.
- **Applied without a restart.** Cameras read their settings at every frame (`camDetect`, `siteSettings`), agents
  and models at every call. Only two things are built into a running stream and restart it on a change, for the
  cameras concerned only: the AI frame width (the site's cameras that follow it) and the face stream, fps and width
  (the site's cameras).
- **One place adds the site to requests.** `api()` in `public/js/core.js` sends the selected site as `?siteId=` with
  every call; `server/api.js` answers and acts for that site (`siteId(req)`). Switching sites reloads the site's rules,
  settings, AI status and open-alert count. Live events (alerts, pop-ups, sounds) are shown for the selected site only;
  webhook and Telegram notifications follow each site's own notification settings whatever site is on screen.
- **A new site starts from the defaults** (`initSite` in `server/db.js`): default settings, no AI key, the 12
  built-in rules, empty watchlists. **Deleting a site** deletes its settings, rules and watchlists with the rest of
  its data (`server/purge.js`). **Move to…** moves a site into another: its DVR/NVRs, cameras, alerts, cases, AI history, people and their
  sightings, and its alert rules, each limited to the moved cameras (a rule for every camera gets them ticked). The
  other site's own rules, settings and watchlists apply to the moved cameras too, so a rule both sites had can
  alert twice until one is switched off. The emptied site keeps its settings and plates.
- **One per server, shared by all sites**, because the server has only one of each: the storage folder and its
  subfolders, the user accounts, roles and sign-in settings (`users`, `roles`, `settings.auth`), the port,
  the security and audit log, the face worker threads (the largest *Worker threads* of any site), and the server lock
  `CLIP_DAYS` (see *Run on a rented server*). `OPENROUTER_API_KEY` is the fallback key of every site
  that has not saved its own.
- **Upgrade.** A database from before sites were independent is converted when the app starts (`migrateToSites` in
  `server/db.js`, `splitBySite` in `server/faces.js`), losing nothing: every existing site gets the settings as they
  were and its own copy of each rule and watchlist plate (limited to its own cameras; a rule that only named cameras
  of other sites is copied switched off), the site with the most cameras keeps the AI usage counters, and a person
  seen in several sites becomes one person per site (a watchlist or named person is copied to every site).

## Features

| Page | What it does |
| --- | --- |
| Dashboard | Shortcuts, live view widget (1/4/9/16 layouts, per-slot camera pickers, SD/HD switch: SD (sub stream) by default), recent alerts, 7-day trend |
| Live View | Full grid with Inside/Outside groups (one saved camera order per site; a group tab shows its cameras in that order), SD/HD switch (SD by default), paging, HD focus (double-click a tile, or its Focus button), fullscreen (the whole card, so paging and layouts stay in reach; no button where the browser has no element fullscreen, as on an iPhone), Reconnect (also retries the relay for tiles that fell back to JPEG), AI marks (only objects tied to an alert rule that is on for the camera; `ruleMarks` in `public/js/core.js`; tracked marks such as cash move with the object), per-tile Snapshot / Analyze / Ask AI, Add DVR / NVR |
| Playback | Every marked alert together, newest on top: the Alerts page's list and detail (`alertList` in `public/js/pages/alerts.js`, `GET /api/alerts?marked=1`) with the same filters, player, verdict buttons, report and comments; Reopen clears the mark and moves the alert back to Alerts. There is no per-camera timeline and no recorder playback: Playback shows alert clips only |
| Alerts | Filters (rules, watchlist plate, watchlist face), one player: the alert clip (15–30 s) with the alert's snapshot as its thumbnail and its marks drawn as it plays (play, download), an Extended video button for the 45–60 s video of the full incident with its marks, or the snapshot with the marks of the alert's rule while there is no clip, AI finding, Not suspicious / Suspicious (either one resolves the alert and moves it to Playback: it leaves Alerts, which lists only alerts nobody has marked (`marked=0`), and the next alert opens; a link to a marked alert opens it in Playback), AI-written report, comments, activity log; live toasts with a full-volume alert sound (a rising chime; critical adds an urgent high-low call three times; unlocked by the first click on the page; none for a rule that says silent) and silent browser notifications |
| AI Search | Natural-language search over every AI description, object and tag, optional AI re-rank |
| Case Management | Reports, investigations, suspects; suspicious alerts become report suggestions |
| Watchlist | The plate watchlist (add, remove) and its findings: the latest watchlist plate and watchlist face alerts, newest first (each opens the alert) |
| Faces | Everyone face recognition has seen (cover, last seen with date and time, sightings per camera, search, filters), face watchlist with lists and severities, add a watchlist person from a photo, merge duplicates, all per site; settings (every camera of the site listed and ticked by default, Select all / Clear, cameras too small for faces marked; stream, strictness, cooldown, retention) |
| Vehicles | Every plate the AI read on AI cameras: snapshot, plate, vehicle, camera, last and first seen, how many times seen; search by plate, filter by camera and date range; open a plate for every sighting and add it to the plate watchlist; refreshes as new plates are read |
| Analytics | People/vehicle/alert trends, busiest hours by weekday, alerts by type, per camera (with the AI calls, tokens and cost of each camera), and the site's AI calls and cost |
| Alert Rules | 12 built-in rules in 4 groups plus custom rules: instruction text (what to detect, mark and notify, read by the AI on save), severity, cameras, zones per camera (click corners on the camera's picture; none = whole picture), schedule, confidence, cooldown |
| DVR / NVR & Cameras | Recorder wizard (test, auto-detect, channel scan with thumbnails, import with AI on), cloud (UID) recorders through the maker's PC viewer with Reconnect, camera list with status, AI toggle and each camera's AI state (analyzing, motion, waiting for motion), motion events, looks and today's AI calls, tokens and cost, a live preview (main stream) beside the name when editing a camera, AI frames from sub/main stream or recorder snapshots, detection settings per camera (mode, motion threshold, motion sensitivity, heartbeat, minimum confidence, double-check, frame width), Record on this PC per camera, ONVIF discovery, RTSP/MJPEG/snapshot/window/file/test-pattern sources |
| Sidebar | The site button, the pages, and at the bottom the account block with the signed-in user's name, *My account* (name, email, password, signed-in devices) and *Sign out*, and the version the server is running (`VERSION` in `server/config.js`: `package.json` as read at start; the build is in its tooltip). It always comes from the server, see *Automatic updates* |
| Settings | Per site (see *Sites are independent*): AI models, notifications and alert clips; for the whole server: the rest. AI models (key, default and text model, up to 20 AI agents with their own model, cameras and calls at once, a note on what each setting affects) and cost controls, notifications (browser, webhook, Telegram with snapshot; *Send test alert* goes to the saved channels whatever the minimum severity and says what each one answered; the browser permission button shows Allowed/Blocked and, when blocked, how to unblock in the browser's site settings, since a page cannot ask again), sites (add as many as you like; "Move to…" moves a site's DVR/NVRs, cameras, alerts, cases, AI history, people with their face sightings and alert rules (limited to the moved cameras) into another site; any site can be deleted, the last one too, and deleting it (after a confirmation) deletes everything of it: its settings, alert rules and watchlists, its DVR/NVRs and cameras, alerts with their frames and clips, cases, AI history, people and face sightings, and recordings on this PC (`server/purge.js`; data left by a site deleted before this goes at the next start); a new install starts with one "Main site"), local storage folder (usage per subfolder, move with progress), alert video clips (on/off, alert clip length, seconds before the alert, extended video on/off and length, stream, days kept), security (sign-in settings: registration, password rule, session timeout, lockout, email verification, default role, invitations, mail server), theme. A user sees only the sections their permissions cover |

| Admin Panel | Below Settings, for users with a `users`, `roles` or `security` permission. Dashboard (users by status, roles, recent sign-ins, security events), Users (create with a password or an invitation, edit, roles, camera access, suspend, reactivate, reset password, end sessions, delete; search, filters, pages), Roles (create, edit, rename, duplicate, delete with reassignment), Permissions (the role × permission matrix), Security & audit logs (filter by kind, user, text), System (the server's health, drawn again every 10 s: what needs attention, CPU, memory, disk, thread delay, video streams, network, browsers, a chart of the last hour, streams by use with the ones not delivering and why, AI calls and cost per site today, problems reported by browsers; see *System health*) |
| Ask AI | Drawer on every page: ask about one camera (sends the live frame) or the whole site (uses recent observations and alerts) |

## Costs and limits

- **Monitoring** (**Settings → AI models → Monitoring**, `settings.analysis`, per site) is the one place that sets
  how every agent watches the site's AI cameras. Mode: **Continuous** (`motionGate: false`: every camera at every
  interval, moving or not) or **On motion** (`motionGate: true`: the AI is called only while the picture moves; a
  still camera makes no call unless a heartbeat is set). **Analyze every** (`defaultIntervalSec`, 5 s at least) is the interval of all cameras; *Interval
  applies to → Each camera's own interval* (`cameraIntervals: true`) lets a camera's own value from its edit
  dialog come first (`camDetect` in `server/db.js`, `aiInterval` in `public/js/core.js`). On upgrade a
  site whose AI cameras had differing intervals keeps them (`cameraIntervals: true`). **Cameras without an alert
  rule** (`noRuleIntervalSec`, 30 s) is the interval of a camera no rule is watching at the moment; **Motion
  threshold** (`motionThreshold`, default 0.5) is the percent of the picture that must move (a site upgraded from
  the older gate, which counted picture noise as motion, starts at 0.5 unless its value was lower: `motionGateV`);
  **Motion sensitivity** (`motionSensitivity`: low, normal, high) is how strongly a part of the picture must change
  to count as moving; **Heartbeat** (`heartbeatSec`, 0 = off, else 30 s and up) has a still camera looked at
  that often anyway. On upgrade every existing site is put on motion with the heartbeat off, once
  (`motionOnlyV`). The card names the cameras that have detection settings of their own. **Fast first look**
  (`fastFirstLook`) is described under AI worker above.
- **Detection settings per camera** (**DVR / NVR & Cameras → Edit → Detection settings for this camera**,
  `camera.ai.detect`): monitoring mode, motion threshold, motion sensitivity, heartbeat (0 = none), minimum confidence (no rule alerts on this
  camera below it; it raises a rule's own, never lowers it), double-check on or off, and the frame width sent to
  the AI. Each one left empty follows the site's Monitoring setting. `camDetect` in `server/db.js` is the one place
  they are read, at every frame, so a change applies at once (a new frame width restarts that camera's AI stream).
  After a save the page says when the camera has AI on but is not analyzed, and why.
- Each AI camera makes at most `86400 / interval` calls a day (exactly that in continuous mode); on motion, the
  motion gate skips unchanged scenes, quiet and rule-less cameras are looked at less often (see AI worker), and a still camera costs nothing (or one call per heartbeat, when one is set). Real spend is in **Analytics → AI usage**; the calls, tokens and cost of each camera (its looks, second looks and plate close-ups: `siteUsage.byDay[day].cams`, `track` in `server/openrouter.js`) are in the Analytics *Cameras* table and, for today, in the camera list. Agents change
  which model answers, not how many calls are made. *Double-check alerts* adds one call per rule match that
  would alert (never more than one per rule cooldown, and none while a rejected match is held back).
- How many cameras one agent keeps on time: about `calls at once × interval ÷ seconds per call` (for example
  2 × 20 s ÷ 5 s = 8 cameras). Add agents or raise calls at once for more; free models have their own rate limits.
- Counts in Analytics are per analyzed frame (a person in several frames counts several times): use them for
  trends, not exact visitor numbers.
- Vision-model boxes are approximate; detection quality depends on the model you pick.
- Remote viewing uses the store's upload. With go2rtc a tile costs about the recorder's own bitrate (sub-stream
  typically 0.3–1 Mbps, main 2–6 Mbps); JPEG tiles cost about 4–6 Mbps. Grid tiles play the sub stream (SD) unless HD is picked in the grid's
  toolbar; a double-clicked (focused) tile plays the main stream. Set the recorder's streams to H.264 so every browser can use the relay.
- AI from a remote recorder: an RTSP AI camera downloads its stream continuously (the sub-stream bitrate, plus a
  second session next to live view); with recorder snapshots it downloads one JPEG every 5 s (typically
  50–300 KB, so roughly 0.1–0.5 Mbps per channel).
- Alert video clips of an RTSP camera cost nothing extra while its AI reads the stream the clips are cut from (the
  default, both the sub-stream): the pre-roll is the camera's compressed video from the AI's own connection, kept in
  memory (about 15–100 MB per camera) without decoding. With the AI on one stream and the clips on the other, the
  clips' stream is a second connection to the recorder (its bandwidth all the time; a `rec` pipeline that only
  copies, a few percent of a CPU core). A source that is not RTSP keeps its `sub` or `main` JPEG pipeline running
  for the pre-roll (one ffmpeg that decodes all day and up to 450 MB of memory per camera on the main stream, 2 GB
  for all cameras together). Every alert costs CPU for a few seconds (decoding its seconds and H.264 encoding) and takes about 3–10 MB per 30 s of HD video on the
  local storage folder (an alert clip plus its extended video: up to 90 s per alert), less from the sub-stream (the default). With *Seconds before the alert* 0 and the extended video off no pre-roll buffer is kept at all: a clip then starts when its alert is raised.
- Face recognition costs CPU, not money: a 1280x720 frame takes about 100 ms of one core without faces and about
  250 ms with one (most of it JPEG decoding and image work in JavaScript; the models take about 30 ms), so 13 cameras
  at one frame per second need 2-3 worker threads. Lower *Frames per second* or use the sub stream on a small PC. It needs faces of 40+ pixels:
  a camera close to the door or counter at its main stream. Matching accuracy depends on angle, light and
  resolution: check watchlist alerts before acting on them.
- Face recognition is biometric data, regulated in many places (for example Illinois BIPA, Texas CUBI, NYC Admin.
  Code 22-1201 signage). Check your local law before turning it on and post any notice it requires.

## Local storage

Everything the app records goes into one **storage folder** on the PC running it, chosen in **Settings → Local
storage** (`server/storage.js`; default: `DATA_DIR`, that is `data/`). One subfolder per kind (`STORAGE_LAYOUT` in
`server/config.js` is the one list):

| Subfolder | Contents |
|---|---|
| `database/` | `db.json` (sites, each site's settings and AI usage, users, roles, sessions and sign-in settings, recorders, cameras, rules, alerts, cases, plates, audit log), `observations.json` (AI frame descriptions), `faces.json` (face recognition), each with a `.bak` of the previous save |
| `images/` | AI-analyzed frames and alert snapshots (`<camera>/<time>.jpg`, served at `/frames/`), face crops (`faces/<person>/`) |
| `videos/` | Alert video clips (`<camera>/<time>.mp4`, see *Alert video clips*) |
| `models/` | Face recognition models, downloaded on first use |
| `logs/` | The server's console output, one file a day (`server-YYYY-MM-DD.log`), kept 30 days |

- **Saving**: every file is written to a temporary name, flushed to disk and renamed into place
  (`writeFileAtomic`), so a crash or power cut leaves the old file or the new one, never half of one. Images never
  replace an existing file (a name already taken gets `-1`, `-2`...). Database changes are saved within 0.4 s
  (observations within 5 s, faces within 2 s) and on exit; a failed save (disk full, drive removed) keeps the data
  in memory and retries every 10 s. Settings and camera saves are written before they are confirmed (see *One way
  to save*): a failed write there is reported and undone.
- **Reading**: a damaged JSON file is renamed to `<file>.corrupt-<time>` (never overwritten) and its `.bak` is
  loaded instead; a file that exists but cannot be read stops the start, so it is never saved over.
- **Changing the folder** (Browse lists the folders of that PC): the card shows the current folder, and the
  *New folder* box starts with it as an editable value. The new folder must be writable, outside the app
  folder (a new version of the app replaces it) and outside the current storage folder, with enough free space. The files are copied
  in the background (each to a `.part` file, size checked, then renamed; never over an existing file) while the
  cameras keep running. The switch then copies the files saved meanwhile, writes the database to the new folder,
  checks it and records the choice in `data/storage.json`, without a restart. If any step fails, the copies are
  removed and the app stays on the old folder. The old copy is kept unless *Remove the files from the current
  folder* is ticked; then only files whose copy has the same size are removed.
- A folder that already has storage subfolders with files is never overwritten: **Use the data in that folder**
  switches to it at the next start (nothing copied), **Move the current data there** first moves its subfolders
  into `replaced-<time>/`. A folder another running copy of the app uses (`.owner.json`) is refused.
- `data/` itself keeps the files the app and its scripts look for there: `server.pid`, `go2rtc.*`,
  `app.log` and `storage.json`. If the storage folder is missing at start (a disconnected
  drive), the app does not start rather than starting empty: reconnect the drive or delete `data/storage.json`.
- Data from before the subfolders existed (`data/db.json`, `data/frames/`...) is moved into them at the first start.
  An older version of the app (from before this) does not find it there.

## Security

- Camera/recorder passwords and API keys are stored in `database/db.json` in the storage folder and never sent to
  the browser (masked as `***`). Protect the storage folder and `data/`.
- **Everyone signs in.** There is no open access, on the local network either. Each person has a user account;
  passwords are stored as salted scrypt hashes (`hashPassword` in `server/auth.js`), never in clear.
- **First administrator.** While no administrator account exists the console shows *Create the administrator
  account* (user name, email, password twice). It asks for proof of ownership (`setupState` in
  `server/accounts.js`): the PIN or password the server had before user accounts (or `APP_PASSWORD`) when there is
  one; nothing from this computer or the local network on a new install; otherwise the **setup code** the server
  prints in its log at start. Once an administrator exists, setup is closed for good. No account or password is
  built into the app.
- **Lost administrator password.** Create an empty file `reset-admin.txt` in the app folder (`DATA_DIR`) on the
  server. The server deletes it, prints a new setup code in its log and for 30 minutes accepts it on the setup
  screen, which then creates an administrator or gives an existing account a new password and the Administrator
  role. It goes to the security log.
- **Roles and permissions** (`server/permissions.js` is the one catalog). A permission is `<module>.<action>`:
  modules cameras, live, recordings, ai, alerts, events, cases, watchlist, analytics, notifications, settings,
  users, roles, security; actions view, create, edit, delete, manage (everything in the module), configure. A role
  is a set of permissions; a user has one or more roles and gets the sum. Built in: **Administrator** (everything,
  cannot be changed or deleted), **Operator** and **Viewer** (editable). A role in use is deleted only by moving
  its users to another role.
- **Camera access.** Each user has all cameras, whole sites, or single cameras (`access` on the user). Cameras
  outside it, with their live video, frames, clips, alerts, AI findings, plates and people, do not exist for that
  user: lists leave them out and a direct request answers 404. Things that belong to a whole site (its rules,
  settings, watchlists, recorders) need the whole site.
- **The server decides.** Every API route names the permission it needs in one table (`ROUTES` in `server/api.js`;
  a route missing from it is closed to everyone) and `server/admin.js` guards its own; handlers filter by camera
  access; the event stream, the video WebSockets, `/frames` and `/clips` check the same. The pages hide what a
  user may not use (`can`, `PAGE_PERMS`, `CONTROL_PERMS` in `public/js/core.js`, from the permissions the server
  sends), which is convenience only. `/api/status` lists pipelines, tracks and AI workers of the user's cameras
  only. A `/frames` or `/clips` path with a `.` or `..` part or a hidden separator is answered 404, so the folder
  that is checked is the folder that is served.
- **Input is checked on the server.** An alert's status (`open`, `resolved`) and verdict (`safe`, `suspicious`)
  and a case's status (`open`, `closed`) and type (`report`, `investigation`, `suspect`) take only those values
  (400 otherwise); a list's `limit` is a positive number or the list's default; a body that is not JSON is
  answered 400; the video WebSocket ignores every message that is not a subscription.
- **No privilege escalation** (`server/admin.js`): nobody but an administrator can give the Administrator role,
  touch an administrator's account or change roles that hold more than they do; a user manager can only give
  roles, permissions and camera access they have themselves, and cannot change their own roles; the last active
  administrator cannot be deleted, suspended or demoted.
- **Sessions.** A random 32-byte token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` over https); the database
  keeps only its SHA-256. A session ends after the idle timeout (60 minutes by default; the page's own polling
  does not count as activity) or, with *Keep me signed in*, after 30 days. Suspending or deleting a user, a
  password change or reset, and *Sign out other devices* end sessions at once, open pages and video included.
  Requests that change something are refused when they name another website as their origin.
- **Wrong passwords.** An account locks after 5 wrong tries for 15 minutes (both in Settings; an administrator can
  unlock it with *Reactivate*). Besides that each device waits 30 s after 5 wrong tries, then twice as long after
  each further one (up to 1 h), and from the internet there are at most 20 wrong tries per 10 minutes in total;
  these reset when the app restarts. Sign-in and *Forgot password* answer the same whether the account exists.
- **Suspension.** A suspended user cannot sign in and is signed out everywhere until reactivated.
- **Registration, invitations, email** (Settings → Security, `settings.auth`): public registration is off by
  default; a self-registered account gets the default role (never Administrator) and no cameras until an
  administrator gives access. Password reset, email verification and invitations use one-time links (stored
  hashed, expiring) sent through the mail server set there (`server/mail.js`); without a mail server the
  administrator who asked gets the link to hand over. Links use the *Public address* setting.
- **Security and audit log** (Admin Panel): sign-ins and sign-outs, failed sign-ins, lockouts, user, role and
  permission changes, suspensions, password changes, settings changes and the operators' activity, each with the
  user and address; the newest 5000 are kept.
- **Browser protections**: every answer says `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`
  (no other website can show the console inside its own page) and `Referrer-Policy: same-origin`
  (`server/index.js`); on a rented server Caddy adds `Strict-Transport-Security` (https only, for a year).

## Access from anywhere (Cloudflare Tunnel)

The server needs ffmpeg, a long-running WebSocket and a disk, so serverless hosts (Vercel, Netlify) and shared
web hosting cannot run it. Run it on a rented Linux server (*Run on a rented server* below; the DVR/NVR must be
reachable from the internet) or on an always-on PC — ideally one on the same network as the DVR/NVR — published
with a Cloudflare Tunnel, which gives an `https://` address without opening router ports:

```powershell
winget install --id Cloudflare.cloudflared -e
npm start
npm run tunnel
```

`npm run tunnel` prints a `https://….trycloudflare.com` address. It is temporary: it changes every time the
tunnel restarts. For a permanent address, use a domain in a free Cloudflare account: in **Zero Trust → Networks →
Tunnels** create a *Cloudflared* tunnel, add a public hostname (for example `cameras.example.com`) with service
`HTTP` → `localhost:8080`, and run it yourself with `cloudflared tunnel run --token <token>`. Create the
administrator account first, and set **Settings → Security → Public address** to the tunnel's address so emailed
links lead there.

The app does not install itself on a PC or set up the tunnel: there is no installer, no tunnel page and no
Updates page in Settings. It updates from git (next section).

## Automatic updates (after `git push`)

A `git push` to the branch a copy follows (its upstream, normally `origin/main`) reaches that copy and every
browser that has the console open, on a PC, tablet or phone, within about a minute, with nothing to click.

- **Every push is a new version**: the version is `package.json`'s `version` and nothing else. A git hook
  (`scripts/hooks/pre-commit`, which runs `scripts/bump-version.js`) raises its patch number by one, in
  `package.json` and `package-lock.json`, on the first commit made since the last push: when the version is not
  yet higher than the one on the branch's upstream (for a branch that was never pushed, the remote's main branch).
  Later commits before the push leave it alone, so each push carries exactly one new version; a version raised
  by hand (a new minor or major) is kept. Git uses the hook in a clone once `core.hooksPath` points at
  `scripts/hooks`: `npm install` sets it (`prepare` in `package.json`; without git, as in the Docker image, it
  does nothing). A commit made with `--no-verify`, or on GitHub's website, gets no bump.

- **A copy run from a git clone** (`npm start`; `server/deploy.js`): every minute the app runs `git fetch`. When
  the upstream commit is not the one it started on, it fast-forwards the clone to it (`npm install` when
  `package-lock.json` changed), checks the server files for syntax errors (`node --check`; on an error the old
  code keeps running) and restarts: a new copy of the server is started and the old one ends (`restart` in
  `server/index.js`). The clone the pushes come from is already at that commit, so it only restarts. Commits
  that are not pushed change nothing. The restarted server no longer belongs to the terminal that started the
  first one; its output is in the storage folder's `logs/`. A clone with local commits or changes that cannot be
  fast-forwarded stays as it is (the log says why). Off with `AUTO_UPDATE=0`, under `npm run dev` (`node --watch`
  restarts on changed files itself) and without a `.git` folder or an upstream branch. The repository must be
  readable without a prompt (public, or with saved git credentials).
- **A rented server (Docker)**: the container has no git, so `scripts/setup-server.sh` sets up a systemd timer on
  the host (`dfs-camera-update.timer`) that runs `setup-server.sh --auto` every minute: `git fetch`, and on a new
  commit a fast-forward, a backup of the database, `docker compose up -d --build` and the health check (see *Run
  on a rented server*: *Backup before every update*, *Going back after an update*). `AUTO_UPDATE=0` in `.env` and
  running the script again removes the timer. Log: `journalctl -u dfs-camera-update`.
- **Browsers** (PC, tablet, phone): the server is the one source of the version. It says what it runs, `VERSION`
  (`package.json`) and `BUILD`, a fingerprint of `package.json`, `server/` and `public/`, both read at start
  (`server/config.js`), at `GET /api/version` (open without signing in, so the sign-in screen checks it too) and
  in the `hello` event that opens every event stream (`/api/events`). A page knows its own build from the address
  its code was loaded from and compares the two (`public/js/update.js`); on another build it loads the new one by
  itself, on the page of the console it is showing and at the same scroll position.
  - **No stale files** (`server/web.js`): the page (`/`) is sent `no-store` and names its style sheet and script
    under `/b/<BUILD>/`. The scripts import each other by relative paths, so every file of a build has that build
    in its address: a new build is a new address for all of them, and those answers are `immutable` (kept for a
    year, never asked for again). Another build's address and the plain paths (`/js/app.js`, for a page cached
    before this) get the current files as `no-cache`. Every `/api` answer is `no-store`. An update is loaded from
    `/?v=<BUILD>`, an address no cache has seen; the page takes `?v` off the address bar again.
  - **When it is checked**: when the event stream connects (a new version starts with a restart, which ends every
    stream, so every open page connects again and gets `hello`), once a minute, and the moment a page is used
    again: shown after being in the background, restored by the back button (`pageshow`), back online, or focused
    (`onWake`). A phone's browser freezes a background page and its stream without an error, so the server's ping
    is an event (`ping`, every 25 s) and a page that got nothing for 70 s opens a new stream and loads the alert
    count and status again (`checkStream` in `public/js/app.js`).
  - **Nothing is lost**: an update waits while a form has unsaved changes or a save is on its way (in a
    background tab too), and, while the page is on screen, for an open dialog, the Ask AI drawer, typing in the
    last half minute, fullscreen video and a playing alert clip (`working` in `public/js/app.js`). It says so with
    an *Update now* button and loads after 10 minutes at the latest. Camera setup, settings and layouts are on the
    server or in the browser's storage, so a load changes none of them; live tiles connect again by themselves.
  - **No service worker**: the app has none and no web app manifest, so there is no offline copy that could
    answer with old files; a page added to a phone's home screen is the same page. A service worker registered
    for the address by something else is removed, with its caches, when the page starts.
  - A page that was loaded for a build and still got other code (a cache between it and the server) says so and
    asks again every 5 minutes instead of loading in a loop.

  The stream reconnects after the restart, also when a proxy answered for the stopped server. Sessions are kept in the
  database (`sessions` in `db.json`, keyed by the SHA-256 of the cookie's token), so a restart signs nobody out.

## Run on a rented server (Docker)

For a console that does not depend on a PC staying on: a Linux server (Ubuntu or Debian) with Docker. The
recorders must be reachable from the internet (a public hostname or IP with the RTSP port forwarded, see
*Connecting from outside the store* on the recorder form); cloud (UID) recorders and window capture need Windows
and do not work there.

**The server saves alert clips only**, like every install: there is no around-the-clock recording.

**Size it by the cameras.** An AI camera downloads the stream its AI reads all day (a sub-stream 0.3–1 Mbps, a
main stream 2–6 Mbps) and decodes only its keyframes (a few percent of a CPU core); its alert clips come from the
same connection (see *Alert video clips*). Face recognition decodes its stream once a second. Clips take about 3–10 MB per 30 s in HD (an alert clip plus its extended video: up to 90 s per alert), less from the sub-stream.
**Admin Panel → System** shows what the server really uses (see *System health*).

**Clips stay 30 days.** The image sets `CLIP_DAYS=30` (`CLIP_DAYS_LOCK` in `server/config.js`, used by `clipDays` in
`server/clips.js`): each clip is deleted 30 days after its alert, and *Keep clips* in Settings is shown read-only.

```bash
git clone https://github.com/mobil3801/dfs-camera-monitoring.git /opt/dfs-camera
cd /opt/dfs-camera
bash scripts/setup-server.sh
```

`scripts/setup-server.sh` installs Docker when it is missing, asks for the address, the store's time zone, the
storage folder and a setup password (`APP_PASSWORD`), writes them to `.env` (readable by root only), turns the
firewall on, backs the database up, and runs `docker compose up -d --build`. Point the domain's DNS A record at the
server first; without a domain the script offers `<server-ip>.sslip.io`.

- **Firewall**: the script lets in SSH (the ports `sshd` listens on) and the web ports (80, 443) in `ufw` and
  turns `ufw` on when it is off, so nothing else on the server can be reached from the internet. `FIREWALL=0` in
  `.env` leaves the firewall alone (a server that runs other things as well). The app's own port is never published.
- **Backup before every update**: each run (the automatic update too) first packs `database/db.json`,
  `faces.json`, `observations.json` and `.env` into `<STORAGE_PATH>/backups/<time>-before-<commit>.tar.gz`
  (readable by root only; the newest 14 are kept). Images and clips are not in it: an update does not touch them.
- **Going back after an update**: `bash scripts/setup-server.sh --rollback` runs the build that ran before the
  last update (each update keeps it as the image `dfs-camera-app:previous`) and stops the automatic updates, which
  would bring the newer build back within a minute. To put a database backup back as well:
  `docker compose stop app && tar -xzf <backup> -C <STORAGE_PATH> database && docker compose start app`. When a
  fixed version is on GitHub, `git pull && bash scripts/setup-server.sh` updates to it and turns the automatic
  updates on again.
- **Memory limit**: `APP_MEMORY` in `.env` (the script sets it once, to three quarters of the server's memory) is
  the most the app and its ffmpeg programs may use (`mem_limit` in `docker-compose.yml`): a fault that eats memory
  then restarts the app instead of taking the whole server, its SSH access included, down with it. `0` = no limit.
- **It keeps running**: Docker starts both containers at boot and restarts one that stops (`restart:
  unless-stopped`); the image's health check asks the app every 30 s, and the script waits for it after an update;
  on a stop the app gets 30 s to save its database; container logs are capped at 100 MB each.
- `Dockerfile`: Node.js 26 on Debian 13 (`node:26-trixie-slim`), the app, Debian's ffmpeg 7.1 (`FFMPEG_PATH=/usr/bin/ffmpeg`: the `ffmpeg-static` Linux build crashes when it looks up a hostname, so a recorder addressed by name never connected) and go2rtc for Linux in `bin/`. Everything
  the app keeps is in `/data` (`DATA_DIR`), mounted from `STORAGE_PATH` on the server (default `/srv/dfs-camera`).
- `docker-compose.yml`: the app and Caddy (`Caddyfile`), which serves `https://<DOMAIN>` with a certificate it
  gets and renews itself and passes requests (WebSockets included) to the app. A second name can lead to it:
  the script asks for it, or add `REDIRECT_FROM=www.example.com` to `.env` (its DNS must point at the server too)
  and run the script again; that name then redirects to `https://<DOMAIN>`. The app's image has a fixed name (`dfs-camera-app`). The app's own port is not published, so every
  outside request needs a sign-in. The first visit asks for `APP_PASSWORD` from `.env` to create the administrator account; after that it is not used.
- **Time zone**: `TZ` in `.env` must be the store's (alert times use local time).
- `Caddyfile`: besides https, Caddy compresses what it sends (zstd or gzip: the console's scripts and the API's
  JSON shrink to about a fifth on a phone's connection); not the event stream `/api/events`, whose events must
  leave at once. An update that changes the `Caddyfile` restarts Caddy (the script compares the file with the one
  the running Caddy has; https is away for a few seconds).
- **Update**: by itself within a minute of a `git push` (see *Automatic updates*); by hand with
  `git pull && bash scripts/setup-server.sh` (keeps `.env` and the data, backs the database up, rebuilds, restarts).
  **Logs**: `docker compose logs -f app`.
- **Bring the data from a PC**: stop the app on the PC, then copy the storage folder's subfolders (not `logs/`, and not an old `recordings/` folder: nothing reads it) into the server's storage folder before the first start,
  for example from PowerShell in the storage folder:
  `tar -cf - database images videos models | ssh root@<server> "mkdir -p /srv/dfs-camera && tar -xf - -C /srv/dfs-camera"`.
  Do not copy `data/storage.json`: on the server the storage folder is `/data` itself.

## Project layout

```
server/
  index.js          HTTP server, WebSocket video multiplexer, /live upgrade routing
  web.js            The console's own files: the uncached page, its files under the running build's address (/b/<BUILD>/), cache rules
  relay.js          go2rtc manager and /live bridge (smooth live video)
  zip.js            Zip reader for the viewer downloads
  api.js            REST API and its permission table (`ROUTES`: what each route needs; a route not listed is closed) (sites, recorders, cameras, rules, alerts, search, ask, cases, plates, vehicles, faces, analytics, settings, storage)
  stream.js         ffmpeg pipelines (JPEG frames, and an RTSP camera's own compressed video for alert clips), source resolution, one-shot frame grabs, HTTP snapshots (Basic/Digest)
  brands.js         DVR/NVR stream and snapshot URL templates (single source of truth for URLs)
  onvif.js          WS-Discovery and ONVIF media profiles / stream and snapshot URIs
  analyzer.js       AI worker (staged detection: motion gate, retry of a failed look, fast first look, second look with rejection memory) and its AI agent pool, prompt, observations, rule alerts, plate reading and watchlist, retention cleanup
  alerts.js         Alert records and their snapshots, shared by the analyzer and face recognition
  clips.js          Alert video clips: pre-roll buffers (compressed video cut at keyframes, or JPEG frames), record around an alert, alert clip and extended video, encode to MP4, marks timeline, retention
  track.js          Tracked marks (cash): follow AI marks between looks, report movements, marks timeline for clips
  faces.js          Face recognition: model download, camera feeds, matching people, face watchlist alerts, retention
  purge.js          Deleting a site deletes everything of it: settings, rules, plates, alerts, clips, cases, observations, people
  face-worker.js    Face worker thread: YuNet face detection, alignment, SFace signatures, face crops (onnxruntime-node)
  openrouter.js     AI client: chat() for every AI call (an identical call in flight is shared), OpenRouter calls, merged model list, usage tracking
  shared.js         once(): one piece of work per key for everyone who asks (calls in flight are joined, some results kept a while)
  providers.js      Direct AI providers: OpenAI-compatible, Google Gemini, Anthropic Claude (@anthropic-ai/sdk)
  motion.js         JPEG decode/encode, the AI's motion gate (background, per-cell noise, clusters, sensitivity), snapshot downscaling, near-black share (jpeg-js); gray picture sizes
  viewer.js         Cloud (UID) recorders: install, start, log in and keep the maker's PC viewer window usable
  wincap.js         Window capture: one shared PrintWindow helper per window title, frames to the window cameras
  events.js         Server-Sent Events to every browser (AI results, the newest result per camera on connect, 'config' changes, the running build and version in `hello`, a `ping` event the page watches), webhook and Telegram notifications
  metrics.js        System health: the server's own measurements every 10 s, the last hour, warnings, problems reported by browsers (Admin Panel > System)
  deploy.js         Automatic update after a git push: fetch, fast-forward, syntax check, restart
  auth.js           Password hashing, sessions, who a request is and what it may do and see (permissions, camera scope), lockout and wrong-guess limits
  permissions.js    The permission catalog (modules × actions) and the built-in roles: the one list server and pages use
  accounts.js       Sign-in, sign-out, first administrator setup and recovery, registration, password reset, email verification, invitations, My account
  admin.js          Admin Panel API: users, roles, sign-in settings, security and audit log, system health, with the rules against privilege escalation
  mail.js           Small SMTP client for account emails (reset, verification, invitation)
  instance.js       One server per data folder (data/server.pid), shared process-name lookup
  rules-catalog.js  Default alert rules and their visual criteria and tracked objects (RULE_GUIDES)
  zones.js          Alert rule zones per camera: validation, outlines on the frame the AI gets, the rule's zone text
  image-worker.js   Worker thread for image work off the main thread: zone outlines (zones.js drawZones)
  storage.js        Local storage folder: atomic writes, damaged-file recovery, moving the folder, daily logs, folder browser
  db.js, config.js  JSON stores and defaults; paths, storage layout
scripts/
  get-go2rtc.ps1    Downloads go2rtc into bin/ (npm run get-go2rtc)
  bump-version.js   One version bump per push: raises the patch version on the first commit since the last push
  hooks/pre-commit  Git hook that runs bump-version.js (git config core.hooksPath scripts/hooks, set by npm install)
  setup-server.sh   Rented Linux server setup: Docker, .env (address, time zone, setup password, memory limit), firewall, database backup, docker compose up, update timer, --rollback
  viewer-window.ps1 Window helper for viewer.js: list windows, restore, fill the login screen, check signatures
  window-capture.ps1 Window capture helper for wincap.js: PrintWindow frames of one window as JPEGs
Dockerfile, docker-compose.yml, Caddyfile, .dockerignore   Rented Linux server: app image and the app + Caddy (https) stack
test/
  auth.test.js      Accounts and access control end to end, on a spare port with an empty data folder (npm test)
  update.test.js    The server's version and build at /api/version and in the stream's hello, the uncached page with build addresses, cache rules per address, the ping event (npm test)
  clips.test.js     Alert clips from the camera's own compressed video end to end, on a local RTSP server (go2rtc; skipped without it): one connection for the AI and its clips, a clip that starts before its alert, has its length and plays; and the cut at keyframes (npm test)
  engine.test.js    The central AI engine end to end, with a stand-in AI provider that counts calls: AI calls with no browser and with six, identical results in every browser, shared Analyze now, settings reaching every browser (npm test)
public/
  index.html, css/app.css
  js/core.js        Helpers, state, API client, permission checks (`can`, `PAGE_PERMS`, `CONTROL_PERMS` hide what a user may not use), actions, modal/toast, charts, AI box drawing
  js/video.js       Video tiles: relay (MSE) player and JPEG WebSocket client
  js/app.js         Shell, router, SSE (with a watchdog for a dead stream), Ask AI drawer, when an update has to wait (`working`)
  js/update.js      Staying on the server's version: this page's build, the checks (stream, timer, back in use), the safe load of a new build
  js/auth.js        Sign-in screens (setup, sign in, register, forgot password, emailed links) and the My account dialog
  js/pages/*.js     One module per page (grid.js is the shared camera grid)
```
