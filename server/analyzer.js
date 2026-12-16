// AI worker. Detection runs in stages, the cheap ones first, so the vision model is asked only when it is worth it:
//  1. Motion, on the server, free (motion.js MotionGate): every camera with AI on is followed at up to 4 frames a
//     second (stream.js PROFILES.ai: a movement is noticed within a quarter of a second on a sub-stream). The AI
//     is driven by motion events (monitoring mode "on motion", the default: EVENT_END_MS): a camera whose picture
//     is still is idle and nothing of it is sent; a movement begins an event, and for as long as it goes on the
//     camera is looked at every interval; when it ends the camera is idle again until the next movement. (A
//     heartbeat, when one is set, is the one look an idle camera gets: off by default.) The interval is what a
//     camera may cost, one look per interval, and a camera that has not used its looks has them in hand
//     (LOOKS_IN_HAND): the first look of an event and the look at the end of a movement are made at once with
//     them, not at the next interval. While a person is in view, the smallest movement is enough
//     (OCCUPIED_MOTION). A movement that has just begun is given a moment to come into view (SETTLE_MS). When the
//     last look of an event saw people, the still picture after it is looked at once more (the still look, w.owesStill),
//     so what the camera is last known to show is what it shows while idle, not the last moment of the movement. Every
//     browser is told when a camera's event begins and ends, and when a look at it begins and ends (tell): the live
//     tiles show it. Frames
//     with no usable picture are not sent. A look whose AI call failed is made again within seconds (RETRIES):
//     with the same frame while that is fresh or nothing has moved since, so an API error does not lose the
//     movement, and on the newer movement otherwise (RETRY_FRESH_MS).
//  2. First look, one AI call: the frame plus the camera's active rules go to a vision model. Its JSON reply becomes
//     an "observation" (searchable scene description with objects) and a verdict per rule. This look is fast: it
//     does not think when a second look checks its matches (analysis.fastFirstLook).
//  3. Second look, only when a rule matched (verifyMatch): a stricter review of that frame with the frames before
//     and after it, with thinking. Only what it confirms becomes an alert at the rule's severity (a look that failed twice, or agreed
//     without being sure enough, becomes a "needs review" alert); what it turns down is remembered, so the
//     same unchanged scene is not reviewed (and paid for) again and again (rejections). The matches of one look
//     are reviewed at the same time, and each alert is raised and sent the moment its own review is done.
// A camera's detection settings are its site's Monitoring settings with the camera's own in their place (db.js
// camDetect). A camera that keeps moving with nothing in view that keeps it busy (keepsBusy) is looked at less often
// (QUIET_MAX_MS), and one that no alert rule watches right now at most every analysis.noRuleIntervalSec.
// The calls are made by AI agents (settings.agents.slots, up to 20): each agent is one model with a number of calls
// at once. In automatic mode (the default) autoPlan picks how many agents to use and gives each camera a lead agent;
// in manual mode each agent's on/off and camera ticks (none = all) decide. A due frame goes to a free agent for its
// camera; an agent that hits a rate limit rests a minute and the frame goes to another one.
// Every site is independent: a camera is analyzed with its own site's settings, agents, AI keys, rules and plate
// watchlist (db.js siteSettings), and each site has its own agent plan and status.
// All of it runs here, on the server, and nowhere else: one worker per camera (the workers map: reconcile never
// starts a second one for a camera), started with the server and kept running whether or not a browser is open.
// Browsers never analyze anything; they get each result once it is made (events.js broadcast), all the same one.
// Analyze now is shared too (analyzeNow). reconcile also watches each worker's health (a look that never ends, an
// AI stream that sends nothing) and puts it right.
import fs from 'node:fs';
import path from 'node:path';
import { db, observations, saveObs, vehicleLog, saveVehicles, uid, siteSettings, camDetect } from './db.js';
import { FRAMES_DIR, FACES_DIR, SEVERITIES, PLATE_DAYS } from './config.js';
import { follow, latestFrame, grabFirst, liveSources, sourceFor, restartProfile, aiVia } from './stream.js';
import { chat, parseJson, hasKey, camUsageToday } from './openrouter.js';
import { grid, MotionGate, SENSITIVITY } from './motion.js';
import { broadcast, notifyAlert, clientCount, motionState } from './events.js';
import { once, digest, sharedStats } from './shared.js';
import { removeStored } from './storage.js';
import { saveFrame, makeAlert } from './alerts.js';
import { heldVideo } from './clips.js';
import { ruleGuide, trackOf } from './rules-catalog.js';
import { noteLook, onMovement } from './track.js';
import { zoneGroups, drawZones, zoneText } from './zones.js';
import { clock, fmtFull } from '../public/js/time.js';

