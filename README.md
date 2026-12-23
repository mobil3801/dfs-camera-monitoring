# DFS Camera Monitoring

An AI security camera monitoring console for one or more sites. It connects to DVRs, NVRs and IP cameras
(RTSP, ONVIF, brand URL templates, HTTP MJPEG/FLV/snapshot), shows live grids in the browser, and uses the vision
model you pick from any AI provider you add a key for ([OpenRouter](https://openrouter.ai), an OpenAI-compatible
server, Google Gemini or Anthropic Claude; none is the default) to describe scenes, raise alerts from plain-language
rules, search past footage by description, and answer questions about the cameras. Face recognition runs
locally on the server: it lists everyone the cameras see and alerts on a face watchlist. A person detector on the
server, also local, keeps the AI from paying for movements in an empty view and follows the people in view: how
long they stay or stand still, whether they fall or scuffle, and (with a pose model) whether a hand that reached out
goes to a pocket or the waist. On the cameras of a cash rule it also finds every hand and the bank notes in it
about once a second, draws them on the live picture and the alert clips, and tells the AI.

Alerts are handled the way a loss-prevention team works: someone says they are on one, keeps it as evidence (it
then outlives the 31 days alerts are kept) and gathers alerts into one case. Reports shows how the alerts of a
period were handled, by rule, camera, shift and day, and what needs attention. A POS feed ties the store's register
transactions to the cameras that see each register: the AI is told those transactions when it looks at such a
camera, and a no sale, a void or another exception gets that camera a look at once.

The layout follows the Lookout/Spacture-style console: left rail (Monitor / Investigate / System), widget
dashboard, live view, playback of decided alerts, alerts with snapshot and verdict, AI search, case
management, reports, watchlist, faces, vehicles, analytics, alert rules and settings.

## Quick start

The live system runs on a rented Linux server (*Run on a rented server (Docker)* below); nothing runs on a PC.
A copy on a computer is for development and tests only:

```powershell
npm install
npm start
```

Open http://localhost:8080 and create the administrator account (see *Security*). Requirements: Node.js 20+ (the `ffmpeg-static` package downloads its own ffmpeg
binary during `npm install`; if your npm blocks install scripts, run `npm install-scripts approve ffmpeg-static`
and `npm rebuild ffmpeg-static`). The server's own models (the person check, the pose and hand models, the plate reader,
face recognition) run on OpenVINO (`openvino-node`, Apache-2.0): its install script downloads the OpenVINO runtime
for the system (about 100 MB, from storage.openvinotoolkit.org), so it is allowed in `allowScripts`; if your npm blocks
it, run `npm rebuild openvino-node`. OpenCV is `@techstark/opencv-js` (WebAssembly, nothing to build). See
*Detection engine*.

For smooth live video, also run `npm run get-go2rtc` (Windows; on other systems put the go2rtc binary in `bin/`
or on `PATH`) and restart. Without it, live view still works with JPEG frames.

1. **DVR / NVR & Cameras → Add DVR / NVR** (also on **Live View**): enter the recorder's address (IP, hostname or
   DDNS name), its user and password, and press **Connect and find cameras**. The server finds the open ports, the
   brand's stream format (or ONVIF) and the number of channels itself, for any make of DVR, NVR or IP camera, saves
   the recorder and shows its channels. (**Set up by hand** gives the whole form: brand, ports, URL templates,
   **Test connection**, **Save and scan channels**.) Import the channels that show video (the AI analyzes them once they are ticked in an enabled alert rule, step 3). No hardware
   yet? Use **Add a test-pattern camera** (test patterns are hidden from every camera view and picker once a real
   camera is on; DVR / NVR & Cameras still lists them). For a recorder reached over the internet (port forward,
   DDNS), also enter its **HTTP (web) port** and forward it too: the AI then follows the cameras over HTTP whenever
   RTSP cannot be reached (see *AI over remote DVR/NVR links* below).
2. **Settings → AI models**: under **AI providers**, paste the API key of the provider you want (OpenRouter,
   OpenAI-compatible, Google Gemini or Anthropic Claude; a new site has no provider and no model) and save. Then pick
   the **default vision model** from the dropdown, which lists only the models of the providers that have a key and is blank while no provider has one (it
   asks whether the AI agents should use it too), **Test the default model**, save. The **AI agents** need no
   setting up: each alert rule you turn on is one, with a sub-agent for each camera ticked in it (see *AI agents*
   below).
3. **Alerts** (Manage Alerts): open a rule with **Configure**, tick the cameras it should watch and turn it on, or
   write your own ("A person is carrying a gas can away from the pumps"). The rules are the only AI switch: the AI
   analyzes a camera only while an enabled rule has it ticked, and makes no call for any other camera.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address (use `127.0.0.1` to keep it local) |
| `HUB_KEY` | | Set by a console on a server it installed: the app then runs as a **site server** (one site, no accounts and no pages, every request checked against this key; see *Site servers*). Never set it by hand |
| `TLS_CERT`, `TLS_KEY` | | Certificate and key files: the app then answers over https by itself (a site server, which has no Caddy in front) |
| `DATA_DIR` | `./data` | The app folder (start lock, go2rtc files, `app.log`, `storage.json`); also the storage folder unless **Settings → Local storage** picks another (see *Local storage*) |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | Any OpenAI-compatible endpoint (proxy, gateway, local mock) |
| `APP_PASSWORD` | | Asked for once, as proof of ownership, when the first administrator account is created (see *Security*); not used after that |
| `FFMPEG_PATH` | the `ffmpeg-static` package's binary | The ffmpeg every module runs (`FFMPEG` in `server/config.js`); the Docker image sets Debian's `/usr/bin/ffmpeg` |
| `GO2RTC_BIN` | `bin/go2rtc(.exe)`, then `PATH` | go2rtc binary for smooth live video |

## How it works

```
DVR / NVR / IP camera ──RTSP──► go2rtc (127.0.0.1) ──fMP4──► WebSocket /live (one per tile) ─► browser <video> (MSE)
                      ──RTSP──► ffmpeg (one per camera+profile) ──JPEG frames──┬─► WebSocket /ws ─► browser (fallback tiles)
                                                                                └─► AI worker (up to 4 fps, motion gate)
                                the AI's ffmpeg also passes the camera's own video on, not decoded ──► pre-roll of the alert clips
DVR / NVR web port ──RTSP over HTTP, HTTP live stream (MJPEG/FLV) or snapshots 1 a second, while RTSP cannot be reached──► AI worker
DVR / NVR HTTP snapshot ──JPEG every 5 s (Basic/Digest login)──────────────────────► AI worker (AI frames from "Recorder snapshots": slow links)
AI worker ──frame + active rules──► the camera's sub-agents (one per rule, one call per model their agents ask) ──► that vision model, through its provider's key ──JSON──► observation (+ alerts) ──► SSE to every browser (one result for all), webhook, Telegram
ffmpeg 'face' profile (4 fps, 1280 px) ──► frames in which something moved ──► face worker threads (InsightFace SCRFD + ArcFace, local) ──► people, watchlist alerts ──► same channels
```

- **Streams** (`server/stream.js`): each camera/profile pair runs at most one ffmpeg process that turns any
  source into JPEG frames; browsers, snapshots and the AI share it. Profiles: `sub` (sub-stream, 640 px, 6 fps: live grid tiles in SD, the default; cash tracking; alert clips of a source that is not RTSP),
  `main` (the main stream: live grid tiles in HD and the focused (double-clicked) live view, 1280 px, 15 fps), `ai` (the pictures the AI's motion gate sees, at most 4 a second, each passed on the moment it is decoded. From a camera's own sub-stream, a small picture, it decodes every frame, so a movement is seen within a quarter of a second. From the main stream, or a "sub" stream that is the main one for want of another, it decodes only the keyframes (`keyframesOnly`): far less CPU, but a movement is seen up to one keyframe gap late, 1–4 s, and one that begins and ends between two keyframes is not seen. A camera that is itself a snapshot URL is polled once a second. Each of these ffmpegs runs its decoder, filters and JPEG encoder on one thread (`threads: 1`): on one small picture at a time more threads only cost, and one thread halves the CPU it uses. **What decoding every frame costs, and its limits**: measured on a 704×480 stream at 15 frames a second, about 1.2% of a CPU core for H.264 and 1.5% for H.265, against 0.2% on keyframes (a 2560×1440 H.265 main stream on keyframes: 0.8%). All the ffmpegs that decode every frame may together use at most a tenth of the server's CPU (`MOTION_CPU`; `watchMotionCost` measures each one every 10 s from `/proc`, on Linux): over that for three minutes, the costliest sub-streams go back to keyframes until the rest fits, and stay there until the camera is saved or the server restarts. And when the server's CPU is full whatever fills it, 90% or more for three minutes, decoding every frame is the first thing given up (`easeLoad`): every AI stream goes back to keyframes for 30 minutes, twice as long each time it happens again, up to a day. Both are called by `server/metrics.js`; the log and **Admin Panel → System** say so), `face` (face recognition: the main or sub stream as set on the
  Faces page, 1280 px, 4 fps, each frame with the small grey picture the still check reads; recorder snapshots when the camera's AI uses them), `rec` (no pictures: only the
  compressed video for alert clips, see below). **The camera's own video for alert clips**: an RTSP camera's
  H.264/H.265 video is passed on as it came, without decoding a frame (`COPY_ARGS`: a second output of the same
  ffmpeg, MPEG-TS on pipe 4; `-skip_frame nokey` only tells the decoder what to skip, the copy carries every frame;
  each packet is taken apart into its units and put together again on the way, `filter_units`, so the piece of a
  picture a connection can begin with is dropped instead of ending ffmpeg: seen on half the starts of a recorder's
  H.265 main stream).
  `videoProfile` says which pipeline carries it: the `ai` pipeline when the camera's AI reads the stream its site's
  clips are cut from (the default: both the sub-stream), so the AI and the clips of a camera share **one connection
  to the recorder and one ffmpeg**; else a `rec` pipeline that only copies, and the `ai` pipeline then passes its own
  stream's compressed video on as well, for the looks' videos (`lookCopy`: *The look's video*). A stream ffmpeg cannot repack (three
  failed starts in a row with the camera reachable: a codec other than H.264/H.265) goes on without the copy
  (`noCopy`, until the camera is saved or the server restarts): the AI keeps its pictures, that camera's clips are
  made of JPEG frames as for a source that is not RTSP, and the log says so. A pipeline is started anew when the settings it was started for change (`checkPlan`:
  the site's clips switched on, off or to the other stream). The `ai` and `sub` pipelines also
  write each frame as a small grayscale picture on a second pipe (`PROFILES gray`: the AI's 64×36 motion grid, the
  tracker's 480×270 picture), so the server never decodes their JPEGs in JavaScript: with 20+ AI cameras that
  decoding kept its main thread busy and every page and API call waited seconds. Idle pipelines stop after 15 s;
  failed ones restart with backoff (2 s doubling to 30 s). A pipeline with no frame for 30 s (the recorder keeps
  the connection open but stops sending video) is stopped and restarts the same way. ffmpeg is always asked to stop
  (SIGTERM; killed only if still running 2 s later, `endProcess` in `server/runner.js`), so it sends an RTSP camera TEARDOWN and the recorder
  frees the session at once; at shutdown the server waits for that (killed outright, ffmpeg sends nothing).
  **One-off ffmpeg runs are started by a helper process** (`server/runner.js`: `startRunner` at the server's start,
  `runOnce`; used by `ffmpegOnce` in `server/stream.js` for a single picture, a plate or bank note close-up and the
  moments of a look's video). Starting a program copies the starting process's memory map first, and the server's own is large
  once every model is loaded (12.8 GB on the VPS, 2026-12-21): each start held the server's one thread for a few
  hundred milliseconds, about one a second for the looks' videos (19% of the thread's time in `spawn`, the thread
  held up to 2.5 s at a time, and camera frames reaching face recognition in bursts, some thrown away unread). The
  helper is a small process of its own, so its starts cost next to nothing; what ffmpeg reads and the picture it
  made go between the two as messages. Without the helper (the tests; one that ended, until the next is up a second
  later) the server starts the program itself and what it had asked is run again there, so no picture is lost. The
  cameras' own ffmpegs (started once and kept) and an alert clip's encoder (one per alert) are still started by the
  server.
  **Damaged pictures go to nobody** (`DamageCheck` in `server/motion.js`, asked in `Pipeline.frame`; owner,
  2026-12-22): when a keyframe is lost on the way, or a stream is joined between two, H.265 is decoded onto plain
  gray until the next keyframe, and only what moves is drawn. To the motion gate that is the strongest movement there
  is, so such a picture was the one the AI got: 61 of 4,050 looks on AMOCO ROSEDALE (1.5%), one of them a wrong
  shoplifting match. A picture counts as damaged when 60% of what is not gray in the camera's last good picture has
  turned the decoder's gray. On 5,450 stored pictures of both stores, indoors and out, damaged ones had 91% or more
  of it and good ones 34% at most. It goes to neither the AI, the person, item and cash trackers, face recognition nor
  the camera health service, and is not the camera's latest picture; the stream stays live, and the look is made at the next good
  one (the damage lasted 0.6 s in the clip looked at). A picture that stays gray for 20 s is what the camera shows
  and is passed on again (*Camera health*, *No picture*). A look's video shows the nearest good moment in place of one the held video
  was damaged at (`damagedBetween`; known when the AI's stream carries the clips' video; *The look's video*). Each JPEG is
  paired with its motion grid by number, so one left out on either pipe no longer shifts every later pair. The alert
  clips and the live tiles show the video as the camera sent it. **Admin Panel → System** counts the pictures left
  out (`streamCounts.damaged`; `damaged` per stream in `GET /api/admin/system`).
  **A camera whose address does not answer gets no ffmpeg** (`answers` in `server/stream.js`): before a stream's
  ffmpeg is started for an RTSP or HTTP source, the address is asked whether it takes a connection at all, once for
  every stream of that address that asks within 3 s. Nothing within the 10 s ffmpeg itself would have waited
  (`DEVICE_WAIT_MS`): the stream fails with the same "Timed out: the device is unreachable…" and goes on to its next
  source or its next retry as before. A refused connection or a name that does not resolve is left to ffmpeg, which
  says what it is. Until 2026-12-21 a recorder that could not be reached had an ffmpeg started for each of its
  streams at every retry, all at the same moments: with MOBIL's store offline that day that was about one start a
  second for its 22 streams. Measured meanwhile: the server's thread held up 1.5 s at a time at the median and up to
  4.6 s, and 70 of AMOCO ROSEDALE's 481 moving frames in 3 minutes thrown away unread by face recognition, each time
  right after a long hold-up (that these starts caused the longest ones is concluded from their number and timing).
  One site's outage is not to cost another site its pictures, and the store's router sees one connection attempt for
  a recorder's streams instead of one for each.
  **After a restart on MOBIL** (2026-12-18) 8-12 of its 20 streams timed out for 2-25 minutes, then all ran all day.
  It is the store's side: while the server's new connections to the recorder's RTSP port went unanswered, the same port
  answered another address at once, and neither starting the connections 0.4 s apart nor this clean stop changed it.
  The store's router (or the recorder) blocks an address that opens many connections at once; its flood or DoS
  protection, or an exception for the server's address, is where to fix it. Its web port 80 does not answer from the
  internet, so the AI's HTTP fallbacks cannot work there. A stream's status is
  `starting` only until its first frame or its first failure: one that failed stays `error`, with what it failed
  with, through every retry and when the AI's watchdog connects it anew, until a frame comes (`failed` in
  `server/stream.js`). So a camera that cannot be reached counts as not delivering the whole time, in the server's
  health, the pages' online counts and the System tab, not as fine during each attempt; a stream starts fresh when
  the camera's settings changed or nobody followed it.
  **The AI reads whichever live source answers** (`liveSources` in `server/stream.js`): for an RTSP camera (a DVR/NVR
  channel, an ONVIF import or an RTSP URL) on the sub or main stream, the `ai` pipeline tries in turn its RTSP stream,
  the same stream as **RTSP over HTTP** on the recorder's web port (a DVR/NVR channel or an ONVIF import: the RTSP URL
  with the web port, read with `-rtsp_transport http`, `rtspOverHttp`; ONVIF devices must offer it, the same H.264/H.265
  video, so the AI's alert clips keep their video), its **HTTP live stream** over the recorder's web port (MJPEG or FLV: the brand's template, the recorder's own *HTTP
  live stream URL template*, which an ONVIF recorder's imported cameras use too, or a camera's own *HTTP live stream
  URL*; `httpStreamUrl`) and its **HTTP snapshots**, asked for once a second (`snapshotUrl`). A source that gave no
  picture since it started makes way for the next one at once; after the last one the round starts again with RTSP
  after the backoff, and the stream's error names what each source failed with ("RTSP: Timed out… · HTTP
  snapshots: …"), kept while the next round is under way and through a reconnect by the AI's watchdog
  (`roundErrors`). A change of source is not a change of settings: `checkPlan` leaves it alone. A source that was delivering and stops is connected again first (`fail`). While the AI reads HTTP,
  the camera's RTSP stream is tried for one picture every minute on the side (`probe`); when it answers, the AI goes
  back to RTSP. The log says when the AI reads HTTP and when it goes back; **DVR / NVR & Cameras → Cameras** says
  "AI reads the RTSP over HTTP / HTTP stream / HTTP snapshots: RTSP cannot be reached" (`via` in `/api/status`, `aiVia`), and the
  streams of `/api/status` and `/api/admin/system` carry the same `via`. On HTTP the AI follows movement on every picture of a sub stream and on the keyframes of a main one, and its
  pipeline passes no compressed video on from an HTTP live stream or snapshots, so the camera's alert clips get no
  video from it then. Analyze now, Ask AI,
  the zone editor's picture and the plate close-up take a fresh picture the same way (`grabFirst`). The zone editors
  (an alert rule's zones, a camera's staff area) first take the picture from the video the server already holds of
  the camera for its alert clips (`clips.js heldNow`, the last seconds of it): no new connection, so a recorder that
  serves no more streams than it already does still shows the camera (AMOCO Rosedale, 2026-12-21: the clips' streams
  ran while 8 of its 13 AI streams and every new connection got no video). While the picture is fetched, and when
  the server has none, the editor says so, with the reason, under its picture. Snapshot-URL cameras back
  off the same way after a failed request, so a wrong password does not trip the recorder's login lockout.
  HTTP snapshots log in with Basic or Digest auth (MD5/SHA-256), whichever the device asks for; the first request
  goes without credentials, so learning the scheme never counts as a failed login. Full-size snapshots for the
  AI are scaled to the AI frame width, and their motion grid is made from the same decoding, in a worker thread
  (`fitFrameAsync` in `server/motion.js`): decoding a full-size JPEG on the server's one thread held up every other
  camera's frames.
  ffmpeg errors are translated into plain advice (wrong password, wrong path, unreachable host), including the
  bare error numbers Windows builds of ffmpeg print for network failures ("Error number -107" = refused).
  **Half-width video** (`SQUEEZE`, `fitScale` in `server/stream.js`): a recorder's "lite" modes (4 MP lite 1280 × 1440,
  1080p lite 960 × 1080, 5 MP lite 1280 × 1944) send each picture squeezed to half its width. Every picture the server
  makes of such a stream is in its true shape (1280 × 1440 becomes 1280 × 720, or 1920 × 1080 at that width): the
  pipelines' frames, single pictures and their cut parts (plate and cash close-ups, looks' videos) and alert clips.
  Left squeezed, the face detector found none of the people coming in at AMOCO Rosedale's FRONT DOOR (2026-12-21),
  and people, plates and the AI's pictures were half as wide as they are. A picture is taken for one by its shape
  (8 wide to 9 high, or 2 to 3), so a camera turned on its side (9 to 16, 3 to 4) is left alone. The live tiles that
  play the camera's own video (the relay) get it as the recorder sends it and show it twice as wide, in its true
  shape too (`trueShape` in `public/js/video.js`; until 1.0.111 an HD tile of AMOCO ROSEDALE's 1280 × 1440 main
  streams was a narrow, tall picture).
- **Smooth live video** (`server/relay.js`): when go2rtc is installed (`npm run get-go2rtc` puts it in `bin/`;
  the Docker image includes it), the server starts it on a random 127.0.0.1 port with only its API
  enabled and one stream per RTSP camera profile (`sub`, `main`; UDP-transport cameras excluded). Within 5 s of a
  camera change it adds, removes or replaces only the changed streams through go2rtc's API, so viewers of other
  cameras keep playing (an API failure restarts go2rtc). If go2rtc exits it starts again after 5 s (30 s after a
  failed start); one that is slow to answer is checked again every 5 s. A go2rtc left over from a hard-killed
  server is stopped on start (`data/go2rtc.pid`). `/live?cam=…&profile=…` checks the login and bridges the tile to go2rtc's MSE
  WebSocket. go2rtc only connects to the recorder while someone watches. Without go2rtc everything uses JPEG.
  The bridge passes go2rtc's messages on unchanged, except the stream's init segment (the fMP4 header):
  go2rtc writes it from what the recorder announces when the stream opens, and some recorders announce one
  fixed picture for every stream (2560×1440 for a 512×320 sub stream). Chrome decodes by the video itself;
  Safari (iPhone, iPad, Mac) decodes by the header and showed the picture small in the corner of a green frame.
  So the bridge holds the init segment until the first media segment arrives and, when that keyframe's parameter
  sets differ from the header's, sends the header with the keyframe's parameter sets and picture size, shown in the shape the header announced
  (16:9 for that sub stream: the shape Chrome gave it all along). `server/fmp4.js`, H.264 and H.265; the server
  log says so once per stream.
- **Browser video** (`public/js/video.js`): a tile plays the relay with Media Source Extensions when the server
  offers it for that camera (`camera.relay` in the API) and the browser decodes the codec. It falls back to
  JPEG frames on any failure (H.265 in a browser without HEVC support, recorder unreachable: the JPEG path then
  shows the plain-language error) and retries the relay after 2 minutes. A playing tile that loses its relay
  (go2rtc restarted, network blip, no video for 10 s) reconnects; it falls back to JPEG only after 6 reconnects in a
  row that never play. JPEG tiles share one WebSocket, so a
  16-camera grid does not hit the 6-connections-per-host limit. A hidden browser tab streams nothing.
  MJPEG, snapshot, window, file and test-pattern sources always use JPEG.
- **AI tag** (`aiTag` in `public/js/video.js`): the small tag on a live tile says what the AI is doing with that
  camera and how old its count is. A count is the last finished look's, of a frame that was seconds old by then,
  so the tag never shows it as the present: *AI · motion · 2 ppl · 6 s ago* while the camera is in a motion event
  (the age counts in seconds; green while a look is in flight or the count is fresh). Before the event's first
  look is in it says *analyzing* while that look is in flight, and *AI · motion · checked 12 min ago*, not
  green, when the camera moves but is not being looked at: it waits for its interval. Idle, it says *AI · idle · 0 ppl* when the count is of the still
  picture (the still look after the event, see *AI worker* below; a look made since the event ended; or a last
  look that saw nobody), and *AI · idle · checked 4 min ago*, with no count, when the last look saw people who
  may have left since (*analyzing* while the still look is in flight). Every tile has a tag. With no look known
  to the page, a monitored camera says *AI · idle* (a page that opens is told a camera's newest look only while
  it is 10 minutes old or less, and a restarted server has made none yet). A camera that no AI is looking at says
  *AI · off*, in grey: it has no AI worker (no enabled alert rule has it ticked, or none is within its hours, the
  camera is disabled, or the site has no AI key; `S.ai.cameras` from `/api/status` names the cameras that
  have one). The state comes from the server's `motion` events, not from a guess in the browser. A camera in
  continuous mode shows its last look's count and age. On a phone the tag goes without its *AI ·* (the
  stylesheet adds it), so it stays on one line where two tiles are side by side. The tag shows whether the **Detection
  marks** switch is on or off: that switch (`marksSwitch` in `public/js/pages/grid.js`: above every grid, and
  *Detection marks over live video* under Settings → Appearance; kept per browser as `dfs.overlay`) takes only the
  marks off the picture of the person looking. The server's detectors, the AI's looks and the alerts go on the same.
- **Finding a recorder** (`server/find-recorder.js`, `POST /api/recorders/test` with `autodetect`): what the short
  Add DVR / NVR form and the whole form's *Auto-detect* button run. From the address and the login alone it (1) asks
  the usual video ports (554, 8554, 10554, 5554, 1554, 558, 88) and web ports (80, 8080, 8000, 8899, 81, 8081, 2020,
  888, 85, 8888, 5000), plus any port given, whether they answer as RTSP or HTTP; (2) asks the web ports for ONVIF,
  which names the maker, the channels and the device's own stream addresses; (3) tries the maker's own template when
  the list knows the maker (it brings the brand's HTTP video for the AI), else the ONVIF addresses (on the device's
  port, then on each video port that answers, for a port forward), else every brand's template two at a time, then
  the path of a whole `rtsp://` address typed as the address (saved as a custom template); (4) where only a web port
  answers, the brands' HTTP snapshots; (5) counts the channels block by block (2–4, 5–8, 9–16, 17–32, 33–64) up to
  the last block that shows video, unless ONVIF gave the number. One channel is saved as a single IP camera. The
  search stops at the second refused login, so a wrong password does not lock the recorder's account. Its answer's
  `found` holds the settings to save. A whole address typed as the host also brings its user and password
  (`typedAddress`).
- **DVR/NVR templates** (`server/brands.js`): Hikvision/ANNKE/LTS/HiLook, Dahua/Amcrest/Lorex, Uniview,
  Reolink, Hanwha/Wisenet, Axis, XMeye/Xiongmai, Tigersecu, generic `chNN/0`, older Hikvision (`h264/chN`),
  TVT/Provision-ISR, `media/videoN` (Uniview cameras, Sony), TP-Link Tapo/VIGI, Foscam and Vivotek cameras, generic
  IP cameras (`/11`, `live/ch00_0`), ONVIF and custom templates
  (`{auth} {user} {pass} {host} {port} {http} {ch} {ch0} {ch2}`). A template without `{ch}` is one camera's own
  address. A brand's `maker` is the name its devices give over ONVIF.
  HTTP snapshot templates (for the AI over remote links) exist for Hikvision, Dahua, Reolink, Hanwha and Axis;
  any recorder can set its own **Snapshot URL template**, which replaces the brand's. HTTP live stream templates
  (`http`, `httpSub`: what the AI reads when RTSP cannot be reached) exist where the maker documents one: Hikvision
  (`/ISAPI/Streaming/channels/{ch}02/httpPreview`, MJPEG of the sub stream), Dahua (`/cgi-bin/mjpg/video.cgi`, MJPEG
  of the sub stream, which must be encoded as MJPEG on the recorder), Reolink (HTTP-FLV, `/flv?…channel{ch0}_main.bcs`
  and `_sub`), Axis (`/axis-cgi/mjpg/video.cgi`), Hanwha/Wisenet (SUNAPI `/stw-cgi/video.cgi?msubmenu=stream&action=view`,
  MJPEG asked for) and, for a single Uniview camera (device type *Single IP camera*; `httpCam`), `/video/mjpeg/stream1`
  and `stream2` (the camera's compression set to MJPEG; Uniview documents none for its NVRs). XMeye, Tigersecu and
  the generic `chNN/0` DVRs document none: they rely on RTSP over HTTP and their snapshots. Any recorder, ONVIF too,
  can set its own **HTTP live stream URL template**, which replaces the brand's.
  The console does not play a DVR/NVR's own recording. The host field also accepts `host:port`, which
  sets the RTSP port, and refuses a phone app's cloud (P2P) device ID such as `5XA75FDJ1TXB63P6111A`
  (Tigersecu, XMeye, TUTK/Kalay apps) for RTSP brands: that closed cloud protocol is not supported, so the error
  lists the brand's remote-access steps instead. Every brand has those steps (`remoteSteps` in `brands.js`), shown on the
  recorder form under **Connecting from outside the store**: a fixed IP, DDNS, router port forwarding of RTSP 554
  (and the HTTP port, which the AI reads over when RTSP cannot be reached). Channel scans of Hikvision/ANNKE DVRs also look
  for IP cameras numbered after the analog inputs (N+1…) or from 33, and list them when they have video.
- **Tigersecu** (from the Tigersecu Super HD DVR manual): RTSP `rtsp://user:pass@host:554/main_N` and `/sub_N`
  with N = channel − 1 (0–15), TCP only; no documented HTTP snapshot, so remote AI uses the sub stream. The phone
  app's UID/QR login is Tigersecu's closed P2P cloud. For remote access the DVR enables DDNS with the free
  SwiftConn.com service (Network → DDNS, user and password empty), which gives it a `*.swiftconn.com` hostname,
  and the store router forwards TCP 554 to the DVR; that hostname is then the recorder's host here.
- **ONVIF** (`server/onvif.js`): WS-Discovery on the LAN and stream URI lookup with WS-Security digest auth;
  multi-channel NVRs are grouped by video source (largest profile = main, smallest = sub). Stream URIs are
  pointed at the configured host and, if set, a forwarded RTSP port; snapshot URIs (`GetSnapshotUri`, when the
  device has them) at the host and ONVIF/HTTP port. Editing the recorder updates the login and address of its
  imported cameras.
- **A recorder's cameras are at its site** (`recorderProblem` in `server/api.js`): a site's recorders and cameras
  are moved, handed to a server of its own and deleted together. Changing a recorder's **Site** (**DVR / NVR &
  Cameras → DVR / NVR → Edit**) moves its cameras with it, each as a camera moved by itself: its old site's alert
  rules, face recognition, plate reading and POS registers forget it. A camera of a recorder is not moved alone,
  and none is added at another site: the save says where the recorder is. The camera form offers the recorders of
  the site picked in it.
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
    observation of the last 10 minutes at once, from memory, with no AI call, and is told which cameras are in a
    motion event or being looked at at that moment (`motion` events, below).
  - *No call twice* (`once` in `server/shared.js`, the one guard): the same request asked again while it runs
    gets the running call's answer, and some answers are kept a short while. It covers every AI call (`chat` in
    `server/openrouter.js`: identical model, prompt and pictures), **Analyze now** (one look per camera for
    everyone who presses it at that moment or within 5 s), AI Search's re-rank (same search over the same frames:
    1 minute), an alert's incident report (one per alert), a rule text's reading (1 hour), the model list, a
    one-off frame grab (2 s), and the Analytics report (30 s, see *Analytics* below). The Settings page counts what this saved.
  - *Settings in one place*: AI settings, cameras and rules are stored and applied on the server. Every change
    to them (`/api/settings`, `cameras`, `rules`, `plates`, `recorders`, `sites`) goes out as a `config` event;
    each open page then loads them and draws itself again (`syncConfig` in `public/js/app.js`), after the user
    has finished what they were editing. The tab that made the change is named on the event (`X-Client`) and
    skips it.
  - *Health*: every 5 s `reconcile` checks each worker. A look that has not ended after 15 minutes is given up
    (`stuck`), and a worker whose AI stream has sent no frame for 2 minutes gets a new stream (`restarts`; one
    that was failing stays `error` until the new one delivers);
    a stream that fails or stalls is already restarted by `server/stream.js` with a backoff. Both counts are in
    `/api/status` per camera, with the engine's summary (`ai.engine`: workers, browsers connected, `joined`,
    `reused`), which **Settings → AI models** shows under the agents.
- **Which cameras the AI analyzes: the alert rules decide** (owner, 2026-12-16). An *AI camera* is a camera ticked in
  an enabled alert rule of its site (`camRules` in `server/db.js`, `camRules` / `aiWatched` in
  `public/js/core.js`), while that rule is within its hours (`rulesFor` in `server/analyzer.js`). A rule watches
  only the cameras ticked in it: none ticked = none (its card says *No camera ticked*). Any other camera gets no AI
  worker, no AI stream and no AI call; only **Analyze** on its tile looks at it, when someone asks. There is no
  other AI switch: no per-camera AI toggle, no *AI on/off for all*, no site master switch. On upgrade
  (`aiByRules` in `server/db.js`) an enabled rule with no camera ticked got the cameras that had AI on, and a site
  whose master switch was off had its rules turned off, so what was analyzed before still is.