const workers = new Map();   // camId -> worker state
const agents = new Map();    // "<siteId>:<agent id>" -> { busy, runs, errors, avgMs, restUntil, lastError }
const RATE_LIMIT_REST = 60e3;
const URGENT_GAP_MS = 8000;  // a movement the tracker reports gets a look at once, but at most one per 8 s per camera
const ASSUMED_MS = 6000;     // time per call for an agent that has not run yet (sizing only)
const HEADROOM = 1.25;       // automatic mode sizes for 25% more frames than the cameras ask for
// The second look (verifyMatch) sees the flagged frame in a short sequence: frames from about this long before it
// and after it, so it can tell an action (cash going into a pocket) from a pose (holding cash).
const SEQ_BEFORE = [6000, 3000], SEQ_AFTER = [3000, 6000];
const RECENT_MS = 9000;      // each worker keeps its camera's frames this long before the frame of a look, for the "before" frames
const RECENT_GAP_MS = 900;   // …about one a second of them: the motion gate sees more frames than the second look needs
// A movement that begins on a still camera is noticed at its first frame, when whoever moves is only just coming
// into the picture: a look at that frame would see an edge of them, and the next look can be a whole interval away. So
// the look waits until the movement is this old and takes its strongest frame so far. A movement that by then was
// in one frame alone is none (a flash, a damaged frame, a flicker): it is forgotten, so that more frames a second
// never mean more AI calls. Neither applies when the movement is strong already, nor when frames come slower than
// this (keyframes, snapshots: the wait would be a frame gap, and one frame is all there is of a short movement).
const SETTLE_MS = 700;
const NO_GRID_MS = 1000;     // frames that come without a motion grid are decoded here (JavaScript, slow): one a second at most
const PEAK_MAX_MS = 30e3;    // a look uses the frame of the strongest movement since the last look, when it is no older than this
const RETRIES = 2;           // a look whose AI call failed is made again this many times,
const RETRY_GAP_MS = 3000;   // …this long after the failed look began, twice as long the second time (not at the next interval: an alert would wait that long for one network error),
const RETRY_FRESH_MS = 10e3; // …with its own frame while that frame is this recent (the call failed fast) or nothing has moved since. A call that took half a minute to fail left old news on a camera that still moves: its next look goes to the newer movement, as any look does (seen live: failed frames were looked at again 1 to 2 minutes old, twice, while the movement of the moment waited),
const RETRY_MAX_MS = 120e3;  // …and never with a frame older than this (a call that ran into the providers' 90 s time limit on a camera that has gone still is made again once)
// …but not when the AI provider refused the picture or its own answer for its content: the same frame is refused
// again, and every try is a paid call (seen with Alibaba's models: "Output data may contain inappropriate content").
const REFUSED = /inappropriate content|content[ _-]?(policy|filter|management)|safety (system|filter)|blocked by/i;
// A motion event: from a movement on a still camera until this long has passed without any, and the last of it
// has been looked at. Outside an event a camera on motion is idle: no frame of it goes to the AI. Inside one, a look
// still needs movement since the look before (never a second call for a picture that has not changed), so the looks
// end with the movement. A movement counts once it is real: in two frames, strong, or on a stream whose frames come
// slower than SETTLE_MS apart.
const EVENT_END_MS = 10e3;
// The interval is what a camera may cost: one look per interval. It is also the wait between two looks while a
// movement goes on. But the moments that matter most are the ones that wait would delay: a movement that has just
// begun (when the last event's last look is not an interval old yet), and one that has just ended with its last
// part not looked at (that look came at the next interval, up to half a minute after everything was over). A camera
// that was idle has not used its looks, so every camera keeps them, LOOKS_IN_HAND at most (w.credit: one more with
// every interval that passes, one less with every look), and with one in hand a camera on motion makes
//  - an event's first look as soon as the movement is in view, and
//  - the look at the end of a movement once the picture has been still for STILL_MS,
// each at least EVENT_GAP_MS (the shortest interval there is) after the look before; and a look that failed is made
// again after RETRY_GAP_MS, on motion or not. A look in hand is one the interval already allowed and that was not
// made: over any stretch of time a camera still makes at most one look per interval, plus the LOOKS_IN_HAND it
// began with (the tracker's looks apart: URGENT_GAP_MS). A look that is an interval after the last one needs none
// in hand: a camera that keeps moving is looked at every interval, exactly as without them.
// The still look. The look at the end of a movement is given the frame of the strongest movement (PEAK_MAX_MS): the
// person on their way out, not the room they left. So when a look at a moving picture saw people, the camera owes
// one more look (w.owesStill) once its event is over, at the newest frame: its result (observation.still) is what
// the camera shows for as long as it stays idle. One per event at most, and none when the event's last look saw
// nobody. It is made only with all the camera's looks in hand, so one is left for the first look of the next
// movement, which matters more: at an interval of 5 s that is within seconds of the event's end, on a camera with
// a long interval it can be minutes later, and a movement that begins before then takes its place. A look that
// happens to be made at a still picture anyway (a heartbeat, continuous mode, the tracker's) counts as one.
const LOOKS_IN_HAND = 2, EVENT_GAP_MS = 5000, STILL_MS = 3000;
const CONTINUOUS_BLANK_SEC = 300; // continuous mode with no heartbeat set: a camera with no usable picture is still looked at this often
// Worker health (reconcile). A look takes one AI call (at most 90 s, providers.js) plus second looks; one that has
// not ended after LOOK_STUCK_MS is given up, so the camera is looked at again. A worker whose AI stream has sent no
// frame for STREAM_STALE_MS gets a new stream (stream.js restarts a stream that fails, but not one that could not
// be set up at all, such as a camera whose recorder was deleted).
const LOOK_STUCK_MS = 15 * 60e3, STREAM_STALE_MS = 120e3;
const MANUAL_REUSE_MS = 5000; // Analyze now: a result this fresh is everyone's answer (analyzeNow)
const READ_KEEP_MS = 3600e3;  // a rule text's reading is kept this long (readRuleText)
const startedAt = Date.now();
// The frames that follow a look's frame (look = { t, after }): the first one at about each SEQ_AFTER time after it.
const addAfter = (look, f) => { if (look.after.length < SEQ_AFTER.length && f.t - look.t >= SEQ_AFTER[look.after.length] - 500) look.after.push(f); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
// A camera whose picture keeps moving while its looks find nothing that keeps it busy (keepsBusy: a screen, a fan,
// branches, rain, headlights, a parked car) is looked at less often with every such look, up to this long between
// looks (lookGapMs). Not while the movement is strong (STRONG_MOTION times its threshold, at least STRONG_MIN percent
// of the picture): that keeps the camera's own interval, and is looked at without the wait of SETTLE_MS.
const QUIET_MAX_MS = 30e3, QUIET_STEPS = 3, STRONG_MOTION = 4, STRONG_MIN = 5;
// While the last look found something that keeps the camera busy, the smallest real movement (a hand, an arm: this
// percent of the picture) is enough for the next look, whatever the camera's threshold: what the rules are about
// (hiding an item, pocketing cash) is a small movement by someone who is already there.
const OCCUPIED_MOTION = 0.12;
// What a look found that keeps its camera busy (onFrame: OCCUPIED_MOTION, and no backing off): someone in view, a
// rule that matched, or an object tied to a rule (tracked cash among them). A verdict that did not match counts for
// nothing, however sure the model said it was: models give a clear "no" 0.9 on one empty frame and 0.3 on the next
// (seen live: in one hour 739 of 913 looks at empty pictures kept their cameras at full speed that way). Nor does a
// vehicle that is only in view (a parked car, traffic beyond the lot): it counts once a rule ties it to itself, and
// one driving in moves strongly enough to keep the camera's own interval (STRONG_MOTION).
export const keepsBusy = o => o.people > 0 || o.rules.some(r => r.matched) || o.objects.some(x => x.rules.length > 0);
// A frame nothing points to any more is deleted (cleanup), but never in its first minutes: it is saved a moment
// before its observation or alert points to it.
const ORPHAN_GRACE_MS = 10 * 60e3;
// A match the second look turned down is not reviewed again for REJECT_HOLD_MS, twice as long after every further
// rejection in a row (up to REJECT_HOLD_MAX), unless the first look is nearly certain (HOLD_BYPASS). The count
// starts over after REJECT_MEMORY_MS without one, and when a match is confirmed.
const REJECT_HOLD_MS = 45e3, REJECT_HOLD_MAX = 600e3, REJECT_MEMORY_MS = 900e3, HOLD_BYPASS = 0.9;
const rejections = new Map(); // "<ruleId>:<camId>" -> { t, n, why }: the last rejection, how many in a row, the reviewer's words
const siteStats = new Map(); // siteId -> { lastError, lastErrorAt, rejected, held }; rejected: rule matches the second look turned down; held: matches not reviewed again after a rejection
const statsOf = siteId => siteStats.get(siteId) || siteStats.set(siteId, { lastError: '', lastErrorAt: 0, rejected: 0, held: 0 }).get(siteId);

const SYSTEM = `You are the AI analyst of a professional video surveillance system. You receive one still frame from a CCTV camera and report only what is visible. Be precise and conservative: never invent people, objects or events. Look at the whole frame, including the edges, small and partly hidden people and objects, hands and what they hold. CCTV images can be low resolution, grainy, wide-angle or night infrared (black and white): judge shapes and actions, and lower your confidence when the picture is unclear instead of guessing. Reply with a single JSON object and nothing else.`;

// How sure the model must say it is: shared by the frame prompt and the second look (verify).
const CONFIDENCE_SCALE = 'confidence: 0.9-1.0 = unmistakable, 0.7-0.89 = clearly visible with small doubt, 0.5-0.69 = likely but partly hidden or blurry, below 0.5 = unsure or only suggestive.';

// What the operator's rule text asks for, read once when the rule is saved (api.js): the situation to detect, what to
// mark on the video, which channels to notify, whether to alert at all, and whether it is a rule about vehicles
// (plates: its ticked cameras read license plates, readsPlates). Kept with the text it was read from, so
// a stale reading (text changed since) is never used. Throws when there is no key or the model fails.
const READ_V = 3; // raise when the prompt below changes what a reading means: enabled rules are then read again
// The same text is read once (for an hour), however many rules or saves carry it.
export const readRuleText = (text, siteId) => once('read:' + digest(siteId, text, READ_V, siteSettings(siteId).openrouter.chatModel), () => readText(text, siteId), READ_KEEP_MS)
  .then(a => ({ ...a, notify: a.notify && { ...a.notify } })); // each rule keeps its own copy
async function readText(text, siteId) {
  const cfg = siteSettings(siteId).openrouter;
  const { text: out } = await chat({
    siteId, json: true, model: cfg.chatModel || undefined, temperature: 0, maxTokens: Math.max(600, cfg.maxTokens || 0),
    messages: [{ role: 'user', content: `An operator wrote this alert rule for the vision AI of a CCTV system. It may say what to detect, what to mark on the video, how to be notified, and whether to alert. Split it into parts, keeping the operator's meaning exactly: add nothing, drop nothing.
Rule: "${text}"
Reply with JSON only:
{"detect": "only the situation that should raise an alert, as clear sentences, with every condition, place, time, count, person, object and exception the operator gave. Leave out wording about marks and notifications, and things the operator wants done all the time (mark, count, read or store something, such as cars or plates): those are never the situation. Facts about the scene (\"there are two registers\") stay as context. Normal behaviour the operator describes as expected (\"the employee puts the cash in the drawer\") is written as what does NOT count. When the operator alerts only in some cases (\"without X don't send the alert\", \"alert only when X\"), the situation is X alone",
 "mark": "auto" when the rule says nothing about marking, "none" when it says not to mark or draw anything, else what to mark on the video in the operator's words (e.g. "only the hand and the cash"),
 "notify": null when the rule says nothing about notifications, else {"browser": true|false, "telegram": true|false, "webhook": true|false}, true only for the channels the operator asks for (phone, Telegram, message -> telegram; pop-up, desktop, browser, screen -> browser; webhook, API, server, integration -> webhook; all or everyone -> all true; do not notify, silent, quietly -> all false),
 "alert": false only when the operator wants no alerts at all from this rule (for example only mark it on the video); a rule that alerts in some cases only is true,
 "plates": true when the rule is about vehicles (cars, trucks, motorcycles: what they do or what happens to them) or asks to read, recognize, record or store their license (number) plates; false for every other rule, also one that only names a vehicle or a parking area as the place of something else,
 "understood": "one short sentence to the operator restating what the AI will do"}` }]
  });
  const j = parseJson(out), m = String(j.mark ?? 'auto').trim();
  const n = j.notify && typeof j.notify === 'object' ? { browser: truthy(j.notify.browser), telegram: truthy(j.notify.telegram), webhook: truthy(j.notify.webhook) } : null;
  return {
    v: READ_V, text, detect: String(j.detect || '').trim() || text, mark: !m || /^auto$/i.test(m) ? 'auto' : /^none$/i.test(m) ? 'none' : m.slice(0, 300),
    notify: n, alert: !(j.alert === false || /^false$/i.test(String(j.alert))), plates: truthy(j.plates), understood: String(j.understood || '').trim().slice(0, 300)
  };
}
// The reading of a rule's current text, or null (none yet, still pending, failed, or the text changed since).
export const ruleActions = rule => rule.actions && !rule.actions.error && !rule.actions.pending && rule.actions.text === rule.prompt ? rule.actions : null;
// A good reading made by an older readRuleText prompt (READ_V): api.js reads the rule again, once.
export const staleReading = rule => !!ruleActions(rule) && rule.actions.v !== READ_V;

// Whether a rule's tracked objects (rules-catalog.js `track`, e.g. cash) are marked and followed: not when its text
// says to mark nothing, or names other things to mark.
function tracks(rule) {
  const tr = trackOf(rule), m = ruleActions(rule)?.mark;
  return !!tr && m !== 'none' && (!m || m === 'auto' || tr.match.test(m));
}
// What to mark for a rule, as the frame prompt says it.
function markText(rule) {
  const m = ruleActions(rule)?.mark, tr = tracks(rule) && trackOf(rule);
  if (m === 'none') return '\n    Marks: tie no object to this rule.';
  return (m && m !== 'auto' ? `\n    Marks: tie to this rule only: ${m}.` : '') +
    (tr ? `\n    Always mark ${tr.what} as its own object, label "${tr.label}", with a tight box around the cash itself, tied to this rule, even when the rule is not met.` : '');
}

// A rule as the model reads it: the operator's own instruction (what to detect), first and binding, plus, for
// built-in rules, what usually counts and what does not.
function ruleText(rule) {
  const g = ruleGuide(rule);
  return `"${rule.name}": ${ruleActions(rule)?.detect || rule.prompt}` + (g
    ? `\n    Help (never overrides the rule's own words above): counts: ${g.yes}. Does NOT count: ${g.no}.${g.history ? '\n    Use the recent frames of this camera (above), if given: this often shows only over time.' : ''}`
    : '\n    Follow the rule\'s words exactly: every condition in it must hold; similar-looking but different situations do not count.');
}

// What earlier alerts of this rule on this camera tell the model ('' when there are none): alerts the operator
// marked not suspicious (last 7 days, the newest 3) say what does not count here, and a recent alert (30 minutes) is
// not raised again for the same unchanged situation; so is a match the second look turned down in the last minutes
// (rejections). Shared by the frame prompt and the second look.
const snip = s => String(s || '').replace(/\s+/g, ' ').slice(0, 220);
const minsAgo = (a, now) => Math.max(1, Math.round((now - a.time) / 60e3));
const ago = (a, now) => { const m = minsAgo(a, now); return m < 90 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
const SAFE_MEMORY_MS = 7 * 864e5;
function alertMemory(rule, camId, now = Date.now()) {
  const mine = db.alerts.filter(a => a.ruleId === rule.id && a.camId === camId && now - a.time < SAFE_MEMORY_MS); // newest first
  const safe = mine.filter(a => a.verdict === 'safe').slice(0, 3), last = mine.find(a => a.verdict !== 'safe' && now - a.time < 1800e3);
  const rej = rejections.get(`${rule.id}:${camId}`), turnedDown = rej && now - rej.t < REJECT_MEMORY_MS && rej.why ? rej : null;
  return (safe.length ? `\n    The operator reviewed ${safe.length > 1 ? 'earlier alerts' : 'an earlier alert'} of this rule on this camera and marked ${safe.length > 1 ? 'them' : 'it'} a false alarm: ${safe.map(a => `"${snip(a.summary)}" (${ago(a, now)})`).join('; ')}. The same or a similar situation does NOT count.` : '')
    + (last ? `\n    An alert for this rule was already sent ${minsAgo(last, now)} min ago for: "${snip(last.summary)}". If the frame shows that same situation unchanged, matched=false; match only a new event or one that got clearly worse.` : '')
    + (turnedDown ? `\n    A reviewer checked a match of this rule on this camera ${minsAgo({ time: turnedDown.t }, now)} min ago and turned it down: "${snip(turnedDown.why)}". That same situation, unchanged, does NOT count; match only when the frame shows something the reviewer did not see.` : '');
}
// A rejection by the second look, and how long matches of that rule on that camera are held back after it.
function noteRejected(key, t, why) {
  const old = rejections.get(key);
  rejections.set(key, { t, n: old && t - old.t < REJECT_MEMORY_MS ? old.n + 1 : 1, why });
}
const heldBack = (key, t) => { const r = rejections.get(key); return !!r && t - r.t < Math.min(REJECT_HOLD_MAX, REJECT_HOLD_MS * 2 ** (r.n - 1)); };

// The camera's last few observations (newest first, at most 10 minutes old), for rules that unfold over time.
function recentObs(camId, n = 3, maxAgeMs = 600e3) {
  const out = [], cutoff = Date.now() - maxAgeMs;
  for (const o of observations.items) {
    if (o.t < cutoff) break;
    if (o.camId === camId) { out.push(o); if (out.length >= n) break; }
  }
  return out;
}

// Model replies vary: "true"/"yes", 85 instead of 0.85.
const truthy = v => v === true || /^(true|yes|1)$/i.test(String(v ?? '').trim());
const conf = v => { let n = Number(v) || 0; if (n > 1) n /= 100; return Math.max(0, Math.min(1, n)); };

// A rule's hours ('Only between' in the rule form) are New York time.
export function scheduleActive(rule, now = Date.now()) {
  const s = rule.schedule || { mode: 'always' };
  if (s.mode !== 'hours') return true;
  const mins = t => { const [h, m] = String(t || '0:0').split(':').map(Number); return h * 60 + (m || 0); };
  const c = clock(now), cur = c.hour * 60 + c.minute, a = mins(s.start), b = mins(s.end);
  return a <= b ? cur >= a && cur < b : cur >= a || cur < b;
}

export function rulesFor(cam) {
  return db.rules.filter(r => r.siteId === cam.siteId && r.enabled && (r.cameraIds?.length ? r.cameraIds.includes(cam.id) : true) && scheduleActive(r));
}
// Whether license plates are read on this camera: only while its site's plate reading is on (analysis.plateReading,
// the Vehicles page's switch: off reads plates on no camera of the site) and a rule about vehicles (its text's
// reading says so: readRuleText, plates) that is active now (rules: rulesFor) has this camera ticked. A vehicle rule
// with no camera ticked still watches every AI camera for its situation, but reads plates on none: plates are never
// read on a camera nobody chose for it. Everything of plates hangs on this one answer: the first look's plate, the
// zoomed read and its close-up (zoomPlates), the plate log, the plate watchlist, and the Vehicles page's list of
// reading cameras (api.js).
export const readsPlates = (cam, rules = rulesFor(cam)) => siteSettings(cam.siteId).analysis.plateReading !== false && rules.some(r => r.cameraIds?.includes(cam.id) && ruleActions(r)?.plates === true);

// groups: the rules' zones on this camera (zones.js zoneGroups), outlined on the frame the model gets.
// moved: where the picture changed since the last look ('' when all over, or unknown).
// plates: the camera reads license plates (readsPlates): only then is each vehicle's plate asked for.
function buildPrompt(cam, rules, history, hint = '', groups = [], moved = '', plates = false) {
  const site = db.sites.find(s => s.id === cam.siteId);
  // Only what the earlier frames showed, never their rule verdicts: a model that reads "possible 40%" about the
  // last frame takes it as evidence for this one, and one guess grows into an alert.
  const hist = history.map(o => `- ${Math.round((Date.now() - o.t) / 1000)} s ago: ${o.description}${o.people ? ` (${o.people} people)` : ''}`).join('\n');
  return `Camera: "${cam.name}" (${cam.area || 'Inside'}) at site "${site?.name || ''}". Local time: ${fmtFull()}.
${cam.ai?.context ? 'Operator notes about this camera (trust them for what is normal or restricted here): ' + cam.ai.context + '\n' : ''}${hist ? 'Recent frames of this camera (newest first):\n' + hist + '\n' : ''}${hint ? 'Why you are looking now: the motion tracker just saw ' + hint + '. That is only the reason for this look, not evidence: marked things move all the time in normal work. Judge the rules below by what this frame shows.\n' : moved ? 'Since the last look the picture changed most around the ' + moved + '. Look there closely as well, also for small, distant or partly hidden people and objects. That is only where to look, not evidence of anything.\n' : ''}${groups.length ? 'The colored outlines on the picture are zone markers the system drew for the alert rules below, not part of the scene: never describe them or list them as objects. The description, counts, objects and tags still cover the whole picture.\n' : ''}
Return JSON with exactly these keys:
{
 "description": "1-2 sentences: the scene and any activity, mention clothing colors and actions of people",
 "people": <integer count of people visible>,
 "vehicles": <integer count of vehicles visible>,
 "objects": [{"label": "person|car|truck|motorcycle|bicycle|bag|weapon|...", "box": [x, y, w, h], "attributes": "short: colors, clothing, action"${plates ? ', "plate": "vehicles only: the license plate text, only when every character is sharp and certain. Never guess, complete or invent characters: "" when there is no plate or any character is unclear (small, far, blurred, glare, dark, partly hidden)"' : ''}${rules.length ? ', "rules": ["R1"]' : ''}}],
 "tags": ["short lowercase keywords useful for search, e.g. red jacket, backpack, white suv"],
 "rules": [{"id": "R1", "evidence": "what you see in this frame that is for or against the rule", "matched": true|false, "confidence": 0.0-1.0, "summary": "only when matched, else \\"\\": one short sentence for the operator, 20 words at most, saying who did what and where. Plain facts, no reasoning, no mention of frames, pictures or the rule"}]
}
"box" is the object's bounding box as fractions of image width/height (0-1), top-left origin. List at most 15 objects.${rules.length ? '\nAn object\'s "rules" lists the alert rules (R1, R2...) it is the visual evidence for: the person concealing goods, the weapon, the flames, the left bag. Use [] for everything else, including people who are just present.' : ''}
${rules.length ? `Alert rules: return one entry per rule, with its id (R1, R2...), in this order. For each, first write the evidence, then decide. matched=true only when the frame shows the situation with clear visual evidence, and the evidence names the decisive act or object you see (which item, in whose hand, going where); when in doubt, matched=false with a low confidence. Evidence is only what this frame shows: a person or thing you cannot see is not proof that it is absent (the camera may not cover it), and the recent frames are context for what changed, never evidence by themselves. Suspicion is not evidence: a person's look or clothing (hood, dark or bulky clothes), hands near pockets or the waist, walking fast, standing around, or an ordinary work step (staff handling stock, cash or tools) never meets a rule unless the act the rule describes is itself visible. ${CONFIDENCE_SCALE}
` + rules.map((r, i) => `- R${i + 1} ${ruleText(r)}${markText(r)}${zoneText(groups.find(g => g.ruleIds.includes(r.id)))}${alertMemory(r, cam.id)}`).join('\n') : 'There are no alert rules to evaluate; return "rules": [].'}`;
}

// A rule's entry in the reply, found by "R<n>" (asked for), the rule id or its name (models sometimes echo those).
function findRule(rules, id) {
  const k = String(id ?? '').trim(), n = /^R?(\d+)$/i.exec(k);
  return n ? rules[Number(n[1]) - 1] : rules.find(r => r.id === k || r.name.toLowerCase() === k.toLowerCase());
}

// Second look before an alert (settings.analysis.verifyMatches): one rule and the flagged frame, with the first
// look's evidence, to a skeptical reviewer. Costs one extra call only when a rule matched, and drops most false alarms.
// around (a camera worker's frames, onFrame): the reviewer also gets frames from the seconds before the flagged one
// and, for rules that show over time (every rule but those whose guide says history: false, which must not wait),
// from the seconds after it, so it sees where the cash or the item went. Without it (Analyze now) it is one frame.
async function verifyMatch(cam, jpeg, t, rule, evidence, model, around) {
  const groups = zoneGroups([rule], cam.id); // the rule's zones on this camera, outlined on the reviewer's frames too
  const extra = around ? await around(ruleGuide(rule)?.history !== false) : [];
  const shots = [...extra.filter(f => f.t < t), { t, jpeg }, ...extra.filter(f => f.t > t)];
  const when = f => f.t === t ? 'the flagged frame' : `${Math.max(1, Math.round(Math.abs(f.t - t) / 1000))} s ${f.t < t ? 'before' : 'after'} it`;
  const seq = shots.length > 1 ? `You get ${shots.length} pictures of this camera in time order: ${shots.map((f, i) => `picture ${i + 1} is ${when(f)}`).join(', ')}. Judge them together: a rule about an action (taking, hiding, leaving, falling, hitting) is met only when the pictures show the action or its result, such as where the item or the cash went; a rule about a state (a weapon, flames, a spill) by the flagged frame, the others showing whether it is real. One picture that merely looks like it, with the others showing normal activity, is not a match.\n` : '';
  const { text } = await chat({
    siteId: cam.siteId, camId: cam.id, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: `Camera: "${cam.name}" (${cam.area || 'Inside'}). Local time: ${fmtFull()}.
${cam.ai?.context ? 'Operator notes about this camera: ' + cam.ai.context + '\n' : ''}A first look at one frame flagged the alert rule below. You are the second reviewer: operators stop trusting a system that sends false alarms, so confirm only what the picture${shots.length > 1 ? 's' : ''} really show${shots.length > 1 ? '' : 's'}; a real event that is clearly visible must still be confirmed. ${seq}Decide on your own whether the rule is really met. First find the most likely harmless explanation of what you see (normal work, a normal purchase, an ordinary object): if it fits the picture${shots.length > 1 ? 's' : ''} as well as the rule does, matched=false. The first look's words are a claim to check, not a fact. A person or thing you cannot see is not proof that it is absent: the camera may not cover it. A person's look, clothing or posture alone never meets a rule. Rule ${ruleText(rule)}${zoneText(groups[0])}${alertMemory(rule, cam.id)}
First look said: ${evidence || '(no reason given)'}
Reply with JSON only: {"evidence": "what you see for or against the rule", "harmless": "the most likely harmless explanation, and what in the picture${shots.length > 1 ? 's' : ''} speaks for or against it", "seen": true|false (true only when the decisive act or object the rule names is itself visible in the picture${shots.length > 1 ? 's' : ''}: for an action, the action happening or its visible result; for a state, the object or condition itself. false when you conclude it from a pose, from what is missing or not in view, from the first look's words, or from what probably happened), "matched": true|false (never true when seen is false), "confidence": 0.0-1.0, "summary": "only when matched, else \\"\\": one short sentence for the operator, 20 words at most, saying who did what and where. Plain facts, no reasoning, no mention of frames, pictures or the rule"}. ${CONFIDENCE_SCALE}` }],
    images: await Promise.all(shots.map(f => drawZones(f.jpeg, groups))), json: true, model: model || undefined, temperature: 0, maxTokens: Math.max(500, siteSettings(cam.siteId).openrouter.maxTokens || 0)
  });
  const v = parseJson(text);
  // seen: asked on its own, because a model that calls a rule matched on suspicion still tends to admit that it did
  // not see the act itself. A reply without it (older models drop keys) is judged by matched alone.
  return { matched: truthy(v.matched) && (v.seen === undefined || truthy(v.seen)), confidence: conf(v.confidence), evidence: String(v.evidence || v.reason || ''), summary: String(v.summary || '') };
}
// An alert's text for the operator (alert list, AI finding, notifications): the model's short summary, else its
// evidence, which is its reasoning and can run long, cut to its first sentences (about 200 characters).
function brief(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= 200) return s;
  const cut = s.slice(0, 200), end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > 60 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '') + '…';
}

// A plate as stored and compared: capitals and digits only. readPlate keeps the plausible ones (plausiblePlate).
export const normPlate = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// The site's watchlist entry whose plate appears in this read text (a plate, or an object's attributes), or undefined.
export const plateWatch = (text, siteId) => { const seen = normPlate(text); return seen ? db.plates.find(p => p.siteId === siteId && normPlate(p.plate).length >= 4 && seen.includes(normPlate(p.plate))) : undefined; };
// A reading that can be a plate: 4-10 characters, and not what a model writes in place of one: a word for "cannot
// read it" (UNREADABLE, UNKNOWN), a made-up run (X123456C, ABCD) or one character repeated.
export const plausiblePlate = p => p.length >= 4 && p.length <= 10
  && !/UNREAD|UNKNOWN|LEGIB|VISIBLE|UNCLEAR|OBSCUR|BLURR|HIDDEN|PARTIAL|NONE|NULL|PLATE|1234|2345|3456|ABCD|XXX/.test(p) && !/^(.)\1+$/.test(p);
const readPlate = o => { const p = normPlate(o.plate); return plausiblePlate(p) ? p : ''; };
// A box as the model gave it ([x, y, w, h], fractions of the picture or 0-1000), as stored: fractions; null when it is not one.
const normBox = b => Array.isArray(b) && b.length === 4 && b.every(n => typeof n === 'number') ? b.map(n => Math.max(0, Math.min(1, n > 1 ? n / 1000 : n))) : null;