- **AI worker** (`server/analyzer.js`): detection runs in stages, the free one first. For each AI camera it gets up to 4 pictures
  a second from the camera's stream (the `ai` profile above; or polls a snapshot once a second) and measures motion on the server (`MotionGate` in `server/motion.js`): each
  frame is a 64×36 grid of mean brightness, compared with a background the gate keeps per camera. A cell counts as
  moving only when it differs from the background by clearly more than that cell's own usual noise (night grain,
  compression, a flickering screen and a swaying branch raise their cells' bar), after the whole picture's
  brightness shift is taken out (auto exposure, a cloud), and when neighbouring cells move too; a picture that
  changes all over (lights on or off) is one event and becomes the new background. *Motion sensitivity*
  (`SENSITIVITY`: low, normal, high) scales how far a cell must differ to count. A camera's first frame is the
  background, not movement, so starting the server costs no AI call. The gate learns by the second, not by the
  frame (`LEARN`: a frame that comes sooner than a second after the last learns its share of one), so it judges
  the same at 4 frames a second, at a keyframe every few seconds and at a snapshot every 5 s
  (`test/motion.test.js`). **The AI is driven by motion events** (monitoring mode *On motion*, the default;
  `EVENT_END_MS`, `inEvent`). A camera whose picture is still is *idle*: nothing of it is sent, and it costs no AI
  call and no AI work on the server beyond the motion measuring itself. A movement of at least *Motion threshold*
  percent of the picture begins an *event*; for as long as the movement goes on the worker sends a frame every
  *interval* seconds, each look needing movement since the look before (a picture that has not changed is never
  sent twice), so the looks end with the movement; the last movement is always looked at. Once the camera has
  been still for 10 s and nothing is owed, the event is over and the camera is idle until the next movement.
  **The still look.** A look is given the frame of the strongest movement, so the last look of an event shows the
  person on their way out, not the room they left. When that look saw people, the camera owes one more look once
  its event is over, at the newest frame (`owesStill`; the observation is marked `still`): its result is what the
  camera shows for as long as it stays idle. One per event at most, none when the event's last look saw nobody,
  and only with both of the camera's looks in hand (below), so the first look of the next movement never waits for
  it: at an interval of 5 s that is within seconds of the event's end, on a camera with a long interval it can be
  minutes later, and a movement that begins before then takes its place.
  `/api/status` has each camera's state (`eventAt`: when its event began, 0 = idle), its events since the
  server started (`motionEvents`) and the looks it has in hand (`inHand`, below); the camera list shows them.
  Every browser is told the moment a camera's event begins and ends, and when a look at it begins and ends
  (`motion` events, `{ camId, on, t, busy }`: `tell` in the analyzer, `motionState` in `server/events.js`), and
  the live tiles show it (*AI tag*, above). Apart from the still look, the only look an idle camera can get is a heartbeat,
  when one is set (`heartbeatSec`, 0 = off, the default). An idle camera's frame ends at the motion measuring:
  with nothing moved, no look owed and no heartbeat set, its rules, interval and agents are not even worked out. `test/engine.test.js`
  shows all of it end to end on a camera whose picture the test controls: no call while still, calls while moving,
  one look at the still picture after, then none.
  How often the gate sees a picture changes how soon a movement is noticed, never how often the AI is asked.
  A movement that begins on a still camera is noticed at its first frame, when whoever moves is only just coming
  into the picture; the look waits until the movement is 0.7 s old (`SETTLE_MS`) and takes its strongest frame so
  far, unless the movement is strong already or the frames come slower than that (keyframes, snapshots). A
  movement that by then was in one frame alone and in none since (a flash, a damaged frame, a flicker) is
  forgotten without a look: more frames a second never mean more AI calls.
  **The interval is what a camera may cost**, one look per interval, and it is the wait between two looks while a
  camera keeps moving. A camera that was idle has not used its looks, so each camera keeps them *in hand*, two at
  most (`LOOKS_IN_HAND`: one more with every interval that passes, one less with every look). With a look in hand,
  a camera on motion makes an event's first look as soon as the movement is in view, and the look at the end of a
  movement once the picture has been still for 3 s (`STILL_MS`), each at least 5 s after the look before
  (`EVENT_GAP_MS`), not at the next interval: the start and the end of an event are the moments an alert must not
  wait for. The still look after an event is made the same way, when the camera has both looks in hand again.
  A look in hand is one the interval already allowed and that was not made, so over any stretch of time
  a camera makes at most one look per interval plus the two it began with (the cash tracker's looks apart: they
  wait for neither, and use up a look in hand when there is one). A look that is an interval after the
  last one needs none in hand: a camera that keeps moving is looked at every interval, no more and no less
  (`test/engine.test.js` shows both on a camera with a 20 s interval). The frame it sends is the one of the strongest movement since the last look
  (up to 30 s old, `PEAK_MAX_MS`: a quick crossing is gone from the newest frame by the time the look is due),
  and the observation and any alert carry that frame's time; a heartbeat look, and one the cash tracker asked for,
  use the newest frame. While the last look saw a person or something a rule cares about, the
  smallest real movement (0.12% of the picture: a hand, an arm) is enough, whatever the threshold. A frame with no
  usable picture (`blankFrame`: one even surface or one flat color over a third of it, and a
  frame that cannot be decoded at all; one damaged on the way never gets this far, see *Streams*) is never sent before the heartbeat (in continuous mode with no heartbeat
  set: every 5 minutes) and is not learned as background. A
  reply of the model that cannot be read (cut off, not JSON) is a failed analysis, shown as the camera's AI error:
  it stores no observation and does not count as a look that saw nobody. A look whose AI call failed (API error,
  rate limit, unreadable reply) is made again 3 s after it began, and 6 s the second time
  (`RETRY_GAP_MS`; a camera with no look in hand makes it at its next interval), up to 2 times (`RETRIES`), so the
  movement is not lost, an alert does not wait an interval for one network error, and a still camera does not keep
  calling a failing API. It is made with the same frame while that frame is under 10 s old (`RETRY_FRESH_MS`: the
  call failed fast; what moved since stays owed for the look after it) or when nothing has moved since (no frame of a newer
  movement within `PEAK_MAX_MS`), up to 2 minutes (`RETRY_MAX_MS`: a call that ran into the 90 s time limit on a
  camera that has gone still). A call that took longer to fail on a camera that still moves left old news: its
  next look goes to the newer movement, as any look does (`test/engine.test.js` shows the three cases). Not when the provider refused the picture or its own answer for its content (`REFUSED`: a
  content filter's words in the error): the same frame is refused again, and every try is a paid call. Nor when
  the call was not sent because its model is not running (`NOT_RUNNING`, next paragraph): the camera's next look
  is made when it is due.
  **No call goes to a model that is not running, and none waits for one** (the owner's rule, 2026-12-20). Such a
  call fails at once and is not sent (`notRunning` in `server/openrouter.js`; it is not counted as a call, and the
  failing look counts for the AI failure watch). A model is quiet after a call it gave no answer to (none in time, its server
  could not be reached, or it answered HTTP 502, 503 or 504: `noAnswer` in `server/openrouter.js`): from then on it
  gets one call at a time, and the calls made meanwhile are not sent, until a call is answered (`silent`). So a
  provider that stops answering never gathers a queue of looks, at this server or at its own.
  While the looks at a moving picture keep finding nothing that keeps the camera busy (`keepsBusy`: someone in view,
  a rule that matched, or an object tied to a rule such as tracked cash), the camera's interval grows with every
  such look (up to 30 s; not while the movement is strong). A rule verdict that did not match never keeps a camera
  busy, however sure the model said it was (models rate a clear "no" 0.9 on one empty frame and 0.3 on the next),
  and neither does a vehicle that is only in view (a parked car, traffic beyond the lot): one driving in moves
  strongly enough to keep the camera's own interval.
  **The person check** (*Person check* in **Settings → AI models → Monitoring**, `settings.analysis.personCheck`, on
  by default, on motion only; `checkPlan` and `trustOf` in `server/analyzer.js`, `server/detector.js`,
  `server/detector-worker.js`). On a camera whose active rules can all be met only with someone in view (the
  built-in rules marked `needs: 'person'` in `server/rules-catalog.js`: shoplifting, grazing, cash, intrusion,
  behaviour, weapon, crowd; and rules about vehicles, for which a vehicle counts as much as a person), a movement
  seen while the camera's last look saw nobody goes to the AI only when a detector on the server finds a person (or
  a vehicle) in the frame the look would be given: YOLOX-S (OpenCV Zoo, Apache-2.0, 36 MB, downloaded once into
  `models/` and checked by SHA-256 like the face models, `server/models.js`) on the detector's worker threads (as
  many as the server's CPU tuning found best, each with its own processor threads: *Detection engine*; a picture
  goes to the thread with the fewest waiting, `pickThread`), about 40 ms a picture on the VPS's processor (OpenVINO,
  2026-12-20; 66 ms on ONNX Runtime before), counting objects it is at least 25% sure of (`CHECK_SCORE` in
  `server/detector.js`). When the
  whole picture shows nobody it looks once more at the part that moved, enlarged to the model's input (the zoomed
  pass, `zoomRegion` in `server/detector-worker.js`: the movement grown by half its size on each side, at least 30%
  of the picture each way, none when that is more than 36% of the picture): a person far down an aisle is a few
  dozen pixels in the frame, too small for the model, and two to three times larger in the zoomed pass. Night noise,
  shadows and flicker in an empty aisle then cost no AI call. A camera with any other rule (fire, a spill, a bag left behind,
  an unattended counter, a rule of the operator's own that is not about vehicles) is looked at as without the
  check. A look is never held back while the last look saw someone (they may be half hidden), nor is a retry, a
  heartbeat, a still look or a look the cash tracker asked for. A movement the check finds nobody in is a look not
  made: it is paced like one (the camera's interval, longer while nothing keeps the camera busy), but spends no
  look in hand. The check decides on a camera only once it has proven itself there: every look at the camera is
  checked too, and it must have found someone in 95% of the looks that saw someone (`CHECK_RECALL`), over at least
  50 of them (`CHECK_MIN`); until then it only learns and every look is made as before. Only a look at a movement
  counts in the record (`learnsFrom`): one whose someone, as the AI marked them with a box, is where the picture
  moved (or that marks no one with a box). A look whose someone is all elsewhere counts neither way (what the AI
  sees there is not what moved: on the MOBIL aisle cameras it kept taking a fixed dark object at the edge and a red
  object hanging near the lens for people), and neither does a look at a still picture. The record weighs about
  the last 200 such looks (`CHECK_WINDOW`), so it follows the camera's view, light and season, and is kept per
  camera in `db.json` (`checks`) across restarts and updates, until what the check finds changes (`CHECK_V`, 2 since
  the zoomed pass: every camera then learns anew). One in 10 movements the check finds nobody in is
  looked at all the same (`AUDIT_EVERY`), and a person the AI then sees counts as 10 misses (it stands for the
  ones that were skipped), so a camera where the check starts missing people goes back to learning by itself. A check's answer is
  used for 3 s (`CHECK_STALE_MS`), or for one and a half frame gaps where the camera's frames come further apart (a
  recorder's snapshots every 5 s, keyframes only), so the next frame uses the answer instead of checking again.
  While the detector is not running (starting, downloading its model, failed: it is started again a minute later)
  and on any error or an answer later than 4 s, every look goes to the AI. The detector runs while a camera has the
  check, the person tracker or reads license plates, and stops a minute after none does. `/api/status` has each camera's `check` (learning or on, its record,
  and since the server started its checks, skipped looks and audits) and the detector's state
  (`engine.detector`); the camera list and the Monitoring card show them. Measured on the MOBIL site before it was
  built (2026-12-16, 20 000 looks in 37 hours): on the cameras it applies to, 17% of the looks saw nobody after a
  look that saw nobody, which are the looks it can skip.
  `test/engine.test.js` shows it end to end with a stand-in detector, `test/detector.test.js` the reading of the
  model's output and the zoomed pass.
  **The person tracker** (*Person tracking* in **Settings → AI models → Monitoring**, `settings.analysis.personTrack`,
  on by default; `server/people.js`, `trackPlan` and `trackPeople` in `server/analyzer.js`). The AI looks at one
  frame with the descriptions of the camera's last few looks, so it cannot know that someone has stood at the door
  for six minutes, or was upright a second ago and lies on the floor now. While a camera may have someone in view (a
  motion event, people the tracker follows, or a look that saw someone in the last 2 minutes), the person check's
  detector finds the people in one of its AI frames a second, at a low priority: such a picture is refused while two
  others wait at every thread (`LOW_QUEUE` in `server/detector.js`), so the check never waits behind the tracker and
  a thread never uses more than its own processor threads. The tracker follows each person from frame to frame with
  ByteTrack (*Detection engine*: where they were heading, and about as large; a person the detector is only 10-25%
  sure of for a moment, half behind a shelf, keeps their track, `FAINT_SCORE`, and starts none; one hidden for up to
  8 s keeps their track) and measures
  how long they have been in view and stood still, how fast they move (in their own body lengths a second), whether
  their outline is upright or lying (not when the box is cut off by the edge of the picture), and how long their
  feet stood in each zone of the camera's active rules, and on a camera a theft rule watches the items in each
  person's hands (**Items in hand**, below). Its cues: someone in view for 2 minutes and then every 5
  (*dwell*), an outline that went from upright to lying within 4 s with its middle dropping, or that has been lying
  for 10 s (*fall*), and two people close together both moving fast (*scuffle*); falls and scuffles one a minute at
  most per camera. A cue that one of the camera's active rules is about, at a place that rule watches on the camera (its marked zones, when it is bound to them: see *Zones*), gets the camera a look at once, also when
  its picture is still (a person standing in one place makes no movement, and the camera would otherwise not be
  looked at again), at the cue's own frame (while it is at most 5 s old; the observation keeps the cue as its `cue`,
  so how often each cue led to a rule match can be counted), with the cue as the reason for the look: the built-in rules say which cues they are about
  (`cues` in `RULE_GUIDES`: *Intrusion and loitering* and *Unattended counter* a long stay, *Behavior detection*
  falls and scuffles, *Shoplifting detection* the concealment gesture and an item gone out of sight, below), and every rule's own words add theirs
  (`cuesIn`: loiter, linger, "more than 5 minutes"; fall, collapsed; fight, assault; conceal, shoplift...). Every look also carries what the tracker measured about the people who have been
  in view 30 s or more, or lie, or run (`peopleText`: "person A: in view 4 min 10 s, standing still for 3 min, at
  the middle left; in zone 1 (yellow) for 3 min 50 s"), for rules about how long someone stays or waits; the prompt
  says the times are measured and are no evidence of what anyone does. The AI still decides every alert. A look that
  saw nobody casts doubt on the people the tracker followed when its frame was taken (`doubtPeople`: a poster, a
  mannequin or a coat the detector takes for a person): they ask for no more looks and are not named in the prompt.
  The tracker does not run on a camera whose active rules are all about something with nobody in view (fire, a
  spill: `people: false`). `/api/status` has each camera's `people` (in view now, the longest stay in seconds, the
  items in their hands now, and the looks its cues asked for since the server started) and the detector's `tracked`
  and `busy` pictures; the camera list and the Monitoring card show them. The live tiles draw the people it follows
  (with the Detection marks switch on): after each tracker picture the server sends the camera's `people` event
  (`peopleMarks`: everyone found in the last 3 seconds, at their last place, the doubted left out, `lost` on one not found in this very picture; `itemMarks`: the
  items in their hands; one more with none when the last of them is gone), and each person is drawn dashed with what they are (*Person*, or *Employee* in the employees' color for staff), their letter and time in view, and how long they have stood still (from 30 s),
  or *lying*, or *fast*, or *hand to body* (the concealment gesture, below), with its pose where the pose model looks
  (`withPeople` in `public/js/video.js`). A person mark of the last look whose middle is inside
  a tracked box is drawn as that one, its words first, so it moves with the person; the look's other marks stay.
  **The concealment gesture** (the pose model): on a camera whose active rules include one about theft (the cue
  *conceal*: *Shoplifting detection*, and a rule of the operator's own that says conceal, shoplift, steal, theft,
  pocket...), the tracker's pictures also go to a pose model in the same worker thread: MediaPipe BlazePose (OpenCV
  Zoo `pose_estimation_mediapipe_2023mar`, Apache-2.0, 5.6 MB, downloaded with the detector's model and checked the
  same way; about 4 ms a person on the VPS's processor, OpenVINO at full precision: *Detection engine*). It looks at each person at least 72 pixels tall (the four tallest), on a square
  cut around them, and gives 13 of its 33 body points (nose, shoulders, elbows, wrists, hips, knees, ankles). The
  tracker reads each arm by the torso (`arms` in `server/people.js`, in torso lengths from the hips): *reaching out*
  (the arm nearly straight, the elbow open past 140°, with the wrist more than 0.7 torso lengths beyond the side of
  the body, or 1.2 over the hips' middle, a fifth above the shoulders) or *at the body* (the wrist in front of the torso, from just below the hips
  to the chest, with the elbow bent; an arm hanging loose is neither). The same hand coming to the body within 4 s
  after it reached out (it was not there in the pose before) is the cue, at most one a minute per person and one
  every 20 s per camera. These limits come from 14 minutes of MOBIL's live poses (2026-12-18, 22 people): looser
  ones counted 30% of all arms as reaching (ceiling cameras see a cashier's arms over the counter as stretched out,
  and a hand at the ear as raised) and made a gesture about once a minute; these make 9% and two in those 14
  minutes, both a cashier's hand from the register to the body. The look is made at once, at the frame of that moment, with
  the reason "the server's pose model saw person A's hand go from reaching out to the waist or a pocket within 1 s
  ... (an item may have been hidden there, or they put away their own phone, wallet or keys...)". The prompt names
  the gesture for a minute (`peopleText`), and the live tiles draw each person's pose and *hand to body* for 10 s.
  The AI decides, by what it sees: the rule counts only a store item seen going there. When the pose model's
  download fails the person check runs without it (the Monitoring card says why); the item tracker then goes by the
  hands the palm model finds (below).
  **Items in hand** (`followItems` in `server/people.js`; owner, 2026-12-21: "open source better detectors for
  merchandise detection ... to mark and continuously track merchandise in customers' hands when taken from any
  shelf", and "Don't track Mobile Phone. Only track the merchandise items that take from any shelf, aisle or cooler"):
  on the cameras a theft rule watches (`asksHeld` in `server/analyzer.js`; not where only a cash rule does: what hands
  hold at a register is the sale's or the clerk's own) the tracker also follows the merchandise people take, from the
  moment it is taken until it is put down or back, or goes out of sight, and draws each item in red with the way it
  went.
  **The goods detector** (`server/goods.js`) is D-FINE-S trained on Objects365 (Peng et al., ICLR 2025; Apache-2.0;
  `onnx-community/dfine_s_obj365-ONNX`, 42 MB, downloaded when a theft-rule camera first needs it and checked by
  SHA-256, `MODELS.goods`). It knows 365 kinds of things, with bottles, cans, bags of chips, candy, cookies, boxes,
  cosmetics, cleaning products, cigarettes and a hundred kinds of food among them, where the person check's YOLOX-S
  knows 80, a bottle and a cup but no can, bag of chips or box. What it is good at is *where* the thing in a hand is;
  what it calls it is often wrong on a small picture (a box is "Book" to it, a white bag "Cell Phone"). So the tracker
  goes by the boxes whatever they are called, and names an item by the votes of all its pictures, or not at all when
  they do not agree (*Merchandise · B*). Classes it kept finding where there were none (headphones for bare heads,
  pens for shelf edges, umbrellas for shelving) are left out (`CLASSES`). Until its file is there, or if it does not
  load, YOLOX-S looks in its place.
  **The hands pass** (`handsPass`, `handsWho`, `handsRegion` in `server/detector-worker.js`): an item in a hand is a
  dozen pixels in the AI frame, so the detector looks at the hands enlarged. For two people a picture (who holds an
  item first, then whoever waited longest, never staff: `handsTurn`) the palm model the cash watch uses finds the
  hands, also where the pose model sees no wrist, and a square around the hands with half the person's height on each
  side is enlarged to the detector's input, two and a half times at most (measured on 95 labeled frames with an item
  in a hand: something found at the hand in 59 of them, against 43 with the hands cut out close). It is made only
  while the detector has nothing else waiting (`detect` in `server/detector.js`): it never delays the person check,
  and on a busy detector there is no look at the hands in that picture.
  **Following**: every good within a torso's length of someone has a ByteTrack track of its own (*Detection engine*),
  the ones on a shelf as well as the one in a hand, so a hand that passes a bottle does not take its track along; a
  held one's track goes where its hand goes (`carry`). A good is with a person when it is within reach of one of their
  hands (or on their body, for someone no hand of whom is seen). It is **held** (drawn) once it has moved half a torso
  the way that hand or that person moved; or, for a shopper who stands reading a label, once a palm was seen at it in
  three pictures, when it was not lying there before the hand came. What stays where it is while the person walks on
  is in nobody's hand. Nor is what **lay there before** (`StillPictures` in `server/still.js`): on a counter full of
  things the detector finds now one, now another of them beside a hand, as if one thing moved along with it, so each
  good is compared with the camera's own earlier pictures (small and in grayscale, made by the detector's thread; one
  every 5 s of the last 40 s and one a minute of the ten minutes before, about 2.3 MB a camera), and one that looks
  the same in its place as before that person had it (`likeness`, 0.7 or more) is with nobody. Put back in its old
  place on a shelf, it is put down by the same rule. **Taken, or their own**: a thing is followed only when the server
  saw it being taken from its place (`picked`): that hand had reached out within 4 s before; or it was first seen
  beside the person's body and came a quarter of a torso nearer to it (the same, where the arm is not seen); or it
  lay still with nobody at it before. A cup, a bag or anything else that moved with someone without one of these is
  theirs, also after they set it down and take it up again. A *cell phone*, a *wallet*, *keys*, a *remote* or a
  *tablet* (`OWN`, by the name most of its pictures gave it) is never followed, however it was taken. What the cash
  watch knows in a hand as bank notes, coins, a receipt, a card, a phone or a lottery ticket is no merchandise
  (`notMoney`). A hand takes a thing in about a second, so while a shopper is in view on such a camera
  (`hasShoppers`), or cash the cash tracker follows is in a hand (*Tracked marks*, below), it gets a tracker picture
  every half second instead of every second (`HELD_TRACK_MS` in `server/analyzer.js`). When the detector misses a held item
  it is drawn where its hand has it for 1.5 s (1 s when that hand is not seen either; not on top of another item seen
  there) and followed for a minute. With nobody in two pictures in a row: **put down**, no longer drawn. Not seen
  while its hand reaches out: **put back** (or handed over). Not seen with its hand at a store basket or cart: **laid
  into it**, which is shopping and no cue (a basket the detector calls a handbag now and then is still a basket: by
  the votes of its pictures). Not seen with its hand at a bag (the bag's box and a fifth of a torso), the waist, a
  pocket or the chest, within 2.5 s of when it was last seen in that hand, and still not seen in the next pictures
  (two, or more for an item the detector often missed before: `goneAfter`): **out of sight** there. That is the
  *conceal* cue at once (one per item, one every 10 s per camera), and the look is made at the first picture without
  it (the analyzer keeps the tracker's last four pictures, and 35 s of them where a shopper's track is reviewed: *Person track review*), with the reason "the server's item tracker followed a
  bottle in person B's right hand for 6 s (the hand had reached out just before it held it: taken from a shelf); then
  the bottle was no longer seen, with the hand at a bag ... (it may have been hidden there, or the detector lost sight
  of it while it is still in the hand or behind the body)". The look's video then shows the AI the second
  after, and an item still in a hand there is no alert. The item stays drawn on its person for 30 s, dashed
  (*Merchandise: bottle in bag? · B*; a held one is *Merchandise: bottle · B*), where the hand was. Seen in that hand again without a new reach it was only missed, and is held again; after a reach it is
  a new one (a second item taken is never the first one, hidden). The concealment gesture gives no cue when the hand
  that came to the body holds an item the tracker sees in it then: it carries it in front of the body (its going out
  of sight there would be the item's cue). Every look names what each person holds (`peopleText`: "holding a bottle in
  the right hand for 8 s (taken from a shelf: the hand reached out just before)"; "a bottle the server's item tracker
  followed in the right hand was last seen 3 s ago and not since the hand was at a bag (maybe hidden there)"; "laid a
  bottle it was followed with into a store basket", for a minute), and says what the detector can miss. Staff
  (recognized by face, a group such as *Employee*, *Staff*, *Cashier*, or standing in the camera's staff area: below)
  are not followed: handling goods is their work.
  **Where it is drawn**: on the live tiles (`withPeople` in `public/js/video.js`, `drawBoxes` in `public/js/core.js`),
  on the alert clip and its extended video (`noteItems`, `marksBetween` in `server/track.js`; both with a trail of the
  last 3 s: `withTrails`), and on every picture the AI gets (*Detections on the AI's pictures*), there only where the
  detector saw it, never where the tracker only thinks it is. `/api/status` has each camera's `people.items`, the
  detector's `goods` (ready, downloading, or why it is missing), `hands` (the hands looked at enlarged) and `handsMs`,
  and the camera list and the Monitoring card show them; to measure it on the store's own pictures, each theft-rule
  camera's `people.found` (`itemCounts`: since the tracker began on it, the goods near people in its pictures, those
  in a hand, those of them lying still there, the items it followed, those held and drawn, those laid into a store
  basket and those gone out of sight), which the Monitoring card adds up.
  **Measured** (2026-12-21, on the development PC): on three labeled overhead store videos (MERL Shopping, two
  pictures a second), of the 30 times the shopper handled an item it was drawn in 12, in 100 of their 357 pictures;
  of the 21 items it followed there and in five surveillance clips 16 were ones being handled. Without asking that it
  was seen being taken it was drawn in 145 pictures of 19 of them, with phones and the shoppers' own things among the
  marks; with YOLOX-S alone, before, in none. At one picture a second it saw only 8 or 9 of the 30. So it misses more
  than half of what is taken, and a theft match without a tracked item is a check, not dropped (*The taken veto*). A
  pass took 210 to 225 ms a picture there. On small, dim surveillance video (320 pixels wide) it draws few. On AMOCO's live cameras the same evening (without the
  comparison with earlier pictures) a pass took about 150 to 190 ms a picture, and of 121 marks looked at 57 were on
  things that lay there before (the register's screen, a scanner, the counter mat), 0.70 to 1 alike, which the
  comparison leaves out; of 32 of the other 64 checked by eye 29 were at a thing in a hand, 0.16 to 0.66 alike, many
  of them a clerk's own phone (no longer followed). Mark the staff area on the counter cameras a theft rule watches, and the clerks there are not followed. What
  it misses it does not name, so the AI still looks for itself. It covers every camera in a rule about theft
  (*Shoplifting detection*, or one whose words say conceal, shoplift, steal...) on every site, existing and future:
  the rule's own words, not a setting, turn it on, with *Person tracking* on. `test/people.test.js` shows it on given
  boxes, poses and hands, `test/detector.test.js` the goods detector's answer and the hands pass's regions.
  **Staff it recognizes**: on a camera face recognition also watches, a face it recognizes as someone the operator
  named (a name, a group such as *Employee*, the watchlist: `knownFace`, from `server/faces.js`) belongs to the person
  the tracker follows whose box holds it in its top half, within 1.5 s; the prompt names that person for as long as
  they are followed, also with their back to the camera ("person A (recognized by face recognition as Sam
  (Employee)): ..."), and says that someone in a staff group handling goods, the counter or the register is at work.
  One frame of one camera cannot tell the night clerk browsing a candy display from a customer (MOBIL, 2026-12-18:
  a shoplifting alert on the clerk, whom the camera behind the register showed back there before and after). Enroll
  the staff on the Faces page with a group such as Employee (open a person and set their group).
  **The staff area** (`camera.ai.staffZones`, drawn in the camera form under AI on a saved camera's picture, with the
  zone editor the rules use, `public/js/zoneedit.js`): where only staff stand, such as behind the counter. A person
  whose box's bottom middle (their feet, or where the counter hides them) is inside it for 3 s in all
  (`STAFF_AREA_MS` in `server/people.js`) is staff for as long as the tracker follows them, also once they step out:
  the prompt says so ("person A (staff: stood in the staff area the operator marked, where only staff go, for 12 s)"),
  their gestures give no conceal cue and their items are not followed, as for staff by face. No face is needed: it
  works on the overhead counter cameras where face recognition rarely finds one. The prompt says staff handling goods,
  the counter or the register is at work, but cash from the register going into their own pocket, clothing or bag is
  not.
  **Cash to a pocket** (the cue *pocket*: *Suspicious cash movement*, or a rule of the operator's own that says cash,
  money, bills, till, skimming...): on such a camera the tracker's pictures go to the pose model too, and a hand that
  comes to the waist or a pocket within 4 s is the pocket cue when it came from inside one of the cash rule's zones on
  the camera (the register or the drawer the operator marked: `tillZones`, no reach needed), or reached out and is a
  staff member's, or reached out on a camera where the cash rule has no zones (anyone's). The look is made at once with
  the reason "the server's pose model saw person A (staff: in the staff area)'s right hand go from inside the cash
  rule's zone (the register or the cash drawer) to the waist or a pocket within 1 s ... (cash may have gone into a
  pocket or clothing, or they put away their own phone, wallet or keys, or rested the hand there)", like every look, with its
  video (below). It shares the conceal cue's limits (one gesture a minute per person, one every 20 s per
  camera); a customer's reach to the body there is both cues, and each rule's verdict decides for itself. The cash
  itself is followed too, into the hand that holds it and on to the register or out of sight (*Tracked marks*, below).
  **Grab and run** (the cue *run*: *Shoplifting detection*, or a rule that says grab and run, run off, flee,
  walkout...): someone not staff moving fast (1.5 of their body lengths a second or more over the last 3 s) while
  holding an item the item tracker follows, or within 10 s of one going out of sight with them or of their hand to
  the body (`RUN_ITEM_MS`), asks for a look at once, once per person and at most one every 30 s per camera
  (`RUN_GAP_MS`), with the reason "the server's person detector saw person A moving fast (1.8 body lengths a second),
  holding a bottle the item tracker follows in a hand ... (they may be running off with goods without paying, or just
  hurrying)".
  **Sharper poses** (*Sharper poses* in **Settings → AI models → Monitoring**, `settings.analysis.sharpPose`, on by
  default; `sharpPoses` in `server/analyzer.js`): the pose model needs a person 72 pixels tall, and MOBIL's aisle
  cameras see shoppers at 60-69 px of their 432 px AI frames (2026-12-19), so no gesture was ever read there. On a
  camera whose tracker reads poses, the people 28 px tall or more who got no pose are cut from the camera's main video
  the server holds for alert clips (`heldVideo`; a fifth more on each side, at least half the AI frame's width), and
  the pose model, and on a theft camera the hands pass, looks at them again there, given the people already found
  (`people` in `detect`, `server/detector.js`: no second person search). Their body points and items go back onto the
  frame (`toFrame`). One cut per camera every 2 s and two at once on the server; a camera whose held video is not 1.5
  times as wide as its AI frames (clips from the sub-stream, a small main stream) gets none for 10 minutes, and a cut
  that fails or takes over 2.5 s leaves the tracker without it. `/api/status` has each camera's `sharp` (cuts made and
  failed, people looked at and given a pose, `noGain`).
  The tracker also dates an incident for its alert clip: when the people in view came into view (`inViewSince`).
  `test/people.test.js` shows the tracker on given boxes and poses.
  **Looks on cues** (*The AI looks* in **Settings → AI models → Monitoring**, `settings.analysis.lookMode`: `cues`,
  the default on every site, or `motion`; stage 1d in `server/analyzer.js`): a movement alone is no reason for an AI
  call. On a camera on motion with *Person tracking* on, once the server's detector runs (`cueMode`; a camera in a
  rule with a scene also waits for the picture model), a movement only begins the camera's motion event: the person
  tracker, the cash watch and the scene pictures follow it for free, and the AI is asked when one of them gives a
  cue for a rule that watches the camera (at most one look per 8 s per camera, as for every cue; several cues waiting
  go into one look, each with its reason in the prompt). `/api/status` has each camera's `onCues` and `unlooked` (the
  motion events that began with no look), and the Monitoring card adds them up. Continuous cameras, a camera with the tracker
  off and a server whose detector is not running are looked at as before, and so is every camera of a site set to
  *At every interval while a movement goes on* (`motion`: one click back to how it was).
  What asks for a look is said per rule in `RULE_GUIDES` (`server/rules-catalog.js`; `lookKinds` reads it):

  | Rule | Decided on the server | The AI is asked on |
  |---|---|---|
  | Shoplifting detection | | a hand to the body after reaching out, an item out of sight, grab and run |
  | Grazing | | a person who looks like eating or drinking to the picture model; the picture at rest |
  | Suspicious cash movement | | cash to a pocket, the cash watch, a POS exception |
  | Intrusion and loitering | a person in a zone marked for the rule on the camera | someone coming into view, a long stay |
  | Behavior | a fall (upright to lying, or lying for 10 s) | a scuffle |
  | Weapon | | someone coming into view, a knife or a baseball bat the detector finds, a person who looks armed to the picture model |
  | Fire and smoke, Spill, Blocked exit | | a part of the picture that looks like it to the picture model; the picture at rest |
  | Abandoned item | a bag, a backpack or a suitcase standing alone | the picture at rest (boxes and packages are not among the detector's objects) |
  | Fuel pump safety | | a vehicle that arrives and stops, the picture model, the picture at rest |
  | Crowding | so many people in view at once | someone coming into view |
  | Unattended counter | a customer waiting while the camera's staff area is empty; or, when the rule's words are that, nobody in the rule's zone for the rule's time | a long stay, the picture at rest |
  | Keyword alert and the operator's own rules | | their subject coming into view (a vehicle for a rule about vehicles, else a person), the picture at rest, and the tracker's cues their words name |

  *Someone coming into view* (`arrive`, `server/people.js`): once per person, 1.5 s after the tracker found them and
  once they have moved (a poster the detector takes for a person never has), one per camera every 30 s, in the zones
  of the rules that ask when each of them is bound to its zones. *A vehicle that arrives* (`vehicleCue`,
  `server/local-rules.js`): one the detector is sure of that was not in view in the camera's first pictures and has
  stood in one place for 2 s, once per vehicle and one per camera every 30 s; one driving past gives none. *A knife
  or bat*: one cue a minute per camera, and the prompt says the detector also takes tools for one. *The picture at
  rest*: a movement on a camera in a rule with `atRest` leaves a look owed for when the picture has been still (the
  still look of stage 1a), made only when that picture differs by 0.3 % or more from the last still one the AI saw,
  the people in both left out (`restChanged`; `gridChange` in `server/motion.js`), and one a minute per camera at
  most. So a spill, a bag or a blocked door that a movement left behind is looked at once, and a camera whose
  picture returns to what it was is not.
  **The picture model's cues** (`watchScene`): while something goes on at a camera in a rule with a scene, one of
  its frames every 10 s goes to the CLIP picture model the cash watch already uses (`scenePass` in
  `server/detector-worker.js`, at a low priority). It compares the whole picture and its four quarters (fire, spill,
  exit, pumps) or a cut around each of the three largest people (weapon, grazing) with a few lines of words per
  scene, look-alikes among them (`server/scene-words.json`, made once by `scripts/clip-words.mjs` with the model's
  text half, like the cash words). A part that is 60 % one of the scene's own lines asks for a look, told which part
  and what it looks like, and is then left alone for 10 minutes (a person's cut for 2). The model is often wrong:
  its cue only asks for a look, and the AI decides. The operator's own rules get no such cue (the server holds no
  text model to make their words' vectors).
  **Rules the server decides by itself** (`server/local-rules.js`, called at every picture of the tracker:
  `localWork`): a rule is decided on the server only when the reading of its own words says so. When a rule is
  saved, the reading (`readRuleText`) is also asked whether the rule alerts on exactly what the detector can measure
  (`local.covers`: `all`, `part` or `no`, with the number of people or the seconds its words give). *all*: the rule
  is left out of the AI's looks on that camera and costs no call there. *part* (and always for a fall and a bag left
  alone): the server alerts on what it measures and the AI still judges the rule at its looks. *no*, or what the
  decider needs is missing (no number of people in the words, no zone marked for the rule on the camera, no staff
  area on the camera): the AI judges it alone, and the rule's card and form say why (`localPlan`). The deciders
  count only people the detector is sure of (0.4), followed for 2.5 s, who have moved: a count held for 5 s, a
  person who is not staff in the rule's zone for 2 s, a customer still for the wait (30 s, or the rule's own) while
  nobody has been in the staff area for as long, a bag that came into view after the camera's first pictures and has
  stood alone for a minute (or the rule's time). **An empty zone** (`empty`, the second form of *Unattended
  counter*; owner, 2026-12-21: "Human detected at the counter still it send unattended counter alert"). MOBIL's rule
  reads "Send alert when the marked zone area is unattended for 5 minutes in a row", its zone is the floor behind
  the counter where the clerk stands, and the camera has no staff area: so the AI judged it, by a guide that spoke
  of customers waiting while no employee is there, from one picture that cannot show five minutes. It took the
  clerk in the zone for a waiting customer: twelve alerts, five of them within fourteen minutes of one night at 90
  to 100 %, each with the clerk standing in the zone. The catalog now names both situations operators write that
  rule as (`local.or` in `server/rules-catalog.js`), the reading says which one the rule's words are
  (`local.which`, `formOf` in `server/analyzer.js`), and the second one is the server's to decide: nobody in the
  rule's zone (the whole picture without one) in any picture for the rule's time (2 minutes without one in its
  words). Anyone there starts the time again: a person the tracker follows or one the detector found in a single
  picture, staff or customer, sure or not, feet in the zone or the lower half of their box reaching into it. It
  needs no staff area. Since the tracker takes no picture of a camera where nothing moves, such a camera gives the
  detector a frame every 5 s while it is still (`watchEmpty`), so the time is measured over pictures that were
  looked at; a gap of over a minute in them (the rule's hours began, the camera was away) begins it anew. Its
  alert says "Nobody has been in the marked zone for 5 minutes." at 90 %. This one rule is the server's alone
  wherever its detector runs, whatever the reading says of the rest of the words (*all* or *part*) and however the
  site's looks are made (`localOf`, `decideEmpty`): on cues, and on a site that looks on motion too, where it is
  the only rule decided on the server. The AI is not asked about it there, at a look or at Analyze now
  (`aiRules`), since a look's pictures cannot show how long the zone has been empty. MOBIL looks on motion, and in
  the first minutes of 1.0.91, which measured the rule on cues only, the AI raised the alert at 100 % the moment
  the clerk stepped out of the zone. Where the AI does judge such a rule (the detector is not running, or the
  reading says its words ask for more than the empty zone), its help text is that situation's own (any person
  in the zone means attended), and a match is refused while the detector finds a person standing in the zone in
  that very frame (`attended` in the look's verdicts, counted with the matches outside the rule's zones). A match
  is raised once when it begins and again only every 30 minutes while it lasts. Its alert goes the way every alert goes (`localAlert`: snapshot, clip, notifications, the
  rule's cooldown, *no alert* in the rule's words), is marked `alert.local` (*Detected on the server* on the alert
  page) and carries the detector's own score as its confidence, which is held to the rule's minimum confidence like
  the AI's (`minOf`: under it no alert is raised). Presence without a marked zone and a rule's hours alone are not decided on the
  server: in a store open all night, a person in view at night is no intrusion.
  **The camera's record without a look** (`localRecord`): while people or vehicles are in view and no AI look is
  made, the tracker's picture gives an observation of its own every minute (20 s after the counts change, and once
  when the view is empty again): the people and vehicles counted, the objects with their boxes, their labels as
  tags, and a description that says it is the detectors' (`local: true`, model `local`, no tokens). Analytics'
  counts, the timeline and searches by object keep their data; what such a record cannot tell is what people do,
  wear or carry, so AI Search finds less by description on a site that looks on cues: it searches such a record
  by its objects and tags only, never by its fixed sentence (`/api/search` in `server/api.js`), and there is one a
  minute where a look every interval left one each. The AI's prompt history leaves these records out.
  **Where it shows**: each enabled rule's card on **Alerts → Manage Alerts** says *Local* (on a site that looks on
  motion too, for an empty zone's rule), *Local + AI on cues*,
  *AI on cues* or *AI every look* (`agentsOf`: `how`, per camera and per agent), the rule form's *The AI
  understood* says how the rule is decided and what is missing; **Reports → Detection funnel** counts the looks by
  the cue that asked for them and the matches *Decided on the server* (`countLook`: `local`).
  **Not measured yet**: how much a rule misses when only cues get it a look, how often the picture model's cues and
  the local deciders are wrong on a store's own pictures, and the thresholds above (they are first values). Compare
  **Reports** before and after, and set *The AI looks* back for a site where a rule stops catching what it caught.
  `test/local-rules.test.js` runs the deciders and the vehicle cue on given tracks, `test/engine.test.js` a camera
  on cues end to end.
  When the movement was in one part of the picture the prompt says where, so small or distant
  people are not overlooked. The look does not think (`think: false`): it is the call an alert waits for.
  The model returns a description, people/vehicle counts, objects with boxes (`[x, y, w, h]` as fractions of the
  picture, or two corners as some models give them for some boxes or all, which the server reads as such: `normBox`
  in `public/js/boxes.js`; each tied to the rules it is evidence for; the server keeps a tie only for a rule the look matched, since a verdict's confidence is
  how sure the model is of its answer and a sure "no" is no reason to mark anyone: tracked marks such as cash are
  the exception), search tags
  and a verdict per active rule. A rule's text is followed as written: when it is saved, the AI reads it once in
  the background, so saving never waits on the model (`readRuleText` in `server/analyzer.js`, the default vision model; the
  result reaches the browser as a `rule` event, and until then the rule is pending and its whole text is the condition) into what to detect, what to mark on the video, which
  channels to notify, whether to alert at all, what its marked zones are to it (`zones`: `only`, it watches nothing
  but what is inside them, also when its words say nothing about zones; `named`, its words use a zone as a place,
  such as "zone 1 is the register" or "leaves the zone"; see *Zones*), and whether it is a rule about vehicles (`plates`: about cars,
  trucks or motorcycles, or asking to read or store their license plates; a vehicle arriving is then a reason for its looks; plates
  themselves are read on the cameras ticked on the Vehicles page, see below) (`rule.actions`, kept with the text it was read from and shown in
  the rule form as "The AI understood"). Channels named in a rule replace the notification settings for its
  alerts and ignore their minimum severity; "no alert" rules only mark. Without a key or on a failed reading the
  whole text is the condition and the defaults apply (no plates are read for that rule). Rules go to the model as R1, R2... with what to detect, any
  marking instruction and, for built-in
  rules, what counts and what does not (`RULE_GUIDES` in `server/rules-catalog.js`, looked up by the rule's key at
  run time, so older installs get them too); the prompt also carries the descriptions of the camera's last 3
  observations (up to 10 minutes) and what the person tracker measured (see above), for rules that show over time (loitering, abandoned item, concealment), but
  never their rule verdicts: a model that reads its own earlier guess takes it as evidence. The model writes
  evidence before each verdict, naming the decisive act or object, on a fixed confidence scale; a person's look,
  clothing or posture is never evidence. With a match the model also writes a `summary`: one
  sentence of 20 words at most for the operator. That is the alert's text (AI finding, alert list, notifications);
  without one the evidence is cut to its first sentences, about 200 characters (`brief` in `server/analyzer.js`).
  An older alert's long finding shows three lines until clicked. **Alerts go out at once** (owner, 2026-12-16:
  "Send alerts immediately and instantly when rules meet"): every rule the look matched, at or above the rule's
  confidence (and the camera's own minimum, if set) and outside its per-camera cooldown, becomes an alert and is
  notified the moment the reply is in, a few seconds after the frame. There is no second look: the double-check
  that reviewed a match with the frames before and after it (and held its alert back 10-35 s) was removed, with
  its *Double-check alerts* and *Fast first look* switches (site and camera; the upgrade drops
  `analysis.verifyMatches`, `analysis.fastFirstLook` and `camera.ai.detect.verify`). Older alerts it raised as
  **Needs review** (`alert.review`) keep that mark in the alert list and on the alert page.
  **The minimum confidence** (`minOf` in `server/analyzer.js`; owner, 2026-12-20): no rule raises anything under its
  minimum confidence (the rule's own, or the camera's when that is higher): not an alert, and not a check. That holds
  for the AI's answers and for what the server decides itself (`localAlert`). Such a match is still counted in the
  Reports funnel (*matched*). (Until 2026-12-20 a theft or cash rule's match
  under the minimum, from 0.35, was sent as a quiet check; older ones keep their mark.)
  **To check** (`checkDue` in `server/analyzer.js`): a **check** is a quiet alert (`alert.check`, severity info, the
  activity's first line "AI flagged it to check"), with no sound, browser pop-up or desktop notification and no
  webhook, and on Telegram as `[CHECK]` without a ring. Only the vetoes make one (the detector veto and the taken veto
  below, and the bank note veto of *Cash watch*): a match the AI is sure of
  (from the rule's minimum confidence) that the server's own detectors do not bear out. None in the rule's
  cooldown after an alert. A theft rule's checks (`asksHeld`) have no other limit than that cooldown, which also runs
  after its last check (owner, 2026-12-22, since the item tracker misses more than half of what is taken); of the
  other rules' at most one per rule and camera every 10 minutes and 4 per camera an hour. A check holds back no
  alert (it is no cooldown and not in the prompt's "already alerted"). The Alerts page's filter has *To check*
  (`GET /api/alerts?ruleId=check`), and each check shows a *To check* pill. Marked Not suspicious it teaches the AI
  what does not count, as an alert does; Reports counts checks apart from the alerts.
  **The detector veto** (`unseenBy` in `server/analyzer.js`): a vision model sees people who are not there (at
  night it took a tree trunk and a stand with garden hoses for "a person in dark clothing" in half its looks at an
  empty yard, and the intrusion rule alerted on each one it was sure enough of). So a match of a built-in rule that
  can only be met with someone in view (`needs: 'person'` in `server/rules-catalog.js`) is an alert only when the
  person check's detector finds a person in the look's frame too: in the whole picture, else enlarged where the AI
  marked its people (the zoomed pass, the two largest). Found nowhere, the match is a check instead (`alert.unseen`,
  the activity's first line "the server's person detector found no person in the picture", the same limits as any
  check), because the detector misses people too (far, dark, half hidden): seen and marked, never dropped. While the
  site's person check is off, or the detector is not running, busy or fails, the alert goes out as without the veto.
  Rules of the operator's own, and rules that need nobody in view (fire, a spill, a bag left behind), are not vetoed.
  For a rule held to its zones on the camera (*Zones* below) the veto asks for a person **in those zones**: one the
  detector finds standing in them, else enlarged where the AI marked a person in them. A passer-by elsewhere in the
  picture does not bear out "a person in the yard" (owner, 2026-12-21).
  **The taken veto** (`untaken` in `server/analyzer.js`; owner, 2026-12-21): a shoplifting alert needs both acts on
  the camera, an item taken from its place and the same item hidden. Of some 25 shoplifting alerts looked at on AMOCO
  that day none clearly showed an item leaving a shelf (a customer walking in, hands in their own pockets, their own
  cup or phone, the cashier bagging a sale). Two watch for the taking. The AI: each theft rule's entry answers
  `taken`, before its verdict (`TAKEN_KEY`, `TAKEN_TEXT` in `server/closeup.js`): whether the pictures, or what the
  item tracker says in the prompt, show this person taking the item from a shelf, a rack, a cooler, a display or a
  stack; their own things never count. And the server's item tracker (`itemTaken` in `server/track.js`): whether it
  followed merchandise, which it does only when it saw it being taken, on that camera from 30 s before the look's
  frame on, and not in the hands of someone else who stands there. Both: the **alert**, and the item is marked on its
  clip or its extended video. One of them: a **check** (`alert.unseen: 'item'`). Neither: no match and no alert (a
  check when the call judged a person's track: *Person track review*); the
  observation keeps `untaken: true` on that rule, and the funnel counts it. An answer without `taken` counts as seen.
  Where the tracker cannot say (*Person tracking* off, the detector or its goods model not running, no picture of its
  there at that moment, or the person is staff, whose items it does not follow) the AI's answer alone decides, an
  alert or a check. The veto is for the same rules as `inHandAfter` below (`asksHeld`). It adds no AI call.
  **The detection funnel** (`countLook` in `server/openrouter.js`, kept with the AI usage per day, 60 days): per rule
  and camera, every look counts what it saw and what came of it: `looks`, `people` (the look saw someone), `cue:<kind>`
  (the cue that asked for it: the tracker's, or on a site that looks on cues `arrive`, `vehicle`, `object` or `scene`), `local` (not a look: a match of a rule the server decided by itself, counted with `alerts` or `cooled`), `matched`, `held` (a theft match the look's video vetoed), `untaken` (a theft match with no item seen being taken), `outside` (a match whose evidence was all outside the zones its rule is bound to, or, for a rule about people, with nobody standing in them), `unseen` (a match the detector veto, the taken veto or the bank note veto turned into a check: *Not seen by the server*), `cooled` (a match
  in the cooldown), `alerts` and `checks`. Reports shows it (*Detection funnel*) with how the alerts and the checks
  were marked, so where the detections are lost on a camera can be seen.
  `/api/status` gives per camera the AI call's `error`, and apart
  from it the AI stream's `streamError` (cleared when the stream is live again), `via` (the HTTP source it reads
  because RTSP cannot be reached) and `lastFrameAt`; Devices shows "AI stream: no pictures for N s" when that is more
  than 15 s ago.
  **Fewer false alarms**: the reading of a rule's text keeps only the situation that should alert (things to do
  all the time, such as marking cars or storing plates, and behaviour the operator calls normal are never the
  condition; "alert only when X" makes X the condition). Readings carry a version (`READ_V`); enabled rules read
  by an older version are read again once after the start, and when the site's AI keys are saved (`rereadStale` in `server/api.js`: a site without a key at the start keeps its old readings until then). Each rule's text in the prompt also carries what earlier alerts of that rule on that camera taught (`alertMemory`): alerts the operator marked
  *not suspicious* in the last 7 days (the newest 3) describe what does not count, and an alert sent in the last
  30 minutes is not raised again for the same unchanged situation. The model is told that something it cannot see
  is not proof of absence and that the recent frames are context, not evidence.
  **Zones** (`server/zones.js`): a rule can carry, per camera, one or more marked areas of the picture
  (`rule.zones`: `{ camId: [[[x, y], ...], ...] }`, polygons with corners as fractions of the picture, up to 8 per
  camera), drawn on the camera's current picture in the rule form (the picture the AI sees: its pipeline's last
  frame up to a minute old, else a quick grab from the AI's stream, which is the stream's next keyframe, a wait of up to a few seconds: the first frames of a stream joined mid-way decode to an even gray picture, which is what every camera with no stream running showed until 2026-12-21; every camera of the rule is fetched once when
  the form opens, so switching cameras is instant). The rule's words say what the zones are ("I marked the register
  zone"), and the AI uses them that way; a rule whose words say nothing about zones, or say to watch only inside
  them, is judged on that camera only by what is inside them. The reading of the rule's words says which
  (`rule.actions.zones`; the rule form's "The AI understood" shows it as *Marked zones*), and the rule's text in the
  prompt says it plainly (`zoneText`: "This rule watches only this zone on this camera", and that a person is inside
  where they stand: someone beyond the outline, on a street or a sidewalk it leaves out, is outside, also when their
  head or shadow reaches over it). Words that say it outright are never left to the model (`zonesOnly` in
  `server/analyzer.js`; owner, 2026-12-21): "never detect anyone outside the marked zone", "ignore everything outside
  the zone", "only inside the marked area" hold the rule to its zones whatever the reading says, also while the rule
  has no reading yet; and a rule with no reading (not read yet, or the AI could not read it) whose words do not
  mention a zone at all is held to its zones too (`zoneReading`). Until then the reading took "Never detect Human outside the marked Zone" for a rule *about* a
  place outside its zone (`named`), which the server does not hold to its zones, and people on the street behind a
  marked yard went on alerting; the reading's own question now says so too (`READ_V` 8: enabled rules are read again).
  **The server holds such a rule to its zones** (owner, 2026-12-20: each agent monitors and alerts strictly by its own
  rule, cameras and marked zones; `boundZones` in `server/analyzer.js`), whatever the model answers: an object the
  model ties to the rule that is outside its zones on that camera is not the rule's (`inZones`: a person is in a zone
  where they stand, their feet or the lower half of their box in it, `standsIn` in `server/local-rules.js`, as the
  rules the server decides by itself count them; any other thing when its box reaches into one, `touches` in
  `server/zones.js`), so it is neither drawn nor kept as evidence, and a match whose marked evidence is
  all outside is no match and no alert (`readAnswer`: the observation's rule entry says `outside`, the detection
  funnel counts it). A match of a rule about people (`needs: 'person'`) that the model gave no boxed evidence for is
  held to the zones too (owner, 2026-12-21: "Prevent AI analysis and alerts for detections outside configured
  zones"; `analyze`): with people in the picture, the model's boxes or the detector's in that very frame, and none of
  them standing in the rule's zones, it is no match and no alert (`outside`); with no person boxed by either, the
  detector veto decides (a check). For any other rule, a match with no boxed evidence stays the model's. **No look for
  a movement outside the zones** (on motion; `zonesOf`, `runCheck`): on a camera where every rule the AI judges is
  held to its zones and can only be met with a person or a vehicle, each movement's frame goes to the detector first,
  whether or not the person check has proven itself there, and a movement it explains by people or vehicles that are
  all outside those zones gets no AI call (`checks.outside` in `/api/status`); the next movement is checked again 2 s
  later at the earliest, so someone who then steps into a zone is looked at at once. A movement in which the detector
  finds nobody at all is skipped only where the person check is trusted, as before. On cues the same holds through
  the cues: the arrive cue asks for a person's feet in the zones. The person tracker's cues follow
  the same zones: a cue gets the camera a look only when its place is in what a rule about that cue watches there
  (`cueWatched`: the whole picture, or the rule's zones with a body's room around the cue). Each camera has its own
  zones in a rule, and a camera without any is watched whole. Not held this way: a rule whose words use a zone as a
  place (`named`: what happens outside can be the very situation), a rule not read yet whose words mention a zone, and a cash rule, whose zones
  are the register (cash taken from it is followed out of them). **Numbering is optional** (owner, 2026-12-16), per camera: once a camera has zones the form
  offers *Number the zones on this camera 1, 2, 3* (`rule.zoneNums`: the cameras whose zones are numbered; off by
  default). Ticked, the zones are numbered in the order they were drawn, the form shows each number in a box at the
  zone's top corner and lists them as chips (*Zone 2 ×* removes that zone; the ones after it move up a number), and
  the words can name them by number ("Zone 1 is the register, zone 2 is the cash drawer"). For a camera with zones the model gets a copy of the frame with them outlined and filled with a light tint of their color, like a mask (`tint` in `server/zones.js`, 22 % of the color over the picture: the whole area of a zone shows, not only its edge; owner, 2026-12-21; the prompt says the tint is the system's and slightly colors what is inside) (each distinct
  set of zones in its own color; numbered zones with their numbers in boxes of that color at their top corners; drawn in a worker thread,
  `server/image-worker.js`, since decoding and encoding the frame takes about half a second; stored frames and
  clips stay unmarked), and each rule's text lists its zones (by number, when numbered) with their corners and color
  (`zoneText`). The reading of a rule's text keeps every mention of a zone. Each rule is judged on its own, with
  its own words and its own zones, in the camera's one AI call per look. A camera without zones is judged on its
  whole picture. The description, counts, objects and tags always cover the whole frame.
  **License plate reading** is one switch per site, at the top of the Vehicles page (`settings.analysis.plateReading`,
  on by default; only someone who may configure the AI, `ai.configure`, can change it). Off, no camera of the site
  reads plates and the server's plate reader gets no picture of it (once no camera of any site has read plates for a
  minute, its models are freed: `wantPlates` in `server/detector.js`); the plates already read stay their 30 days, the
  rule form of a rule about vehicles says plate reading is off. On, **license plates** are read on the cameras ticked
  on the Vehicles page (*Cameras that read plates*, saved as the site's `analysis.plateCameras`), never on the other
  cameras (`readsPlates` in `server/analyzer.js`, the one answer everything of plates hangs on; a disabled camera
  never reads plates). No alert rule and no camera group decides it (owner, 2026-12-21): a rule about vehicles is an
  AI agent, which costs AI calls, and reading plates needs none. A site from before that list starts with the cameras
  that read plates until then, those of the Outside group and those ticked in an enabled rule about vehicles
  (`plateCamerasV` in `server/db.js`); a new site starts with none. A rule about vehicles (its reading says
  `plates`) still gets its looks when a vehicle arrives, and its form says where plates are read. The Vehicles page
  names the cameras reading right now (`reading` in `/api/vehicles`: the cameras `readsPlates` holds for).
  The AI is never asked for plates (a plate a model gives unasked is not kept): **the server's own plate reader**
  reads them, with no AI call. It is FastALPR's two models (MIT), downloaded with their checksums when a camera first
  reads plates (`server/models.js`) and run on the detector's threads (`platePass` in `server/detector-worker.js`): a
  plate finder (open-image-models' YOLOv9-t at 640 px, 7.8 MB, about 16 ms a picture on the VPS's processor) and a plate reader
  (fast-plate-ocr's `cct_s_v2_global`, 5.3 MB, about 6 ms a plate; OpenVINO, 2026-12-20: *Detection engine*). Each vehicle the server's detector finds in one of
  the camera's pictures (a car, motorcycle, bus or truck, from a score of 0.4 and 6% of the picture wide) is cut out of
  the camera's full-size picture (**Plate close-up**, **Settings → AI models → Monitoring**,
  `settings.analysis.plateZoom`, on by default: its box plus a margin, at least 1024 px wide, at the frame's own moment
  where the server already holds the camera's main video, for its alert clips or for the looks of an AI that reads
  the main stream, `heldVideo` in `server/clips.js`, else
  over a new connection to the camera, some seconds later; off, or when that picture does not come, the plate is read
  from the camera's frame itself). The plate finder finds the plates in it and the plate reader reads the 2 surest
  (`readPlates` in `server/analyzer.js`). A reading counts only when it can be a plate (4-10 letters and digits,
  normalized by `normPlate`, and not a stand-in such as UNREADABLE or a made-up run such as X123456C: `plausiblePlate`,
  which the plate log also holds older readings to) and the reader is sure of every one of its characters (50% at
  least): a plate that is small, far, blurred or half hidden is no reading. The detector's pictures for it are the person
  tracker's where it runs, else one every 2 s while the camera's picture moves (`watchPlates`, at a low priority: left
  out while the detector is busy); a camera that reads plates and that no AI worker watches (an Outside camera in no
  active rule, a site without an AI key) gets a reader of its own, which follows its AI stream for plates and the
  camera health service alone (`readers` in `server/analyzer.js`). At most 2 vehicles a picture (the largest) and 2 at once on the server; a
  vehicle that stays in place is read again after 10 minutes (3 when no plate was read on it). The full-size picture
  gains the camera's own resolution over the analyzed frame's (1.5x for a 1080p camera at 1280 px). Glare and darkness
  still limit what can be read. The picture a plate was read on is kept beside the camera's frames (`plateShot`, the
  `shot` of its plate log entry: the file and the plate's box in it; deleted with the entry): the Vehicles page shows
  the plate from it. The engine line of **Settings → AI models** says whether the plate reader runs and how many
  pictures it read.
  Each plate read goes into the **plate log** (`vehicles.json`, `logPlates` in
  `server/analyzer.js`), the one record of plates seen, which the **Vehicles** page shows (`/api/vehicles`,
  `/api/vehicles/:plate`). It holds one entry per visit: a plate seen again on the same camera within 10 minutes of
  its visit adds to that visit (how many times, first and last sighting, the newest sighting's frame and the newest
  picture it was read on), so a parked vehicle read again and again is one entry. **An entry is kept 30 days** (`PLATE_DAYS` in
  `server/config.js`) after its last sighting, with its frame and close-up, whatever the AI retention and the
  observation cap (`maxObservations`, which on a busy site holds only hours): the hourly clean-up deletes
  older entries and their pictures (`cleanup`, a `[ai]` line in the log says how many). The log holds at most
  100,000 entries over all sites (`PLATE_MAX`; past it the oldest go). The first start with the
  plate log copies the plates the observations still held into it (`seedPlateLog`, once). `/api/vehicles` answers
  with the plates the filters match (plate, camera, from and to: a visit counts when it overlaps the period), a page
  at a time (`?page`, `?limit`: 50 by default, at most 500; `paged` in `server/shared.js`, the one way the server
  pages a list, also the Admin Panel's users and logs), with how many there are and how many pages: every one of
  them can be paged to. With `?latest=n` only the n most recently seen are paged and `matched` says how many the
  filters match: the Vehicles page asks for the latest 100, 20 to a page, and says so when more match. `/api/vehicles/:plate` answers with every visit of the plate. Each write to the log is told
  to the browsers (the `plate` event of `/api/events`, for those who may see the camera's events): an open Vehicles
  page reloads its list then, a few seconds at most after the plate was read. Each read plate is also matched against
  the plate watchlist (`plateWatch`): a plate on it raises a critical alert (`plateAlerts`, at most one per plate and
  camera every 10 minutes; its confidence is the plate reader's). A plate read on a camera before it stopped reading
  plates stays on the Vehicles page until its entry goes.
- **Tracked marks** (`server/track.js`, rules whose guide has `track` in `server/rules-catalog.js`; today
  *Suspicious cash movement*): the AI is asked to mark every visible piece of cash (US dollar bills, single or in a
  stack, roll or fan) as its own object labeled `cash`, tied to the rule, whatever the rule's verdict (unless the
  rule's text says to mark nothing or names other things to mark; other labels the model uses for it, such as
  money or banknote, are renamed `cash`; a cash register, drawer or box is not one). After each look the server
  follows those marks on the camera's `sub` frames
  (5 a second, a 480×270 gray picture made by the `sub` pipeline's ffmpeg, OpenCV's normalized cross-correlation,
  `matchTemplate` with `TM_CCOEFF_NORMED` in `GrayPicture` of `server/cv.js`, of the mark's template within 48 px of its last
  place; at most 4 marks per camera, dropped after 4 frames without a match or 90 s without the AI seeing them
  again) and broadcasts their positions (`track` event); the live view draws them in place of that label's last
  AI marks (`marksOf` in `public/js/video.js`), so the mark moves with the cash.
  **The cash path**: on a camera whose people the person tracker follows with their poses (a cash rule's camera,
  with *Person tracking* on), a mark within half a torso's length of a hand (`hands` in `server/people.js`: the wrist
  the pose model sees, and a third of the forearm further on, the palm; from the tracker's pictures, once a second or
  every half second while cash is in a hand) is in that hand, and once the template loses it there (closed in the
  hand, blurred as the hand moves) the mark goes where that hand goes, for 8 s at most (`CARRY_MS`). Each mark keeps
  its path: its places, each with the hand it was in and whether it was inside a register zone (the cash rule's
  zones on the camera, the register or the drawer the operator marked, as for the pocket cue: `tillZonesOf` in
  `server/analyzer.js`). Where the cash goes decides what happens. Cash that goes out of sight inside a register
  zone (put in the drawer, or carried there in a hand) went into the register: normal, and a look the tracker asked
  for about that mark that is still waiting is called off; cash carried to the register, or moved about inside it,
  asks for nothing. Only what the tracker followed is movement: when a look marks the same cash again a little
  elsewhere, the mark moves to the new box and where the cash was first seen moves by as much (a model's boxes of
  the same cash vary from look to look: google/gemma-3-27b-it's boxes of cash lying in the MOBIL drawer wandered
  14 % of the frame width over six looks, 2026-12-20, `travelled` in `server/track.js`). Cash that leaves a register
  zone and that the tracker follows 12 % of the frame width from where the AI saw it (on a camera without register
  zones: any mark it follows that far), or goes out of sight after moving 4 %, in a hand or
  anywhere outside the register zones, makes the camera's next frame a look at once (at most one per 8 s, past the
  interval and the motion gate) with its path as the reason for the look: "the server's motion tracker followed the
  cash you marked: marked 6 s ago at the middle right (75%, 35%), in person A's right hand, inside a register zone;
  then 4 s ago at the middle center (65%, 44%), in person A's right hand, outside the register zones; then went out
  of sight with person A's right hand just now at the bottom center (38%, 70%), outside the register zones (marked
  things move all the time in normal work)". Every look at the camera also has the paths of the last 30 s that were
  in a hand or moved 4 % in its prompt (`cashText`, after the person tracker's words: three at most, five stretches
  each; a mark lost where the AI saw it says nothing about where the cash went), with what they can and
  cannot say: where the cash went, not why, and no evidence by themselves. The AI judges the frame by the rules, and
  a match is an alert with the usual cooldown and notifications. The live tiles and the alert clips draw a tracked
  mark with a cross at its middle and its trail over the last 3 s (`withTrails` in `public/js/core.js`): red, named
  after the hand and with a ring at it while in one ("cash · A right hand"), dashed while the hand hides it,
  "cash · at register" inside a register zone, and for 3 s where it ended ("cash · into register",
  "cash · out of sight · A right hand", "cash · out of sight"). `/api/status` has each camera's tracked marks
  (`tracks`: with the hand and how many places its path has) and `ai.cameras[id].cash` (`cashStatus`: since the
  server started the paths followed, those reported for leaving a register zone, those ended in the register, in a
  hand or elsewhere, and the looks asked for). It runs on every cash rule's camera on every site, existing and
  future: the rule's `track` guide and *pocket* cue turn it on and its zones are the register zones, with no setting
  of its own. `test/track.test.js` shows it on made-up pictures. The AI only sees the cash as well as the picture
  shows it: in a small or distant picture a bill is a few pixels, so marks and tracking are rough there; the bank
  note close-up below gives it the cash area at the camera's full resolution. A mark starts where the AI's box is,
  so a model that places its boxes poorly starts it in the wrong place (google/gemma-3-27b-it on the live MOBIL
  cameras, 2026-12-20: most of its boxes ran past the picture; read as corners they are better, not good).
- **The cash watch** (*Cash watch* in **Settings → AI models → Monitoring**, `settings.analysis.cashWatch`, on by
  default; `server/cash-watch.js`): on a cash rule's cameras the server itself finds the hands and the bank notes in
  them, in every AI frame the camera gives (measured on MOBIL: about 1.4 a second), with no AI call. The AI looks every few seconds and its cash marks were often wrong:
  in a MOBIL alert clip (COUNTER-REG01, 2026-12-20) its "cash" boxes sat on the touchscreen a hand tapped and then
  on a black thing on the counter, while the open drawer's bills and the bills in the clerk's hand had no mark, and
  no hand was marked at all. Two small models in the detector's worker thread now look at the camera's own AI frames
  (`watchCash` in `server/analyzer.js`, while the camera may have someone in view; no new connection to the camera):
  MediaPipe palm detection (OpenCV Zoo, Apache-2.0, 3.9 MB) finds every hand, on square tiles of the picture so a
  hand is large enough for it (`palmTiles`) and on a square around each of the two largest people the person tracker
  follows (`personTiles`: a clerk across the room under a ceiling camera has hands of 20 px in a 768 px frame, which
  the picture's own tiles do not show the model large enough; in the square around the clerk it found them at 0.67
  to 0.79), and the picture half of CLIP ViT-B/16 (OpenAI, MIT; the 8-bit ONNX of
  `Xenova/clip-vit-base-patch16` on Hugging Face, pinned to one revision, 87 MB; OpenVINO runs its weights at full
  size: about 130 ms a cut and 1.2 GB of memory a detector thread) says how much the cut around a hand
  looks like bank notes: its picture vector against 17 lines of words (two more only name things, below), three of them cash (paper money, dollar bills
  in a hand, a stack of banknotes) and the rest what else is at a counter (an empty hand, a phone, a paper receipt, a
  credit card, a touchscreen, a lottery ticket...), whose vectors `scripts/clip-words.mjs` made once with the model's
  text half (`server/cash-words.json`; the server loads neither the text model nor a tokenizer). Measured on that
  clip's frames: bills in the clerk's hand 80-95 %, the open drawer's bills 90-93 %, a hand on the phone 5-14 %, the
  touchscreen 0-1 %, the black thing 3 %, receipts and notes on the counter 6-11 %. The cut around a hand is 2.5
  times the palm's box and at least 11 % of the picture's width: bills stick out of a hand, and a tight cut shows a
  hand and a strip of paper (the same hand with bills: 20 % in a 48 px cut of a 768 px frame, 80-92 % in 77 to 95
  px; a phone, a knee and a pack of cigarettes stay under 13 % at every size). Both models are downloaded when
  a camera first needs them and checked by SHA-256 like the others. Per camera the watch keeps:
  the hands (followed with ByteTrack, *Detection engine*: the same hand about 12 % of the frame width from where it
  was heading, or about three times its own size; each with a number while it is followed, a new one when it is lost
  and found again; drawn, and scored,
  once it has moved 2.5 % of the frame width, lies on a person the person tracker follows (within their box and a
  tenth: a clerk's hands holding a phone still for a minute are hands) or the palm model is sure of it, since what
  that model takes for a hand on a still thing never moves and is on nobody), each hand's cash score smoothed over its readings (it holds cash from 50 %, until
  under 30 %; scored every 0.6 s while it may hold cash, else every second, two hands a picture at most); the state
  of the camera's cash: *Cash inside zone* or *Cash outside zone* (the cash rule's zones on the camera, the register
  zones; *Cash in view* on a camera without zones; the AI's marks the tracker follows count as cash in sight too),
  *Cash into register* for 3 s after cash went out of sight inside a zone, *Cash lost* for 5 s after it went out of
  sight elsewhere, else *Idle*; and what became of cash a hand held. Cash that goes out of sight inside a register
  zone is normal. Cash a hand held inside a register zone (two readings in a row, or one from 80 %) within the last
  15 s that goes out of sight outside the zones (the hand closed or turned, or left the picture) waits 2.5 s (three
  pictures at that rate; a hand not found for 2.5 s is gone, and is no longer drawn after 1.5 s): when
  another hand within 15 % of the frame width shows cash by then it was handed over (a customer's change: normal;
  the same hand found again keeps what it took), else the camera's next frame is a look at once, as for the cash
  path (at most one per camera every 20 s), with the reason "the server's hand and cash detector ... saw hand 3
  (person A's right hand) held bank notes inside a register zone 6 s ago and took them out of the register zones,
  where they went out of sight 2 s ago at the bottom left (18%, 91%), while the hand stayed in view ...; no hand
  nearby showed them afterwards". A hand is named after the person tracker's person when a pose's hand is there.
  Every look at the camera also has in its prompt (`watchText`, after the cash paths) the hands that hold cash now,
  the hands whose hold the model scored as no bank notes ("hand 4, at the middle right (79%, 59%), holds no bank
  notes the model can see (what is in and around it is 5% like bank notes: something else, or nothing)") and what
  became of the cash of the last 30 s, with what it cannot say (bank notes in a closed hand are out of its sight;
  where, not why; no evidence by themselves). **The picture the AI gets shows them too** (`lookDrawn` in
  `server/analyzer.js`, with every other detection of the server's: see *Detections on the AI's pictures*): a blue
  box "HAND 3 4%" around each hand the watch followed at the look's moment (`watchAt` in `server/track.js`), a
  green box "HAND 3 CASH 90%" around a hand that holds cash. **What a hand holds, by name** (`heldOf` in
  `server/detector-worker.js`, the mark's `holds`): each line of words has a plain name (cash, phone, receipt,
  card, merchandise, paper, lottery ticket, cigarettes), and two lines are there for a name only (coins, scratch
  card: `extra`, left out of the bank note score, which stays as it was measured). A hand whose cut looks most like
  the lines of one name (half the softmax at least) carries it: "hand 3 · lottery ticket" on the tiles, "HAND 3
  LOTTERY TICKET" on the AI's picture, "it looks most like a lottery ticket to the model, a guess" in the prompt.
  The names are the picture model's guess from a small cut and have not been measured on live pictures; nothing is
  decided by them. **The boxes are as large as what they mark** (owner, 2026-12-21: "Some boxes are marked too
  big"): a hand's box is the palm's times 1.2 (`handBox` in `public/js/boxes.js`, the tiles' and the AI's picture's;
  it was 1.5), the cash box the palm's times 1.4 (it was 1.8). The same number of pictures goes to the AI as
  before. **A cash alert needs bank notes the server saw** (`noCashSeen` in `server/analyzer.js`, `cashEvidence` in
  `server/cash-watch.js`): the vision model reported cash that was not there (a clerk with a phone in both hands as
  "cash moved from the register towards the waist", a clerk waving a hand as "concealed an item near the waist", a
  counter with only a knee in view as "cash taken from the register": seventeen alerts of the cash rule in forty
  minutes of one night on MOBIL's three counter cameras, 2026-12-20). So a sure match of a rule that follows cash is
  an alert only when the server's bank note model saw bank notes on that camera too: in a hand, or in a mark of the
  AI's that scored from 50 %, within a minute of the look; or in the look's own picture, at any hand the palm model
  finds there (moved or not, also in the squares around the people) or in about twelve cuts over each of the two
  largest people in it (the AI's person marks and the tracker's; from 40 %: a cut is not centered on the bills as a
  hand's is). Measured on the frames of three of those alerts: hands 3-11 %, cuts 12-21 %, no bank notes seen; on a
  frame with bills in the clerk's hand: 70-90 % at the hand, 61 % in the best cut. Seen nowhere, the match is a
  check instead (`alert.unseen: 'cash'`, the activity's first line "the server's bank note model saw no bank notes
  on this camera", the alert page says so, the same limits as any check), because bank notes can be too small,
  folded or covered for the model: seen and marked, not dropped. While the site's cash watch is off, its models are
  not there, or the detector is busy or fails, the alert goes out as before. The check takes about one to two and a
  half seconds of the detector's thread (measured on a development PC), only for a match with no bank notes seen
  lately. **The AI's own cash marks are checked** on the look's frame by the same model (`cashScores`): a mark under 25 % is dropped before the
  observation is stored, so it is neither drawn nor followed (the verdicts stay the AI's). The live tiles and the
  alert clips draw the watch's marks with the tracked ones (one `track` event, one clip timeline: `noteWatch` in
  `server/track.js`, `drawBoxes` in `public/js/core.js`): each hand a box with a dot at its middle, its trail and
  "hand 3 62%" over it (or what it holds, when the picture model can name it: "hand 3 · phone"), blue, red once it holds cash; a green box "cash · 94%" with its trail around a hand that holds cash; the state as
  a caption at the top ("‹ Cash inside zone ›" green, outside amber, lost red, idle gray). An alert's clip and its
  extended video both keep them: the watch's marks are in the camera's mark timeline at their picture's time
  (`marksBetween` in `server/track.js`, kept 3 minutes, a snapshot that says nothing new within a second left out),
  and `clipMarks` in `server/clips.js` stores the part of it each video covers (900 snapshots at most), which the
  alert page's player draws as the video plays (`test/clips.test.js`). While the watch is on, a
  tile leaves out the last look's own cash marks: only cash found now is drawn. The work is paced: one picture per
  camera at a time and at most one every 0.3 s, and over all cameras at most 30 % of a detector thread's time
  (a picture with bank note cuts takes longer, so fewer follow), at a low priority (left out while three pictures
  wait at every thread, one more than for the tracker's: `CASH_QUEUE`). A picture the detector had no time for is
  offered again 150 ms later, three times at most, unless a newer one was taken meanwhile (the next frame is most
  of a second away; `refused` in the watch's status counts those given up). On MOBIL with one detector thread the
  three cash cameras got a picture every 8-10 s (2026-12-20, 1.0.84): 5,330 pictures in 4.8 hours, 44 hands that
  held cash and not one look asked for, since a hand is followed only from one picture to the next. The cameras take turns: a camera refused a picture (the watch's share is used up, or the
  detector is busy) gets the next one before a camera that just had one (live on MOBIL the camera with the most
  frames took most of them, COUNTER-GAS&REG got one every ten seconds, and a hand seen that seldom is a new hand
  each time, never followed and never drawn). Measured on the VPS's processor (OpenVINO, 2026-12-20: *Detection
  engine*): about 2 ms a tile for the palm model, about 130 ms more per hand scored (on a development PC with ONNX
  Runtime before: 50-90 ms a picture for the hands, 70 ms per hand scored). `/api/status` has `ai.cameras[id].watch` (`watchStatus`: the state, the hands followed now, and since
  the server started its pictures, hands, hands that held cash, cash into the register, handed over, lost, looks
  asked for, AI marks dropped and pictures refused) and the detector's `cash`, `cashRuns` and `cashMs`. It cannot see bank notes in a
  closed fist, and it knows bank notes only as well as the picture shows them (a small, dark or blurred picture
  scores low). `test/cash-watch.test.js` shows it with given hands and scores, `test/detector.test.js` the two
  models' reading.
- **Bank note close-up** (*Bank note close-up* in **Settings → AI models → Monitoring**,
  `settings.analysis.cashZoom`, on by default; `cashCloseUp` in `server/analyzer.js`, `server/closeup.js`). On a
  camera that an active rule with tracked objects watches (*Suspicious cash movement*), a look while someone may be
  at the cash (the camera's last look saw someone or something tied to a rule, the tracker asked for the look, the
  person check found someone, or Analyze now; else only when the person check's detector finds a person in the frame
  within the cash area) carries a second picture: the cash area cut from the camera's main video at the frame's
  moment. The cash area is around the rule's zones on the camera (the registers the operator marked, plus a fifth of
  their size on each side, at least 5 % of the picture), joined with the people the person check's detector finds
  reaching into it (a tenth more on each side): the cash changes hands in front of the register, so the hands holding
  it are often outside the zones (seen on the live COUNTER-GAS&REG, whose zones cover the register machines while the
  cashier's hands are below them). When the people make it more than 60 % of the picture, the zones' area alone.
  Without zones it is around the people the detector finds (none when that is more than 60 % of the picture). The cut
  comes from the main video the server already holds, for alert clips or for the looks of an AI that reads the main
  stream (`heldVideo` in `server/clips.js`): no new
  connection to the camera, and no close-up without that video (clips off, or the AI and the clips on the sub-stream) or for AI
  frames from recorder snapshots. It is as sharp as the camera records it, at least three quarters of the frame width
  wide and at most one and a half times the frame width (on the MOBIL counters: 1280×720 main video against 768 px AI
  frames, so a bill has about 1.7 times the pixels, and a small cash area is enlarged on top). A camera whose main
  video is not 1.2 times as wide as its AI frames gets none for 10 minutes. A cut that fails or takes longer than 3 s
  leaves the look without it, never without the look. The prompt tells the model where the close-up was cut from and
  asks for every US dollar bill in it (`banknotes`: a box in the close-up, where it is: hand, drawer, counter,
  pocket, bag, and whose hand), never receipts, lottery or scratch tickets, coupons, cigarette packs, cards or
  phones, and to judge the rules with it. The server puts each bank note back on the frame (`toFrame`) as a `cash`
  mark of the rule, followed by the tracker like the others; when the close-up has any, they take the place of the
  cash the model marked on the frame inside the close-up's part. The observation keeps where the close-up was cut
  (`closeUp`, in the stored observation and its `observation` event; `/api/observations` leaves it out), and an alert
  of the cash rule keeps the close-up itself (`alert.closeUp`: `{ frame, box }`; the alert page shows it under the
  video, and it is deleted with the alert). The bank notes are found by the vision model, not by a model on the
  server: no open detector knows them (the person check's YOLOX-S has COCO's 80 classes, none of them a bank note),
  and on a store counter receipts, lottery tickets and cigarette packs look much like them. It costs no extra AI
  call, but those looks carry a second picture (more input tokens). `/api/status` has each camera's `closeUp` (made
  and failed since the server started, and `noGain`). `test/closeup.test.js` shows the cash area, the way back to the
  frame and the prompt's words.
- **Detections on the AI's pictures** (*Detections on the AI's pictures* in **Settings → AI models → Monitoring**,
  `settings.analysis.lookMarks`, on by default; `server/look-marks.js`, `lookDrawn` and `markStrip` in
  `server/analyzer.js`; owner, 2026-12-21: "Draw all detections on the camera screen, so it will helps AI model to
  analyze", "the camera frame and video", "Use a name for the marked box like Human or Person, Employee,
  Merchandise, Cash, Coin, Scratch Cards, Lottery Tickets"). The server's detectors know things the vision model
  has to guess from one picture: who is staff, which person the prompt's "person A" is, that a hand it takes for
  holding cash was looked at and holds a phone, that the zone it calls empty has someone standing in it. So every
  call of a look, for every rule, gets the frame with all of it drawn on (one pass over the picture with the zones,
  in the image worker; the stored frame and the clips stay clean): a white box **PERSON A** around each person the
  detector found in that frame, with the letter the person tracker follows them under, and a violet **EMPLOYEE B**
  for one it knows as staff (a recognized face, or the camera's staff area); a red **MERCHANDISE A** around an
  item the tracker saw that person take and follows in their hand, where the goods detector saw it; the cash watch's blue **HAND 3 4%**
  or **HAND 3 LOTTERY TICKET** and green **HAND 3 CASH 90%**; a tan **CAR ABC1234** (truck, bus, motorcycle,
  bicycle) with the plate the plate reader read on it, and **BAG**; a red **KNIFE?** or **BAT?** where a rule asks
  the detector for them. The detector's objects are the frame's own (`objectsIn`: the one run per frame the person
  check already makes, waited for 1.5 s at most; without it, the tracker's people where it had them). Not drawn:
  goods on shelves and furniture, a place the AI already found nobody at (a poster the detector takes for a
  person), an item that went out of sight or that the tracker only thinks is still in the hand, the AI's own earlier marks, and anything about what someone does. **The
  look's video has them too**: each of its fifteen moments carries the people where the tracker had them then (between
  two of its pictures, on the way from one to the other: `peopleAt` in `server/track.js`), with their letter, the
  items in their hands (`itemsAt`: the same way, between the pictures they were seen in) and the cash watch's hands and cash, in the same colors (`stripMarks`, drawn per moment:
  `tileRects` in `server/zones.js`, `STRIP_PAD` in `server/stream.js`). The prompt says what the boxes are, only
  for the kinds that were drawn (`legend`): measurements, not part of the scene, never to be described or listed;
  a box says where something is and what a detector takes it for, never what it does, and is no evidence by
  itself; the detectors make mistakes and miss things, and what has no box counts just the same. When the strip has an
  item on it, the prompt also says how to read its red box from moment to moment: follow where the item went, and
  where the box is missing look whether it is still in the hand, in a bag or clothing, in a store basket or back on
  the shelf. **The AI's own boxes take the detector's size** (`fitBoxes`): a model's box of a person, a vehicle or a bag is often loose, so
  each takes the box of the detector's object of that kind it overlaps most (from 0.3 of overlap, or 0.12 when it
  covers 70 % of the detector's box), in the alert's picture, the tiles and the clips; one the detector did not
  find keeps the model's box, and so does the cash it marks. No extra AI call and no extra picture; the prompt is a
  few lines longer on a look with boxes. Off: only the cash watch's hands and cash, on a cash rule's pictures, as
  before; the zones are always drawn. `test/look-marks.test.js` shows the marks, the legend and the fitting on
  given detections, `test/motion.test.js` the drawing.
- **Marks that move with what they mark** (`glided` in `public/js/video.js`, `clipMarks` in `public/js/core.js`;
  owner, 2026-12-21: boxes, points, hands, cash and merchandise "should accurately and smoothly moves with
  movements"). The server finds a person about once a second and a hand a few times a second, and a mark drawn only
  where it was last found jumped from place to place while the video ran on. On the live tiles a mark that is the
  same mark as before (`markKey`: a person, an item, a hand, the cash, a vehicle) now moves from where it is drawn
  to its new place in the time the last step took (80 ms to 1.2 s), box, pose, hand ring and the tip of its trail
  together, drawn again every frame while it is on its way; it aims 0.6 of its last step ahead (its own size at
  most), since where it was found is already behind by the time it is drawn, so a walker's box stays on them
  instead of a step behind (measured in a local run: a box crossing at 5 % of the picture's width a second moved
  3 to 4 px every 100 ms on a 718 px tile, where it had jumped 36 px once a second). In an alert's clip a mark
  that is in the next snapshot too is drawn on its way there, by the video's own time. The tiles also name what
  the detector found beside the people: each vehicle (*Car · ABC1234* with the plate read on it) and bag
  (`thingMarks`, sent with the people in the `people` event), which take the place of the last look's mark of the
  same thing. A vehicle is named only where one can be (`seesVehicles` in `server/analyzer.js`: a camera whose area
  is Outside, one that reads plates, or one a rule about vehicles watches), on the tiles and on the AI's pictures:
  inside a store the detector takes a display of products for a car now and then, and the model then wrote about a
  "detector box labeled CAR" on a shelf (AMOCO, COUNTER FRONT, 2026-12-22).
- **The look's video** (owner, 2026-12-22: "keep only Video Clip sending to AI model for all alert rules"; `lookClip`,
  `CLIP` and `markStrip` in `server/analyzer.js`, `grabOnce`'s `strip` and `stripVideo` in `server/stream.js`,
  `videoGap` in `server/openrouter.js`). **Every look of every rule goes to the AI as one picture, the look's frame,
  and a short video of the moments around it.** There is no switch for it and no look without it. Why a video: hiding
  an item takes about a second, and a look is one picture at least 5 s from the last, given the frame of the strongest
  movement, which is the most blurred: the hand going to the pocket is almost never in it. Seen on MOBIL
  (2026-12-18): 12,281 looks at the 12 shoplifting cameras in 72 h, 9,342 of them with people, made 2 matches, both
  guesses from an item no longer seen in a hand, one of them on the night clerk.
  **What it is**: fifteen moments, each 0.6 of the frame width, **beginning where the camera's last look's video
  ended**, 15 s before the frame at most, and ending about 1.3 s after it, so no second between two looks goes
  unshown (`videoSpec` in `server/closeup.js`; owner, 2026-12-22: "apply this for all camera and rules", "all existing
  and future sites and VPS": it is in the code, with no switch and no site setting). Why: on AMOCO ROSEDALE's COOLER
  camera (2026-12-22, 5:59 AM) one look's video ended as a shopper opened the cooler door and the next began 7 s
  later, as they walked off; the drink went into their bag in between, no look showed it, and Spacture alerted
  ("Bagging detected"). A camera makes one look at a time and a look takes 8 to 13 s, so the looks of a busy camera
  are 12 s apart or more, and five seconds of video each left more than half the time out. With no look in the last
  15 s the video begins 15 s back while something has been going on (the movement, or a person in view: `began`),
  never more than a second before that began, and 3.3 s before the frame otherwise, as before 1.0.111. The fifteen
  moments are spread evenly, so they are a third of a second apart over 5 s and about 1.1 s apart over 16 s (the
  price of no extra tokens: a hand that hides an item within a second is then in one or two moments, not three), and
  the frame's moment is always one of them. On a look with a rule about what hands do, such a longer video is cut
  around where the person tracker had the people at each of its moments too (they walked on since). The prompt says
  how far apart the moments are, where the frame's moment is, and that the video begins where the last one ended.
  The last one is the last the AI answered (`w.clipEnd`): after a look whose call failed, the next video reaches back
  over what no call showed.
  Still not shown: more than 15 s between two looks of a camera where something went on all the while (its
  earliest seconds). `/api/status` counts these videos (`joined`). The moments carry the server's boxes (`markStrip`, see *Detections on the AI's pictures*). One
  ffmpeg run tiles the moments into one picture, the boxes are drawn on it, and a second run makes an H.264 MP4 of
  them (`untile`). **Each moment lasts one second of the video**: a model reads a video at about one picture a second
  (Google's Gemini: 1 a second by default, and a call through OpenRouter cannot ask for more), so at real speed it
  would see one moment in three of a hand that hides an item within a second; the prompt says how the video's seconds
  map to real time and where the frame's moment is in it (`videoText` in `server/closeup.js`). On a look with a rule
  about what hands do (theft, the *conceal* cue: *Shoplifting detection* or a rule of the operator's own that says
  conceal, shoplift, steal...; cash, the *pocket* cue) it is cut around the people, with room for where they walk in
  those seconds (a quarter of each one's size on each side; the cash area's way without zones; the whole picture when
  they fill most of it or nobody is found); on every other look it is the whole picture. The call carries the frame,
  the bank note close-up on a cash rule's camera (still a picture: bank notes cannot be read at a video's size), and
  the video as OpenRouter's `video_url` part with the MP4 as a data URL (`openAIMessages` in `server/providers.js`).
  **The moments after the frame decide** (MOBIL, GROCERY-03, 2026-12-18: a strip of pictures that ended at the frame
  showed a customer lowering a bottle toward her open handbag, the model wrote "placed a bottled beverage into their
  own handbag", and the next second, which it did not have, showed the bottle still in her hand): the prompt says an
  item went into a bag or clothing only when the video's last seconds show it inside or gone and the hand coming away
  without it, and each theft rule's entry also answers `inHandAfter`, before its verdict (`HELD_KEY`, `HELD_TEXT`):
  whether the item is still in a hand after the frame. A theft match whose item is still in a hand is no match and no
  alert; the observation keeps it as `held: true` on that rule, so they can be counted. A cash rule's look has the
  video without that answer: cash still in a hand after the frame can be a sale's change. A rule whose own words say
  both ("an employee pockets cash") is a cash rule here (`asksHeld`).
  **Where it comes from**: pictures the server already has, with no new connection to the camera: the compressed video
  of the stream the camera's AI reads. That is the video it holds for alert clips when the clips are cut from the same
  stream (`heldVideo`, `heldStream`; a new site cuts them from the sub-stream). **With the AI on the main stream and
  the clips on the sub-stream** (owner, 2026-12-22: "Use sub stream for Live view and clips. For AI model, use main
  stream") the AI's own ffmpeg passes the main stream's compressed video on as well (`lookCopy` in `server/stream.js`,
  a second output, as for clips) and the server keeps its last 30 s for the looks (`lookBuffers` in `server/clips.js`,
  at most 60 MB a camera): the AI's video is then as sharp as its picture, where until 1.0.112 it was cut from the
  clips' 640 px video; the bank note close-up and the zoomed person check find the main stream's video there too.
  What that split costs: each camera sends both streams all day (a main stream is 2-6 Mbit/s: AMOCO ROSEDALE's
  line carries about 15 Mbit/s in all), a look's video is cut from up to 16 s of the larger video (more CPU a look),
  and the AI's motion check and the trackers get the main stream's keyframes only (a picture every 1-4 s, not four a
  second: *Streams*). `/api/status` says what each camera's last video was cut from (`video.source`: `main`, `sub`
  or `frames`). Else the AI stream's own last 17 s of frames (`keepRecent`,
  `frameMoments`: clips off, or a source that is no RTSP stream; each moment the nearest frame no more than 1.5 s
  off, at least 3 different ones and one after the frame, so a camera read once a second still makes a video, a
  coarser one). The look's frame is often older than what the server already holds (a look gets the frame of the
  strongest movement); else the video waits for the moments after it, 2 s at most (`heldUntil`: the held video runs a
  second ahead of the AI's frames, so it rarely waits). From held video the cut starts at a keyframe, up to a few
  seconds before the first moment, and those seconds are dropped before the moments are picked (`trim` and `setpts`
  ahead of `fps` in `ffmpegOnce`; until 1.0.92 ffmpeg skipped them after the tiling, and moments came up to 3 s late
  or white: MOBIL, 2026-12-21, 60 of 1,606 failed with "Conversion failed!").
  **No video, no look, and each says why**:
  - *The model.* Only an OpenRouter model whose entry in the list of the site's key names `video` among its
    `input_modalities` gets a look (**Browse models** marks them *video*, and the model dropdowns list the others
    under "no video: cannot look at cameras"; mostly Google's Gemini models). `videoGap` answers from the list the
    site last read and reads it again in the background when it is an hour old; until the first list is in nothing
    is held back. A default vision model that takes none turns the site's AI off with the reason on every page
    (`aiMissing`: "the default vision model x takes no video: every look sends the AI a video clip, so pick a model
    marked "video" under Settings → AI models → Browse models"); an agent given such a model has its calls not made,
    with the same words as its error. The direct providers' lists (Google, OpenAI-compatible, Anthropic keys) do not
    say which models take video and their calls carry none, so a site whose model is one of theirs gets no looks. A
    compared model (*Compare a model*) is asked only when it takes video.
  - *The camera.* A camera whose pictures come too seldom (a recorder's snapshot address: one picture every 5 s) has
    no video to make and is not looked at: "No video for this look, so it was not made: this camera's pictures come
    too seldom to make a video of (a recorder's snapshot every few seconds): connect it by its video stream". So is
    **Analyze now** on a camera no active rule watches (the server keeps video only of cameras a rule watches).
    These are not tried again with the same frame (`NO_VIDEO`).
  - *The moment.* A camera whose stream has just started gets its first look once the server has the 3.3 s before a
    frame (`hasVideo`: no look is begun sooner), and a look takes the frame of the strongest movement only while
    the server has that moment's video, else the newest frame (held video reaches back two minutes; the AI
    stream's own frames 17 s). **Damaged video** (*Streams*; owner, 2026-12-22: "Send good moments"; on AMOCO ROSEDALE's H.265 5% of the
    looks had some): each damaged moment shows the nearest good moment in its place (`fill` in `stripVideo`), the
    prompt says which seconds of the video repeat and that what happened in them is not known, and the look is
    made. Video with fewer than 3 good moments, or video that the server
    no longer holds: that look is not made, and the camera's next look comes when it is due. A video ffmpeg could
    not make or that took over 4 s, or a picture that came late on a camera read once a second: that look is
    tried again within seconds, like a failed call. A look whose AI
    call failed is made again with the video it already had (kept with the look that is owed, `w.retry.video`).
  - *The provider.* One that refuses the video fails the look with its own words; nothing is sent without the video.
  **Cost**: no extra AI call. On the server, two ffmpeg runs and a larger picture to draw on for every look (before
  1.0.109 only the looks at theft cameras had a strip of pictures; the VPS's CPU with every look making a video is
  not measured yet). In tokens, fifteen video pictures on every look (Google counts 258 tokens a video picture at
  its default resolution, 66 at low), where a look at a camera with no theft rule was one picture before; what a site
  really pays shows in **AI usage**. **Not measured**: whether a model sees more in the video than it did in
  pictures; compare a site's alerts and checks in **Reports** with the days before.
  `/api/status` has each camera's `video` (made and failed since the server started; of those made, `held` from held
  video and `frames` from the AI's own frames; `source`, what the last one was cut from; `joined`, beginning where the last look's video ended; `filled`, made with good moments in place of damaged ones; `damaged`, not made because nearly all of it was
  damaged). The shoplifting
  guide counts only an item seen going into clothing or a bag, in the frame or the video, with the hand coming away
  without it: an item that is simply no longer seen in a hand (put down, put back, brought to the counter to pay, out
  of view), an item still held next to, over or in front of an open bag or the body (carried, often to the counter),
  and staff at work (behind the counter, or named staff by the server: recognized by face, or in the camera's staff
  area) do not count. The guide is looked up per rule at every look (`RULE_GUIDES` by the rule's key, `conceals` by
  its words), so every site's shoplifting rule, older ones and those of sites made later, gets it.
  `test/clips.test.js` makes a video from held video's moments (and reads back that each second of it is the next
  moment) and tiles JPEG pictures, `test/closeup.test.js` checks its words, `test/engine.test.js` shows a look that
  carries one, a look whose video the provider refuses, and a model that takes none (no call, and the site says why).
- **Person track review** (*Person track review* in **Settings → AI models → Monitoring**,
  `settings.analysis.trackReview`, on by default; `trackSheet`, `sheetPerson`, `sawPeople` and `leftCues` in
  `server/analyzer.js`, `server/person-track.js`, `grabOnce`'s `follow` in `server/stream.js`; owner, 2026-12-22:
  "Implement person track video analysis like Spacture"). A look judges one picture and, with its video, five
  seconds around it. Taking an item and hiding it takes ten to twenty: on AMOCO ROSEDALE's COUNTER FRONT a man held a
  small item, opened his jacket, put his hand inside, closed it and walked off; five looks in those 20 s said "no
  match", each of its own picture, while Spacture, which scores the video of one person's whole track, raised it
  (2026-12-22, 12:09 AM). So on a camera a rule about taking merchandise watches (`sheetFor`: the same rules as the
  taken veto), with *Person tracking* on, **a shopper who leaves gets a look of their own, and its video is their
  track** (`leftCues`, the `left` cue): one who was in view 6 s and is gone with 4 s or more that no look's video
  showed (`sawPeople`) gets it, made at the last picture the tracker found them in (while that is 15 s old at most);
  on AMOCO, whose looks are 20 s apart, someone who hid an item and walked on was out of the picture before the next
  look. It is one of the camera's looks in hand, like every look a cue asks for, so the camera's calls an hour stay
  within its interval. **The track**, for that look's theft rules in place of the clip (since 1.0.109; until then
  every theft look carried one shopper's track as a second picture): up to 12 moments of the 20 s before the look's
  frame (and what the tracker has of the second and a half after it), evenly over the time the tracker found that
  person (`trackMoments`; fewer than 4 pictures or 3 s is no track), each cut around the person where the tracker had
  them in that very picture, in one window size for all the moments that moves with them (`trackWindow`: their
  largest box, half again their usual one at most, with room around it; none for someone who fills the picture or is
  under 24 px wide in the tracker's picture), enlarged up to twice (a moment is 160 to 224 px wide and 420 px high at
  most), the oldest first, each one second of the video (`stripVideo`). The pictures are the person tracker's own,
  one or two a second, kept for 35 s on such a camera (`w.trackShots`); one ffmpeg run cuts and tiles them and a
  second makes the video: no new connection to the camera, no picture decoded in JavaScript, and no extra call. The
  server's boxes are on its moments as on the look's video (`stripMarks`, each moment with its own cut): the people
  the tracker found there with their letters, and merchandise the item tracker follows in red. The prompt
  (`trackText`) says whose track it is, how far apart its moments are, to follow the hands and what they hold from
  moment to moment, that its moments are evidence like the first picture's, and that what happened between two of
  them is not known. **Whose track** (`sheetPerson`): the shopper the cue names, never staff. **What comes of it**:
  the theft rule is judged as at every look, with the taken veto (above): seen being taken by the AI and by the item
  tracker, an alert; by one of them, a check. A match from a call whose video was a track which neither saw the item
  being taken for is a **check** too, not nothing (`reviewed`): hiding an item seen over the sequence is worth a look
  by a person, as Spacture flags the gesture, but it is never an alert by itself, and never under the rule's minimum
  confidence. The alert's page shows the track's moments under its picture, as one picture (`alert.track`: the
  moments, the person's letter, how many moments of how many seconds), the observation keeps whose track the look had
  (`track`), the funnel counts the `left` looks (`cue:left`), and `/api/status` gives per camera `track` (the tracks
  made and failed and the looks a shopper's leaving asked for, since the server started). What it is not: no model of
  the server scores the video (no open model trained on shoplifting video is good enough to rely on, and there is no
  labelled video here to train one); the vision model reads the sequence. And a cut enlarged from a 640 x 360 picture
  shows no more than that picture has. A track that fails or takes longer than 4 s leaves the look with its clip,
  never without the look.
  `test/person-track.test.js` shows the moments, the cuts, the words and moments cut from made-up pictures of a
  walking person; `test/track.test.js` one person's path; `test/look-marks.test.js` the marks on moving cuts.
- **AI agents** (owner, 2026-12-20; `server/analyzer.js`): each enabled alert rule is an AI agent, named after the
  rule, and each camera ticked in it is one of its *sub-agents*, named after the camera. A sub-agent watches only its
  camera, and only for its rule: what the rule's *What should the AI watch for?* box describes (the rule's reading,
  `ruleActions(rule).detect`, else its words). The rule's built-in guide only helps to recognize that and never adds a
  situation the words do not name (`ruleText`). The agents are the rules themselves and are never stored: a rule
  turned on or off, a camera ticked or unticked, a rule's hours and a deleted or moved camera add, remove or pause them
  at the next frame, with nothing to keep in step. Stored is only the model each agent asks (`settings.agents.models`,
  by rule id, per site; none = *Default*, the default vision model).

  A look at a camera is made by its sub-agents whose rule is active now (`subAgents`). Sub-agents make no calls of
  their own: they go through **one call per model their agents ask** (`callGroups`, `askAgents`; owner: "without
  increasing AI calls and cost", and that all sub-agents call through the one AI call). While they share a model
  (*Default*, as every agent starts) a look is one call, however many rules watch the camera, as it was before the
  agents. In that call each rule is its own agent's task, judged alone by its own words (`buildPrompt`), with its own
  verdict, alerts and numbers: a camera in several rules has a sub-agent in each, each on its own (owner: each rule is
  handled, monitored and alerted separately by its agent and its sub-agents). What is for one rule goes only into a
  call that carries it: its zones, the bank note close-up and the cash paths (a cash rule), the look's video (every
  call), the POS transactions (a rule about the register), and the tracker's or POS
  feed's reason for the look when it is about the rule (`hintFor`; in a call that carries other rules too, the reason
  names the rules it is about and says that it says nothing for or against the others). The reason keeps its cue when the camera's own
  interval makes the look before the cue's turn (`URGENT_GAP_MS`), so it still goes to the rules that cue is about. An agent given a model of its own adds a call a
  look on its cameras, with its rule alone. The answers make the look's one
  observation (`analyze`): the scene of a call whose rule matched (else the first call's), with the rule-tied objects
  of the others put on it (`readAnswer`). A call that fails leaves its rules without a verdict, and only
  those rules are asked again (the camera's `retry.rules`); a rate limit rests that call's agents 60 s (`agentOf`),
  and the camera's other agents go on. `/api/status` (`ai.agents`) lists each agent by rule id: its name, model,
  whether it is within its hours (`active`) or resting, its sub-agents' calls added up (runs, errors, matches,
  average call time), and its sub-agents by camera id, each with the camera's name and its own numbers since the
  server started (a user limited to some cameras sees only theirs).

  **Settings → AI models → AI agents** lists the agents (rule name and severity, state), each with its model and
  **Copy to…**, and next to it its sub-agents by camera name with what each did since the server started, in a section that
  opens closed (its heading counts them, those working and those with an error); the rules
  that are off are named (they have no agent; turned on again, a rule asks the model picked for it before). The
  default vision model and each agent's model are dropdowns of
  the live model list of every provider with a saved key, grouped the same way for every provider, in the order
  of **AI providers** (vision, split into free and paid where both are listed, then text-only). A saved model that
  is not in the lists stays selectable and says why: its provider has no key here, or the list does not have it.
  **Copy to…** gives one agent's model to the agents ticked in a dialog; picking a new default vision model opens
  the same dialog to set the agents to *Default*. The 20 agent slots this replaced (automatic or manual, each with
  its own model, cameras and calls at once) upgrade keeping the model the calls asked: when agent 1 (automatic) or
  every agent that was on (manual) asked one model of its own, every rule of the site asks it (`oldAgents` in
  `server/db.js`); otherwise every agent asks *Default*.
- **AI over remote DVR/NVR links**: a camera's *AI frames from* setting (`camera.ai.stream`) is `sub`, `main` or
  `snapshot`. With `sub` or `main` the AI follows the camera live over RTSP, or over HTTP while RTSP cannot be reached
  (see *Streams*: RTSP over HTTP, the recorder's HTTP live stream, else its snapshots once a second), so forwarding the recorder's web
  port as well as RTSP keeps the AI watching when only one of them gets through. With `snapshot` the AI polls the recorder's HTTP JPEG snapshot every 5 s (no ffmpeg, no RTSP
  session) and the motion gate compares consecutive snapshots: one JPEG per channel per 5 s instead of a
  continuous stream, and it works when only the recorder's web port is forwarded. The snapshot URL comes from
  the recorder's brand or own template (DVR/NVR channels), the ONVIF snapshot URI or a typed-in *HTTP snapshot
  URL* (RTSP cameras); a camera without one cannot be saved with `snapshot`. **Test connection** also tries
  RTSP over HTTP, the HTTP live stream and the snapshot (an ONVIF recorder's too, when its RTSP gives no video), and
  channel scans try them when RTSP fails and the web port answers, so a recorder whose RTSP port is
  unreachable still lists its channels ("HTTP only", "Snapshot only"; such channels are imported with their AI frames from the
  live sub stream, which then reads them over HTTP); the camera form's **Test** tries RTSP over HTTP and the HTTP live
  stream when RTSP fails.
- **AI client** (`server/openrouter.js` `chat()`, every AI call goes through it): an error (not an empty
  observation) when a reply has no text, with the reason (reply limit used up), usage tracking, and one model list
  (`listModels`) for every dropdown and for **Browse models**: only the models the site's keys can use, each
  provider's list read live with its key. OpenRouter's is `GET /models/user` with the site's OpenRouter key, which
  leaves out what the key's account does not allow (its guardrails, provider preferences and privacy settings);
  with no key at all the list is empty and says so. No provider is the default: a site starts with no key and no
  model (`settings.openrouter.model` empty), lists only the models of the providers it has a key for (OpenRouter's
  public list is read only for the direct providers' list prices), and its AI runs only once its default vision
  model is one of a provider with a key (`aiMissing` in `server/openrouter.js`; there is no server-wide key). Until
  then `/api/status` gives the reason (`ai.missing`: no AI provider has an API key, no default vision model is
  picked, or the default vision model's provider has no API key), which the Dashboard, Ask AI, AI Search and the
  cameras' reasons after a settings save show. A provider whose list cannot be read is left out, named over the
  model browser (`failed`) and read again next time instead of being kept for the hour. A save of the AI settings
  drops the list on the server and in the page, so the models of a key just added show at once; **Browse models**
  reads every list again from its provider and filters by provider too. Each model shows its price per 1M input / output tokens, plus
  its price per call where it has one (music models such as Lyria: never "free"), its context and reply limit; a
  router's price varies with the model it picks.
  Whether a model sees pictures (`vision`) is only what its own provider says, never a guess from its name nor
  another provider's list: OpenRouter's list gives each model's input and output kinds (pictures in, text out:
  `seesPictures` in `server/openrouter.js`) and Anthropic's its `capabilities.image_input`. Google's and an
  OpenAI-compatible server's lists say nothing about it, so their models come with `vision: null`, and the model
  browser names them over the list with a **Check them with its key** button: the picture check (`checkPictures`,
  `POST /api/openrouter/models/check`, six models a call while the page calls again until none is left) sends each
  one a 32×32 red picture through the provider's key the way a camera look goes (`chat()`, counted in AI usage) and
  asks its colour. A model that names it sees pictures; one whose provider refuses the picture for it (Google's
  "Image input modality is not enabled", OpenAI's "image_url is only supported by certain models", the "does not
  support images" of Ollama and LM Studio) or that answers something else does not; any other failure (a retired
  model, one the key's free tier leaves out, no answer within 25 s) is shown under the model and asked again by the
  next check. The answers are kept per site and model for the key and address they were given with
  (`modelChecks[<siteId>]` in `db.json`): a changed key's models are not checked until it is checked again.
  **Vision only** shows only the models a provider said see pictures, and its order field lists them as the
  providers do, cheapest first or most expensive first (`byPrice` in `public/js/pages/settings.js`: by input price,
  then output; a model with no price to compare comes last); the dropdowns list the vision models, then
  the text-only ones, then a provider's models that are not checked yet, then those whose check failed. A model id `openai:…`, `google:…` or `anthropic:…` goes straight to that
  provider with its own key (`settings.providers`, `server/providers.js`); any other id is an OpenRouter model.
  Every key is entered in one section, **Settings → AI models → AI providers**, closed until it is clicked and
  naming the providers set up: Anthropic Claude, Google Gemini, OpenAI-compatible and OpenRouter, A to Z and alike
  (`ALL_PROVIDERS` in `server/providers.js`), each with a **Test** button that lists the models its key may use.
  OpenRouter's key is kept with the model settings (`settings.openrouter.apiKey`), and its block also has the
  HTTP-Referer OpenRouter is sent. The **default vision model** is the site's one model field: every agent set to
  *Default*, **Analyze**, **Ask AI**, AI Search's re-rank, incident reports and the reading of rule texts ask it.
  **Test the default model** asks the default vision model one question through
  its provider's key (and reports OpenRouter's key when the model is OpenRouter's).
  - **OpenRouter**: chat completions with `image_url` data URLs (and a `video_url` part for the look's video:
    *The look's video*), cost from OpenRouter, live model list with vision
    filter and prices, the models that take video marked *video*. Every call goes to the model asked for at its cheapest host (`provider: {sort: "price"}` in
    `sendOpenRouter`): OpenRouter tries the hosts that run that one model from the lowest price up, the next when a
    host is down. Left to spread the calls over the hosts itself, it charged 1.41 times the model's list price.
    Reasoning ("thinking") models are set per site in **Settings → AI models → Reply
    options**: the **Let the model think** switch and the **Thinking limit (tokens)** field (128–4096, default 512;
    `settings.openrouter.thinking`, `thinkingTokens`). On sends `reasoning: {max_tokens: <limit>, exclude: true}`
    with the limit added to `max_tokens`; off sends `reasoning: {enabled: false}`. Some models ignore an effort hint and would think for thousands of paid tokens
    per frame, or spend the whole reply limit and answer nothing. Some think while it is off: GLM-5.3 Flash called by
    its own id (`z-ai/glm-5.3-flash`) thought about 800 tokens on a busy camera's look that asked for no thinking
    (seen live: about 5 s a look instead of 1.8), where the same model under the `~z-ai/glm-flash-latest` alias
    hardly thought. A reply that is empty because the whole limit
    went to thinking is asked for once more without thinking (`send` in `server/openrouter.js`): that call is
    quick and cheap and answers, where the same request again would think the limit away again. Both calls are
    counted; only when the second is empty too is it the error "returned an empty answer".
  - **OpenAI-compatible** (OpenAI, Groq, Ollama, LM Studio, vLLM… by base URL; a local server needs no key): chat
    completions with `image_url` data URLs; the server's `/models` list, which does not say which models see
    pictures (the picture check asks them).
  - **Google Gemini**: native `generateContent` with inline JPEG data and `responseMimeType: application/json`; the
    models that take `generateContent` in Google's list, which does not say which see pictures either. Google's
    "You exceeded your current quota" for a model whose free-tier limits are all 0 is said as "<model> is not in
    this key's free tier" (`googleError`), as no wait makes it work.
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
    as "list price"), any other model shows "your plan". Direct providers send no cost with their replies, so
    their calls and tokens are counted, not dollars.
  - **AI usage** (**Settings → AI models → AI usage**, `GET /api/ai/usage`; administrators only, like every AI usage figure) shows only
    what the providers report; nothing is estimated, and a number a provider did not send is shown as missing,
    never as zero. Its top part is OpenRouter's `GET /key` for the site's saved key (`keyInfo`), read live when
    the page opens, on **Refresh**, and again every 15 s while the card is on screen (with the site's calls below; the
    card says *Live · updated* and the time, or since when it could not be read; a filter in use is not redrawn
    under the person using it, only the figures): spend of today, this week, this month (OpenRouter's UTC days, weeks from Monday
    and months; each tile says where its period starts in New York time) and all time, the key's credit
    limit and budgets, and today's free-model requests. That is the key's spend, by everything that uses the key.
    OpenRouter gives an API key neither the account's credit balance nor its activity per model (both need a
    management key), so models, tokens and calls are the site's own: `track` counts every call per day (a New York day),
    camera and model (`siteUsage.byDay[day].by[<camId or ''>][<model>]`: calls, errors, input, output, thinking
    and cached tokens, and the cost OpenRouter charged), under the model the reply names (the one asked for when
    the call failed), for 60 days. `usageRows` lists them; calls counted before models were recorded come as rows
    without a model. The page filters them by day range, model, camera and provider, and adds them up per day,
    model, camera, day and model, or all three.
- **Face recognition** (`server/faces.js`, `server/face-worker.js`): off until turned on in **Faces**. Needs no
  AI key and sends nothing out: both models are **InsightFace**'s (since 2026-12-21; the OpenCV Zoo's YuNet and SFace
  before, whose files are deleted from `models/` at the next start): its SCRFD-500M face detector (`det_500m.onnx` of
  its `buffalo_s` pack, 2.5 MB) and its ArcFace recognizer (`w600k_r50.onnx` of its `buffalo_l` pack, ResNet-50 trained
  on WebFace600K, 174 MB). They run on OpenVINO at full precision (*Detection engine*), prepared and decoded as
  InsightFace's own code does it, and are downloaded once from InsightFace's GitHub releases into the storage folder's
  `models/` (each pack is a .zip of which the one file is kept) and checked by SHA-256 (`server/models.js`).
  **License**: InsightFace's code is MIT, but its trained models are published for non-commercial research use only;
  a business needs a license from InsightFace for them (insightface.ai). **Measured** on the store's server before
  the change (2026-12-21, InsightFace 2.2 installed in a test container on 2 of its cores, 200 of MOBIL's saved frames
  and 600 saved face pictures of 150 people): both packs' models give the same numbers on OpenVINO as in InsightFace's
  own framework (ONNX Runtime); one run on 2 threads takes 8 ms for SCRFD-500M and 35 ms for the ResNet-50 recognizer
  (6 ms for the small pack's MobileFaceNet), against 76 ms for the large pack's SCRFD-10G detector, which on every
  frame of every camera would cost several cores, so the small detector reads the frames and the large recognizer
  reads only the faces found. At 0.5 confidence SCRFD-500M found 10 faces of 20 px and up where YuNet found 7 at its
  0.75 (SCRFD-10G: 14). Between different saved people the ResNet-50's signatures were less alike than SFace's
  (99 % of the pairs under 0.26, SFace 0.39). The app's own worker was then checked against the framework on
  InsightFace's sample picture: the same 6 faces, boxes and confidences, signatures 99.9 % alike.
  **Saved people**: a signature of the old model says nothing to the new one, so at the first start each saved person
  gets new signatures from their saved face pictures (the cover and the best pictures of their sightings, 4 at most,
  each framed in a grey square as the detector wants a head's surroundings; `remakeSignatures` in `server/faces.js`).
  The Faces page says how far it is. The cameras' frames are read first and the saved pictures in between (on MOBIL's
  4,006 people it took over an hour, 2026-12-21, during which the cameras waited for it at first and every customer
  of that hour was missed): someone whose saved entry has no new signature yet gets a new entry meanwhile, to merge on
  their page. A person
  in none of whose pictures a face is found is left without a signature (the server's log counts them): add a photo.
  Each existing site's *Match strictness* and detector confidence start at the new models' defaults once (0.45 and
  0.5; `faces.modelV` in `server/db.js`). Each watched camera
  (picked in Faces → Settings; all ticked, the default, = every enabled camera, including ones added later) feeds its `face` frames (*Frames per second*, 4) to a pool of worker threads (*Worker threads*, 0 =
  a quarter of the CPU cores, 1-4). **No customer's face is to be missed** (owner, 2026-12-21, after a morning on
  which most of the people who came into AMOCO Rosedale were not on the Faces page), so on the way from the camera to the page
  nothing is thrown away that could hold a face: (1) a frame in which under 0.4 % of the picture changed since the
  last one read is not read (a still scene is read again every 3 s; at 1.5 % and 10 s, until 2026-12-18, four of five frames were skipped, often the ones of a customer standing at the counter); the server checks that itself on the small
  grey picture ffmpeg makes of every frame (`onFrame` in `server/faces.js`), so a still frame is never decoded and
  costs nothing. (2) The other frames wait for a thread, a camera's in order, up to 12 per camera (3 s), and any
  thread reads any camera's frame, the one that waited longest first; several threads read one camera's frames side
  by side, and their faces are recognized in the frames' own order (`onMessage`). Until 2026-12-21 only the newest frame of a
  camera was kept and each camera had one thread of its own: a thread busy for half a second threw away the frames
  of a person walking through a door. A frame that still has to go because the threads do not keep up is counted,
  and the Faces page then says so in red and asks for more worker threads. (3) A thread finds the faces in the frame
  at its full width: the detector's input for a frame wider than 640 px is 1280 × 736, not the 640 × 640 square it
  uses for photos (`WIDE` in `server/face-worker.js`). Shrunk into the square, a 1280 × 720 frame loses half its
  width and with it the small faces: measured with InsightFace's test picture shrunk into such a frame (2026-12-21),
  of 6 faces 24 px wide the detector found 4, of 6 at 20 px 3 and at 16 px 1; at full width all 6 each time, for
  about 20 ms more a frame. A face at a door some metres from the camera is that small. It then aligns each one on its
  eyes, nose and mouth, and turns it into a 512-number signature. Faces narrower than *Smallest face* (20 px; 40
  until 2026-12-21) are left out and counted (the Faces page's status line says how many), and so is any detection not laid out like a face (`faceShape`: with the eyes level, head tilt under 45°,
  eye distance 0.2-0.8 of the box width, nose below and between the eyes, mouth below the nose, every landmark
  inside the box), and any detection the detector does not find again, with the same confidence, in a second look
  at the area around it zoomed to 320 px (`verify`). Together they drop the tops of heads, hands, lights and
  patterns the detector sometimes takes for faces in small or overhead pictures. A signature whose cosine similarity to a known person reaches *Match strictness* (0.45) is a sighting
  of that person (the same camera within 60 s is the same visit; a watchlist person who reaches it wins over a closer
  entry that is not on the watchlist, so an unmerged duplicate never hides a match). A face about where one was on
  the same camera's last frames (within 2.5 frame intervals and at least 2.5 s, its centre within 0.6 of a face size, about the same size;
  frames skipped because nothing moved keep the faces where they were) is that person when it is at least 0.20 alike:
  the face turned or blurred, the person did not change (tracks; such a sighting raises no watchlist alert and never
  becomes one of the person's signatures, so a wrong track cannot change who they look like). Otherwise
  the face starts a new *Person #N* (the site's own next number: every site counts its people from 1, see *Sites are
  independent*): a clear face (detector confidence 0.1 above the setting, turned no further than 60 % of the way to a profile, and
  not blurred) a person like any other, any other face an **unclear** person. Until 2026-12-21 such a face was
  dropped, and with it every customer whose face was never clear on the camera. An unclear person is on the Faces
  page with the picture (marked *Unclear*, with a filter of their own) and has the signature of the face that started
  them, but no later face is matched to them (`bestMatch` leaves them out): a blurred signature is alike to many
  people. Their entry lasts one visit: a face at the same place on the next frames joins it (tracks), and so does a face in
  the site within 60 s that matches its signature as a person's must (`unclearNear`), so a customer walking in is one
  entry and not one per frame. Within a visit blurred signatures do tell people apart: on InsightFace's test picture
  with its 6 people 16-36 px wide in compressed 1280 × 720 frames (2026-12-21), two unclear faces of one person were
  0.45 alike or more in 11 of 12 pairs, two of different people never over 0.27. A clear face among them takes the
  entry over: when it starts a new person, the unclear entry becomes that person, known by
  the clear face alone; when it is recognized as someone already known, the entry's sighting becomes theirs and the
  entry goes (`takeOver`). Naming an unclear person, putting them in a group or on the watchlist, or adding a
  photo makes them a person faces are matched to. **Blur** (`face-worker.js blurOf`, 0 sharp to 1): how much of the saved
  picture's pixel-to-pixel change survives blurring it once more (Crete-Roffet). It is a ratio, so dim light and darker
  skin do not count as blur. On MOBIL's 2,331 face pictures (2026-12-18) faces above 0.72, the blurriest quarter, were
  smeared by motion or zoomed up from a few pixels, and 3 in 4 of them were people never seen again: a face that
  blurred still counts as a sighting of someone it matches, but is never a signature anyone is recognized by (unmatched, it starts an unclear person). The
  saved picture of a visit and a person's cover are the most confident, biggest, most front-facing and sharpest face
  seen (a blurred face counts a fifth). With the detector before InsightFace's (YuNet), detection was measured on 200 of MOBIL's 1280-wide frames: running it
  on two near-full-size squares instead of the whole frame found no more faces at twice the time, so the frame is
  read whole; a photo that is all face (a close portrait) is read again framed in a grey square when no face is found.
  **Duplicates**: measured on MOBIL's 2,331 entries after five days (2026-12-18, 1,486 of them seen once), 63% of the
  pairs of entries of one person had been made on one camera within 10 s of each other or at the same time: one face
  that stopped matching itself. Tracks prevent those. Nothing is merged automatically: versions 1.0.54-1.0.55 merged
  unknown entries whose closest signatures were alike (at once, and in a sweep every 10 minutes), and the merges
  chained different people into one entry (one went from 49 sightings to 358 of many people), as each merge brought
  its signatures to the entry kept. 1.0.56 put the people back once from the update script's backup taken before
  1.0.54 (`restoreBeforeMerges`: the pictures moved back to their people's folders, the people first seen since
  kept, their sightings of those minutes lost). A person's page lists the people who look most like them, to merge.
  Each person keeps up to 12 signatures (new angles and light) plus any uploaded reference photos, a cover crop and
  up to 300 sightings. A person on the watchlist raises an alert with the frame (severity set per person, one per
  person per *alert cooldown*, 300 s) through the usual channels. **Add photo to watchlist** enrolls the largest
  face of an uploaded photo. On a person's page you name them, set their group (free text, stored as `list`; the
  offered groups first, then the site's own) and note, merge them into
  another person (one of *Looks like*: the 8 people of the site whose signatures are closest, 30 % alike or more,
  `GET /api/faces/:id/similar`; or by typing that person's number), or remove a sighting that is someone else (its
  signatures go too). A click on a face opens this page with its **Mark as** choices on top (`GROUPS` and `markAs` in
  `public/js/pages/faces.js`, for who may edit the watchlist): one click saves the group and its watchlist setting.
  *VIP customer* and *Official person* go on the watchlist with an info alert when seen; *Blacklisted*, *Banned*,
  *Shoplifter* and *Dangerous* with a critical one; *Employee* is staff and stays off it (no alert each time the
  clerk is seen; the person tracker names them staff). The **Group** field of a person's page and of *Add a photo to the watchlist*
  is a dropdown of the same seven groups (`groupInput`), with *No group* and any other group the site already uses.
  An alert's *Watchlist as Shoplifter* uses the same
  `markAs`. The Watchlist page lists the watchlist people by group. The Faces page shows the people seen in a period,
  the last seen first, 300 to a page with the pager above and below the grid (`GET /api/faces?from=&to=&page=&limit=`,
  300 to a page when no limit is asked). The period is *Last 24 hours* at first, or *Today*, *Yesterday*, *Custom*
  (a day and time to a day and time, New York time, within the days sightings are kept) or *Any time*, the only one
  that also lists people added from a photo and never seen. With a period a person is listed when one of their
  sightings falls in it, and their card shows the last of those. A person's card (`faceCard`, also on the Watchlist page and an alert's people around
  it) shows the picture, time and camera of one sighting: the last one (`last` of `personView` in `server/faces.js`:
  the sighting that ended last, of those the user may see and in the period), or on an alert the one nearest its moment. The cover, the
  best picture, can be days older; it shows on the person's page and among *Looks like*, and on a card only for
  someone added from a photo or whose sightings are gone.
  After an error (a failed model download, a crashed worker) it tries again every minute.
  The Faces page's status line counts the selected site's own frames checked, faces found, faces left out as under
  the smallest size, and people (how many of them unclear) since the server
  started (`counts` in `server/faces.js`; until 2026-12-21 it showed the whole server's, so a new site showed another
  site's numbers); the threads are the server's, shared by every site.
  **One set of face settings for every site** (owner, 2026-12-21: "Face Setting should be same for all existing and
  future created sites"): stream, picture width, frames per second, smallest face, match strictness, alert cooldown
  and worker threads are the same in every site, and Faces → Settings saved in one site applies to all of them
  (`shareFaces` in `server/db.js`, the one place that keeps them the same; the other sites' settings revision moves
  on, so a page still showing the old values cannot save them back). A site's own are only its switch and its ticked
  cameras. At the upgrade, where sites differed (AMOCO Rosedale read 1 frame a second and no face under 40 px, MOBIL
  4 and 20), all took the main site's (MOBIL's, the site whose alert rules the others follow too); a new site starts as a
  copy of the main site's.
  The Faces page warns when a camera's frames are narrower than 16 smallest faces (320 px at the default 20 px);
  faces come mostly from cameras at head height, overhead cameras rarely see one.
- **Analytics** (`GET /api/analytics` in `server/api.js`): covers the cameras face recognition watches and no
  others (`watchesFaces` in `server/faces.js`, the one place that decides it: face recognition on for the site, the
  camera enabled and ticked in Faces → Settings, none ticked = every camera), of those the ones the user may see.
  Looks, alerts and AI calls of every other camera are left out; with face recognition off, or watching none of
  the user's cameras, the page and the Dashboard's chart say so instead of showing numbers. Analytics is a report
  over what is already stored (the AI's looks, the alerts, the AI usage counters): it starts no stream and makes
  no AI call, so it adds nothing to what the cameras cost. A camera that face recognition watches and no alert rule ticks has
  alerts and no people or vehicle counts. The report is worked out once per site, period and set of cameras, in one
  pass that drops the other cameras' records first, and kept for 30 s (`once`): the Dashboard, the Analytics page
  and every user with the same cameras get that one answer. The page asks for it once per period; People,
  Vehicles and Alerts are views of the same answer. Its per-camera part (`perCam`: each camera's frames, people,
  vehicles, alerts, AI calls, tokens and cost) and the site's AI totals (`usage`, `siteTotals` in `server/api.js`)
  go to administrators only: for anyone else the route leaves them out and the page draws no Cameras table and no
  AI usage card.
- **Alert handling** (`PUT /api/alerts/:id` in `server/api.js`, the alert's popup in `public/js/pages/alerts.js`;
  `setAck` and `setVerdict` in `server/alerts.js`, shared with Telegram's buttons): besides Not suspicious /
  Suspicious, Resolve and comments, an alert can be
  - **On it** (`ack: { by, t }`, permission `alerts.edit`): someone says they are handling it. Every console shows
    *On it · name* on it in the list until it is resolved or taken back with *Not on it*.
  - **Kept as evidence** (`keep: { by, t, why }`): by hand with *Keep as evidence* and a reason (`alerts.edit`), and
    by itself when it is marked Suspicious (`keep.auto`; Not suspicious releases what that kept, never a keep by
    hand). An alert in a case is kept while the case holds it. A kept alert (`heldAlerts` in `server/alerts.js`)
    stays past the 31 days alerts are kept, with its snapshot and its clips, until it is released (*Release
    evidence*, which needs `alerts.delete`), its last case is deleted, or it is deleted. Playback's period filter
    has *Kept as evidence*: the decided ones of any age (`GET /api/alerts?kept=1`).
  - **In cases** (`case.alertIds`): *Add to case* puts it into an open case (`cases.edit`) or a new investigation
    (`cases.create`). A case holds any number of alerts and each alert names the cases that hold it (`cases`, from
    `alertsOut` in `server/alerts.js`). Someone who sees only some cameras sees a case that holds one of their
    alerts, with only those alerts in it, and what they change leaves the others in it. Deleting an alert takes it
    out of its cases.
  - **Several at once**: each row of the Alerts and Playback lists has a tick box, and *Select all* ticks the
    listed ones. A bar over the list marks the ticked alerts *Not suspicious* or *Suspicious* together
    (`POST /api/alerts/mark` with `ids` and `verdict`, `alerts.edit`: each as its own button does, one audit line)
    or deletes them (`POST /api/alerts/delete` with `ids`). Deleting needs `alerts.delete`, which the Administrator
    role has: those users also get a delete button on each row, beside the one in the alert's popup
    (`DELETE /api/alerts/:id`). An alert of a camera the user may not see is passed over.

  **People seen around it** (`GET /api/alerts/:id/faces`, `facesAround` in `server/faces.js`, for `watchlist.view`):
  the alert's popup lists the people face recognition saw on the site's cameras from 3 minutes before the alert to 3
  after (a thief's face is often seen at the door, not where the item was taken), each once with the time and camera of
  that sighting, nearest in time first, 24 at most; each opens their page, and *Watchlist as Shoplifter*
  (`watchlist.edit`) puts them on the face watchlist in that group, so they are an alert when seen again.
  **On Telegram**: each alert's message has the buttons *Suspicious*, *Not suspicious* and *On it* (`server/telegram.js`).
  The server reads their presses itself (`getUpdates`, long polling, one loop per bot token; no public address or
  webhook needed), only from the chat the site's settings name; they act as the console's buttons do, in the alert's
  activity as "Telegram: @name", and every console gets the change. The alert clip, once saved, is sent as a reply to
  the alert's message, silently (45 MB at most, once). A bot another program reads (Telegram answers 409) is left to it.
  Every action goes into the alert's activity with the person's name. The first one (On it, a verdict, a comment,
  Keep, a case) is when the alert was answered (`actedAt`, Reports' response time); *Resolve all* is not an
  answer to each alert.
- **Reports** (`server/reports.js`, `GET /api/reports`, the Reports page, permission `alerts.view`): how the alerts
  of the last 1 to 31 New York days were handled, over the user's cameras (every alert of the site for someone with
  the whole site). It is worked out from what is stored (the alerts and their activity, the AI usage counters, the
  POS transactions): it makes no AI call and reads no camera. *Reviewed* alerts are the ones marked Not suspicious
  (a false alarm) or Suspicious (confirmed), and the false-alarm rate is counted among them; *delay* is the AI's
  time from the frame to the alert (the alert's first two activity entries), *response* the time from the alert to
  the first answer; both are medians. A shift runs from its start to the next one's start, in New York time
  (**Settings → Reports**, `settings.reports.shifts`: 1 to 6, Morning 06:00, Evening 14:00 and Night 22:00 by
  default; permission `alerts.configure`). What needs attention: a rule or a camera with 5 reviewed alerts or more
  of which half or more were false alarms, alerts open for more than a day, and under a quarter of 20 alerts or more
  reviewed. An alert marked Not suspicious also tells the AI, for 7 days, that the same situation is normal for that
  rule on that camera (`alertMemory` in `server/analyzer.js`). The AI calls and cost per day and per alert go to
  administrators only. One answer per site, period, set of cameras and settings revision is kept 30 s (`once`), so
  a change of the shifts or the POS settings is in the next one. *Export CSV* saves the tables the page shows. The file is UTF-8 with a
  byte-order mark (Excel then shows its dashes and times right), and a text that starts like a formula (`=`, `+`, `-`,
  `@`) gets a `'` in front, so a spreadsheet shows it and never runs it.
  Checks (*To check*, above) are in none of the alert counts: the *Checks* tile counts them, and the detection funnel
  (`funnel`: per rule and camera, the looks' counts over the period's days, the alerts and checks marked Suspicious or
  Not suspicious) is the last table.
- **POS feed** (`server/pos.js`, **Settings → POS**, permission `ai.configure`; off by default): the store's POS
  system, or any connector at the store that reads its journal or its API, sends the register transactions to
  `POST /api/pos/transactions` with the site's token (`Authorization: Bearer pos_…`). The token is made when the
  feed is turned on, or with *Make a new token* (the old one stops working at once); the answer of that save is the
  only time it is shown whole (`posToken`), and everywhere else it is masked to its last 4 characters. A request
  carries one transaction, an array of them, or `{ "transactions": [...] }`, at most 2,000:

  ```json
  { "transactions": [{ "id": "R1-1043", "time": "2026-12-19T15:41:20-05:00", "register": "1", "type": "no_sale",
    "amount": 0, "cashier": "Sam", "payment": "cash", "items": 0, "text": "NO SALE" }] }
  ```

  `time` is ISO 8601 or seconds or milliseconds since 1970 (none: now), within the last 31 days; `type` is a key
  of `POS_TYPES` in `public/js/pos.js` (sale, refund, void, no_sale, drawer_open, cancel, discount, paid_out,
  paid_in, price_override, other) or the POS's own word for it ("NO SALE", "Voided sale", "Paid out": `posType`). A
  transaction whose `id` the site already has is taken once, so a connector may send again what it is not sure
  arrived. The answer is `{ ok, taken, duplicates, refused }`. Transactions are kept 31 days in `pos.json` (100,000
  at most). Each register is matched to the camera that sees it (*Registers*: the register's name as the POS sends
  it, letter case aside, and a camera of the site). Then:
  - A look at that camera, for a rule about the register (the built-in cash rule, or a rule whose words name cash,
    the register, drawer or till, sales, refunds, voids, the POS, cashiers or transactions: `aboutRegister`), is
    told the register's transactions from *Transactions told to each look* (`windowSec`, 120 s, 30 to 900) before
    its frame to 15 s after it, or that there was none (`posText`): a drawer opened for a sale the POS shows is
    register work; cash handled with no transaction, or right after a no sale or a void, is what to look at
    closely. The prompt says the record is context, never evidence by itself.
  - An exception (the types ticked under *Exceptions*: no sale, void, refund, cancel, paid out and price override by
    default) less than 2 minutes old gets that camera one look at once at its newest frame, with the transaction as
    the reason for the look (`onException` in `server/analyzer.js`), when an enabled rule about the register
    watches the camera; like the person tracker's cues, at most one such look per 8 s per camera. The AI decides as
    at every look: a POS exception is never an alert by itself.
  - Reports lists the latest 100 exceptions with the cashier, the look at the register's camera nearest after it
    (its picture and description) and that camera's alerts within 2 minutes, and counts the transactions by type and
    the exceptions by cashier. A user who sees only some cameras gets the transactions of the registers those
    cameras see.

  Moving a site moves its transactions, and the moved cameras leave every site's register list; deleting a site
  deletes its transactions.
- **AI failure watch** (`aiTrouble` in `server/analyzer.js`): when half or more of a site's AI looks of the last 10
  minutes failed (5 at least: a key out of credit, a model that is gone or answers nothing), its alert rules are not
  being judged on those frames. The Alerts page and the Dashboard then show a red note with how many failed, since
  when and the last error (`aiTroubleNote` in `public/js/core.js`, from the AI status every page gets), and
  **Admin Panel → System** lists it under what needs attention. A site with no AI key at all says so on the
  Dashboard. Changing the key or the model never turns an alert rule off: the rules stay as they are, and these
  notes say when they cannot be judged.
- **Alert video clips** (`server/clips.js`, on by default, **Settings → Local storage → Alert video clips**):
  every camera that can raise an alert (ticked in an enabled alert rule, or watched by face recognition: `faceCameraIds` in
  `server/faces.js`) keeps a pre-roll buffer in memory: the last seconds a recording reaches back before the alert (`clipPlan` `back`), plus 120 s because an alert is raised
  only after the AI looked at its frame, which can itself be 30 s old. What the buffer holds (`openBuffer`): for an
  **RTSP camera** its own compressed video (H.264/H.265 in MPEG-TS packets, from the pipeline `videoProfile` in
  `server/stream.js` names, see *Streams*): nothing is decoded while no alert is raised, the video keeps the
  camera's own pictures and sharpness, and it takes about 0.1–0.6 MB a second of memory; for **any other
  source** (MJPEG, a file, the test pattern, or a stream whose video ffmpeg cannot pass on) the JPEG frames of the shared `sub` (6 fps) or `main`
  (15 fps) pipeline. At most 450 MB per camera and 2 GB for all cameras together, shared equally: JPEG frames too
  big for their share are kept at fewer pictures a second, so the buffer still reaches back to the alert's moment
  and only the clip's first seconds are less smooth; the server log says so. Compressed video can only be cut at a
  keyframe: `tsItems` finds the packets that start one (and the stream's tables, which every cut begins with), and
  `tsCut` starts a cut at the keyframe before the first second asked for; ffmpeg then skips to that second while it
  encodes, at an even 15 pictures a second whatever the camera sends (some recorders send a main stream of one
  picture every few seconds: the clip then shows each until the next). Every alert (AI rule, watchlist plate,
  watchlist face; `makeAlert` in `server/alerts.js`) gets two videos cut from one recording: the **alert clip**,
  *Alert clip length* (15–30 s, default 20) of the incident, saved as soon as its seconds are recorded; and, with
  *Save the extended video* on (the default), the **extended video**, *Extended video length* (45–60 s, default 60)
  of the full incident: the alert clip with the same time added before and after it. **The alert clip starts where
  the incident began** (`clipBefore` in `server/clips.js`): the AI's frame is often the end of what happened, not its
  beginning (MOBIL, 2026-12-18: a man browsed a candy display for 15 s, the alert's frame showed him walking off, and a
  clip that began 2 s before that frame showed an empty store). An AI alert carries when its incident began
  (`alert.began`, `incidentStart` in `server/analyzer.js`: when the people the person tracker follows came into
  view, else when the camera's motion event began), and its clip starts 2 s before that, at least *Seconds before
  the alert* (default 10) and at most 5 s short of its end before the alert's frame (`CLIP_AFTER_SEC` in
  `server/config.js`, which also caps the setting); an alert with no such time (a watchlist face) starts *Seconds
  before the alert* before its frame. A recording reaches back as far as an alert clip can start plus the extended
  video's lead (`clipPlan` `back`). The held video is timed by when its packets arrive and the AI's frame by when it
  leaves the decoder, so the same picture is about 1 s earlier in the held video (measured on two LOTTO-FRONT alerts):
  `heldVideo` moves its cuts (the plate and bank note close-ups, the look's video) back by that, and a clip cut from
  compressed video puts its marks a second earlier by its own times (`clipMarks`), on the picture they were made on
  (before 1.0.65 an alert's box was drawn a second late, where the person had walked on to). Compressed video carries its own timing; JPEG frames are laid on an even timeline at the stream's rate first (`evenFrames`:
  frames arrive in bursts or fewer than the rate from a busy DVR, so a gap repeats the frame before it and the
  video plays at the speed things happened). ffmpeg encodes each cut to H.264 MP4, at most 640 px wide from the sub-stream and 1280 px from the main stream (CRF 20, a keyframe every 2 s so seeking is instant; `videos/<camera>/<time>.mp4` and `<time>-full.mp4`
  on the local storage folder, written to a temporary file and renamed, never over a file). Another alert on the same camera while it records joins that recording: it gets its own alert clip and shares the extended video, which stretches to cover it
  (by at most one alert clip's length); a video that came out shorter than asked, froze where the camera's stream stalled, or starts after the alert's moment says so in the alert's activity log; an alert with no video in its own seconds (the stream stalled) gets the video the recording does have as its clip, and only with none at all the clip fails, with a reason that says what is known (nothing recorded and the stream's state, or which seconds the recording holds); the alert list marks such an alert "no video"; at most 4 cameras record at once. `alert.clip` holds the state (recording, saved,
  failed with the reason, deleted; a clip cut off by a restart is marked failed on start; `clip.extended` once the extended video is saved) and an `alert-update`
  event refreshes the alert page, which shows one player: the alert clip with the alert's snapshot as its thumbnail
  (the snapshot alone while it records or when there is none; served at `/clips/` with seeking), an **Extended video** button that switches the player to the extended video and back, and a download of the video shown;
  Playback shows the same player for a decided alert (`clipView` / `clipMarks` in `public/js/core.js`, used by the
  alert list both pages share). Clips older than *Keep clips* (30 days, counted from the alert's time; at most 31, the days an alert is kept: `clipDays`; fixed at 30 on a rented server by `CLIP_DAYS`) are deleted hourly, except those of an alert kept as evidence (see *Alert handling*),
  as are clip files no alert points to (a deleted alert's) after an hour. Alerts of one look share their
  clip's files: a file goes only when every alert that points to it is past its days, so an alert kept as evidence
  keeps its video whatever becomes of the others. Each video keeps the camera's marks while it
  recorded (`clip.marks` and `clip.extended.marks`: the AI's rule marks and tracked marks such as cash where they were at each moment, with the
  hand that held the cash and what became of it, and the
  items in people's hands the person tracker follows (in red, dashed once out of sight: `noteItems`) and the cash watch's hands, cash and state (`noteWatch`), up to 900 snapshots, from `marksBetween` in
  `server/track.js` (one timeline in time order: at each moment the look's marks and the items' of the last 2 s), placed by `clipMarks` in
  `server/clips.js`); the player draws them over the video as it plays, each for at most 2 s, a tracked mark with
  its trail of the last 3 s (`withTrails` in `public/js/core.js`, as the live tiles draw it).
  **The incident is marked in both videos, for every alert rule** (owner, 2026-12-20), in that same timeline:
  the alert itself is a red caption with its title ("Alert: Shoplifting detection") at the top of the picture for 4 s
  from its moment (`noteAlert`, called by `makeAlert` for every alert: a rule's, a check, a watchlist plate or face),
  so an alert whose AI gave no box is marked too. The person the alert is about is the one the AI tied to the rule in
  that look. A model often lists the person and ties them to nothing (every shoplifting alert of AMOCO looked at on
  2026-12-21: their clips showed the caption and nobody), so for a match of a rule about a person with no person
  tied the server says who (`incidentPeople` in `server/track.js`), in this order: whom the model's summary or
  evidence names by the tracker's letter ("Person B", as the marks on its picture name them); the only person the
  model boxed; the only person the tracker has in view then (staff left out for a rule about taking merchandise);
  who holds merchandise the item tracker follows, or had it go out of sight on them. That person is tied to the
  rule (the model's own box of them where it gave one, else the tracker's, inside the rule's zones when it is bound
  to some), so the alert's picture boxes them alone and the clips follow them; when none of these says who, the
  caption alone stays. Not for a rule whose marks the operator worded. The incident's person is followed through
  the whole video by the person tracker: the tracker's person who overlaps the AI's
  box at the look's moment (`noteIncident`; `overlap` in `public/js/boxes.js`, 0.2 at least, in the tracker's
  picture within 1.5 s of the frame) is drawn red with a thicker line and the rule's name ("person A · Shoplifting
  detection") wherever the tracker had them, before the look as well as after it, in place of the AI's own box; the
  other people in view are not drawn. Without the tracker (off, or it did not find that person) the AI's box stays,
  at the moment of its look. A thing that stays where it is (`still` in `server/rules-catalog.js`: flames, a spill,
  a bag left behind, a blocked exit) keeps the AI's box from the look that marked it until the camera's next look,
  30 s at most. The tracker's people are kept 3 minutes in memory for this (`notePeople`), and only the incident's
  people are stored with a video.
- **No around-the-clock recording**: the app saves alert video clips only (above); a DVR/NVR keeps its own recording.
  A `recordings/` folder left in the storage folder by an earlier version is not used, listed or cleaned up any more:
  delete it by hand when its files are no longer wanted.
- **New York time everywhere** (`public/js/time.js`, the one module for dates and times; the pages and the server
  both import it): every date and time a person reads is New York time (`ZONE = 'America/New_York'`), whatever
  zone the viewer's phone or computer or the server's own clock is set to: the pages (alerts, playback, logs,
  charts, the clock at the foot of the sidebar, which names the zone: EST or EDT), alert notifications, incident reports,
  account emails' `Date`, the time the AI is told, and the server log's lines and daily files. Every day boundary
  is a New York day too: an alert rule's hours (*Only between*), Analytics' days, hours and weekdays, the AI usage
  days, and the date filters of AI Search, Vehicles, Faces and AI usage (a day there runs from New York midnight to
  midnight, 23 or 25 hours when the clocks change; Faces' custom period adds a time of day, `dayTime`). Those date filters are one shared field (`dateField` in
  `public/js/core.js`): the browser's date picker holds the day, but the field shows it the way the site writes days
  ('Fri, Dec 18, 2026', `fmtDayLong`), not in the device's own order (mm/dd/yyyy or dd/mm/yyyy); a click opens the
  calendar and typing still works. An empty AI usage day filter shows the first or last day kept. Stored times stay milliseconds since 1970. The server makes
  the zone its process's own (`process.env.TZ` in `server/config.js`), so ffmpeg and go2rtc run in it as well; on
  a rented server `scripts/setup-server.sh` reads the same `ZONE` line for the server's clock and the containers
  (see *Run on a rented server*). To move the project to another zone, change that one line. OpenRouter counts its
  own account figures (spend of today, this week, this month, free-model requests of today) in UTC days, which the
  project cannot change: **AI usage** says in New York time where each of those periods starts and when they reset
  (`utcStart` in `public/js/time.js`: 'since Sun, Dec 13, 7:00 PM EST'). The "last N days" date filters start on a
  New York day too (`addDays`, not N × 24 hours back, which lands on the wrong day around a clock change). The only
  UTC time left is the ONVIF sign-in's `Created` stamp sent to cameras, which the protocol requires.
- **System health** (`server/metrics.js`, **Admin Panel → System**, permission `security.view`): every 10 s the
  server measures itself: CPU and load, memory (the host's and its own), free space on the storage disk, how long
  its one thread was held up (`monitorEventLoopDelay`: under 50 ms is smooth; at 250 ms pages and video feel it;
  while it is held up that long the server measures for 10 s what the thread is busy with, at most once every 30
  minutes: Node's own profiler, `measureThread`, and the warning and a `[health] Main thread:` log line name the
  functions of the app, or the packages, that took most of its time, with the built-in each spent it in and the
  function of another file that called it ("storage.js commitTemp 35% (in fsync, called from alerts.js saveFrame)"):
  `busiestOf`),
  **what the CPU is used for, by kind of work** (Linux; `server/cpu.js`, the card *CPU by kind of work*: the processor
  cores each kind kept busy, the average of the last ten minutes, most first, and every 10 minutes a
  `[health] cpu by work` log line). It is read from `/proc`, where every thread and every program has its own count
  of the CPU time it used (`cpuMeter`). The server's own process is counted by thread: the main thread, the
  detectors, face recognition and the picture worker (each worker thread names itself as it starts, `nameThread`,
  and a thread it starts, such as the engine's for its models, is born with that name), and its other threads with
  their names. Each camera's ffmpeg counts under its use and the stream it reads (`streamPids`: "AI frames, main
  streams" apart from "AI frames, sub-streams"); the helper and the ffmpegs it runs once count as the looks'
  pictures and videos, divided by what they made (videos, moments and track sheets, close-ups, single pictures:
  each such ffmpeg says what it used as it ends, `-benchmark`, counted by `onceCost` in `server/stream.js`); an
  alert clip's encoder, the live relay and any other program the server started have their own rows; a program
  that came and went between two readings is counted from what its starter waited for; and *Everything else on
  this machine* is the machine's busy CPU that is none of these (`cpuByWork`). The detectors' own work is not
  divided further: they share their threads (their runs and times are on the *Detection engine* card),
  network in and out (Linux), every video stream (delivering or not, pictures a second, reconnects, stalls and damaged pictures left out since
  the start: `streamCounts` in `server/stream.js`), connected browsers and their video, and each site's AI calls,
  failures, cost and call time today. It keeps the last hour (`GET /api/admin/system`; streams and AI of the sites
  the user may see), says in plain words what needs attention (`warnings`: CPU, memory, disk, a slow thread, streams
  that deliver nothing, a site whose AI looks mostly fail (see *AI failure watch*), that the AI follows movement on keyframes only, on every stream for now because the CPU was full or on the costliest ones because of the budget: `easeLoad` and `watchMotionCost` under *Streams*, and a camera that is offline, frozen, blank, blurred, turned or slow: *Camera health*), writes a `[health]` line to the log when that changes (with the name and
  error of each stream that delivers nothing) and a summary line
  every 10 minutes. **Browsers report their own trouble** (`report` in `public/js/core.js`, `POST
  /api/client-report`): a script error, or smooth video that did not start or kept stopping on a phone, tablet or
  PC, with the user, page and browser; at most 10 a page load and 20 a minute per user, the newest 100 are shown on
  the System tab and each goes to the log as `[browser]`. Neither request keeps an idle session alive. The tab also
  has the server's **Detection engine** and **Camera health** cards (*Detection engine*, *Camera health*).
  **At its start the server logs what its storage holds** (`[data]`, `server/index.js`): each site with its cameras,
  rules, alerts and enrolled people, and the number of user accounts, so the log shows after an update or a move
  that the right data is in place.
  **Alert clips say what they did** in the log too (`[clips]`, `update` in `server/clips.js`): the camera and alert,
  what a clip is recorded from (the stream's own compressed video or JPEG frames, and how many seconds from before
  the alert), and that it was saved or why not. On the server: `docker compose logs app`, or the hosting panel's
  container logs.
- **Storage** (`server/db.js`, `server/storage.js`, see *Local storage*): JSON files, each site's in its own folder
  and the server's own in `database/`, with debounced
  atomic writes that do not hold up the server's thread (`faces.json` holds the people and their signatures). Observations older than the retention period
  are deleted hourly, and with them every frame nothing points to any more (`cleanup` in `server/analyzer.js`): the
  frame of an observation that went, also one the site's observation cap dropped long before its retention
  (`maxObservations`, 20,000 a site, which on a busy site is a few hours of looks; frames younger than 10 minutes are
  left for the next sweep). Frames referenced by alerts, by the observations that stay or by the plate log (kept 30
  days, see *License plates*) are kept. **An alert is kept 31 days**
  (`ALERT_DAYS` in `server/config.js`), counted from its time: at the start and every hour the server deletes the
  older ones, open or resolved (`cleanupAlerts` in `server/alerts.js`, a `[alerts]` line in the log says how many),
  and the same hour's sweeps delete their snapshots and videos, which no alert points to any more. An alert kept as
  evidence (kept by hand, marked Suspicious, or in a case: see *Alert handling*) is not deleted, nor are its
  snapshot and clips, until it is released. POS transactions (`pos.json`) are kept 31 days too (`cleanupPos` in
  `server/pos.js`). Face crops live in
  `faces/<person>/` of their site's images folder: each is the face alone (the detected face box plus 10 % on each side, forehead to chin)
  zoomed to 224 px square (`face-worker.js thumb`). A face is often only 40-60 pixels wide in the frame (MOBIL,
  2026-12-21: its face frames are 1280 × 720), so the zoom is 4 to 6 times and the picture can never be sharper than
  those pixels. Since 2026-12-21 the zoom is the sharp one (`Picture.warp` `sharp` in `server/cv.js`: OpenCV's bicubic
  resize, the video's compression noise flattened where there is no edge, edges drawn crisper), about 10 ms a face;
  it shows what the camera recorded more clearly and invents nothing, and no face-restoring AI model is used, as one
  would draw features the camera never saw. Blur is still measured on the plain linear zoom, so the limits above
  hold. Pictures saved before are as they were. More real detail comes only from more pixels: *Picture width* in
  Faces → Settings (`settings.faces.frameWidth`, 1280 or 1920; a wider frame costs the face threads about as much
  more CPU as it has more pixels, and gives nothing when the camera's video is no wider: the field shows the sizes the
  engine gets now), a higher main stream resolution on the recorder, or a camera nearer the faces. Watchlist face
  alerts keep the whole camera frame as their snapshot. **A face sighting is kept 30 days** (`FACE_DAYS` in `server/config.js`, the same for every site and
  person; no setting), counted from its end: every hour the older ones go with their pictures (`cleanup` in
  `server/faces.js`). A person nobody has named, grouped, noted, put on the watchlist or added from a photo goes with
  their last sighting; one who stays has their cover taken again from a sighting kept when it is older than that, and
  their signatures learned before then go (the newest stays). Named, grouped and watchlist people, and those added
  from a photo, stay with their cover and signatures until deleted, without their old sightings. Watchlist face
  alerts go after 31 days like every alert.
- **One copy per data folder** (`server/instance.js`): the server records its PID, port and a random id in
  `data/server.pid`, and a second copy started on the same `DATA_DIR` exits with the address of the running one,
  before it loads or writes any data (two copies would overwrite each other's `db.json` and stop each other's
  go2rtc). The lock counts only if that PID is a node process whose server answers `/api/setup/whoami` with the
  same id (it gets about 15 s to start listening), so a lock left by a force-killed server never blocks the
  start, even when Windows has given its PID to another program. A port
  already in use also stops the start with a plain message. If the browser loses the server (stopped or
  restarting), requests say "Cannot reach the DFS server" instead of the browser's bare "Failed to fetch". A request
  the server does not know (its code changed on disk but it was not restarted) says to restart the app instead of
  showing a bare "HTTP 404". A button or a switch whose request fails says so in a toast (`run` in
  `public/js/core.js`), and a rule's switch goes back to where it was; a page that loads while the server is away
  asks again until it answers. Two drawings of a page under way at once (a page asked for while another still loads)
  leave only the newest one's page and listeners (`render` in `public/js/app.js`). A browser that stops reading its
  event stream is cut off once 4 MB wait for it (`STALLED_BYTES` in `server/events.js`) and connects again by itself.

## Detection engine

Every model the server runs itself runs on one engine, its pictures go through one picture library, and what it
follows from picture to picture goes through one tracker (`server/inference.js`, `server/cv.js`,
`server/bytetrack.js`; since 1.0.90: before it ONNX Runtime ran the models, the app's own JavaScript scaled and cut their
pictures, and the person tracker, the cash watch and the server's own rules each matched their things their own way):

- **OpenVINO** (`openvino-node`, Apache-2.0, on the CPU) runs YOLOX-S (the person check, the person tracker), D-FINE-S
  (the merchandise in people's hands), BlazePose (the concealment gesture, the cash path), the palm model (the cash
  watch, the hands pass) and CLIP's picture half (the cash watch, the scene words), the plate finder and reader, and
  face recognition's SCRFD and ArcFace (InsightFace's). Measured against ONNX Runtime on the store's server (AMD EPYC
  9355P, 8 cores, 200 of MOBIL's saved frames, 2026-12-20; the median time of one run): YOLOX-S 38 ms instead of 66,
  with the same 190 people found from 25 %; the pose model 4.2 ms instead of 8.5; the palm model 2.3 instead of 7.3;
  the plate finder 15.5 instead of 26.5 and the reader 6.4 instead of 12.2; the face recognizer of that time (SFace)
  4.9 instead of 13.2 (its face detector, YuNet, 4.9 instead of 4.1); the person check's pictures a second with 1, 2
  and 3 detector threads 26.5, 45 and 46 instead of 12, 24.5 and 25.5. On a processor that computes bf16 itself, as
  that EPYC does, OpenVINO runs the models in bf16, except those whose numbers must stay as they were, which run in
  full precision (`precision: 'f32'`): the pose model (bf16 moved 17 of 150 people's poses), CLIP (the cash and scene
  thresholds were set on its numbers: its picture vectors stay within 0.968 cosine of ONNX Runtime's, and no cash
  decision on 395 frames changed) and the face models (a signature must be the same number on every server: a site
  keeps its people when it moves). CLIP costs more on OpenVINO, which runs its 8-bit weights at full size: about 130
  ms a cut instead of 69, and about 1.2 GB of memory in each detector thread instead of 136 MB. OpenVINO keeps the
  models it compiled in `models/engine-cache` of the storage folder (`engineCache` in `server/models.js`, emptied past
  2 GB), so a thread that starts again loads them in a fraction of the time. The models only some cameras need (the
  goods detector, the cash watch's, the plate reader's: `EXTRA` in `server/detector.js`) are loaded by one thread
  after another, and a thread gets no pictures while it loads, so the others go on checking (all at once, at the goods
  detector's first start on the store's server, no thread answered for 4 s and the person check stopped for a minute:
  2026-12-21).
- **OpenCV** (`@techstark/opencv-js` 5.0, the OpenCV project's WebAssembly build, Apache-2.0; loaded in each thread
  that needs it, about 110-140 MB there) makes the models' pictures (`Picture` in `server/cv.js`: decoded, scaled and
  padded to each model's input, the turned and scaled cuts of the pose and face models, and the sharp zoom of the saved face pictures), follows the AI's cash
  marks on the gray frames (`GrayPicture`: `matchTemplate`) and reads the camera health pictures (`healthOf`).
- **ByteTrack** (the algorithm of Zhang et al., ECCV 2022, MIT; written anew in `server/bytetrack.js`) follows the
  people (the person tracker), the merchandise near them and their bags and baskets (the item tracker), the bags and
  vehicles the server's own rules watch (`server/local-rules.js`) and the cash watch's hands, each with its own settings: every box has a Kalman filter, so a thing that moves is looked for
  where it was heading (its noise set for pictures up to a second apart: a person's and a hand's place and speed may
  change five and twenty times as much from picture to picture as ByteTrack's own, made for 30 frames a second, allow),
  and a picture's boxes are matched in two rounds, the sure ones first and then the faint ones
  with the tracks still unmatched (a person the detector is only 10-25 % sure of for a moment, half behind a shelf,
  keeps their track and starts none). Two tracks that cover the same thing become one. `test/bytetrack.test.js`
  shows it on made-up boxes.
- **FFmpeg** (`ffmpeg-static`) still takes every frame from the cameras.

**The CPU tuning** (`server/tuning.js`; `benchmark` and `retune` in `server/detector.js`). How many detector threads
a server runs, and how many processor threads one model run uses, is measured on the server itself. The tuning runs
the person check's model in every layout worth measuring (1, 2 or 4 processor threads a run; 1 detector thread or
more, at most the server's cores less two in all, and no more detector threads than half its memory holds at 1.9 GB
each: `memoryWorkers`), all threads at once for 3 s each on a grey picture (the time does not depend on what the
picture shows), and keeps the layout with the most pictures a second (of those within 5 % of the most, the quickest
picture, then the fewest threads). It is saved in `tuning.json` of the data folder for that processor and number of
cores. A server not tuned, or moved to another processor, runs the default: a detector thread for every four cores,
three at most, of two processor threads each (`poolSize`), never more than its memory holds. Tuning takes a minute
or two, and meanwhile the person check stops (every look goes to the AI, as while the detector starts). A site
server is tuned at its install (the step *CPU tuning*: *Site servers*), and any server again with **Tune** on its
**Detection engine** card (**Admin Panel → System**, `POST /api/admin/system/tune`, the permission *Site servers →
Add*; a site server's on its own System page, through the picker, `?server=`). The card shows the engine and the versions of OpenVINO, OpenCV and FFmpeg, the
tracker, the processor, the layout it runs and when it was tuned (pictures a second, the time of a picture), the
detector's state and the model files on the server with their sizes; a site server's card on **Admin Panel → Site
servers** has the same in one line. `test/tuning.test.js` shows the layouts and the choice.

## Camera health

The server watches whether each camera it reads still shows what it should (`server/camera-health.js`): every camera
the AI watches; while a site's AI is not set up, every camera of it that an active alert rule watches; and every camera
that reads plates. A camera with no AI worker gets a reader of its own for this (`readers` in `server/analyzer.js`).
The service goes by the camera's AI stream and reads no other (a recorder allows a few connections only, and a store's
connection carries every stream). Per camera:

- **Offline**: no frame for 2 minutes (the camera, its recorder or the way to it is down), also a camera that has
  sent none since it was first watched. The notice says since when: the time of its last picture, which the service
  keeps over a restart (`seen` in `camera-health.json`), with the date when that was not today; with no picture on
  record it says "since the server began reading it at ..., when its last one came is not on record" instead of
  passing the server's start off as the camera's last picture.
- **Frozen**: the same picture, byte for byte, for 2 minutes (a recorder repeats the last frame of a camera it lost;
  a camera's own picture always has some noise).
- **No picture**: black, grey or one color for a minute (a recorder's "No video" screen: `blankFrame` in
  `server/motion.js`).
- **Blurred**: its sharpness (how much fine detail it shows, the variance of its Laplacian) under 35 % of its usual
  for 10 minutes (a dirty, fogged or sprayed lens, or one knocked out of focus).
- **View changed**: under 35 % of its usual outline (its strongest edges) still where it was for 10 minutes (the
  camera was turned, moved or covered). A new view that stays 2 hours becomes its usual one.
- **Slow**: under a quarter of its own usual frame rate for 5 minutes (the recorder or the store's connection is
  overloaded); never while the server itself takes only the camera's keyframes to spare its CPU (`thinned` in
  `server/stream.js`).

The usual sharpness and outline are learned per camera, by day and by night apart (an infrared picture has no color
and looks nothing like the day's), from its pictures while nothing is wrong, and count from 30 pictures on; they are
kept in `camera-health.json` of the data folder, so a restart does not learn them anew (with each camera's last
picture time and the notices sent for it, so a problem that lasts over a restart is not told a second time and its end still is). A camera's picture is read
about once a minute on the detector's threads, at a low priority (`healthOf` in `server/cv.js`), while the detector
runs for the person check, the person tracker or the plate reader. The service starts it for none of its own: without
it the frame checks (offline, frozen, no picture, slow) run alone, and the card says so. A problem that begins is told to the site's notification channels (as an alert's severity: offline, frozen, no
picture and a changed view high, blurred medium, slow low; the channels' minimum severity applies; on Telegram as
`[CAMERA]` with the problem's name, and the picture for a frozen, blurred or changed view; the webhook gets `type:
'camera-health'`, `text`, `state` (`problem`, `well` or `learned`), `problem`, `camera` and `site`: `sendNotice` in
`server/events.js`, the one sender of the alerts' notices too) and written to the audit log, at most once every 6
hours per camera and problem, and so is its end (*Back to normal*, or *View learned*). While it lasts it is a warning on **Admin Panel →
System**, whose **Camera health** card lists every watched camera: its state (*Learning its view*, *Well*, or
*Needs a look* with its problems; a camera not read yet is *Learning its view* while the detector runs, else *Well* by
its frames), pictures a second, sharpness and view against its usual, and when its last
picture came. `test/camera-health.test.js`
shows every problem on made-up frames.

## Sites are independent

Every site runs on this server, with everything this server has, until it has a **server of its own** (see *Site
servers* below): the console then hands the site over by itself, and its recorder links, detection, alerts, storage
and settings are on that server, where this console only shows them.

A site (the site button at the top of the sidebar, for example *MOBIL 24/26*) is a project of its own. Everything
is kept per site, and every page shows and changes the selected site only. On disk everything of a site is in **the
site's own folder**, `sites/<site id>/` of the storage folder (see *Local storage*), which holds nothing of another
site: the `db.json`, `faces.json`... named below are the ones in that folder.

| Per site | Where it lives |
|---|---|
| DVR/NVRs, cameras, alerts, cases, AI observations (AI Search, Analytics), plate log (Vehicles), POS transactions | each record's `siteId` |
| Alert rules and watchlist plates | `siteId` on each rule and plate in `db.json`; a rule watches cameras of its own site only |
| People and the face watchlist | `siteId` on each person in `faces.json`; a face is matched only against people of the camera's site |
| The numbers of its people (*Person #N*) | `seqs[<siteId>]` in `faces.json`: every site counts its own people from 1, so a number is one person's in a site and never says how many people another site has seen (`nextNum` in `server/faces.js`) |
| Snapshots, AI-analyzed frames, plate close-ups, face crops, alert clips | the site's `images/` and `videos/` folders |
| Settings: AI keys, providers and models, AI agents, analysis, face recognition (its switch and cameras; the rest is kept the same in every site, `shareFaces`), alert video clips, notifications, POS feed (registers, exceptions, token), Reports shifts | `siteSettings[<siteId>]` in `db.json` |
| AI usage counters (calls, tokens, cost; each day also per camera, and per camera and model) | `siteUsage[<siteId>]` in `db.json` |
| The picture check's answers (whether each model of Google or an OpenAI-compatible server sees pictures, for the key it was asked with) | `modelChecks[<siteId>]` in `db.json` |
| The looks a second model answered beside the model in use (see *Compare a model*) | `shadow[<siteId>]` in `db.json` |

- **No mixing** (owner, 2026-12-21: "Enforce strict data isolation to prevent cross-site mixing, numbering conflicts,
  or data overwrites across all existing and future sites"). A record is written to the folder of the site it names
  and to no other (`Store` in `server/db.js`); a picture or clip is saved in the folder of its camera's site and
  read from the folder of its record's site (`siteDir` and `storedPath` in `server/config.js`, the one place a
  stored file's path is made); `/frames/` and `/clips/` look for a file in the one folder of the site its camera or
  person belongs to, after the usual check that the user may see that camera or person. A new site's folder is made
  with its first save; a deleted site's goes whole, and so does the console's copy of a site handed to a server of
  its own (`server/purge.js`). Until 2026-12-21 all sites shared one set of files, one `images/` and `videos/`
  folder and one count of people: AMOCO Rosedale's first person was *Person #3966*, after MOBIL's 3,965.

- **One accessor.** Every server module reads settings through `siteSettings(siteId)` in `server/db.js`, with the
  site of the camera (analysis, agents, faces, clips), of the alert (notifications) or of the request
  (the API). `settings.x` elsewhere in this README means that site's `x` settings.
- **One way to fold a long explanation.** `more` in `public/js/core.js` (`.more` in `public/css/app.css`) shows a
  text's first line, cut with "…", and a **Read more** button that shows all of it (**Read less** folds it again);
  `hint(text, true)` makes a field's help line one. **Settings → AI models** uses it for the three texts of the AI agents card, for
  every help line, mode and switch text of the Monitoring card, its AI engine line and the *Compare a model* text.
  The Monitoring card's fields keep their name, box and help line on the same three lines across a row
  (`#moncard .formgrid` in `app.css`), so a name that takes two lines leaves the boxes level. The Alert Rules page folds its opening text the same way, and the Vehicles page its note. The *AI providers* and
  *Compare a model* cards there open closed (`details.fold`), with what is set up or compared in their heading,
  and so does *This site's AI calls* in the AI usage card (its heading has the calls and cost since the counters
  began; the provider's account above it stays in view, and a live refresh leaves the section as the reader has it).
- **One set of quick date ranges.** Every From / To filter has the same buttons under it: Today, Yesterday, This
  week (from Monday), Last week, This month (`DAY_RANGES` and `dayRange` in `public/js/time.js`, `quickDays` in
  `public/js/core.js`). A click fills the two day fields, within the days they allow, and the page reacts as to a
  day picked by hand; the range the fields show is the one marked. They are on Vehicles, AI Search and the AI usage
  card; a new date filter gets them by putting `quickDays` into the `.formgrid` of its two day fields.
- **One way to ask and to say what is wrong, on the page itself.** No page uses the browser's own boxes. A question
  before something is done (a delete, Resolve all, a move, a merge) is `confirmBox` in `public/js/core.js`, one that
  takes a line of text (why an alert is kept as evidence, why an account is suspended) is `promptBox`: a dialog of
  the page (`#askroot`, `.ask` in `public/css/app.css`) over whatever is open, with the question as its title, its
  own button's words, a red button for what deletes, Cancel, Escape and a click beside it, the Tab key kept inside
  it and the cursor back where it was afterwards; on a phone it sits at the bottom with full-width buttons. A form
  field that is not filled in as it must be gets the page's own note under it (`.fieldtip`) in place of the
  browser's bubble. Still the browser's or the device's own, as a page cannot draw them: the calendar of a day
  field, a list's options, the file picker of a photo, the browser's question whether notifications are allowed,
  and the desktop notification of an alert while the page is in the background.
- **One way to save.** Every settings form saves through `saveSettings` in `public/js/core.js` (`PUT /api/settings`
  in `server/api.js`). The server checks the values (numbers are kept inside `SETTING_LIMITS` in `server/db.js`; an
  empty or unreadable one leaves the saved value; a section sent as anything but a set of fields refuses the whole
  save), stores them, writes `db.json` at once (`commitDb`) and only then
  applies them and answers. When the write fails, the old settings are put back and the save is answered with the
  error, so the page never says "saved" for something that is not on disk. Each site's settings carry a revision
  (`rev`): a save made from a page that loaded older settings (another tab or device saved since) is refused and
  the page shows the current ones. Every other open page is told of the change (`config` event) and loads the new
  settings by itself, see *One AI engine, on the server*. The answer is the settings as stored plus `applied` (`applyReport` in
  `server/analyzer.js`): how many of the site's cameras in alert rules run with them now, and why each of the others does not. The page
  names every value the server stored differently from what was entered (`storedDiff`). A camera save
  (`PUT /api/cameras/:id`) is written and confirmed the same way.
- **Applied without a restart.** Cameras read their settings at every frame (`camDetect`, `siteSettings`), agents
  and models at every call. Only two things are built into a running stream and restart it on a change, for the
  cameras concerned only: the AI frame width (the site's cameras that follow it) and the face stream, fps and width
  (every site's cameras: the face settings are one set for all sites).
- **One place adds the site to requests.** `api()` in `public/js/core.js` sends the selected site as `?siteId=` with
  every call; `server/api.js` answers and acts for that site (`siteId(req)`). Switching sites reloads the site's rules,
  settings, AI status and open-alert count. Live events (alerts, pop-ups, sounds) are shown for the selected site only;
  webhook and Telegram notifications follow each site's own notification settings whatever site is on screen.
- **The selected site is each tab's own.** A tab keeps its site in its session storage (`dfs.site`; `S.site` and
  `reload` in `public/js/core.js`), so a reload of the page shows the same site and the same page (the page is the
  address's `#...` part), whatever site another tab or window of the browser shows. The site picked last by hand
  (the site button, or a link to another site's alert: `setSite` in `public/js/app.js`, `pickedSite`) is also kept
  in the browser's local storage, and only a new tab starts with it. Until 2026-12-21 the tabs shared the one stored
  site and every tab wrote its own there whenever it loaded its data again, so a reload of a tab on another site
  opened the site of the tab that wrote last (MOBIL, with a MOBIL tab open).
- **Every site's alert rules follow the main site's** (`syncRules` in `server/db.js`; owner, 2026-12-21:
  "Automatically synchronize all detection improvements, AI instructions, verification logic, and alert
  configurations from MOBIL to all existing and future sites and alert rules, while preserving each site's individual
  camera settings and marked zones"). The main site is the console's own site with the most cameras when first asked
  for (MOBIL), and stays that one (`db.mainSiteId`). Each of its rules has a copy in every other site on this
  server (`rule.from`; a copy from before, found by the built-in rule's key or the rule's name; two copies where **Move to…** made one site of two that each had one, both kept), and the copy takes
  the main rule's name, group, description, words, severity, cooldown, minimum confidence and hours whenever they
  differ, and its reading when the copy has none as new: at the start, and whenever a rule is added, saved or read
  (`shareRules` in `server/api.js`). A rule new on the main site is copied to every site once, with no camera
  ticked (`db.rulesGiven`: one a site deleted is not brought back). **Each site's own, never touched**: the cameras
  ticked in a rule, the zones marked on them and the rule's switch (`RULE_OWN`), the rules the site made itself, and
  all its settings and AI keys. In such a site the rule form says that the rule follows the main site's and shows its
  words and settings greyed (`rule.follows`); a save there changes only the site's own part (`PUT /api/rules/:id`).
  A rule the main site deletes stays in the other sites as their own. The detectors, the prompts and the server's
  own checks are code: every site on a server runs the same. A site on a server of its own keeps its rules there and
  gets the code with that server's update.
- **A new site starts as a copy of the main site** (`initSite` and `modelSite` in `server/db.js`; owner,
  2026-12-21): the main site (MOBIL) gives it its alert rules, each with its text, its
  reading, severity, hours, minimum confidence and switch, and its settings: the AI model and the agents' models,
  Monitoring, face recognition, alert clips, notifications (the same webhook and Telegram chat), the POS exceptions
  and the Reports shifts. Not copied: the **AI keys** (the new site enters its own under **Settings → AI models**;
  until then its rules make no AI call, and no site ever uses another's key), the POS token, and whatever names the
  main site's cameras (the cameras ticked in a rule and its zones, the face and plate cameras, the POS registers):
  the new site ticks its own cameras. Its watchlists start empty. Only the first site of a server (a new install, a
  site server that was emptied) starts from the defaults: default settings, no AI key, the built-in rules.
  **Deleting a site** deletes its settings, rules and watchlists with the rest of
  its data (`server/purge.js`). **Move to…** moves a site into another: its DVR/NVRs, cameras, alerts, cases, AI history, plate log, POS transactions, people (who get the other site's next numbers) and their
  sightings, its stored pictures and clips (into the other site's folder), and its alert rules, each limited to the moved cameras (a rule for every camera gets them ticked). The
  other site's own rules, settings and watchlists apply to the moved cameras too, so a rule both sites had can
  alert twice until one is switched off. The rules the sites follow are put right in the same step
  (`syncRules`): a site moved into the main site brings its copies of the main site's rules as that site's own, for
  the moved cameras (`sharedRules` in `server/db.js`: a copy of one of the main site's own rules is given to no
  other site); the main site moved with its cameras makes the other site the main site (`mainMovedTo`), whose
  rules every site goes on following and which a new site is made like. The emptied site keeps its settings and plates; the moved cameras leave every site's POS register list, so the other site's registers are matched to them again in its Settings → POS.
- **One per server, shared by all sites**, because the server has only one of each: the storage folder (each site
  has its own folder in it), the downloaded AI models and the logs, the user accounts, roles and sign-in settings (`users`, `roles`, `settings.auth`), the port,
  the security and audit log, the face worker threads and the other face settings (one set for every site: *Face recognition*), and the server lock
  `CLIP_DAYS` (see *Run on a rented server*). There is no server-wide AI key: every site saves its own provider keys.
- **Upgrade.** A database from before sites were independent is converted when the app starts (`migrateToSites` in
  `server/db.js`, `splitBySite` in `server/faces.js`), losing nothing: every existing site gets the settings as they
  were and its own copy of each rule and watchlist plate (limited to its own cameras; a rule that only named cameras
  of other sites is copied switched off), the site with the most cameras keeps the AI usage counters, and a person
  seen in several sites becomes one person per site (a watchlist or named person is copied to every site).
  A database from before every site had its own folder and its own count of people (until 2026-12-21) is converted
  the same way at the first start, by itself: each store is read whole and written one file per site from then on,
  every camera's `images/<camera>/` and `videos/<camera>/` folder and every person's `images/faces/<person>/`
  folder is moved (renamed, nothing copied or deleted) into the folder of the site its records name
  (`moveLegacyFiles` in `server/storage.js`; a folder no record names a site for stays where it is), and the site the
  shared count began in keeps its people's numbers while every other site's people are numbered again from 1 in the
  order they were first seen (`numberBySite` in `server/faces.js`).
  Built-in rules added to the catalog later come to every existing site once, switched off and with no camera
  ticked (`rulesCatalogV` in `server/db.js`, `CATALOG_V` and `RULES_ADDED` in `server/rules-catalog.js`: *Fuel
  pump safety* and *Blocked exit*); a rule the owner deleted earlier is not brought back. A case made from one alert
  holds it in `alertIds`, the list every case has now. Settings saved before the POS feed and the Reports shifts
  get their defaults.

## Site servers

A site runs on the console's server, with everything that server has (the detectors, the plate reader, face
recognition, clips, storage), until it has a **server of its own**. That server then connects to the site's recorder
and cameras, runs the detectors, the alert rules and the notifications, and stores the site's database, pictures,
clips, models and AI key. Nothing of another site is on it, and nothing of it is on another server. The owner keeps
using the one console (accounts, roles, the audit log and the list of servers stay there). A server is added **for a
site**, and the console does the rest by itself: it checks the server, installs the same app on it, and hands the
site over (*The hand-over* below).

It is the same app and the same image in a second role. Started with `HUB_KEY` (`SITE_SERVER` in
`server/config.js`) the app holds exactly one site, has no user accounts, serves no pages, and answers only
requests that carry the console's signed word.

**Admin Panel → Site servers** (`public/js/pages/admin.js`, `server/servers.js`; permission module `servers`):

1. **The console's SSH key.** The console makes an ed25519 key once (`ssh/` in its `DATA_DIR`) and shows the
   public half with the one line to paste on the new server (or hPanel → VPS → Settings → SSH keys). It signs in
   as root with this key only, never with a password, through the system's `ssh` (`openssh-client` in the image).
2. **Add server**: a name, the address, the SSH port, the port the app will answer on (8443) and the **site that
   moves to it** (one of the console's own sites, or none yet). The server's SSH
   host key is read at that moment and shown as a fingerprint on its card; from then on the console talks only to
   a server that shows this key. With a site picked the console goes on without another click: Check, then, when
   the server fits, Install, then the hand-over. A server that does not fit shows why on its card, and Install is
   pressed there once that is put right.
3. **Check** runs `scripts/check-server.sh` there over SSH and changes nothing: system and processor type, cores
   and AVX2, memory, free disk, Docker and its compose plugin (or apt to install them), the app's port, the clock
   against the console's, the way out to GitHub and Docker Hub, and, when an address is typed, whether the
   **recorder answers from that server**. `judge` in `server/servers.js` turns it into what blocks the install
   (not root, another processor type, under 4 GB of memory, under 20 GB of free disk, no Docker and no apt, a
   Docker without compose, the port taken by something else, no internet), what is only a warning (another system
   than Ubuntu or Debian, fewer than 4 cores, no AVX2, a clock more than 90 s off, the recorder not answering) and
   **about how many cameras it carries**: 2.5 a core, and 200 MB a camera of the memory the app (1 GB) and its
   detector threads (1.9 GB each, as many as it would run: *Detection engine*) leave, whichever is less.
   That number is an estimate from this console's own load, not measured on a site server: on 2026-12-20 the
   console's server (8 cores) ran 16 AI cameras at 52% of its processor on average and 80% at most in an hour,
   which is 2.5 cameras a core at the busiest, with about 4 GB of memory. It grows with the cores without an upper
   end, so read it as a rough size, not as a promise.
4. **Install** (one button, the steps shown live on the card through the `server` event): the console copies its
   own build to `/opt/dfs-site` (nothing is pulled from GitHub there), writes `.env` (`HUB_KEY`, `APP_PORT`,
   `STORAGE_PATH`, default `/srv/dfs-site`) and runs `scripts/setup-site-server.sh`: Docker when it is missing,
   the time zone and memory limit like the console's own setup (`scripts/lib.sh`, shared with
   `scripts/setup-server.sh`), the **firewall** (ufw: SSH and the app's port from the console's address only,
   everything else closed, ufw installed when it is missing; `FIREWALL=0` in that `.env` leaves the firewall
   alone, and a firewall that was not set ends the step as a warning that stays on the card), a self-signed **certificate**
   made once, and the app built and started (`docker-compose.site.yml`: the app alone, on the server's own
   network so the firewall holds for it, https by itself). The console then keeps the certificate, connects, and
   has the server download **every detector model** with its checksum (`MODELS` and `ensureModels` in
   `server/models.js`: InsightFace's face detector and recognizer among them, the same two files the store's server
   was checked with on 2026-12-21), so the first camera does not wait for a download. A model that fails to download is a warning: it is
   fetched again on first use. Last, the console has the server **tune its detector to its processor** (the step
   *CPU tuning*, `/api/hub/tune`: *Detection engine*; a server tuned before on the same processor keeps its tuning, so an update or
   a second install does not measure again; a tuning that fails is a warning, and the detector runs on the default
   layout until it is tuned on **Admin Panel → System**). A failed install shows the step and its output and can be run again.
5. **The site**: a server added for a site gets it by itself after the install. An installed server without one
   has **Move a site here** on its card (the console's sites that are not on a server or meant for one), and
   **Settings → Sites → Add site → Runs on** lists the installed servers that hold no site yet: the new site is
   made on the console like any other (a copy of the main site, see *Sites are independent*) and handed over at
   once. The console stores only the name, address and server of a site that was handed over.
   The **DVR / NVR & Cameras** page of such a site names the server's address, which is the one to allow on the
   store's router, and its *Connect and find cameras*, *Test connection*, *Auto-detect* and *Scan* run from that server.
6. **Remove** takes the app off the server (keeping or deleting what the site stored there), or only drops a
   server that no longer exists from the list. A server that runs a site is removed after its site is deleted
   (**Settings → Sites**), which empties the server and leaves it installed for another site. Remove leaves the
   server's firewall as the install set it: SSH stays open to the console's address only.

**The hand-over** (`server/site-move.js`; the server's record holds `forSiteId` and `move`, shown on its card; the
console looks every 5 s for a server that is installed and has a site meant for it):

1. **Does the site's video answer from the new server?** The console asks the server to open a connection to each
   of the site's recorders (its RTSP port) and to each camera that has an address of its own (`/api/hub/reach`).
   While one does not answer, nothing changes: the site keeps running on the console's server, the card names the
   recorder and the server's address to allow on the store's router, and the console asks again every minute and
   goes on by itself. A camera that plays a file on the console's server stops the hand-over until it is deleted
   or given an address. A server on another build gets the console's build first.
2. **The files**, while the site keeps running on the console: every stored picture and clip of the site's records
   (`recordFiles` in `server/purge.js`: alerts, close-ups, clips, AI observations, plate pictures, face crops) is
   copied over the pinned https link, four at a time, into the site's folder there (the same `sites/<site id>/`:
   the site keeps its id); the server is asked first which it lacks
   (`/api/hub/files`, by path and size), so a copy that was cut off goes on where it stopped.
3. **The switch** (some seconds): the site's cameras stop being read on the console (`heldSites` and `camOn` in
   `server/db.js`: its AI workers, plate readers, face recognition and clip buffers end; a change to the site is
   refused with "try again in a minute"), the files stored since step 2 are copied, and the site goes over in one
   piece (`bundleOf`): its recorders with their logins, cameras, alert rules, settings with its AI keys, usage
   counters, alerts, cases, watchlist plates, AI observations, plate log, POS transactions, people and the person
   check's records. The server makes it its one site under the **same site id and camera ids** (`importSite`,
   written to disk before it answers) and starts reading the cameras. The console then sets the site's server,
   deletes its own copy with the files (`purgeGoneSites`) and tells every open page to read the sites again; from
   that moment `server/forward.js` sends the site's requests on. Users' access, alert links and stored pictures
   stay valid, because no id changed.

What is interrupted: detection on the site's cameras for the seconds of step 3, and a clip that was still
recording at that moment (its alert says so). The pages answer throughout, first from the console and then from
the server; a browser's live video connects again to the new server.

What can go wrong: before the switch nothing was changed, so the console simply tries again every minute. A switch
that fails puts the site back to work on the console (the card says why; **Try again** runs it anew). A switch
whose outcome is unknown (the server stopped answering in its middle, or the console restarted: `site.moving` is
stored) keeps the site's cameras held on the console and asks the server every 15 s which of the two has the site
(`settle`), so a site is never watched by two servers. **Do not move it** on the card calls a hand-over off while
it has not reached the switch. Not measured on a real server: how long the copy takes for a month of a busy
store's clips, and the switch between two servers in different data centres (the test runs both on one machine).

**One console.** `server/forward.js` is the only place that sends a request on. A request that names a site on
its own server (`?siteId=`, which every page call carries), or one of its cameras (`/api/cameras/<id>`,
`/frames/<camera>/…`, `/clips/<camera>/…`), goes to that server after the console checked the session; accounts,
sign-in, the Admin Panel, the sites list and the event stream are always the console's own. Live tiles (`/ws`)
and smooth live video (`/live`) are passed through the same way. `/api/bootstrap` adds the far sites' cameras and
recorders, and the selected far site's rules and settings. The console listens to each site server's event
stream and tells its own browsers what it hears, marked with the site.

**Who is asking.** Every request the console sends carries the signed-in user as the console knows them (id,
name, permissions, camera scope, address) in the `x-hub-auth` header, signed with the key the two servers share
(HMAC-SHA256, `server/hub.js`), for that one request: its method, path and query (the query by its SHA-256), for
a minute (clocks may differ by two), and one time: every word has a random number, which the site server remembers
until the word is too old anyway (`firstUse`; in memory, so a restart forgets the last minutes' numbers). A
request's body is not signed: the console passes a browser's request on as it arrives. The
site server builds the same kind of principal from it (`asserted` in `server/auth.js`), so every permission and
camera check there is the code that runs on the console. The console pins the site server's certificate; the key
never reaches a browser. Without the word a site server tells nothing of its site: it answers only which app and
build it is (`/api/setup/whoami`, `/api/version`, which the start lock and the health check ask), and a POS
connector that has the site's token.

**Health.** The console asks every site server every 10 s (`/api/hub/info`): whether it answers, its build, CPU,
memory, disk, cameras, its own warnings (its cameras' health among them: *Camera health*) and its detection engine
(the engine, its threads and pictures a second: *Detection engine*), shown on its card; **Admin Panel → System** has a picker that draws
a site server's whole System page from that server. Three missed answers make it *Not answering*: its card and
the Sites list say so, System warns, and the site's pages answer with what happened, while the console and every
other site go on. A site server that is cut off from the console keeps detecting, alerting and sending its
notifications; only the pages and live video need the console. Its audit lines are read with each health check
and written to the console's log under the site's name.

**Updates.** A site server always runs the console's build. When the console runs a newer one (after its own
update), it sends that build to each site server once and rebuilds there; the site shows *Updating* for those
minutes. **Update** on the card sends it again.

What does not work for a site on its own server: the POS feed's address (`/api/pos/transactions`) is the
console's and is not passed on; **Move to…** (its records into another site, or another site's into it);
changing its storage folder from the console; moving it back to the console's server or on to another server (a
hand-over goes one way). Two sites that share one Telegram bot (a new site copies the main site's) each read the
presses of its alert buttons, and Telegram gives them to one reader only: on two servers the buttons of one of the
sites answer late or not at all until that site gets a bot of its own; the alerts themselves arrive. SSH and the app's port on a site server are open to the console's
address only, so the server is reached through the host's own panel when the console is gone, and a console that
moves to another address is shut out of its site servers until their firewall names the new one (`ufw allow from
<new address> to any port <SSH port and app port> proto tcp` in that panel's terminal). The console refuses a
server that shows another SSH host key or another certificate than at its install.

## Compare a model

No server runs a vision model of its own, and none needs a graphics card: every look goes to a provider's model
through the site's own key (*AI providers* under *Settings → AI models*), and the detectors run on the processor
(OpenVINO, CPU: *Detection engine*). The Ollama that ran beside the app until 1.0.86 is removed by the deploy with its models
(`drop_local_vlm` in `scripts/lib.sh`), and so is the vision model server of 1.0.87-1.0.88: a site whose default,
compared or agent's model was one of its (`local:…`) has none picked after the upgrade (`complete` in
`server/db.js`), and picks another in **Settings → AI models**.

**Compare a model** (**Settings → AI models → Compare a model**, `settings.analysis.shadowModel`, off by
default; `shadowLook` in `server/analyzer.js`): each look's request, the same prompt and the same pictures, also
goes to the model picked there. Its answer raises no alert, no observation and no notification, and the AI
failure watch does not count it. One compared look at a time per site: a look that comes while the last one is
still being answered is not compared, so a slow model holds no camera up. The last 300 compared looks of the site
are kept (`db.shadow`): each model's seconds and its verdict on every rule. The card shows how many looks were
compared, on how many both models gave the same answer (every rule matched for both or for neither), each model's
average and slowest answer, and the looks they disagreed on with their pictures (`GET /api/ai/shadow`,
`shadowReport`). `test/engine.test.js` shows it end to end.

## Features

| Page | What it does |
| --- | --- |
| Dashboard | A red note at the top while most of the site's AI looks fail (see *AI failure watch*), shortcuts, live view widget (1/4/9/16 layouts, per-slot camera pickers, SD/HD switch: SD (sub stream) by default), recent open alerts (resolved ones are left out), 7-day trend |
| Live View | Full grid with Inside/Outside groups (one saved camera order per site; a group tab shows its cameras in that order) (a tile set to no camera takes its camera off the grid until it is picked on a tile again), SD/HD switch (SD by default), paging, HD focus (double-click a tile, or its Focus button), fullscreen (the whole card, so paging and layouts stay in reach; no button where the browser has no element fullscreen, as on an iPhone), Reconnect (also retries the relay for tiles that fell back to JPEG), AI marks (only objects tied to an alert rule that is on for the camera; `ruleMarks` in `public/js/core.js`; tracked marks such as cash move with the object, with their trail, the hand that holds them and what became of them: into the register, out of sight; the people the person tracker follows are drawn dashed with their letter and time in view, and their pose on theft-rule cameras, and the items in their hands in red from when they are picked up until they are put down or back, dashed on the person once out of sight at a bag or the body), an AI tag per tile (in a motion event with the count and its age in seconds, moving but not being looked at, idle, or off when no enabled alert rule has the camera ticked; `aiTag` in `public/js/video.js`; it stays when the switch is off), focus on a double click or the tile's Focus button (HD: the focused tile shows the camera's SD picture at once and puts the HD video over it when the recorder has started its main stream, `under` in `vidTile`, `public/js/video.js`; a tile whose video stops says *Reconnecting…* until a picture is back), a **Detection marks** switch that draws or hides the marks on the tiles for the person looking only, per-tile Snapshot / Analyze / Ask AI, Add DVR / NVR |
| Playback | Every decided alert together (resolved, with or without a Not suspicious / Suspicious mark), newest on top: the Alerts page's list and detail (`alertList` in `public/js/pages/alerts.js`, `GET /api/alerts?status=resolved&since=…`) with the same filters, player, verdict buttons, report and comments, plus a period filter: last 24 hours, 7 days (the default), 14 days or 31 days, which is everything the server keeps (an alert is deleted after 31 days, see *Storage*), or *Kept as evidence*: the decided alerts kept as evidence, of any age; Reopen clears the mark and moves the alert back to Alerts. The detail opens in the same popup as in Alerts. There is no per-camera timeline and no recorder playback: Playback shows alert clips only |
| Alerts | The open alerts (`status=open`). A tick box on each row and *Select all*: the ticked alerts are marked Not suspicious or Suspicious together, or deleted together (delete, on a row too: `alerts.delete`, administrators). Filters (rules, watchlist plate, watchlist face, *To check*, camera, severity), the people seen around an alert, one player: the alert clip (15–30 s) with the alert's snapshot as its thumbnail and its marks drawn as it plays (play, download), an Extended video button for the 45–60 s video of the full incident with its marks, or the snapshot with the marks of the alert's rule while there is no clip, the bank note close-up of a cash alert (see *Bank note close-up*), AI finding, Not suspicious / Suspicious, Resolve and Resolve all (each resolves the alert and moves it to Playback: it leaves Alerts; a link to a resolved alert opens it in Playback; Resolve all asks first with the count, and with a filter set it resolves the alerts the filters name only, while the bell's resolves the site's open alerts), AI-written report, comments, activity log with each person's name, **On it** (an *On it · name* pill in the list on every console), **Keep as evidence** with a reason and **Release evidence** (a *Kept* pill), **Add to case** (an open case or a new investigation; see *Alert handling*), and a red note above the list while most of the site's AI looks fail (see *AI failure watch*). The page is the list alone: a click or tap on an alert opens its detail and video in a popup over the list (the shared `modal`, on every screen size), and the list is where it was scrolled to when the popup closes; an alert that leaves the list (resolved, marked, reopened) closes its popup. Live toasts with a full-volume alert sound (a rising chime; critical adds an urgent high-low call three times; unlocked by the first click on the page; none for a rule that says silent) and silent browser notifications |
| AI Search | Natural-language search over every AI description, object and tag (a record the server's own detectors made is found by its objects and tags), optional AI re-rank |
| Case Management | Reports, investigations, suspects, each with who opened it and any number of alerts as its evidence: a strip of their snapshots, each opening its alert, × takes one out (an alert is added from its own **Add to case**). An alert in a case is kept as evidence while it is in it (see *Alert handling*); suspicious alerts in no case become report suggestions |
| Reports | How the alerts of the last 1, 7, 14 or 31 days were handled (see *Reports*): alerts, reviewed, confirmed, false alarms and their rate, checks, the detection funnel per rule and camera, open, on it, kept, the AI's delay and the time to the first answer, by rule, camera, shift and day; what needs attention; the POS exceptions with what the camera saw (see *POS feed*); for administrators the AI calls and cost per day and per alert; *Export CSV*. Over the cameras the user may see |
| Watchlist | Every watchlist person of the site, grouped by their group (Employee, Blacklisted…, A to Z; the same group in other letter case is one; those with no group last), each as their Faces card (a click opens the person to change their group or take them off the watchlist; **Add photo** adds one), and the findings: the latest watchlist plate and watchlist face alerts, newest first (each opens the alert) |
| Faces | Everyone face recognition has seen (cover, last seen with date and time, sightings per camera, search, filters), face watchlist with groups and severities (a face's popup marks it Employee, VIP customer, Official person, Blacklisted, Banned, Shoplifter or Dangerous in one click; each card shows the person's group), add a watchlist person from a photo, 300 people to a page (pager above and below), duplicates merged from a person's *Looks like* list, all per site; faces too blurred or turned to recognize anyone by listed as *Unclear* people; sightings kept 30 days; settings (every camera of the site listed and ticked by default, Select all / Clear, cameras too small for faces marked; stream, frames per second, smallest face, strictness, cooldown, worker threads: the same for every site) |
| Vehicles | The **License plate reading** switch (on or off for every camera of the site, with the cameras reading right now, or that none does) and, folded under it, **Cameras that read plates**: the cameras ticked there, saved with its button, are the only ones that read plates, with no AI call and no alert rule. Every plate the server's plate reader read in the last 30 days (the plate log, see *License plates*) on those cameras: a picture of the license plate alone (the picture the plate was read on, zoomed in on the plate by the browser, `plateImg` in `public/js/pages/vehicles.js` with `zoomImg` in `public/js/core.js`; the whole close-up for an older reading the AI gave no place for; a reading without such a picture, from before they were kept, shows the stored frame zoomed in on the vehicle instead), plate, vehicle, camera, last and first seen, how many times seen; search by plate, filter by camera and date range (the last 7 days at first; the date pickers go back 30 days; the quick ranges Today, Yesterday, This week, Last week, This month); the table holds the latest 100 plates the filters match, 20 to a page, every plate the filters match, 50 to a page (how many plates, Previous / Page n of m / Next above the table and below it: `pager` in `public/js/core.js`, shared with the Admin Panel; a new filter starts at page 1); open a plate for its picture, the whole frame with the vehicle marked, its visits (when, camera, how many times), and to add it to the plate watchlist or remove it (after a confirmation; it removes the watchlist entry the plate matches, named when that entry's plate is only part of the one read). This is the only place plates are added and removed: a plate needs at least 4 letters or digits, the fewest a read plate is matched on, and is listed once per site; the Watchlist page does not list plates; refreshes as new plates are read, and when the AI has read a saved rule's text (the cameras that read plates may have changed with it). Off, the switch stops the plate reader on every camera of the site |
| Analytics | For the cameras face recognition watches only: people/vehicle/alert trends, busiest hours by weekday, alerts by type; and, for administrators only (the server sends them to no one else), the Cameras table: per camera, with the AI calls, tokens and cost of each of them, and AI usage: the whole site's AI calls and cost |
| Alert Rules | 14 built-in rules in 4 groups (among them *Fuel pump safety*: smoking or a flame at the pumps, fuel spilling or pooling, a drive-off with the nozzle still in; and *Blocked exit*: an exit or the way to it blocked, a fire exit propped open) plus custom rules: instruction text (what to detect, mark and notify, read by the AI on save), severity, cameras (the AI analyzes only the cameras ticked in an enabled rule: none ticked = none), zones per camera (click corners on the camera's picture; numbering 1, 2, 3 optional per camera; the rule's words say what a zone is, e.g. "the register zone" or "zone 1 is the register"; none = whole picture), schedule, confidence, cooldown. A rule about vehicles makes the cameras ticked in it read license plates, with the server's plate reader (a *Plates* pill on its card; the form says on how many cameras, or that none is ticked); the cameras of the Outside group read them in any case |
| DVR / NVR & Cameras | Recorder wizard (add from the address and login alone: ports, brand or ONVIF and channels found by the server; or by hand with test and auto-detect; channel scan with thumbnails, import), camera list with status, the alert rules each camera is in (the AI analyzes it only then; no AI switch here) and each camera's AI state (analyzing, in a motion event, idle), motion events, looks and today's AI calls, tokens and cost, a live preview (main stream) beside the name when editing a camera, its staff area (see *The staff area*), AI frames from sub/main stream or recorder snapshots, detection settings per camera (mode, motion threshold, motion sensitivity, heartbeat, minimum confidence, double-check, frame width), HTTP live stream URL (template) per recorder or camera, and which source the AI reads (RTSP, or RTSP over HTTP / HTTP while RTSP cannot be reached), ONVIF discovery, RTSP/MJPEG/snapshot/file/test-pattern sources |
| Sidebar | The site button, the pages, and at the bottom the account block with the signed-in user's name, *My account* (name, email, password, signed-in devices) and *Sign out*, and the version the server is running (`VERSION` in `server/config.js`: `package.json` as read at start; the build is in its tooltip). It always comes from the server, see *Automatic updates* |
| Settings | Per site (see *Sites are independent*): AI models, notifications, POS, Reports and alert clips; for the whole server: the rest. AI models (key, the default vision model: the one field that picks the site's AI model, *Compare a model*, an AI agent per enabled alert rule with a sub-agent named after each camera ticked in it, and each agent's model, a note on what each setting affects) and cost controls, notifications (browser, webhook, Telegram with snapshot, the alert's buttons and its clip; *Send test alert* goes to the saved channels whatever the minimum severity and says what each one answered; the browser permission button shows Allowed/Blocked and, when blocked, how to unblock in the browser's site settings, since a page cannot ask again), **POS** (the feed on or off, each register with the camera that sees it, the exceptions, how much of the register's history a look is told, the connector's address with an example, and the token: made when the feed is turned on or with *Make a new token*, shown whole once; see *POS feed*), **Reports** (the store's shifts: 1 to 6, each a name and a start time), sites (add as many as you like; "Move to…" moves a site's DVR/NVRs, cameras, alerts, cases, AI history, POS transactions, people with their face sightings and alert rules (with the moved cameras they tick) into another site; any site can be deleted, the last one too, and deleting it (after a confirmation) deletes everything of it: its settings, alert rules and watchlists, its DVR/NVRs and cameras, alerts with their frames and clips, cases, AI history, POS transactions, people and face sightings, and recordings on this PC (`server/purge.js`; data left by a site deleted before this goes at the next start); a new install starts with one "Main site"), local storage folder (usage per subfolder, move with progress), alert video clips (on/off, alert clip length, seconds before the alert, extended video on/off and length, stream, days kept), security (sign-in settings: registration, password rule, session timeout, lockout, email verification, default role, invitations, mail server), theme. A user sees only the sections their permissions cover |

| Admin Panel | Below Settings, for users with a `users`, `roles`, `security` or `servers` permission. It opens on a list of its sections, one card each with what it is for (`hubList` in `public/js/core.js`, the list Settings opens on), and each section has a way back to the list (`backLink`); Sign-in settings is a card that opens Settings → Security. **Site servers**: a server of its own for a new site, checked, installed, watched and removed from here (see *Site servers*). Dashboard (users by status, roles, recent sign-ins, security events), Users (create with a password or an invitation, edit, roles, camera access, suspend, reactivate, reset password, end sessions, delete; search, filters, pages), Roles (create, edit, rename, duplicate, delete with reassignment), Permissions (the role × permission matrix), Security & audit logs (filter by kind, user, text), System (the server's health, drawn again every 10 s: what needs attention, CPU, memory, disk, thread delay, video streams, network, browsers, a chart of the last hour, streams by use with the ones not delivering and why, AI calls and cost per site today, problems reported by browsers; see *System health*) |
| Ask AI | Drawer on every page: ask about one camera (sends the live frame) or the whole site (uses recent observations and alerts) |

## Costs and limits

- **A server per site** (see *Site servers*) costs that server's rent and nothing else here: the site's AI calls go
  through its own key from its own server, as on the console. No server needs a graphics card (see *Compare a
  model*). How many cameras a server of a given size carries is
  an estimate (2.5 a core, 200 MB a camera past the first GB; see *Site servers* for what it rests on) until it
  is measured on a real site server.
- **Monitoring** (**Settings → AI models → Monitoring**, `settings.analysis`, per site) is the one place that sets
  how every agent watches the site's AI cameras. Mode: **Continuous** (`motionGate: false`: every camera at every
  interval, moving or not) or **On motion** (`motionGate: true`, event-driven: an idle camera makes no call, a
  movement begins a motion event, the camera is analyzed while it goes on and is idle again when it ends; see AI
  worker above. A heartbeat, when set, is the only call an idle camera makes). **Analyze every** (`defaultIntervalSec`, 5 s at least) is the interval of all cameras; *Interval
  applies to → Each camera's own interval* (`cameraIntervals: true`) lets a camera's own value from its edit
  dialog come first (`camDetect` in `server/db.js`, `aiInterval` in `public/js/core.js`). On upgrade a
  site whose AI cameras had differing intervals keeps them (`cameraIntervals: true`). **Motion
  threshold** (`motionThreshold`, default 0.5) is the percent of the picture that must move (a site upgraded from
  the older gate, which counted picture noise as motion, starts at 0.5 unless its value was lower: `motionGateV`);
  **Motion sensitivity** (`motionSensitivity`: low, normal, high) is how strongly a part of the picture must change
  to count as moving; **Heartbeat** (`heartbeatSec`, 0 = off, else 30 s and up) has a still camera looked at
  that often anyway. On upgrade every existing site is put on motion with the heartbeat off, once, and its
  cameras' own *continuous* mode and heartbeat are cleared so that they follow the site
  (`motionOnlyV`: 2); all of it can be set again afterwards. **Person check** (`personCheck`, on by default) has a
  detector on the server decide whether a movement in an empty view goes to the AI (see AI worker). **Person
  tracking** (`personTrack`, on by default) has the same detector follow the people in view and measure how long
  they stay, whether they fall or scuffle, and on a theft rule's cameras the merchandise in their hands, found by the
  goods detector and drawn red (see AI worker). **Bank note close-up** (`cashZoom`, on by default) gives the looks at the cash rule's cameras the cash area at full
  resolution (see *Bank note close-up*). Every look carries a short video of the moments around its picture, fifteen moments from 3.3 s before the frame to 1.3 s after it, and there is no switch for that (see *The look's video*; a model that takes no video is not asked). **Person track review** (`trackReview`, on by default) gives a shopper who leaves a theft rule's camera unjudged a look of their own, whose video is their track, up to 12 moments of their last 20 s cut around them (see *Person track review*). **Cash watch** (`cashWatch`, on by default) finds the hands and the bank notes in them on the server on the cash rule's cameras, draws them (also on the AI's picture), tells the AI, and turns a cash alert the server saw no bank notes for into a quiet check (see *The cash watch*). **Detections on the AI's pictures** (`lookMarks`, on by default) draws everything the server's detectors found, each as a box with its name, on every look's frame and on the look's video's moments (see *Detections on the AI's pictures*). **Sharper poses** (`sharpPose`, on by default) cuts small people from the main video for the pose model (see *Sharper poses*). The card
  names the cameras that have detection settings of their own.
- **Detection settings per camera** (**DVR / NVR & Cameras → Edit → Detection settings for this camera**,
  `camera.ai.detect`): monitoring mode, motion threshold, motion sensitivity, heartbeat (0 = none), minimum confidence (no rule alerts on this
  camera below it; it raises a rule's own, never lowers it), and the frame width sent to
  the AI. Each one left empty follows the site's Monitoring setting. `camDetect` in `server/db.js` is the one place
  they are read, at every frame, so a change applies at once (a new frame width restarts that camera's AI stream).
  **The frame width is automatic** (owner, 2026-12-21; `settings.analysis.frameWidth` 0, the default, and every
  existing site's once: `frameWidthV`): the AI's pictures are as wide as the stream it reads comes from the
  recorder (the sub or main stream picked for the camera, in its true shape: *Half-width video*), at most 1280 px
  (`FRAME_MAX`; a typed width may be up to 1920); the server reads that width from the stream's first picture (`camWidths`, `jpegWidth` in
  `server/stream.js`). *Frame width sent to AI* left blank in **Settings → AI models → Monitoring** is automatic; a
  number there, or in a camera's own Detection settings, makes the pictures at most that wide. A wider picture
  costs more tokens a look with most models and more of the server's CPU: a camera whose AI reads a main stream sends
  1280 px pictures on automatic, where 768 px was the default before. Without the 1280 limit (the first hour of
  1.0.98 on MOBIL, 2026-12-21) the 13 cameras on a 1920 × 1080 main stream sent pictures of that size, and the
  server's CPU went from about 40 % to 60-70 %.
  The camera form names the alert rules that have the camera ticked; after a save it says when the camera is in a
  rule but not analyzed now, and why.
- Each AI camera makes at most `86400 / interval` calls a day (exactly that in continuous mode; on motion, plus the
  two looks it has in hand, see AI worker); on motion, the
  motion gate skips unchanged scenes, quiet cameras are looked at less often, the person check skips movements in an empty view it finds nobody in (see AI worker), a camera that no enabled alert rule ticks makes no call at all, and a still camera costs nothing (or one call per heartbeat, when one is set), after the one look at the still picture that follows a motion event whose last look saw people, unless the person tracker asks for a look (someone staying 2 minutes and every 5 after, a fall, a scuffle, a hand to the body after reaching out, on a camera whose rules are about them). With *The AI looks: On cues* (the default; see *Looks on cues* under AI worker) a camera on motion makes far fewer: a movement alone costs nothing, a look is made only when a cue asks for one (at most one per 8 s per camera) and for the picture at rest when it changed (at most one a minute), and a rule the server decides by itself costs no call at all. Real spend is in **Settings → AI models → AI usage** (what OpenRouter charged the key, and the site's calls per day, camera and model; administrators only) and in **Analytics → AI usage** (the whole site's, whatever cameras Analytics covers; administrators only, like the *Cameras* table); the calls, tokens and cost of each camera (its looks and second looks; plates cost no call: `siteUsage.byDay[day].cams`, `track` in `server/openrouter.js`) are, for today, in the camera list, and for the cameras face recognition watches also in the Analytics *Cameras* table. A look is
  one call per model a camera's agents ask: one while they share a model, however many rules watch the camera (see
  *AI agents*). The cost estimate under Monitoring counts it so.
- Counts in Analytics are per analyzed frame (a person in several frames counts several times), on the cameras
  face recognition watches: use them for trends, not exact visitor numbers.
- Vision-model boxes are approximate; detection quality depends on the model you pick.
- Remote viewing uses the store's upload. With go2rtc a tile costs about the recorder's own bitrate (sub-stream
  typically 0.3–1 Mbps, main 2–6 Mbps); JPEG tiles cost about 4–6 Mbps. Grid tiles play the sub stream (SD) unless HD is picked in the grid's
  toolbar; a double-clicked (focused) tile plays the main stream. Set the recorder's streams to H.264 so every browser can use the relay.
- AI from a remote recorder: an RTSP AI camera downloads its stream continuously (the sub-stream bitrate, plus a
  second session next to live view); with recorder snapshots it downloads one JPEG every 5 s (typically
  50–300 KB, so roughly 0.1–0.5 Mbps per channel). While RTSP cannot be reached and the AI reads HTTP, an HTTP live
  stream costs about its MJPEG/FLV bitrate, RTSP over HTTP the same as RTSP, and snapshots once a second about 0.4–2.4 Mbps per channel.
- Alert video clips of an RTSP camera cost nothing extra while its AI reads the stream the clips are cut from (the
  default, both the sub-stream): the pre-roll is the camera's compressed video from the AI's own connection, kept in
  memory (about 15–100 MB per camera) without decoding. With the AI on one stream and the clips on the other, the
  clips' stream is a second connection to the recorder (its bandwidth all the time; a `rec` pipeline that only
  copies, a few percent of a CPU core), and the server also keeps the last 30 s of the AI's own stream for the looks'
  videos (`lookBuffers`: at most 60 MB a camera, no further connection). A source that is not RTSP keeps its `sub` or `main` JPEG pipeline running
  for the pre-roll (one ffmpeg that decodes all day and up to 450 MB of memory per camera on the main stream, 2 GB
  for all cameras together). Every alert costs CPU for a few seconds (decoding its seconds and H.264 encoding) and takes about 3–10 MB per 30 s of HD video on the
  local storage folder (an alert clip plus its extended video: up to 90 s per alert), less from the sub-stream (the default). Every camera that can raise an alert keeps a pre-roll buffer, whatever *Seconds before the alert* says: its alert clip starts where the incident began.
- The person check costs CPU, not money: about 40 ms of the processor threads the tuning gives a model run per
  checked picture on the VPS (the frames the AI gets, at *Frame width sent to AI*; OpenVINO, 2026-12-20: 66 ms on ONNX
  Runtime before; JPEG decoding comes on top), twice that when the zoomed pass runs, memory for the models while they
  run (about 1.9 GB a detector thread with every model loaded, most of it CLIP's: *Detection engine*), and a 36 MB
  model in `models/`. The person tracker adds a picture a second per camera that may have someone in view, at a low
  priority: however many cameras, the detector threads never use more processor threads than the tuning gave them
  (*Detection engine*), and the tracker's pictures are the ones left out when they are busy (the Monitoring card says
  how many). On a site that looks on cues, a camera in a rule
  with a scene (fire, spill, blocked exit, fuel pumps, weapon, grazing) also gives the picture model one picture
  every 10 s while something goes on there: five runs of the model for the whole picture and its quarters, or one
  per person for up to three people, at the same low priority (the Monitoring card says how many pictures and how
  long each took; not measured on the rented server yet). On cameras a theft rule watches the pose model adds
  about 4 ms per person in those pictures (and a 5.6 MB model), and the hands pass one or two runs of the goods
  detector (a 42 MB model, about as long a run as the person check's) and of the palm model, only while nothing else
  waits; while someone holds an item the camera's
  tracker pictures come twice a second, still within the detector's threads. The cash watch, on the cash rule's
  cameras while someone may be in view, takes at most 30 % of a thread's time over all cameras, also at the low
  priority (a 3.9 MB and an 87 MB model in `models/`, loaded when a camera first needs them). Its looks at once (a long stay, a
  fall, a scuffle, a hand to the body after reaching out, an item gone out of sight) are AI calls, only on cameras
  whose rules are about them.
- The POS feed makes no AI call of its own: a transaction is stored and named in the prompt of the looks that
  happen anyway (a few lines of text). Only an exception at a register a rule about the cash watches is a look of
  its own, one AI call at most every 8 s per camera; a store with many no sales or voids can turn some of the
  exception types off in Settings → POS. Reports and its POS part read what is stored and cost no AI call.
- Face recognition costs CPU, not money: a 1280x720 frame in which something moved takes about 120 ms of one core without faces and about
  270 ms with one (most of it JPEG decoding and image work in JavaScript; the detector at the frame's full width takes about 30 ms a frame, its second look about 8 ms and the recognizer about 35 ms a face on 2 threads); a frame in which nothing moved takes none. Cameras come at 4 frames a second, so each camera with people moving in front of it all day
  keeps about half a worker thread busy. When the threads do not keep up, the Faces page says how many pictures were not read: add *Worker threads*, or tick fewer cameras. A face is found from about 16 pixels wide, but recognized again reliably only from about 40:
  a camera close to the door or counter at its main stream. A smaller or blurred face is kept as an *Unclear* person. Matching accuracy depends on angle, light and
  resolution: check watchlist alerts before acting on them.
- Face recognition is biometric data, regulated in many places (for example Illinois BIPA, Texas CUBI, NYC Admin.
  Code 22-1201 signage). Check your local law before turning it on and post any notice it requires.

## Local storage

Everything the app records goes into one **storage folder** on the server, chosen in **Settings → Local
storage** (`server/storage.js`; default: `DATA_DIR`, that is `data/`). **Every site has its own folder in it**,
`sites/<site id>/`, made by itself with the site's first save, with everything of that site and nothing of another
(see *Sites are independent*); beside the sites' folders is what belongs to the whole server (`STORAGE_LAYOUT` and
`SITE_LAYOUT` in `server/config.js` are the one list of each):

| Subfolder | Contents |
|---|---|
| `sites/<site id>/database/` | The site's own records, in files named like the server's: `db.json` (its recorders, cameras, rules, alerts, cases, plates, settings, AI usage, picture checks, compared looks and each camera's person-check record), `observations.json` (AI frame descriptions), `vehicles.json` (the plate log, Vehicles), `faces.json` (its people, their signatures and sightings, and its count of people), `pos.json` (POS transactions, see *POS feed*), each with a `.bak` of the previous save |
| `sites/<site id>/images/` | The site's AI-analyzed frames, alert snapshots and plate close-ups (`<camera>/<time>.jpg`, a close-up as `<time>-1.jpg`; served at `/frames/`), face crops (`faces/<person>/`) |
| `sites/<site id>/videos/` | The site's alert video clips (`<camera>/<time>.mp4`, see *Alert video clips*) |
| `database/` | What belongs to the whole server, in `db.json`: the list of sites, users, roles, sessions and sign-in settings, the audit log, the site servers. The other four files hold only what is not a site's (the plate log's `seeded` mark). Each file carries the mark `bySite`: the records are in the sites' folders |
| `models/` | The local AI models (face recognition, the person check and its pose model, the cash watch's palm and bank note models, the plate reader's plate finder and plate reader), downloaded on first use (`server/models.js`) |
| `logs/` | The server's console output, one file a day (`server-YYYY-MM-DD.log`), kept 30 days |

- **A site's folder is named by the site's id** (`s_…`, never reused, the same on a server of its own), not by its
  name, which can change. **Settings → Local storage** lists every site's folder by the site's name, with its
  files and size. A folder in `sites/` that belongs to no site of the database (a database restored without it, or
  lost) is never read, written or deleted: the server's log names it at the start and the Local storage table
  lists it as *No site of this server*.
- **Saving**: every file is written to a temporary name, flushed to disk and renamed into place
  (`writeFileAtomic`), so a crash or power cut leaves the old file or the new one, never half of one. Images never
  replace an existing file (a name already taken gets `-1`, `-2`...). **The database files and the alert clips are
  written without holding up the server's one thread** (`writeFileAtomicAsync`, `commitTempAsync`; MOBIL, 2026-12-21:
  34 MB of them, each written whole and flushed on that thread, which was held up 0.7 s at a time): the write and the
  flush wait for the disk off the thread, the lists of records (observations, the plate log, POS) are turned into
  text a few milliseconds at a time (`recordsText` in `server/db.js`), one save of a store runs at a time (each site's file, then the server's own), and a
  save that a later one overtook (the exit's, a settings save) is dropped. A temporary file a stopped server left
  is removed at the next start. Database changes are saved within 0.4 s
  (observations and the plate log within 15 s, faces within 2 s) and on exit; a failed save (disk full, drive removed) keeps the data
  in memory and retries every 10 s. Settings and camera saves are written before they are confirmed (see *One way
  to save*): a failed write there is reported and undone.
- **Reading**: a damaged JSON file is renamed to `<file>.corrupt-<time>` (never overwritten) and its `.bak` is
  loaded instead; a file that exists but cannot be read stops the start, so it is never saved over.
- **Changing the folder** (Browse lists the server's folders): the card shows the current folder, and the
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
- Data from before the subfolders existed (`data/db.json`, `data/frames/`...) is moved into them at the first start,
  and data from before every site had its own folder (`images/`, `videos/` and whole files in `database/`, until
  2026-12-21) into the sites' folders (see *Sites are independent*, Upgrade).
  An older version of the app (from before this) does not find it there.

## Security

- Camera/recorder passwords and API keys are stored in `database/db.json` in the storage folder and never sent to
  the browser (masked as `***`). Protect the storage folder and `data/`.
- **A saved secret stays with its address** (`sameHost` in `server/shared.js`). A form keeps a saved password or
  key by leaving its field blank or masked; that holds only while the address is the same. A camera URL pointed
  at another host, a recorder given another host (or a changed URL template that addresses anything but `{host}`),
  another base URL for the OpenAI-compatible provider and another mail server all ask for the secret again, so
  nobody who may change an address can have a saved secret sent to a server of their own. The host is read as
  `fetch` and ffmpeg read it (`hostOf`: the user and password end at the last `@` before the path, the query or the
  fragment), and a template may put only a port between `{host}` and the path.
- **A file on the server as a camera is an administrator's** (`fileProblem` in `server/api.js`): the server reads
  the path, so only an administrator can save or test a camera with the source *Video file on this server*, and
  only they are offered it; a camera that already is one keeps its path under anyone's edit.
- **A camera's address is a camera's.** An RTSP camera's URLs start with `rtsp://` or `rtsps://`, a snapshot or HTTP
  stream URL with `http://` or `https://` (`urlProblem` in `server/api.js`); the relay is given RTSP addresses only
  (`relayName` in `server/relay.js`). ffmpeg and go2rtc read other kinds of address too (a file, a command to run),
  and none of them is taken from a camera or recorder form. A recorder's and a camera's words are stored as text and
  a channel as a number, whatever a request sends.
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
  users, roles, security, servers (site servers: view, create, delete); actions view, create, edit, delete, manage (everything in the module), configure. A role
  is a set of permissions; a user has one or more roles and gets the sum. The alerts module's actions: view (alerts,
  their snapshots and Reports), edit (mark, resolve, comment, On it, keep as evidence), delete (delete alerts,
  release evidence), configure (the shifts Reports counts by); the POS feed's settings are `ai.configure`. Built in: **Administrator** (everything,
  cannot be changed or deleted), **Operator** and **Viewer** (editable). A role in use is deleted only by moving
  its users to another role.
- **The POS feed's token** is the one way into `POST /api/pos/transactions`, which takes no sign-in (a connector has no
  account): 24 random bytes per site, compared in constant time, refused while the site's feed is off, shown whole once
  (the answer of the save that made it) and masked everywhere else; a new one ends the old one. A connector that
  leaks it can add transactions to that one site, which only ask the AI to look; it reads nothing.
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
  administrator cannot be deleted, suspended or demoted. A user manager who sees only some cameras can change
  (edit, suspend, reset the password of) only users who see no camera outside them: with a password reset of
  anyone else they could sign in as that user.
- **Sessions.** A random 32-byte token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` over https); the database
  keeps only its SHA-256. A session ends after the idle timeout (60 minutes by default; the page's own polling
  does not count as activity) or, with *Keep me signed in*, after 30 days. Suspending or deleting a user, a
  password change or reset, and *Sign out other devices* end sessions at once, open pages and video included.
  Requests that change something are refused when they name another website as their origin.
- **Wrong passwords.** An account locks after 5 wrong tries for 15 minutes (both in Settings; an administrator can
  unlock it with *Reactivate*). Besides that each device waits 30 s after 5 wrong tries, then twice as long after
  each further one (up to 1 h); these reset when the app restarts. No limit is shared by all devices (a stranger
  could fill it and keep everyone out). One sign-in is checked at a time per device (`inTurn` in `server/auth.js`), so
  tries sent side by side are counted one after the other; a wrong current password at *My account*'s email change
  counts like one at *Change password*. Sign-in and *Forgot password* answer the same whether the account exists.
  *Forgot password* and sending the confirmation email again have the same limit per device, counted on its own
  (`mailAsked`; it starts over an hour after the last ask): nobody sends emails in bulk, and asking for a link is
  no wrong password, so it never makes a sign-in from that address wait.
  The device is known by its address (`clientOf` in `server/auth.js`), also written to the audit log: the
  connection's own, or, when the request comes through a proxy on a private address (Caddy, a tunnel), the last
  `X-Forwarded-For` entry, the one that proxy added. A header sent straight to the app from anywhere else is
  ignored. Cloudflare's `CF-Connecting-IP` is read only with `TRUST_CLOUDFLARE=1` (in `.env` on a rented server),
  for a console whose address is proxied by Cloudflare: without Cloudflare in front, anyone could send that header.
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
- **Site servers** (see *Site servers*): the console reaches one over SSH with its own key and a pinned host key,
  and over https with a pinned certificate. A site server's firewall admits the console's address only, it has no
  accounts and no pages, and it tells nothing of its site without the console's signed word (refused: a wrong key,
  another method, path or query, a word older than a few minutes, a word sent a second time). The shared key and the certificate are stored in the console's
  `database/db.json` and never sent to a browser.

## Automatic updates (after `git push`)

A `git push` to the branch the server follows (its upstream, normally `origin/main`) reaches the server and every
browser that has the console open, on a PC, tablet or phone, within about a minute, with nothing to click. A copy
started with `npm start` on a computer (development, tests) does not update itself.

- **Every push is a new version**: the version is `package.json`'s `version` and nothing else. A git hook
  (`scripts/hooks/pre-commit`, which runs `scripts/bump-version.js`) raises its patch number by one, in
  `package.json` and `package-lock.json`, on the first commit made since the last push: when the version is not
  yet higher than the one on the branch's upstream (for a branch that was never pushed, the remote's main branch).
  Later commits before the push leave it alone, so each push carries exactly one new version; a version raised
  by hand (a new minor or major) is kept. Git uses the hook in a clone once `core.hooksPath` points at
  `scripts/hooks`: `npm install` sets it (`prepare` in `package.json`; without git, as in the Docker image, it
  does nothing). A commit made with `--no-verify`, or on GitHub's website, gets no bump.

- **The server (Docker)**: `scripts/setup-server.sh` sets up a systemd timer on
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

This is how the live system runs: a Linux server (Ubuntu or Debian) with Docker. The app needs ffmpeg, a
long-running WebSocket and a disk, so serverless hosts (Vercel, Netlify) and shared web hosting cannot run it. The
recorders must be reachable from the internet (a public hostname or IP with the RTSP port forwarded, see
*Connecting from outside the store* on the recorder form): the server connects to them directly, and a phone
app's cloud ID (UID) cannot be used.
A further site can get a server of its own, installed from the console with one button and not by hand: see
*Site servers*.

**The server saves alert clips only**: there is no around-the-clock recording.

**Size it by the cameras.** An AI camera downloads the stream its AI reads all day (a sub-stream 0.3–1 Mbps, a
main stream 2–6 Mbps). It decodes every frame of a sub-stream, so that movement is seen at once (a small picture:
1–2% of a CPU core, and never more than a tenth of the server's CPU for all cameras together), and only the
keyframes of a main stream (under 1%); its alert clips come from the
same connection (see *Alert video clips*). Face recognition decodes its stream once a second. Clips take about 3–10 MB per 30 s in HD (an alert clip plus its extended video: up to 90 s per alert), less from the sub-stream.
**Admin Panel → System** shows what the server really uses (see *System health*).

**Clips stay 30 days.** The image sets `CLIP_DAYS=30` (`CLIP_DAYS_LOCK` in `server/config.js`, used by `clipDays` in
`server/clips.js`): each clip is deleted 30 days after its alert, and *Keep clips* in Settings is shown read-only. The alert itself, with
its snapshot, is deleted after 31 days on every server (`ALERT_DAYS`).

```bash
git clone https://github.com/mobil3801/dfs-camera-monitoring.git /opt/dfs-camera
cd /opt/dfs-camera
bash scripts/setup-server.sh
```

`scripts/setup-server.sh` installs Docker when it is missing, asks for the address, the
storage folder and a setup password (`APP_PASSWORD`), writes them to `.env` (readable by root only), sets the
server's clock to New York time, turns the
firewall on, backs the database up, and runs `docker compose up -d --build`. Point the domain's DNS A record at the
server first; without a domain the script offers `<server-ip>.sslip.io`.

- **Firewall**: the script lets in SSH (the ports `sshd` listens on) and the web ports (80, 443) in `ufw` and
  turns `ufw` on when it is off, so nothing else on the server can be reached from the internet. `FIREWALL=0` in
  `.env` leaves the firewall alone (a server that runs other things as well). The app's own port is never published.
- **Backup before every update**: each run (the automatic update too) first packs `database/db.json`,
  `faces.json`, `observations.json`, `vehicles.json`, `pos.json`, every site's own five files
  (`sites/*/database/`) and `.env` into `<STORAGE_PATH>/backups/<time>-before-<commit>.tar.gz`
  (readable by root only; the newest 14 are kept). Images and clips are not in it: an update does not touch them.
- **Going back after an update**: `bash scripts/setup-server.sh --rollback` runs the build that ran before the
  last update (each update keeps it as the image `dfs-camera-app:previous`, and removes the older images that no
  longer have a name: `docker image prune`) and stops the automatic updates, which
  would bring the newer build back within a minute. To put a database backup back as well:
  `docker compose stop app && tar -xzf <backup> -C <STORAGE_PATH> --exclude=.env && docker compose start app`. When a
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
- **Time zone**: New York, for everything (see *New York time everywhere*). Every run of the script reads `ZONE`
  from `public/js/time.js`, sets the server's own clock to it (`timedatectl set-timezone`: `date`, `journalctl`
  and file times in a shell then show New York time) and writes it to `.env` as `TZ`, the clock of the
  containers' own tools; an `.env` that names another zone is corrected. The backups' names carry New York time.
- **Behind Cloudflare**: when the address is proxied by Cloudflare, add `TRUST_CLOUDFLARE=1` to `.env` and run the
  script again, so sign-in limits and the audit log see each visitor's own address (see *Security*). Leave it out
  otherwise.
- `Caddyfile`: besides https, Caddy compresses what it sends (zstd or gzip: the console's scripts and the API's
  JSON shrink to about a fifth on a phone's connection); not the event stream `/api/events`, whose events must
  leave at once. An update that changes the `Caddyfile` restarts Caddy (the script compares the file with the one
  the running Caddy has; https is away for a few seconds).
- **Update**: by itself within a minute of a `git push` (see *Automatic updates*); by hand with
  `git pull && bash scripts/setup-server.sh` (keeps `.env` and the data, backs the database up, rebuilds, restarts).
  **Logs**: `docker compose logs -f app`.

## Project layout

```
server/
  index.js          HTTP server, WebSocket video multiplexer, /live upgrade routing
  web.js            The console's own files: the uncached page, its files under the running build's address (/b/<BUILD>/), cache rules
  relay.js          go2rtc manager and /live bridge (smooth live video)
  fmp4.js           The relay's video header (init segment) corrected from the first keyframe's parameter sets
  api.js            REST API and its permission table (`ROUTES`: what each route needs; a route not listed is closed) (sites, recorders, cameras, rules, alerts, search, ask, cases, plates, vehicles, faces, analytics, reports, settings, storage, the POS feed's entrance)
  stream.js         ffmpeg pipelines (JPEG frames, and an RTSP camera's own compressed video for alert clips), source resolution, one-shot frame grabs (one picture, a part of it, a strip of moments, a strip whose cut moves from picture to picture), HTTP snapshots (Basic/Digest)
  cpu.js            What the CPU is used for, read from /proc (Linux): cpuMeter (the server's threads by the name each worker gives itself, nameThread; its programs by who started them; ended ones from what their starter waited for), cpuSeconds
  runner.js         The helper process that starts the one-off ffmpegs (startRunner, runOnce: a program run once, by the helper or, without one, here), and the one way an ffmpeg is ended (endProcess)
  brands.js         DVR/NVR stream and snapshot URL templates (single source of truth for URLs)
  find-recorder.js  Finds a recorder's ports, brand or ONVIF and channels from its address and login
  onvif.js          WS-Discovery and ONVIF media profiles / stream and snapshot URIs
  analyzer.js       AI worker (staged detection: motion gate and motion events (idle, event, idle), looks in hand for the start and the end of an event, one look at the still picture after an event that ended with people in view, the person check before a look at a movement in an empty view and its per-camera record, the person tracker's frames and the looks its cues ask for, retry of a failed look within seconds, the bank note close-up on the cash rule's cameras, the looks the cash tracker asks for and calls off, the look's video with every look (no look without it) and no alert on a theft rule for an item still in a hand after the frame, alerts sent the moment a look matches a rule) and its AI agents (one per enabled rule, a sub-agent per camera ticked in it, a call per model they ask), prompt, observations, rule alerts, the plate reader's pictures (the Outside cameras and those of a rule about vehicles), a reader of its own for a camera no AI worker watches (one that reads plates, or one an active rule watches on a site whose AI is not set up: for plates and the camera health service), plate log and watchlist, retention cleanup; the looks on cues (stage 1d): no look for a movement alone, the cues that ask for one, the picture at rest, the rules decided on the server and the camera's record without a look
  alerts.js         Alert records and their snapshots, shared by the analyzer and face recognition; the alerts kept as evidence (heldAlerts) and the cases holding each alert (alertsOut); deletes the others after 31 days
  pos.js            The POS feed: transactions in (token, the POS's words for a type, taken once by id), each register's cameras, the register's transactions for a look's prompt, the look an exception asks for, the POS part of Reports, 31-day retention
  reports.js        Reports: a period's alerts by rule, camera, shift and day, what needs attention, the checks and the detection funnel per rule and camera, the AI cost per day (administrators)
  telegram.js       Telegram's alert buttons (Suspicious, Not suspicious, On it): their presses read by long polling per bot token, the alert clip sent as a reply
  clips.js          Alert video clips: pre-roll buffers (compressed video cut at keyframes, or JPEG frames), record around an alert, alert clip and extended video, encode to MP4, marks timeline (on the picture they were made on), held video for the close-ups and the look's video, retention
  track.js          Tracked marks (cash): follow AI marks between looks (OpenCV's template matching on the gray frames) and the hands that hold them (the cash path), where each went (into the register, out of sight in a hand or elsewhere) in words for the looks' prompts and as the reason for a look at once, the marks the live tiles draw (with the cash watch's), where the people, the held items and the hands were at a moment (for the marks on the AI's pictures), marks timeline for clips (with the items in people's hands, and each alert's incident: its caption, the person it is about as the person tracker follows them, a still thing's mark held), one person's path through the tracker's pictures (for their track)
  cash-watch.js     The cash watch: on a cash rule's cameras the hands and the bank notes in them, found on the server about once a second (palm detector and bank note model in the detector's threads; a picture the detector had no time for offered again), the hands followed with ByteTrack, each hand's cash score, the state of the camera's cash (inside or outside the register zones, into the register, lost), a look at once when cash taken from a register zone goes out of sight outside it, its words for the looks' prompts, the check of the AI's own cash marks, and whether the server saw bank notes at all before a cash rule's match becomes an alert
  cash-words.json   The lines of words the bank note model compares a cut with, each with its vector (made by scripts/clip-words.mjs)
  scene-words.json  The lines of words per scene (fire, spill, blocked exit, fuel pumps, weapon, grazing) the same model compares parts of a picture with, for the looks on cues (made by scripts/clip-words.mjs)
  local-rules.js    The rules the server decides by itself on a site that looks on cues: a count of people, a person in a marked zone, a customer waiting with the staff area empty, a bag left alone, a fall, and a zone nobody has been in for the rule's time (the unattended counter's second form, decided on a site that looks on motion too); the things standing in view and the vehicle that arrives (bags and vehicles followed with ByteTrack)
  look-marks.js     The marks on the pictures a look gives the AI: every detection of the server's own as a box with its name (Person A, Employee B, Merchandise A, Hand 3 Cash 90%, Car and its plate) on the look's frame and on the look's video's moments, the words that say what the boxes are, the AI's own boxes fit to the detector's size, and the names the tiles use too
  people.js         The person tracker: people the detector finds followed from frame to frame (ByteTrack, the faint ones keeping a track), their time in view, standing still, speed, outline (upright, lying), time in the rules' zones and arms (the concealment gesture, from the pose), and the merchandise in their hands (every good near them followed with ByteTrack, held once it moves with the hand or a palm is seen at it, put down, put back, laid into a store basket, out of sight at a bag or the body), whose hands are looked at next; the staff area; its cues (a long stay, a fall, a scuffle, a hand to the body after reaching out, a hand from the register or a reach to a pocket on a cash camera, an item gone out of sight, someone running off with an item), the measured times and the items held for the look's prompt, the people and items the live tiles draw, and the hands the cash tracker goes by
  person-track.js   The person track review's sheet: which of the tracker's pictures of a shopper make it, the cut of each (one window that moves with the person), and its prompt words
  closeup.js        The bank note close-up's cash area (the rule's zones and the people at them, else the people in view), its way back to the frame, its prompt words; the look's video's prompt words, and the theft rules' taken and inHandAfter answers
  faces.js          Face recognition: model download, camera feeds, matching people, tracks, look-alikes to merge, face watchlist alerts, 30-day retention, each site's own count of people (nextNum)
  purge.js          Deleting a site deletes everything of it, and so does its move to a server of its own on the console: recorders, cameras, settings, AI usage, picture checks, rules, plates, alerts, clips, cases, observations, plate log, POS transactions, people, and the site's own folder; the one list of a site's stored files (recordFiles)
  site-move.js      A console's site handed over to a server of its own, both ends: the reach check, the files copied while the site runs, the switch (cameras held, the site in one piece, imported under the same ids), the console's copy deleted, an unfinished switch settled
  face-worker.js    Face worker thread: InsightFace's SCRFD face detection, alignment, its ArcFace signatures, face crops and how blurred they are (OpenVINO at full precision, inference.js)
  goods.js          Merchandise: what the detectors call the goods, bags and store baskets a hand can carry, the goods detector's (D-FINE-S, Objects365) answer read into them, one box per thing, and what the cash watch knows as money or paper left out
  still.js          What a camera's picture looked like before (StillPictures: small gray pictures of the last minutes): whether a thing the item tracker finds already lay there
  detector.js       The person check's detector (also the person tracker's, with the pose model and the hands pass, and the camera health readings): its worker threads (as tuned to the processor, else one for every four cores, three at most, and no more than its memory holds; a picture to the one with the fewest waiting), their start, stop and restarts, the CPU tuning's measurement (benchmark, retune) and the detection status (engineStatus), models' download (the cash watch's two, the goods detector and the plate reader's two when a camera first needs them; the plate reader's freed a minute after no camera reads plates), queue (the tracker's, the cash watch's, the scene pictures and the plate reader's at a low priority; the hands pass only while nothing waits) and time limit
  detector-worker.js  The person check's worker thread (its models on OpenVINO, inference.js; their pictures made with OpenCV, cv.js): YOLOX-S object detection (people, vehicles, bags, and the faint people that keep a track), the zoomed pass on the part of the picture that moved, the pose model (MediaPipe BlazePose) on the people of the tracker's pictures on theft-rule cameras, the hands pass (their hands found with the palm model and enlarged, for the merchandise D-FINE-S finds in them), and the cash watch's pictures (MediaPipe palm detection on square tiles, CLIP ViT-B/16's picture half on the cut around a hand or a mark), and the scene pictures of the looks on cues (the same model on the whole picture, its quarters or the cuts around people, against scene-words.json), and the plate reader's pictures (FastALPR's plate finder, a YOLOv9-t, and its plate reader, fast-plate-ocr's cct_s_v2_global, on a vehicle's cut), the camera health readings (cv.js healthOf) and the CPU tuning's runs
  inference.js      The one engine of the server's own models: OpenVINO on the CPU (load a model with its threads, precision and compiled-model cache; run it)
  cv.js             OpenCV (WebAssembly) for the models' pictures (Picture: decode, scale and pad to a model's input, turned and scaled cuts, the sharp zoom of a saved face picture), the cash marks' template matching (GrayPicture) and the camera health reading (healthOf)
  bytetrack.js      ByteTrack, the one tracker of what the detectors find (people, hands, goods, bags, vehicles): Kalman filter per box, two rounds of the Hungarian assignment (sure boxes, then faint ones), tracks that cover the same thing made one
  tuning.js         The CPU tuning: the layouts worth measuring (memoryWorkers: what the memory holds), the choice, tuning.json per processor
  camera-health.js  The camera health service: offline, frozen, no picture, blurred, view changed or slow, each camera's usual look learned by day and by night (camera-health.json, with its last picture's time and the notices sent, kept over a restart), notices and audit lines, the System tab's table and warnings
  models.js         The local AI models (MODELS: the one list of files, addresses and checksums), their download into models/ with its SHA-256 check (a file by itself, or one file of a .zip pack: InsightFace's), the deletion of files of models no longer used (dropRetiredModels), all of them at once for a new site server (ensureModels) (face recognition, the person check and its pose model, the cash watch's models, the plate reader's), which are there (modelFiles), the engine's compiled-model cache (engineCache)
  hub.js            The console's word to a site server: who is asking, signed with the key the two share, for one method, path and query, a minute and one use (sign, verify, firstUse)
  servers.js        Site servers, the console's side: the list, the console's SSH key, Check (scripts/check-server.sh and its verdict), Install (with the models and the CPU tuning), Update and Remove over SSH, the pinned https requests, the health check every 10 s (with the detection status)
  forward.js        The one place that sends a request on to a site's own server: API calls, stored pictures and clips, live tiles and live video, the far sites' part of /api/bootstrap, their events told to the console's browsers
  openrouter.js     AI client: chat() for every AI call (an identical call in flight is shared; a reply that is empty because the model thought its whole limit away is asked for once more without thinking; a model that gave no answer gets one call at a time until it answers, silent, and the others are not sent, notRunning), OpenRouter calls, the model list of the providers the site has a key for (whether each model sees pictures, as its provider said, and the picture check for the lists that do not say), what keeps the site's AI off (aiMissing), usage tracking per day, camera and model, the key's account at OpenRouter
  shared.js         once(): one piece of work per key for everyone who asks (calls in flight are joined, some results kept a while); sameHost(): a saved secret stays with the host it was saved for; masked(), isMasked(): a saved key as the pages see it; text(), str(): a text field of a request; sameText(): two secrets compared in constant time; mapLimit(): work over a list, a few at a time
  providers.js      The AI providers (ALL_PROVIDERS, none the default) and the direct ones' calls: OpenAI-compatible, Google Gemini, Anthropic Claude (@anthropic-ai/sdk)
  motion.js         JPEG decode/encode, the AI's motion gate (background, per-cell noise, clusters, sensitivity, learning by the second), snapshot downscaling with its motion grid, the image worker's client (imageWork) (jpeg-js); gray picture sizes; the detection models' overlap reduction (nms); a picture of one color (blankFrame); a stream's damaged pictures (DamageCheck); two still pictures compared with the people left out (gridChange)
  events.js         Server-Sent Events to every browser (AI results, the newest result per camera on connect, each camera's state (`motion`: its motion event or a look at it began or ended), the people the person tracker follows, the items in their hands and the vehicles and bags the detector found (`people`, for the live tiles), 'config' changes, the running build and version in `hello`, a `ping` event the page watches), webhook and Telegram notifications (one sender for an alert's and the camera health's: sendNotice)
  metrics.js        System health: the server's own measurements every 10 s, the last hour, warnings (a site whose AI looks mostly fail and the cameras' health among them), problems reported by browsers, the detection status, what the server's thread is busy with when it is held up (measureThread, busiestOf), what the CPU is used for by kind of work (cpuSplit, cpuByWork) (Admin Panel > System)
  auth.js           Password hashing, sessions, who a request is and what it may do and see (permissions, camera scope), lockout, wrong-guess and emailed-link limits
  permissions.js    The permission catalog (modules × actions) and the built-in roles: the one list server and pages use
  accounts.js       Sign-in, sign-out, first administrator setup and recovery, registration, password reset, email verification, invitations, My account
  admin.js          Admin Panel API: users, roles, sign-in settings, security and audit log, system health, with the rules against privilege escalation
  mail.js           Small SMTP client for account emails (reset, verification, invitation)
  instance.js       One server per data folder (data/server.pid), shared process-name lookup
  rules-catalog.js  Default alert rules and their visual criteria, tracked objects, whether they need someone in view, which person tracker cues they are about, what else gets them a look on a site that looks on cues and what the server can decide of them by itself (RULE_GUIDES)
  zones.js          Alert rule zones per camera: validation, outlines (numbered when asked) on the frame the AI gets, with the server's own marks drawn on it as labeled boxes (the cash watch's hands and cash: look-marks.js), each zone filled with a light tint of its color, marks on the moments of a look's video, the rule's zone text; where a point is in words, whether it is in a zone
  image-worker.js   Worker thread for image work off the main thread (motion.js imageWork): zone outlines and the server's marks on a frame (zones.js drawZones), a snapshot's AI frame and motion grid (motion.js fitFrame)
  storage.js        Local storage folder: atomic writes (also ones that wait for the disk off the server's thread: writeFileAtomicAsync, commitTempAsync), removing stored files without ever stopping a sweep (removeStored), damaged-file recovery, moving the folder, a site's files into another site's folder (moveSiteFiles), the files of before the sites' folders into them (moveLegacyFiles), daily logs, folder browser
  db.js, config.js  JSON stores (one file per site and the server's own, saved off the server's thread, lists of records in slices) and defaults; paths, storage layout, each site's folder (siteDir, storedPath)
scripts/
  get-go2rtc.ps1    Downloads go2rtc into bin/ (npm run get-go2rtc)
  clip-words.mjs    Makes server/cash-words.json and server/scene-words.json: the picture model's lines of words and their vectors (run again after changing the words; `cash` or `scene` as its first argument makes one of them); each cash line has a plain name for what a hand holds, and a line marked extra is there for its name only
  bump-version.js   One version bump per push: raises the patch version on the first commit since the last push
  hooks/pre-commit  Git hook that runs bump-version.js (git config core.hooksPath scripts/hooks, set by npm install)
  setup-server.sh   Rented Linux server setup: Docker, .env (address, setup password, memory limit), the server's clock (New York time), firewall, database backup, docker compose up, update timer, --rollback
  lib.sh            The setup steps both server scripts share: Docker, the time zone, the app's memory limit, the wait until the app answers, and the removal of the model server that ran beside the app until 1.0.86
  setup-site-server.sh  A site server's setup, run by the console over SSH: Docker, firewall for the console only, certificate, docker compose up
  check-server.sh   What a server offers, printed as key=value for the console's Check (it changes nothing)
Dockerfile, docker-compose.yml, Caddyfile, .dockerignore   Rented Linux server: app image and the app + Caddy (https) stack
docker-compose.site.yml   A site server: the app alone, on the server's own network, https by itself
test/
  auth.test.js      Accounts and access control end to end, on a spare port with an empty data folder; also that Analytics covers only the cameras face recognition watches and reuses its answer; the alert workflow (On it, kept as evidence and who may release it, cases of several alerts seen per camera, kept alerts outliving 31 days); Reports (totals, by rule, camera, shift and day, a user's cameras only, the AI cost for administrators, the shifts' checks); the POS feed (the token made, masked and replaced, refused requests, the POS's words for a type, transactions taken once, the prompt's lines for a rule about the cash only, the exceptions in Reports with the camera's look and alerts) (npm test)
  servers.test.js   Site servers without SSH: the signed word (key, method, path, query, age, a changed content, a second use), the check's verdict and camera estimate, addresses as typed, a new site made like the main site without its keys, and a site on its own server end to end with a second app process as the site server (handed over at once when it is added for a server, used through the console, its events and log lines, away, deleted; a site with a camera, an alert and its picture handed over, waiting while a camera does not answer from the server); the rules every site follows, also after Move to… in each direction; a recorder moved to another site with its cameras, and imported channels' names
  db-upgrade.test.js  An existing database upgraded on load: the built-in rules added since come to each site once, off and with no camera (a deleted one stays deleted, a second load adds nothing), a one-alert case holds its alert in alertIds, old settings get the POS and shift defaults, the vision model server's address and certificates go and a pick of its models becomes no model (npm test)
  update.test.js    The server's version and build at /api/version and in the stream's hello, the uncached page with build addresses, cache rules per address, the ping event (npm test)
  fmp4.test.js      The relay's video header: corrected when the recorder announced another picture than the video has (H.265, H.264), untouched when they agree (npm test)
  clips.test.js     Alert clips from the camera's own compressed video end to end, on a local RTSP server (go2rtc; skipped without it): one connection for the AI and its clips, a clip that starts before its alert, has its length and plays; the cut at keyframes; the moments of a look's video from held video (each tile the moment asked for) and from JPEGs; the clip's marks on the picture they were made on, with the items in people's hands in one timeline; and the look's video made from a strip, read back at one picture a second (npm test)
  stream.test.js    A stream that cannot be read: `error` with its reason through its retries and when it is connected anew, a fresh start after a settings change; an address that does not answer: "timed out" with no ffmpeg started; an H.265 video whose keyframe is lost: its gray pictures go to nobody, the stream stays live (npm test)
  runner.test.js    The helper that starts the one-off ffmpegs: the same answer started by it or here, megabytes both ways, a timeout, a program that cannot be started, the helper ending mid-run, a look's video through it (npm test)
  live-sources.test.js  The AI's live sources: the brands' (Uniview only for a single camera) and a recorder's own HTTP live stream templates, the RTSP URL moved to the web port for RTSP over HTTP, the order RTSP, RTSP over HTTP, HTTP stream, HTTP snapshots (an ONVIF import on its recorder's ONVIF port), and an AI stream whose RTSP and HTTP stream fail reading the snapshots once a second, saying so and what each failed with; a camera none of whose sources answers keeps naming each through a reconnect by the AI's watchdog (npm test)
  motion.test.js    The AI's motion gate on made-up pictures: noise, a brightness change and single cells are not movement, a person is seen in the first frame, the same at 4 frames a second, 1 a second and a snapshot every 5 s; a damaged picture told from someone close by, a lamp and a gray scene; the image worker's two jobs; overlapping detections reduced; the server's marks drawn on the model's frame as a box with its words on a plate; two still pictures compared (a change of the scene counts, the people left out do not) (npm test)
  detector.test.js  The person check's detector: YOLOX-S output read into objects (the surest box of each, as fractions of the picture), the zoomed pass (its region, the cut, its objects back in the whole picture), a plate's cut, the pose model's square cut and its points back on the picture, the hands pass (whose hands, the square around them), the goods detector's answer read into goods, bags and baskets, and the cash watch's models (the palm model's tiles, also the squares around people far from the camera, and its answer read into hands, a cut's bank note score from the lines of words), the scene pictures' parts and score, and that every scene the catalog names has its lines of words (npm test)
  local-rules.test.js  The rules the server decides by itself, on given tracks: a count of people, a person in a marked zone, an unattended counter, a zone with nobody in it for the rule's time, a bag left alone, a fall, and the vehicle that arrives and stays (npm test)
  look-marks.test.js  The marks on the AI's pictures, on given detections: every detection a named box (people with their letter, staff as employees, items, hands and what they hold, vehicles with plates), the same boxes on a look's video's moments, the prompt's words for the kinds drawn, and the AI's boxes fit to the detector's size (npm test)
  people.test.js    The person tracker on given boxes: people followed as the same person (also after a moment hidden), time in view and standing still, a long stay at 2 minutes and every 5 after, a fall (not an outline cut off at the edge), a scuffle, time in a zone, the measured times in the prompt, the people the live tiles draw, doubt after a look that saw nobody, the arms of a pose and the concealment gesture (not for a hand held at the chest, nor one carrying an item it is seen with), the merchandise people take (held once it was seen being taken and moves with the hand or a palm is seen at it, never goods on a shelf beside it, an armful, put down, put back, laid into a store basket, out of sight at the waist or a bag with the cue, missed for a picture or two, never a phone or the cup they came in with, staff, no pose), whose hands are looked at next, the staff area, the pocket cue (staff, from the register zone, both cues without zones), grab and run, the hands the cash tracker goes by, the arrive cue (once a person, one per camera in half a minute, in the zones given) and the measured facts the local deciders use; things that lie where a hand passes are in no hand (still.js) (npm test)
  track.test.js     The cash path on made-up pictures: a bank note followed into the hand that holds it, carried to the register (no look), taken out of the register and out of sight with the hand at the waist (a look as it left, another as it went, with its path in words), back into the register after a look was asked for (told, so it can be called off), marked a little elsewhere on each look while it lies still (no movement), on a camera without register zones; what the prompt says and the marks the tiles and clips draw; an alert's incident in its clips; whether an item was seen being taken before a look, by the person it is about; whom an alert is about when the AI tied no person to its rule; one person's path for their track (npm test)
  cash-watch.test.js  The cash watch with given hands and scores: a hand drawn and scored once it moved, holding cash from a half, the state, cash into the register (no look), taken from a register zone and out of sight outside it (a look, once), handed to another hand (no look), what the prompt says (also of a hand that holds no bank notes), a still hand drawn on a person the tracker follows, the cameras' turns, the check of the AI's cash marks, and whether the server saw bank notes for a cash alert (npm test); and the detector's threads: how many a server runs (by its cores and its memory), which one a picture goes to, and when one more is refused
  bytetrack.test.js  ByteTrack on made-up boxes: a walker followed through a missed picture, one counted only once found twice, a faint box that keeps a track and starts none, a fall (standing to lying) as the same track, two people who cross, tracks gone after a time or a number of pictures (also with no picture in between), the assignment and the overlap (npm test)
  tuning.test.js    The CPU tuning: the layouts measured (by the cores and the memory), the choice, a tuning saved for its processor and read back, a layout that fails (npm test)
  cpu.test.js       What the CPU is used for, from a made-up /proc: threads by their names, programs by who started them, an ended program from what its starter waited for, nothing that is not the server's; the System tab's averaged split with what the looks' ffmpegs made and the rest of the machine; a failed ffmpeg's error is not its closing lines
  cv.test.js        OpenCV's pictures: scaled and padded for a model (the pixels normalized, a part past the edge), a turned cut, a mark's template found again (also a big one, a flat one, a window too small), color to gray, a camera health reading (npm test)
  camera-health.test.js  The camera health service on made-up frames: offline after 2 minutes and well again (told once each), frozen, no picture, slow against its own usual rate (not a camera that always sent keyframes only), blurred and turned against its learned look, a lasting new view learned, the night look learned apart, a reading about once a minute while the detector runs (a camera not read yet: well by its frames while it does not), a restart that keeps a camera's last picture time and tells a lasting problem once (npm test)
  person-track.test.js  The person track review: the moments of a track, their cuts, its prompt words, and the moments cut by ffmpeg from made-up pictures of a walking person (npm test)
  closeup.test.js   The bank note close-up's cash area and its way back to the frame, its prompt words, where a look's video begins (after the last look's) and the look's video's, which labels are cash marks, and a model's boxes read as [x, y, w, h] or as corners (npm test)
  storage.test.js   Saving off the server's thread: an atomic write that waits for the disk, an overtaken save dropped, 30,000 records saved in slices and read back the same while the thread stays free, no temporary file left; the thread's measurement names the function that held it (npm test)
  faces.test.js     Face recognition's bookkeeping on given signatures: a signature of another face model matches nothing, one person across frames when the face stops matching (without learning that face), nothing merged automatically, no new person from a blurred face, look-alikes listed, sightings deleted after 30 days, who works here, the people seen around an alert (npm test)
  engine.test.js    The central AI engine end to end, with a stand-in AI provider that counts calls: AI calls with no browser and with six, identical results in every browser, shared Analyze now, settings reaching every browser, event-driven monitoring on a camera whose picture the test controls (idle while still, analyzed while it moves, one look at the still picture after, then idle; every browser told when the event and each look begin and end), and the looks in hand on a camera with a 20 s interval (the start and the end of a movement looked at at once, a movement that goes on once per interval), and failed looks made again (with their own frame when the call failed fast or nothing moved since, on the newer movement when it failed slowly), and license plates read only on the camera ticked in an alert rule about vehicles (none with no camera ticked or the rule off; a plate the model gives unasked on another camera is not kept), and the person check with a stand-in detector (it learns on every look and decides nothing meanwhile; once trusted, a moving empty view makes no AI call until it finds someone), and a POS exception getting its register's idle camera one look within seconds with the transaction and the register's history in the prompt (a sale and a repeated transaction none), and a rule's match below its minimum confidence raising no alert and no check (a match from it alerts, both in the Reports funnel), and a sure match of a rule about people a quiet check when the detector finds no person (the detector veto), and a theft match an alert, a quiet check or nothing by whether the AI and the item tracker saw an item being taken (the taken veto); and the looks on cues: a movement with no AI call, a count of people alerted on by the server alone with its record and funnel count, one look for a person who came in, one at the picture at rest; no call to a model that is not running (a model with a call left unanswered gets one call at a time until it answers); with the site's AI not set up, the cameras of an active rule still read for the camera health service (no AI worker, no AI call, no stream for a camera in no rule); every look sent with its video, a look whose video the provider refuses, and a model that takes no video not asked, the site saying why (npm test)
  time.test.js      New York time: the clock, days and their first and last moment in winter, in summer and on the days the clocks change, the formats, rule hours, the email date (npm test)
  usage.test.js     AI usage end to end, with a stand-in for OpenRouter: a new site with no provider and no model (nothing listed, its AI says why it is off until it has a key and a vision model of a provider with a key), the key report passed on as it came, calls counted under the model, tokens and cost of each reply, failed calls, a model that thought its whole reply limit away asked once more without thinking (both calls counted), calls from before models were recorded, a refused key, and the picture check of an OpenAI-compatible server's models (a model that sees the picture, one the server refuses it for, one that fails, answers dropped with a changed key)
public/
  index.html, css/app.css
  js/pos.js         The POS transaction types and how an amount is written: the one list the server (pos.js) and the pages use
  js/time.js        New York time, the project's one clock: the zone, days and their limits, every date and time format; imported by the pages and by the server
  js/boxes.js       Geometry of boxes (fractions of a picture) shared by the pages and the server: whether a box's middle lies in a region (the live tiles' person marks, the bank note close-up's cash marks), a box on its way between two places (`between`), a hand's drawn box (`handBox`), and a model's box as stored (`[x, y, w, h]`, or two corners where a model gives those: `normBox`)
  js/zoneedit.js    The zone editor (corners clicked on a camera's picture): an alert rule's zones per camera and a camera's staff area
  js/core.js        Helpers, state (the tab's selected site), API client, permission checks (`can`, `PAGE_PERMS`, `CONTROL_PERMS` hide what a user may not use), actions, modal/toast, questions (`confirmBox`, `promptBox`) and the note of a wrong form field, charts, KPI tiles (`kpi`), AI box drawing (with the trails of tracked marks: `withTrails`; a clip's marks drawn on their way between snapshots: `clipMarks`, `markBetween`), zoomed pictures of one object (`zoomImg`), the AI failure note (`aiTroubleNote`), saving a file (`saveFile`), checkbox lists (`checkList`; the camera one: `camChecks`), dollar amounts (`money`)
  js/video.js       Video tiles: relay (MSE) player and JPEG WebSocket client, AI marks (with the people the person tracker follows and the items in their hands, in red, and the cash the cash tracker follows with its trail; the vehicles and bags the detector found, by name; marks that glide to where they were found: `glided`) and the AI tag
  js/app.js         Shell, router, SSE (with a watchdog for a dead stream), Ask AI drawer, when an update has to wait (`working`)
  js/update.js      Staying on the server's version: this page's build, the checks (stream, timer, back in use), the safe load of a new build
  js/auth.js        Sign-in screens (setup, sign in, register, forgot password, emailed links) and the My account dialog
  js/pages/*.js     One module per page (grid.js is the shared camera grid)
```