// The plate log (vehicles.json, the Vehicles page, /api/vehicles): the plates read on a look, once its zoomed reads
// are in. One entry per visit: a plate on one camera, seen there again within PLATE_VISIT_MS of the visit, is the same
// visit (count, lastSeen, and the newest sighting's picture; shot: the newest plate close-up). A parked vehicle read
// on every look is one entry, not hundreds. An entry stays PLATE_DAYS after its last sighting (cleanup), whatever
// the AI's own retention and observation cap; its frame and close-up stay as long as it does. Newest first.
const PLATE_VISIT_MS = 10 * 60e3, PLATE_MAX = 100000;
const visitOf = new Map(); // `${camId}|${plate}` -> that camera's latest visit of the plate (filled as plates come in)
export function logPlates(o) {
  const done = new Set();
  for (const x of o.objects || []) {
    if (!x.plate || !plausiblePlate(x.plate) || done.has(x.plate)) continue; // readings stored before plausiblePlate are left out
    done.add(x.plate);
    const key = `${o.camId}|${x.plate}`;
    let v = visitOf.get(key);
    if (!v) { for (const y of vehicleLog.visits) if (y.camId === o.camId && y.plate === x.plate && !(v?.lastSeen >= y.lastSeen)) v = y; if (v) visitOf.set(key, v); }
    const i = v ? vehicleLog.visits.indexOf(v) : -1; // -1: the visit was deleted meanwhile (cleanup, a deleted site)
    const pic = { frame: o.frame, label: x.label, attributes: x.attributes, box: x.box };
    if (i >= 0 && o.t >= v.firstSeen - PLATE_VISIT_MS && o.t <= v.lastSeen + PLATE_VISIT_MS) {
      v.count++;
      if (o.t >= v.lastSeen) {
        Object.assign(v, pic, { lastSeen: o.t }); if (x.plateShot) v.shot = x.plateShot;
        vehicleLog.visits.splice(i, 1); vehicleLog.visits.unshift(v);
      } else { v.firstSeen = Math.min(v.firstSeen, o.t); v.shot ||= x.plateShot; } // an older look whose close-up came in late
      continue;
    }
    const nv = { id: uid('v_'), siteId: o.siteId, camId: o.camId, plate: x.plate, firstSeen: o.t, lastSeen: o.t, count: 1, ...pic, ...(x.plateShot && { shot: x.plateShot }) };
    vehicleLog.visits.unshift(nv);
    if (i < 0 || v.lastSeen < o.t) visitOf.set(key, nv); // an older look that came in late never takes the latest visit's place
  }
  if (!done.size) return;
  if (vehicleLog.visits.length > PLATE_MAX) vehicleLog.visits.length = PLATE_MAX;
  saveVehicles();
  // Told to the browsers once the plates are in the log (the look's own observation event comes before its zoomed
  // reads): an open Vehicles page lists them then.
  broadcast('plate', { camId: o.camId, siteId: o.siteId, plates: [...done] });
}
// Once, when the plate log came in: the plates the observations still held are copied into it, oldest first.
function seedPlateLog() {
  if (vehicleLog.seeded) return;
  for (let i = observations.items.length - 1; i >= 0; i--) logPlates(observations.items[i]);
  vehicleLog.seeded = true; saveVehicles();
}

// Zoomed plate read (settings.analysis.plateZoom), on a camera that reads plates (readsPlates; analyze asks no
// other camera's vehicles for a close-up). In the frame the AI analyzes, a plate is a few dozen pixels and
// similar characters run together. So each vehicle the look found is cut out of the camera's full-size main
// picture (its box plus a margin, taken now: that takes some seconds) and the model reads the plate from that
// picture alone; the result replaces the first look's reading, also when it is "cannot read". When the vehicle
// has left the cut by then, the first look's reading stays. At most ZOOM_MAX vehicles a look, the largest
// first, and a vehicle that stays where it was (a parked car) is read again only after ZOOM_HIT_MS (ZOOM_MISS_MS
// when it could not be read): until then it keeps that reading. A failed zoom leaves the first look's reading.
// The close-up a plate was read on is kept beside the camera's frames, with where the model saw the plate in it
// (objects[].plateShot: { frame, box }): the Vehicles page shows that part of it, the plate alone. It goes with the
// last observation or plate log entry that points to it (cleanup).
const VEHICLE = /\b(car|truck|suv|van|bus|pickup|motorcycle|motorbike|vehicle|sedan|jeep|taxi)\b/;
const ZOOM_MAX = 2, ZOOM_MIN_W = 0.06, ZOOM_PAD = 0.15, ZOOM_WIDTH = 1024, ZOOM_TIMEOUT = 25000, ZOOM_HIT_MS = 10 * 60e3, ZOOM_MISS_MS = 3 * 60e3;
const zoomed = new Map(); // camId -> [{ box, plate, shot, t, pending }]: the vehicles read lately, by where they stand
const overlap = (a, b) => {
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]), h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  return w <= 0 || h <= 0 ? 0 : w * h / (a[2] * a[3] + b[2] * b[3] - w * h);
};
// Resolves true when a plate on the objects changed (they are the observation's: save it again).
async function zoomPlates(cam, objects, model, t) {
  if (!siteSettings(cam.siteId).analysis.plateZoom) return false;
  const now = Date.now(), seen = (zoomed.get(cam.id) || []).filter(z => now - z.t < (z.plate ? ZOOM_HIT_MS : ZOOM_MISS_MS));
  zoomed.set(cam.id, seen);
  let changed = false;
  const set = (o, plate, shot) => {
    if ((o.plate || '') === plate && o.plateShot?.frame === shot?.frame) return;
    if (plate) o.plate = plate; else delete o.plate;
    if (plate && shot) o.plateShot = shot; else delete o.plateShot;
    changed = true;
  };
  const todo = [];
  for (const o of objects.filter(o => o.box && o.box[2] >= ZOOM_MIN_W && VEHICLE.test(o.label)).sort((a, b) => b.box[2] * b.box[3] - a.box[2] * a.box[3])) {
    const z = seen.find(z => overlap(z.box, o.box) > 0.6);
    if (z) { if (!z.pending) set(o, z.plate, z.shot); } else if (todo.length < ZOOM_MAX) todo.push(o);
  }
  await Promise.all(todo.map(async o => {
    // Noted at once: the camera's next looks, which come before this close-up is back, do not start it again.
    const entry = { box: o.box, t: now, pending: true }; seen.push(entry);
    const drop = () => { const list = zoomed.get(cam.id) || [], i = list.indexOf(entry); if (i >= 0) list.splice(i, 1); }; // the camera's list as it is by then
    try {
      const [x, y, w, h] = o.box, x0 = Math.max(0, x - w * ZOOM_PAD), y0 = Math.max(0, y - h * ZOOM_PAD);
      const region = [x0, y0, Math.min(1, x + w * (1 + ZOOM_PAD)) - x0, Math.min(1, y + h * (1 + ZOOM_PAD)) - y0];
      // The frame's own moment, from the main video the server already holds for the camera's clips; else (none
      // held) a new connection to the camera, whose picture comes seconds later: the first of its live sources that
      // answers (stream.js liveSources: RTSP, else HTTP).
      const held = cam.ai?.stream === 'snapshot' ? sourceFor(cam, 'snapshot') : heldVideo(cam.id, t);
      const { jpeg } = await grabFirst(held ? [held] : liveSources(cam, 'main'), { width: ZOOM_WIDTH, region, timeoutMs: ZOOM_TIMEOUT });
      const { text } = await chat({
        siteId: cam.siteId, camId: cam.id, images: [jpeg], json: true, model: model || undefined, temperature: 0, maxTokens: 200,
        messages: [{ role: 'user', content: `This is a zoomed picture of one vehicle from a security camera (${o.label}${o.attributes ? ': ' + o.attributes : ''}). Read its license plate. Give the plate only when you can see a plate and every character on it is sharp and certain. Never guess, complete or invent characters, and do not read other text (stickers, signs, the make or model). Reply with JSON only: {"vehicle": true|false (is a vehicle in this picture at all), "plate": "the characters, or \"\" when there is no plate in view or any character is unclear", "box": [x, y, w, h] (where the plate you read is in this picture: left, top, width and height as fractions 0-1 of the picture; leave it out when you give no plate)}` }]
      });
      const v = parseJson(text);
      if (v.vehicle !== undefined && !truthy(v.vehicle)) return drop(); // it drove off before the close-up: nothing learned
      const plate = readPlate(v), box = normBox(v.box);
      // A box that is no plate's (none given, empty, or most of the picture) is left out: the page then shows the whole close-up.
      const shot = plate ? { frame: saveFrame(cam.id, t, jpeg), ...(box && box[2] > 0 && box[3] > 0 && box[2] * box[3] < 0.5 && { box }) } : undefined;
      Object.assign(entry, { plate, shot, t: Date.now(), pending: false });
      set(o, plate, shot);
    } catch (e) { drop(); console.warn('[ai] plate zoom', cam.name, e.message); }
  }));
  return changed;
}

// around: async after => [{ t, jpeg }], the camera's frames around this look for the second look (onFrame).
// moved: where the picture changed since the last look (onFrame), for the prompt.
// t: when the frame was taken (onFrame sends the frame of the strongest movement, which is not the newest one).
// still: the frame is the camera's still picture, with nothing moving in it (onFrame: the still look).
export async function analyze(cam, jpeg, { manual = false, model, agent, hint = '', around, moved = '', t = Date.now(), still = false } = {}) {
  const rules = rulesFor(cam), st = siteSettings(cam.siteId), det = camDetect(cam);
  const plates = readsPlates(cam, rules); // a vehicle rule has this camera ticked: its vehicles' plates are read
  const started = Date.now();
  // Rules with zones on this camera: the model gets the frame with the zones outlined; the stored frame stays clean.
  const groups = zoneGroups(rules, cam.id);
  const { text, usage, model: used } = await chat({
    siteId: cam.siteId, camId: cam.id, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: buildPrompt(cam, rules, recentObs(cam.id), hint, groups, moved, plates) }],
    images: [await drawZones(jpeg, groups)], json: true, model: model || undefined,
    // The fast first look: no thinking when there is nothing to decide (no rules) or a second look checks the matches.
    think: !(rules.length === 0 || (st.analysis.fastFirstLook && det.verifyMatches)),
    // Each rule's evidence needs room: never let the reply be cut off before the last rule.
    maxTokens: Math.max(st.openrouter.maxTokens || 0, 500 + rules.length * 90)
  });
  // A reply that cannot be read (cut off, not JSON) is a failed analysis (the worker's error), never a look that saw nobody.
  let r;
  try { r = parseJson(text); } catch { throw new Error('The AI reply could not be read (cut off or not JSON)'); }
  const frame = saveFrame(cam.id, t, jpeg);
  // Each rule's verdict, normalized; kept on the observation (only the notable ones) for the next frames' history.
  const verdicts = [];
  for (const m of Array.isArray(r.rules) ? r.rules : []) {
    const rule = findRule(rules, m?.id);
    if (rule && !verdicts.some(v => v.rule === rule)) verdicts.push({ rule, matched: truthy(m.matched), confidence: conf(m.confidence), evidence: String(m.evidence || m.reason || ''), summary: String(m.summary || '') });
  }
  // o.rules: ids of the rules the object is evidence for, kept only for rules the model did not clearly rule out.
  // The screens mark only such objects, and only while their rule is on (ruleMarks in public/js/core.js).
  const likely = new Set(verdicts.filter(v => v.matched || v.confidence >= 0.3).map(v => v.rule.id));
  // Tracked objects (cash for the cash rule) are marked whenever they are visible, whatever the verdict, under the
  // rule's label, and followed between looks (track.js).
  const trackRules = rules.filter(tracks), followed = new Set();
  const objects = (Array.isArray(r.objects) ? r.objects : []).slice(0, 20).map(o => {
    const obj = {
      label: String(o.label || 'object').toLowerCase(), attributes: String(o.attributes || ''),
      // The plate the model read on a vehicle: kept on the observation, and in the plate log once the zoomed reads are
      // in (logPlates: the Vehicles page). Only on a camera that reads plates: one a model gives unasked on another
      // camera is not kept.
      ...(plates && readPlate(o) && { plate: readPlate(o) }),
      box: normBox(o.box),
      rules: [...new Set((Array.isArray(o.rules) ? o.rules : []).map(id => findRule(rules, id)).filter(x => x && likely.has(x.id) && ruleActions(x)?.mark !== 'none').map(x => x.id))]
    };
    const tr = obj.box && trackRules.find(x => trackOf(x).match.test(obj.label));
    if (tr) { obj.label = trackOf(tr).label; if (!obj.rules.includes(tr.id)) obj.rules.push(tr.id); followed.add(obj); }
    return obj;
  });
  const zoom = plates && zoomPlates(cam, objects, model, t); // runs while the rules below are handled
  const obs = {
    id: uid('o_'), t, camId: cam.id, siteId: cam.siteId, frame, model: used, agent: agent || '', ms: Date.now() - started, manual, ...(still && { still: true }),
    description: String(r.description || ''), people: Number(r.people) || 0, vehicles: Number(r.vehicles) || 0,
    objects, tags: (Array.isArray(r.tags) ? r.tags : []).map(x => String(x).toLowerCase()).slice(0, 20),
    tokens: usage?.total_tokens || 0,
    rules: verdicts.filter(v => v.matched || v.confidence >= 0.3).map(v => ({ id: v.rule.id, matched: v.matched, confidence: v.confidence }))
  };
  observations.items.unshift(obs);
  // The site's cap: its oldest observations beyond it go (counted only once the whole store is past the cap).
  const max = st.analysis.maxObservations || 20000;
  if (observations.items.length > max) { let n = 0; observations.items = observations.items.filter(o => o.siteId !== cam.siteId || ++n <= max); }
  saveObs();
  broadcast('observation', obs);
  noteLook(cam.id, jpeg, t, objects.filter(o => o.rules.length).map(o => ({ ...o, track: followed.has(o) })));

  // Rule matches -> alerts (with per-rule, per-camera cooldown). The matches of one look are handled at the same
  // time, each on its own: an alert is raised and sent the moment its own second look is done, not after the other
  // rules' second looks (one after another, the second alert of a frame waited for the whole review of the first).
  const alerts = [];
  const site = db.sites.find(s => s.id === cam.siteId);
  await Promise.all(verdicts.map(async v => {
    // The camera's own minimum confidence (camDetect) raises a rule's, never lowers it.
    const { rule } = v, min = Math.max(rule.minConfidence ?? 0.6, det.minConfidence), act = ruleActions(rule);
    if (!v.matched || v.confidence < min || act?.alert === false) return; // alert: false = the rule only marks
    const last = db.alerts.find(a => a.ruleId === rule.id && a.camId === cam.id);
    if (last && t - last.time < (rule.cooldownSec ?? 180) * 1000) return;
    let review = '';
    if (det.verifyMatches) {
      const key = `${rule.id}:${cam.id}`, ov = obs.rules.find(x => x.id === rule.id);
      // Turned down a moment ago: the same scene is not reviewed again (Analyze now always is).
      if (!manual && v.confidence < HOLD_BYPASS && heldBack(key, t)) { statsOf(cam.siteId).held++; if (ov) ov.verified = false; return; }
      // A failed second look (network, rate limit, unreadable reply) is tried once more. When that fails too, the
      // event is not lost, but it is not confirmed either: the alert is raised as "needs review" (review below).
      const look2 = () => verifyMatch(cam, jpeg, t, rule, v.evidence, model, around).catch(e => { console.warn('[ai] verify', cam.name, rule.name, e.message); return null; });
      const check = await look2() || await look2();
      // Only a second look that says "no match" is a rejection (remembered, held back).
      if (check && !check.matched) { statsOf(cam.siteId).rejected++; noteRejected(key, t, check.evidence); if (ov) ov.verified = false; return; }
      if (check) { v.confidence = Math.min(v.confidence, check.confidence); v.evidence = check.evidence || v.evidence; v.summary = check.summary || v.summary; }
      // It agreed, but is less sure than the rule asks for: needs review, and nothing goes into the rejection memory.
      if (!check) review = 'The second look failed, so this match was not checked';
      else if (check.confidence < min) review = `The second look agreed but was only ${Math.round(check.confidence * 100)}% sure (the rule asks for ${Math.round(min * 100)}%)`;
      else { rejections.delete(key); if (ov) ov.verified = true; }
    }
    // review: an alert nobody confirmed is raised at the lowest severity, marked "needs review", and notified only
    // as the notification settings say for that severity (not by the rule's own channels).
    const a = makeAlert({ cam, t, frame, severity: review ? SEVERITIES[0] : rule.severity, title: rule.name, summary: brief(v.summary || v.evidence || obs.description), confidence: v.confidence, ruleId: rule.id, objects, notify: review ? null : act?.notify, review });
    alerts.push(a);
    notifyAlert(a, cam, site, jpeg, review ? null : act?.notify);
  }));
  // The plate log and the license plate watchlist, on the zoomed readings, of a camera that reads plates. A camera's
  // own looks do not wait for the close-ups (they take seconds and the camera is due again): its plates are logged
  // and its watchlist is checked when they are in. Analyze now waits for them.
  const watch = async () => {
   if (await zoom) saveObs();
   logPlates(obs);
   if (db.plates.some(p => p.siteId === cam.siteId)) for (const o of objects) {
    const hit = plateWatch(o.plate || o.attributes, cam.siteId); // older models put the plate in the attributes
    if (!hit) continue;
    const last = db.alerts.find(a => a.kind === 'plate' && a.camId === cam.id && a.title.includes(hit.plate));
    if (last && t - last.time < 600e3) continue;
    const a = makeAlert({ cam, t, frame, severity: 'critical', title: `Watchlist plate ${hit.plate}`, summary: `${o.label}: ${o.attributes}${hit.note ? ' · ' + hit.note : ''}`, confidence: 0.8, ruleId: null, objects, kind: 'plate' });
    alerts.push(a); notifyAlert(a, cam, site, jpeg);
   }
  };
  if (plates) { if (manual) await watch(); else watch().catch(e => console.warn('[ai] plates', cam.name, e.message)); }
  return { observation: obs, alerts };
}

// Manual "Analyze now" from the UI: one look per camera, whoever asks. Users who press it for the same camera at the
// same moment (or within MANUAL_REUSE_MS of its answer) all get that one look's result; its observation reaches
// every other browser as an event, like any look's.
export const analyzeNow = cam => once(`look:${cam.id}`, async () => analyze(cam, await latestFrame(cam, { width: camDetect(cam).frameWidth }), { manual: true }), MANUAL_REUSE_MS);

// Seconds between two looks at a camera, at most: its interval (camDetect), or the longer noRuleIntervalSec while
// no alert rule is watching it, when its looks only feed AI Search. (The plate watchlist needs no word here: plates
// are read only on a camera a vehicle rule is watching, readsPlates.)
const camIntervalSec = cam => {
  const sec = camDetect(cam).intervalSec;
  return rulesFor(cam).length ? sec : Math.max(sec, siteSettings(cam.siteId).analysis.noRuleIntervalSec || 0);
};

// The wait between two looks at a camera as it is now, in ms: its interval (camIntervalSec), longer on motion while
// its looks keep finding nothing (w.quiet, up to QUIET_MAX_MS), unless the movement is strong.
const lookGapMs = (cam, w, d, strong) => {
  const base = camIntervalSec(cam) * 1000;
  return d.motionGate && w.quiet && !strong ? Math.min(base * (1 + w.quiet), Math.max(base, QUIET_MAX_MS)) : base;
};
// The camera's looks in hand at `now` (LOOKS_IN_HAND): what it had at w.creditAt, and one more per interval since.
const inHand = (w, interval, now) => Math.min(LOOKS_IN_HAND, w.credit + (now - w.creditAt) / interval);

// The camera's state for the browsers (events.js motionState): in a motion event or idle, since when, and whether
// a look at it is in flight. Told whenever one of them changes (a worker that was taken down tells nothing more).
const tell = (camId, w) => { if (workers.get(camId) === w) motionState(camId, !!w.eventAt, w.eventAt || w.endedAt, w.busy); };
// A real movement at `at`: the camera's motion event begins with it (eventAt: when; 0 = idle), or goes on. It is
// dated from the first frame of that movement, which is the frame its first look may be given (PEAK_MAX_MS).
function inEvent(cam, w, at) {
  if (!w.eventAt) { w.eventAt = Math.max(w.movedAt || at, at - PEAK_MAX_MS); w.motionEvents++; tell(cam.id, w); }
  w.lastMotionAt = at;
}
function endEvent(camId, w) { w.eventAt = 0; w.endedAt = Date.now(); tell(camId, w); }

// g: the frame's motion grid from its pipeline (stream.js: ffmpeg's, or a snapshot's own); should one come without,
// the JPEG is decoded here (NO_GRID_MS).
function onFrame(cam, w, jpeg, g) {
  const at = w.lastFrameAt = Date.now();
  if (!g && at - w.sampledAt < NO_GRID_MS) return;
  const gap = at - w.sampledAt; w.sampledAt = at; // since the frame before this one
  const d = camDetect(cam);
  let blank = false, moving = false;
  // How much of the picture must move for a look: the camera's threshold, or the smallest real movement while the
  // last look found something that keeps the camera busy (keepsBusy).
  const gate = w.occupied ? Math.min(d.motionThreshold, OCCUPIED_MOTION) : d.motionThreshold;
  try {
    // The strongest movement since the last look, where it was, and its frame: the one the look is given.
    const m = w.gate.update(g || grid(jpeg), SENSITIVITY[d.motionSensitivity], at);
    blank = m.blank;
    if (m.score >= w.motion) { w.motion = m.score; w.box = m.box; w.peak = blank ? null : { t: at, jpeg }; }
    // movedAt: when the movement since the last look began; hits: in how many frames it was.
    moving = !blank && m.score >= gate;
    if (moving) { w.movedAt ||= at; w.hits++; }
    // What moved counted only while someone was in view (OCCUPIED_MOTION), and the look since then saw nobody: it
    // is no movement now, and a later one does not begin with it.
    else if (w.motion < gate) { w.movedAt = 0; w.hits = 0; }
  } catch { blank = true; } // a frame that cannot be decoded has no usable picture: it waits for the heartbeat like a blank one
  // Frames for the second look: the last seconds' frames (back to before the strongest movement), about one a
  // second, and the ones that follow a look while it runs.
  const frame = { t: at, jpeg };
  if (!w.recent.length || at - w.recent.at(-1).t >= RECENT_GAP_MS) { w.recent.push(frame); while (w.recent[0].t < at - RECENT_MS - PEAK_MAX_MS) w.recent.shift(); }
  if (w.look) addAfter(w.look, frame);
  // A look whose AI call failed is owed again with its frame (w.retry), while that frame is recent enough.
  if (w.retry && at - w.retry.t > RETRY_MAX_MS) w.retry = null;
  // On motion: the interval grows while the looks keep finding nothing (w.quiet), unless the movement is strong.
  const strong = w.motion >= Math.max(STRONG_MIN, d.motionThreshold * STRONG_MOTION);
  // The motion event (EVENT_END_MS): a real movement begins one or goes on with it; it ends once the camera has
  // been still for EVENT_END_MS and no look is owed for its last movement.
  if (moving && (w.hits > 1 || strong || gap >= SETTLE_MS)) inEvent(cam, w, at);
  else if (w.eventAt && !w.busy && !w.retry && w.motion < gate && at - w.lastMotionAt > EVENT_END_MS) endEvent(cam.id, w);
  // An idle camera's frame ends here: on motion, with nothing moved since the last look and no look owed (a failed
  // one, the still look after its event), asked for (the tracker) or set (a heartbeat), there is nothing to decide,
  // and nothing more is worked out.
  if (d.motionGate && w.motion < gate && !w.urgent && !w.retry && !(w.owesStill && !w.eventAt) && !d.heartbeatSec) { w.skipped++; return; }
  const interval = lookGapMs(cam, w, d, strong);
  // owed: a look whose AI call failed is made again (a look the tracker asks for, on the newest frame, takes its place).
  const now = Date.now(), since = now - w.lastRun, urgent = !!w.urgent && since >= URGENT_GAP_MS, owed = !!w.retry && !urgent;
  // The frame of the strongest movement since the last look, when there is one recent enough to be looked at.
  const peak = w.peak && w.motion >= gate && now - w.peak.t <= PEAK_MAX_MS ? w.peak : null;
  // again: the look that is owed is made with the failed look's own frame: while that frame is fresh
  // (RETRY_FRESH_MS), or when nothing has moved since. Else the newer movement is looked at, like at any look, and
  // the failed frame is dropped.
  const again = owed && (now - w.retry.t <= RETRY_FRESH_MS || !peak);
  // The camera's looks in hand, brought up to now.
  w.credit = inHand(w, interval, now); w.creditAt = now;
  // How long after the last look the next one may be made: the interval, and a look that is an interval after the
  // last one is always made. Sooner, with a look in hand: a failed look made again (RETRY_GAP_MS), and on motion an
  // event's first look (the event began after the last look) and the look at the end of a movement (the picture
  // has been still for STILL_MS), both EVENT_GAP_MS. So is the still look after an event, which is made only with
  // every look in hand.
  // still: nothing has moved since the last look, and nothing moves now: the picture is the camera's still one.
  const still = w.motion < gate && at - w.lastMotionAt >= STILL_MS;
  const stillLook = d.motionGate && w.owesStill && !w.eventAt && still && !owed && !urgent;
  const wait = owed ? Math.min(interval, RETRY_GAP_MS * w.fails)
    : stillLook || (d.motionGate && w.eventAt && (w.eventAt > w.lastRun || at - w.lastMotionAt >= STILL_MS)) ? Math.min(interval, EVENT_GAP_MS) : interval;
  if (w.busy || (!urgent && (since < wait || (stillLook ? w.credit < LOOKS_IN_HAND : since < interval && w.credit < 1))) || !hasKey(cam.siteId)) return;
  // The heartbeat: 0 = none, so on motion an idle camera makes no AI call at all.
  const beatSec = d.heartbeatSec || (d.motionGate ? 0 : CONTINUOUS_BLANK_SEC);
  const heartbeatDue = beatSec > 0 && now - w.lastRun >= beatSec * 1000;
  // Monitoring mode "on motion": a still picture is skipped (until the heartbeat, when one is set). "Continuous"
  // looks every interval. A frame with no usable picture (motion.js blankFrame: a covered lens, a black or broken
  // frame) waits for the heartbeat in both modes, and is never the frame an urgent look uses. A look made again
  // has its own frame and waits for neither.
  if (blank && !heartbeatDue && !again) { w.skipped++; return; }
  if (!urgent && !heartbeatDue && !again && !stillLook && d.motionGate) {
    // Nothing moved since the last look: the camera is idle, or its event's movement has been looked at.
    if (w.motion < gate) { w.skipped++; return; }
    if (!strong && gap < SETTLE_MS) {
      // The movement has only just begun: the next frames show more of it (SETTLE_MS).
      if (now - w.movedAt < SETTLE_MS) return;
      // It was in one frame and in none since: not a movement, no event, and no AI call.
      if (w.hits === 1) { w.motion = 0; w.movedAt = 0; w.hits = 0; w.box = null; w.peak = null; w.skipped++; return; }
    }
    // On motion, every look is part of an event (a movement too small to count when it was seen counts once
    // someone is in view: OCCUPIED_MOTION).
    inEvent(cam, w, w.eventAt ? w.lastMotionAt : now);
  }
  const slot = pickAgent(cam, now); if (!slot) return; // every agent for this camera is busy: next frame tries again
  const st = agentState(cam.siteId, slot.id), stats = statsOf(cam.siteId);
  const hint = again ? '' : w.urgent || '';
  // The frame to look at: the one of the strongest movement since the last look (a quick crossing is gone from the
  // newest frame by the time the look is due). The newest frame when the tracker asked for the look, when nothing
  // moved enough (the still look, heartbeat, continuous mode), or when that movement is too long ago. A look made
  // again with the frame of the look that failed (again) leaves what moved since then (and what the tracker asked
  // for) owed for the look after it: that frame was the best of its stretch of the movement, and the few seconds
  // since are not.
  const shot = again ? w.retry : urgent ? { t: now, jpeg } : peak || { t: now, jpeg };
  // settled: this look is at the camera's still picture (the still look, or any look that falls on one): its result
  // holds for as long as nothing moves, and the camera owes no still look after it.
  const settled = again ? !!w.retry.still : shot.jpeg === jpeg && still;
  // Where the picture moved, when that is one part of it (a small or distant mover is easy to overlook).
  const moved = again ? w.retry.moved : !settled && w.box && w.box[2] * w.box[3] <= 0.25 ? where([w.box[0] + w.box[2] / 2, w.box[1] + w.box[3] / 2]) : '';
  w.busy = true; w.lookAt = w.lastRun = now; w.credit = Math.max(0, w.credit - 1); w.retry = null; w.agent = slot.name; st.busy++;
  tell(cam.id, w);
  if (!again) { w.motion = 0; w.movedAt = 0; w.hits = 0; w.box = null; w.peak = null; w.urgent = ''; }
  const started = Date.now();
  // The frames nearest to 6 s and 3 s before that frame (a snapshot camera has one, 5 s before).
  const before = [...new Set(SEQ_BEFORE.map(ms => w.recent.filter(f => f.t <= shot.t - 1000 && Math.abs(f.t - (shot.t - ms)) <= 2500).sort((a, b) => Math.abs(a.t - (shot.t - ms)) - Math.abs(b.t - (shot.t - ms)))[0]).filter(Boolean))];
  // ... and the ones after it: those already in (an earlier frame was chosen), the rest as they come (above).
  const look = w.look = { t: shot.t, after: [] };
  for (const f of w.recent) addAfter(look, f);
  // after: wait until the frames that follow the look's frame have come in (they usually have: the first look took
  // longer), and no longer than until the last of them is due (a camera whose frames come slowly has fewer).
  const around = async after => {
    if (after) for (const due = shot.t + SEQ_AFTER.at(-1) + 600; look.after.length < SEQ_AFTER.length && Date.now() < due;) await sleep(100);
    return [...before, ...(after ? look.after : [])];
  };
  analyze(cam, shot.jpeg, { model: slot.model, agent: slot.name, hint, around, moved, t: shot.t, still: settled })
    .then(({ observation: o }) => {
      // Nothing in view that keeps the camera busy: one more quiet look in a row (a look at the still picture is not
      // one more look that found nothing in a moving one).
      w.occupied = keepsBusy(o);
      w.quiet = w.occupied ? 0 : settled ? w.quiet : Math.min(QUIET_STEPS, w.quiet + 1);
      // People in a picture that was moving: the still picture after it is looked at once more (the still look).
      w.owesStill = !settled && o.people > 0;
      w.error = ''; w.fails = 0; w.runs++; st.runs++; st.lastError = ''; const ms = Date.now() - started; st.avgMs = st.avgMs ? Math.round(st.avgMs * 0.8 + ms * 0.2) : ms;
    })
    .catch(e => {
      w.error = e.message; w.errors++; st.errors++; st.lastError = e.message;
      // The movement is not lost with the failed call: it is looked at again within seconds (RETRY_GAP_MS), this
      // frame or, when the frame is old by then and the camera has moved since, the newer movement (RETRY_FRESH_MS).
      if (!REFUSED.test(e.message) && ++w.fails <= RETRIES) w.retry = { t: shot.t, jpeg: shot.jpeg, moved, still: settled };
      else if (settled) w.owesStill = false; // the still look is given up with its last try: an idle camera does not keep calling a failing API
      stats.lastError = `${cam.name} (${slot.name}): ${e.message}`; stats.lastErrorAt = Date.now(); console.warn('[ai]', cam.name, slot.name, e.message);
      // Rate limited: this agent rests and the camera is due again at once (the look that was refused is back in
      // its hand), so another agent takes its next frame.
      if (e.status === 429 || /rate.?limit|too many requests|quota/i.test(e.message)) { st.restUntil = Date.now() + RATE_LIMIT_REST; w.lastRun = 0; w.credit = Math.min(LOOKS_IN_HAND, w.credit + 1); }
    })
    .finally(w.release = release);
  // Once only: the watchdog (reconcile) gives up a look that never ends, and the look may still end later.
  let released = false;
  function release() { if (released) return; released = true; w.busy = false; st.busy--; if (w.look === look) w.look = null; tell(cam.id, w); }
}

const agentState = (siteId, id) => { const k = `${siteId}:${id}`; return agents.get(k) || agents.set(k, { busy: 0, runs: 0, errors: 0, avgMs: 0, restUntil: 0, lastError: '' }).get(k); };
const covers = (slot, cam) => !slot.cameraIds.length || slot.cameraIds.includes(cam.id);
const aiCameras = siteId => db.cameras.filter(c => c.siteId === siteId && c.enabled !== false && c.ai?.enabled);
// Frames a minute: what one camera asks for at most, and what one agent can do at its measured speed.
const camPerMin = c => 60 / camIntervalSec(c);
const agentPerMin = (siteId, s) => s.calls * 60000 / (agentState(siteId, s.id).avgMs || ASSUMED_MS);

// Automatic mode, per site: agents 1, 2, 3… are added until they can analyze every AI camera of the site at its interval with all of
// them in motion, plus headroom (at most maxAgents); the cameras are then dealt out to them in turn as their lead
// agent. Recomputed every minute (agent speeds change) and after a settings save.
const plans = new Map(); // siteId -> { at, ids, lead, need, capacity }
// siteId: that site's plan is made again; none: every site's.
export const replan = siteId => { if (siteId) plans.delete(siteId); else plans.clear(); };
function autoPlan(siteId) {
  let plan = plans.get(siteId);
  if (plan && Date.now() - plan.at < 60e3) return plan;
  const cfg = siteSettings(siteId).agents, cams = aiCameras(siteId);
  const need = cams.reduce((n, c) => n + camPerMin(c), 0);
  const ids = []; let capacity = 0;
  for (const s of cfg.slots.slice(0, cfg.maxAgents)) {
    if (ids.length && capacity >= need * HEADROOM) break;
    ids.push(s.id); capacity += agentPerMin(siteId, s);
  }
  plan = { at: Date.now(), ids, lead: Object.fromEntries(cams.map((c, i) => [c.id, ids[i % ids.length]])), need: Math.round(need), capacity: Math.round(capacity) };
  plans.set(siteId, plan);
  return plan;
}

// The free agent of the camera's site for this camera. Automatic: its lead agent first, then any other agent in the plan. Manual: agents
// that tick it first, then agents set to all cameras. Then the least busy, then the fastest.
function pickAgent(cam, now) {
  const cfg = siteSettings(cam.siteId).agents, auto = cfg.mode === 'auto', p = auto && autoPlan(cam.siteId);
  const pool = auto ? cfg.slots.filter(s => p.ids.includes(s.id)) : cfg.slots.filter(s => s.enabled && covers(s, cam));
  let best = null, bestKey = null;
  for (const slot of pool) {
    const st = agentState(cam.siteId, slot.id);
    if (st.busy >= slot.calls || st.restUntil > now) continue;
    const key = [(auto ? p.lead[cam.id] === slot.id : slot.cameraIds.length > 0) ? 0 : 1, st.busy / slot.calls, st.avgMs || 0];
    if (!best || compare(key, bestKey) < 0) { best = slot; bestKey = key; }
  }
  return best;
}
const compare = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };

// Start/stop workers so they match the current settings: a camera runs when its site has analysis on and an AI key.
// Called on a timer and after changes.
export function reconcile() {
  const on = new Map(db.sites.map(s => [s.id, siteSettings(s.id).analysis.enabled && hasKey(s.id)]));
  const want = new Set(db.cameras.filter(c => on.get(c.siteId) && c.enabled !== false && c.ai?.enabled).map(c => c.id));
  // A camera turned AI on or off: the automatic plan deals the cameras out again.
  if (want.size !== workers.size || [...want].some(id => !workers.has(id))) replan();
  for (const [id, w] of workers) if (!want.has(id)) { w.unsub(); workers.delete(id); motionState(id, false, Date.now(), false); }
  for (const id of want) if (!workers.has(id)) {
    const w = { since: Date.now(), lookAt: 0, release: null, stuck: 0, restarts: 0, lastRun: 0, credit: LOOKS_IN_HAND, creditAt: Date.now(), busy: false, motion: 0, box: null, gate: new MotionGate(), quiet: 0, occupied: false, owesStill: false, runs: 0, skipped: 0, errors: 0, fails: 0, retry: null, motionEvents: 0, eventAt: 0, endedAt: 0, lastMotionAt: 0, movedAt: 0, hits: 0, error: '', streamError: '', status: 'starting', lastFrameAt: 0, sampledAt: 0, recent: [], look: null, peak: null };
    w.unsub = follow(id, 'ai', (jpeg, g) => { const cam = db.cameras.find(c => c.id === id); if (cam) onFrame(cam, w, jpeg, g); }, s => { w.status = s.status; w.streamError = s.status === 'live' ? '' : s.error || w.streamError; });
    workers.set(id, w);
  }
  // Health: every worker must keep getting frames and must finish its looks.
  const now = Date.now();
  for (const [id, w] of workers) {
    if (w.busy && now - w.lookAt > LOOK_STUCK_MS) {
      w.release?.(); w.stuck++; w.error = `A look did not end within ${LOOK_STUCK_MS / 60e3} minutes and was given up`;
      console.warn('[ai] watchdog: look given up,', db.cameras.find(c => c.id === id)?.name || id);
    }
    if (now - Math.max(w.lastFrameAt, w.since) > STREAM_STALE_MS) {
      w.since = now; w.restarts++; restartProfile('ai', [id], true);
      console.warn('[ai] watchdog: no frames, AI stream restarted,', db.cameras.find(c => c.id === id)?.name || id);
    }
  }
}

// After a settings or camera save (api.js): how many of the site's AI cameras are analyzed with the settings as they
// are now, and why each of the others is not. Call it after reconcile().
export function applyReport(siteId) {
  const cfg = siteSettings(siteId), key = hasKey(siteId), manual = cfg.agents.mode !== 'auto', on = cfg.agents.slots.filter(s => s.enabled), idle = [];
  let running = 0;
  for (const c of db.cameras) {
    if (c.siteId !== siteId || !c.ai?.enabled) continue;
    const reason = c.enabled === false ? 'the camera is disabled' : !cfg.analysis.enabled ? 'AI analysis is switched off' : !key ? 'no AI key is set'
      : manual && !on.length ? 'no agent is on' : manual && !on.some(s => covers(s, c)) ? 'no agent that is on watches it' : !workers.has(c.id) ? 'its AI worker did not start' : '';
    if (reason) idle.push({ id: c.id, name: c.name, reason }); else running++;
  }
  return { running, idle };
}

// One site's AI status: its switch and key, its agents and plan, and the workers of its cameras. A camera's error is
// its last AI call's; its stream's trouble is apart: streamError (cleared when the stream is live again) and
// via, the HTTP source it reads because RTSP cannot be reached (stream.js aiVia; '' on RTSP), and
// lastFrameAt, when the AI stream's last frame came (a stream that is "live" but sends too few frames shows there).
// Per camera also: its motion (eventAt: when the motion event it is in began, 0 = idle; motionEvents since the
// server started; lastMotionAt), its looks (runs, skipped: frames that were not sent,
// errors, retry: a failed look is owed again, inHand: the looks it has in hand, LOOKS_IN_HAND), its health (restarts: its AI stream was started anew after sending
// nothing; stuck: looks given up) and today's AI calls made for it (usage: openrouter.js camUsageToday).
// engine: the one AI engine of this server: its running camera workers (all sites), the browsers listening now
// (they only receive), requests that were answered by another's call (joined) or by a kept result (reused:
// shared.js), and how long it has run.
export function aiStatus(siteId) {
  const cfg = siteSettings(siteId), stats = statsOf(siteId), states = cfg.agents.slots.map(s => [s.id, agentState(siteId, s.id)]);
  const mine = id => db.cameras.find(c => c.id === id)?.siteId === siteId, now = Date.now();
  return {
    engine: { workers: workers.size, viewers: clientCount(), ...sharedStats, upSec: Math.round((Date.now() - startedAt) / 1000) },
    enabled: cfg.analysis.enabled, hasKey: hasKey(siteId), inFlight: states.reduce((n, [, a]) => n + a.busy, 0),
    lastError: stats.lastError, lastErrorAt: stats.lastErrorAt, verifyRejected: stats.rejected, verifyHeld: stats.held,
    plan: cfg.agents.mode === 'auto' ? (({ ids, lead, need, capacity }) => ({ ids, lead, need, capacity }))(autoPlan(siteId)) : null,
    agents: Object.fromEntries(states.map(([id, a]) => { return [id, { busy: a.busy, runs: a.runs, errors: a.errors, avgMs: a.avgMs, resting: a.restUntil > Date.now(), lastError: a.lastError }]; })),
    cameras: Object.fromEntries([...workers].filter(([id]) => mine(id)).map(([id, w]) => {
      const cam = db.cameras.find(c => c.id === id), d = camDetect(cam);
      return [id, { status: w.status, runs: w.runs, skipped: w.skipped, error: w.error, streamError: w.streamError, via: aiVia(id), lastFrameAt: w.lastFrameAt, lastRun: w.lastRun, busy: w.busy, agent: w.agent || '', errors: w.errors, retry: !!w.retry, inHand: Math.floor(inHand(w, lookGapMs(cam, w, d, false), now)), restarts: w.restarts, stuck: w.stuck, motionEvents: w.motionEvents, eventAt: w.eventAt, lastMotionAt: w.lastMotionAt, onMotion: d.motionGate, usage: camUsageToday(siteId, id), intervalSec: camIntervalSec(cam) }];
    }))
  };
}

// Delete observations after their site's retention, and every frame nothing points to any more: the frame of an
// observation that went (past the retention, or earlier, dropped by its site's cap: analyze, maxObservations), never
// one an alert, an observation that stays or the plate log points to. The plate log's entries go PLATE_DAYS after
// their last sighting; until then their frames and close-ups stay, also past the AI retention.
export function cleanup() {
  const cut = siteId => Date.now() - (siteSettings(siteId).analysis.retentionDays || 7) * 864e5;
  const cuts = new Map(db.sites.map(s => [s.id, cut(s.id)])), oldest = cuts.size ? Math.min(...cuts.values()) : cut();
  const keep = new Set(db.alerts.map(a => a.frame));
  observations.items = observations.items.filter(o => o.t >= (cuts.get(o.siteId) ?? oldest) || keep.has(o.frame));
  // The frames of the observations that stay, and their plate close-ups (a parked vehicle's looks share one for some minutes).
  for (const o of observations.items) { keep.add(o.frame); for (const x of o.objects || []) if (x.plateShot) keep.add(x.plateShot.frame); }
  saveObs();
  const plateCut = Date.now() - PLATE_DAYS * 864e5, visits = vehicleLog.visits.length;
  vehicleLog.visits = vehicleLog.visits.filter(v => v.lastSeen >= plateCut); visitOf.clear();
  if (vehicleLog.visits.length !== visits) { saveVehicles(); console.log(`[ai] Deleted ${visits - vehicleLog.visits.length} plate log entries older than ${PLATE_DAYS} days.`); }
  for (const v of vehicleLog.visits) { keep.add(v.frame); if (v.shot) keep.add(v.shot.frame); }
  if (!fs.existsSync(FRAMES_DIR)) return;
  // Camera folders only: a file put next to them (Thumbs.db) is left alone. This runs from a timer, where an error
  // would stop the server, so a folder that cannot be listed is skipped and a file that cannot be removed stays for
  // the next sweep (storage.js removeStored).
  let dirs; try { dirs = fs.readdirSync(FRAMES_DIR, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return; }
  const settled = Date.now() - ORPHAN_GRACE_MS;
  for (const dir of dirs) {
    const full = path.join(FRAMES_DIR, dir);
    if (full === FACES_DIR) continue; // face crops have their own retention (faces.js)
    let files; try { files = fs.readdirSync(full); } catch { continue; }
    for (const f of files) {
      const t = parseInt(f, 10);
      if (t < settled && !keep.has(`${dir}/${f}`)) removeStored(path.join(full, f));
    }
  }
}

// The tracker saw a marked object (cash) move far or disappear after moving: the camera's next frame gets a look at
// once (onFrame), with what moved in the prompt, so the AI decides whether it is suspicious and alerts.
const where = ([x, y]) => `${y < 0.33 ? 'top' : y < 0.67 ? 'middle' : 'bottom'} ${x < 0.33 ? 'left' : x < 0.67 ? 'center' : 'right'} (${Math.round(x * 100)}%, ${Math.round(y * 100)}%)`;
onMovement((camId, m) => {
  const w = workers.get(camId); if (!w) return;
  const secs = Math.max(1, Math.round(m.ms / 1000));
  w.urgent = m.to ? `the ${m.label} marked at the ${where(m.from)} of the picture move to the ${where(m.to)} within ${secs} s`
    : `the ${m.label} marked at the ${where(m.from)} of the picture move and then disappear from view (hidden, put away or carried off) within ${secs} s`;
});

export function startAnalyzer() {
  seedPlateLog();
  reconcile();
  setInterval(reconcile, 5000);
  setInterval(cleanup, 3600e3);
  setTimeout(cleanup, 60e3);
}
