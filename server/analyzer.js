// AI worker. Detection runs in stages, the cheap ones first, so the vision model is asked only when it is worth it:
//  0. Which cameras: only those an alert rule watches now (rulesFor: ticked in an enabled rule, within its hours).
//     A camera that no rule watches gets no worker and makes no AI call (reconcile); there is no other AI switch.
//  1. Motion, on the server, free (motion.js MotionGate): every camera an alert rule watches is followed at up to 4 frames a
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
//  1b. The person check, on the server, free (settings.analysis.personCheck, on motion; detector.js): on a camera
//     whose rules can only be met with someone in view (checkPlan), a movement seen while the last look saw nobody
//     goes to the AI only when a local detector finds a person (or a vehicle, for a rule about vehicles) in its
//     frame, once the check has proven itself on that camera (trustOf). Where every rule the AI judges on the camera
//     is held to its marked zones (zonesOf), every movement is checked, and one the detector explains by people or
//     vehicles that are all outside those zones gets no look either. Night noise, shadows and flicker in an
//     empty aisle then cost no AI call. When the whole frame shows nobody, the detector looks once more at the part
//     that moved, enlarged (detector-worker.js zoomRegion): a person far down an aisle is too small for it in the frame.
//  1c. The person tracker, on the server, free (settings.analysis.personTrack; people.js): while a camera may have
//     someone in view, the detector finds the people in one of its frames a second (low priority: never ahead of the
//     check) and the tracker follows them: how long each has been in view and stood still, how fast they move,
//     whether an outline went from upright to lying, how long each stood in the rules' zones; on a camera a theft
//     rule watches, also each person's pose (the pose model, in the same thread), for a hand that reaches out and
//     then comes to the waist, a pocket or the chest, and the merchandise in their hands (the goods detector's boxes
//     that move with a hand: goods.js; the hands pass enlarges the hands while the detector is free), drawn red on the
//     live tiles, in alert clips and on the AI's pictures until put down, put back or out of sight. A cue one of the camera's rules is about (trackPlan: a
//     long stay, a fall, a scuffle, that gesture, an item gone out of sight at a bag or the body) gets the camera a
//     look at once, at the cue's own frame, also when its picture is still (a person standing in one place makes no
//     movement), and every look carries the measured times of the people who have been in view a while and what
//     they hold (peopleText). The AI still decides every alert, but for the rules the server decides by itself (1d).
//  1d. Looks on cues (settings.analysis.lookMode 'cues', the default, on a camera on motion with the person tracker
//     on: cueMode; 'motion' is every stage as written above and below, a look every interval while a movement goes
//     on, with one rule still the server's own: the zone nobody has been in for a time, localOf). A movement alone
//     gets no look. The AI is asked only when something on the server asks for it: a cue of
//     the person tracker one of the camera's rules is about (as in 1c), the cash watch and the POS feed (as before),
//     someone who has come into view (people.js arrive) or a vehicle that has arrived and stays (local-rules.js
//     vehicleCue), for the rules that ask for those (lookKinds), a knife or a bat the detector finds, a part of the
//     picture that looks like what a rule describes to the server's picture model (watchScene: flames, a spill, a
//     blocked doorway, a weapon in a hand, someone eating), and the still picture after a movement, when it differs
//     from the last still picture the AI saw, the people in it apart (restChanged: a spill, a blocked door, a bag
//     left). Every such look asks all the camera's rules the AI judges, in the one call, as before. The rules a
//     detector can decide are decided on the server at every picture of the tracker, with no AI call (localOf,
//     local-rules.js: a count of people, a person in a marked zone, a customer waiting with nobody in the staff
//     area, a bag left alone, a fall), each only when the reading of the rule's own words says the rule is that
//     (readRuleText local); their alerts go out the same way (localAlert). What the detectors see while no look is
//     made is still recorded (localRecord), so Analytics and the searches by object keep their data. While the
//     detector or the picture model is not running, every camera is looked at on motion, as without this stage.
//  2. The look, one AI call: the frame plus the camera's active rules go to a vision model, each rule with its own
//     instructions and its own numbered zones on this camera (zones.js). Its JSON reply becomes an "observation"
//     (searchable scene description with objects) and a verdict per rule. It does not think: it is the call an
//     alert waits for. On a camera the cash rule watches, a look while someone may be at the counter also carries
//     the bank note close-up (cashCloseUp, closeup.js): the cash area at the camera's full resolution, in which the
//     model finds the bank notes. With the frame goes a short video of the seconds around it (lookClip): fifteen
//     moments from 3.3 s before the frame to 1.3 s after it, from the camera's full-resolution video, slowed so that
//     a model reads every one of them: what a hand does is seen moving, and how that ends, not guessed from one
//     still; a theft match whose item the model still sees in a hand afterwards is no alert. Every look of every rule
//     is made that way and none without the video: a model that takes no video is not asked, a camera with no video
//     of the moment is not looked at, and each says why. A shopper who leaves the view gets a look whose video is
//     their own track (trackSheet, person-track.js): up to twelve moments of their last 20 s in view, each cut around
//     them, so taking an item and hiding it is judged as the sequence it is.
//  3. Alerts, at once: every rule the look matched (at the rule's confidence, out of its cooldown) becomes an alert
//     and is sent the moment the reply is in (owner, 2026-12-16: "Send alerts immediately and instantly when rules
//     meet"; the second look that double-checked a match before its alert, and held it back 10-35 s, is gone).
// License plates are no part of a look: the server's own plate reader reads them, with no AI call (readPlates;
// detector.js: FastALPR's plate finder and plate reader), on the cameras ticked on the Vehicles page, while the site's
// plate reading is on (readsPlates: that page's switch), whatever the alert rules are.
// A camera with no worker that the server still reads gets a reader of its own (readers): one an active rule watches
// on a site whose AI is not set up, and one that reads plates (a camera no rule watches, or one of a site whose
// AI is not set up). Its frames go to the camera health service and, on a camera that reads plates, the plate watch.
// A camera's detection settings are its site's Monitoring settings with the camera's own in their place (db.js
// camDetect). A camera that keeps moving with nothing in view that keeps it busy (keepsBusy) is looked at less often
// (QUIET_MAX_MS).
// The calls are made by AI agents, one per alert rule (owner, 2026-12-20: "one dedicated agent named after each
// enabled alert rule, with one sub-agent per configured camera", watching "only for the issues described" in the
// rule's "What should the AI watch for?" box). Each enabled rule is an agent, named after it, and each camera ticked in
// it is one of its sub-agents, named after that camera, which watches only that camera for only that rule. A look at a
// camera is made by its sub-agents whose rule is active now, each judging its own rule alone, by that rule's words
// alone (buildPrompt, ruleText), with its own verdict, alerts and numbers: a camera in several rules has a sub-agent in
// each, each on its own. Sub-agents make no calls of their own: they go through the look's one call while their agents
// share a model (owner, 2026-12-20: "without increasing AI calls and cost", and that all sub-agents call through the
// one AI call): one call a look, as before, however many rules watch the camera. An agent given a model of its own
// (settings.agents.models, else the site's default vision model) adds a call for its cameras, as one call asks one
// model (callGroups, askAgents). Their answers make the look's one observation (analyze). Nothing of them is stored
// but the agent's model: they are the rules, so a rule turned on or off, a camera ticked or unticked, a rule's hours
// and a deleted camera add, remove or rest them with nothing to keep in step (aiStatus agents). An agent whose call
// hit a rate limit rests a minute with all its sub-agents (agentOf, subAgents), and the camera's other sub-agents go on.
// The pictures of a look carry what the server already knows (owner, 2026-12-21): the rules' zones outlined and filled
// with a light tint (zones.js), and every detection of the server's own in the frame as a box with its name (PERSON A,
// EMPLOYEE B, MERCHANDISE A, HAND 3 CASH 90%, CAR and its plate: look-marks.js, lookDrawn), on the look's video's
// moments too (markStrip); the AI's own boxes of people, vehicles and bags take the detector's size (fitBoxes). The
// stored pictures stay clean. settings.analysis.lookMarks turns the boxes off (the zones stay).
// Every site is independent: a camera is analyzed with its own site's settings, agents, AI keys, rules and plate
// watchlist (db.js siteSettings), and each site has its own agents and status.
// All of it runs here, on the server, and nowhere else: one worker per camera (the workers map: reconcile never
// starts a second one for a camera), started with the server and kept running whether or not a browser is open.
// Browsers never analyze anything; they get each result once it is made (events.js broadcast), all the same one.
// Analyze now is shared too (analyzeNow). reconcile also watches each worker's health (a look that never ends, an
// AI stream that sends nothing) and puts it right.
import fs from 'node:fs';
import path from 'node:path';
import { db, saveDb, observations, saveObs, vehicleLog, saveVehicles, uid, siteSettings, siteShadow, camDetect, camRules, camOn } from './db.js';
import { siteDir, SEVERITIES, PLATE_DAYS } from './config.js';
import { follow, latestFrame, grabOnce, grabFirst, liveSources, sourceFor, restartProfile, aiVia, damagedBetween, stripVideo } from './stream.js';
import { chat, parseJson, hasKey, aiMissing, keyedProviders, camUsageToday, countLook, videoGap } from './openrouter.js';
import { grid, gridChange, MotionGate, SENSITIVITY } from './motion.js';
import { broadcast, notifyAlert, clientCount, motionState } from './events.js';
import { once, digest, sharedStats } from './shared.js';
import { removeStored } from './storage.js';
import { saveFrame, makeAlert } from './alerts.js';
import { heldVideo, heldStream, heldUntil, heldFrom } from './clips.js';
import { ruleGuide, trackOf } from './rules-catalog.js';
import { detect, detectorReady, detectorStatus, wantDetector, cashReady, goodsReady, platesReady, wantPlates, CHECK_SCORE, FAINT_SCORE } from './detector.js';
import { watchHealth, healthFrame, forgetHealth } from './camera-health.js';
import { zoomRegion } from './detector-worker.js';
import { noteLook, onMovement, noteItems, notePeople, noteIncident, incidentPeople, namedIn, personPath, personKey, cashText, cashInHand, cashStatus, watchAt, watchNear, peopleAt, itemsAt, itemTaken } from './track.js';
import { cashWatch, cashActive, cashScores, cashEvidence, noteSeen, noteDropped, watchText, watchStatus } from './cash-watch.js';
import { follow as followPeople, peopleText, hasPeople, peopleStatus, forgetPeople, doubtPeople, peopleMarks, peopleFacts, inViewSince, itemMarks, hasShoppers, handsTurn, itemCounts, doubtedBoxes, dur } from './people.js';
import { lookMarks, stripMarks, legend, fitBoxes, thingMarks } from './look-marks.js';
import { isGoods, notMoney, BAGS } from './goods.js';
import { localState, decideLocal, standsIn, fallMatch, vehicleCue, vehiclesNow, SURE } from './local-rules.js';
import { zoneGroups, drawZones, zoneText, where, touches } from './zones.js';
import { TRACK, trackMoments, trackWindow, trackTile, trackText } from './person-track.js';
import { cashArea, meets, toFrame, closeUpText, videoText, videoSpec, HELD_KEY, HELD_TEXT, TAKEN_KEY, TAKEN_TEXT, BANKNOTES_KEY, padded } from './closeup.js';
import { centerIn, normBox, cornerBoxes, overlap } from '../public/js/boxes.js';
import { clock, fmtFull } from '../public/js/time.js';
import { posText, onException, aboutRegister } from './pos.js';

const workers = new Map();   // camId -> worker state
// The agents' state since the server started, by rule id (rule ids are unique across sites): an agent's rest after a
// rate limit, and each sub-agent's calls ("<rule id>|<camera id>"). The agents themselves are the rules (aiStatus).
const agents = new Map();    // rule id -> { restUntil }
const subs = new Map();      // "<rule id>|<camera id>" -> { busy, runs, errors, matches, avgMs, lastAt, lastError }
const calling = new Map();   // siteId -> AI calls of looks being answered now (aiStatus inFlight)
const agentOf = ruleId => agents.get(ruleId) || agents.set(ruleId, { restUntil: 0 }).get(ruleId);
const subOf = (ruleId, camId) => { const k = `${ruleId}|${camId}`; return subs.get(k) || subs.set(k, { busy: 0, runs: 0, errors: 0, matches: 0, avgMs: 0, lastAt: 0, lastError: '' }).get(k); };
// The model an agent asks: the one picked for it (Settings → AI models → AI agents), '' = the site's default vision model.
const agentModel = rule => siteSettings(rule.siteId).agents.models?.[rule.id] || '';
const RATE_LIMIT_REST = 60e3;
const rateLimited = e => e?.status === 429 || /rate.?limit|too many requests|quota/i.test(e?.message || '');
const CASH_MARK_MIN = 0.25; // a cash mark of the AI's is kept from this much like bank notes to the server's model (cashScores)
const URGENT_GAP_MS = 8000;  // a movement the tracker reports gets a look at once, but at most one per 8 s per camera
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
// Worker health (reconcile). A look takes one AI call (at most 90 s, providers.js); one that has
// not ended after LOOK_STUCK_MS is given up, so the camera is looked at again. A worker whose AI stream has sent no
// frame for STREAM_STALE_MS gets a new stream (stream.js restarts a stream that fails, but not one that could not
// be set up at all, such as a camera whose recorder was deleted).
const LOOK_STUCK_MS = 15 * 60e3, STREAM_STALE_MS = 120e3;
const MANUAL_REUSE_MS = 5000; // Analyze now: a result this fresh is everyone's answer (analyzeNow)
const READ_KEEP_MS = 3600e3;  // a rule text's reading is kept this long (readRuleText)
const startedAt = Date.now();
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
// The person check (stage 1b). It decides only the looks of a movement seen while the camera's last look saw nobody
// (w.inView: a person is never dropped from a look while one is known to be there, even half hidden), and only once
// it has proven itself on that camera: every look at it is also checked, and the check must have found someone in
// CHECK_RECALL of the looks that saw someone, over at least CHECK_MIN of them (trustOf; the last CHECK_WINDOW or
// so count, so the record follows the camera's view, light and season). A movement the check finds nobody in is
// a look not made: it is paced like one (the camera's interval, longer while nothing keeps it busy), but costs no
// look in hand. One in AUDIT_EVERY of them is looked at all the same, and a person the AI then sees counts as
// AUDIT_EVERY misses (it stands for the others that were skipped). While the detector is not running (starting,
// downloading its model, failed) and on any error, every look goes to the AI as without the check.
// The record is about the movements the check decides, so only a look at a movement counts (learnsFrom): one whose
// someone (a person or vehicle the AI marked with a box) is where the picture moved, or that marks none with a box.
// A look whose someone is all elsewhere does not count, hit or miss: what the AI sees there is not what moved (a
// shape it keeps taking for a person, a fixed dark object at the edge, seen live on aisle cameras), and a look at a
// still picture (the still look, a heartbeat) has no movement at all.
const CHECK_V = 2;           // raise when what a check finds changes (the model, CHECK_SCORE: detector.js, the zoomed pass, what is learned from): every camera learns anew
const CHECK_MIN = 50, CHECK_RECALL = 0.95, CHECK_WINDOW = 200, AUDIT_EVERY = 10;
const CHECK_STALE_MS = 3000; // a check's answer is used for this long, then the movement is checked again
const ZONE_CHECK_MS = 2000; // after a movement the check found to be all outside the camera's zones, the next check waits this long
const VEHICLES = new Set(['bicycle', 'car', 'motorcycle', 'bus', 'truck']);
// The labels the AI gives people (the prompt asks for "person"; models also write who they are).
const PERSON = /\b(person|people|man|men|woman|women|boy|girl|child|children|kid|customer|employee|staff|cashier|clerk|worker|shopper|pedestrian|individual|figure)\b/;
// The person tracker (stage 1c): a frame of a camera that may have someone in view goes to the detector this often at
// most (HELD_TRACK_MS on a camera a rule about taking merchandise watches, while a shopper is in view, and while cash
// is followed in a hand: a hand takes a thing from a shelf in about a second); a camera whose last
// look saw someone keeps being tracked this long after that look, while nothing moves. TRACK_SHOTS: the tracker's
// last pictures kept, for a cue about an earlier one.
const TRACK_MS = 1000, HELD_TRACK_MS = 500, INVIEW_TRACK_MS = 120e3, TRACK_SHOTS = 4;
const CUE_SHOT_MS = 5000; // a look the person tracker asked for is made at the cue's frame while it is this recent, else at the newest
// Looks on cues (stage 1d). The look at a picture at rest: made when REST_CHANGE percent of it differs from the last
// still picture the AI saw (the people in view then and now left out, with REST_PAD of their size around them), and
// at most one per camera every REST_GAP_MS. A knife or a bat the detector finds asks for a look at most every
// OBJECT_GAP_MS per camera. The scene pictures (watchScene): one per camera every SCENE_MS while something goes on
// there; a part that looks like a scene from SCENE_MIN asks for a look, and that part is then left alone for
// SCENE_MUTE_MS (a part around a person: SCENE_PERSON_MUTE_MS), whatever the look found: a wall the picture model
// takes for smoke costs one look in that time, not one every ten seconds. None of these numbers is measured on a
// site's own pictures yet: a cue only ever asks the AI for a look, it never alerts.
const REST_CHANGE = 0.3, REST_GAP_MS = 60e3, REST_PAD = 0.15, OBJECT_GAP_MS = 60e3;
const SCENE_MS = 10e3, SCENE_MIN = 0.6, SCENE_MUTE_MS = 10 * 60e3, SCENE_PERSON_MUTE_MS = 2 * 60e3;
// What the server's detectors see while no look is made is recorded (localRecord): when the number of people or
// vehicles in view changes (RECORD_CHANGE_MS apart at least), every RECORD_MS while someone or something is in view,
// and once when all have gone. At most RECORD_OBJECTS objects a record.
const RECORD_MS = 60e3, RECORD_CHANGE_MS = 20e3, RECORD_OBJECTS = 15;
// A frame nothing points to any more is deleted (cleanup), but never in its first minutes: it is saved a moment
// before its observation or alert points to it.
const ORPHAN_GRACE_MS = 10 * 60e3;
const siteStats = new Map(); // siteId -> { lastError, lastErrorAt }
const statsOf = siteId => siteStats.get(siteId) || siteStats.set(siteId, { lastError: '', lastErrorAt: 0 }).get(siteId);
// When the AI stops working: every look's outcome, per site (the last TROUBLE_LOOKS of them). While most of those of
// the last TROUBLE_MS failed (TROUBLE_MIN failures at least), the site's alert rules are not being judged on those
// frames, whatever the rules say: aiTrouble says so, in aiStatus (the Dashboard and Alerts pages show it) and in
// System health (metrics.js). A new model, a new key or a provider that stops answering is never a silent end of the
// alerts. null: all well, or too few looks to tell.
const TROUBLE_MS = 10 * 60e3, TROUBLE_LOOKS = 40, TROUBLE_MIN = 5;
const outcomes = new Map(); // siteId -> [{ t, ok, error }], oldest first
function noteOutcome(siteId, ok, error = '') {
  const list = outcomes.get(siteId) || outcomes.set(siteId, []).get(siteId);
  list.push({ t: Date.now(), ok, error });
  if (list.length > TROUBLE_LOOKS) list.shift();
}
// The rule itself, on a list of outcomes (oldest first): what aiTrouble answers for a site.
export function troubleIn(list, now = Date.now()) {
  const recent = list.filter(x => x.t >= now - TROUBLE_MS), failed = recent.filter(x => !x.ok);
  if (failed.length < TROUBLE_MIN || failed.length * 2 < recent.length) return null;
  return { failed: failed.length, looks: recent.length, since: failed[0].t, lastError: failed.at(-1).error };
}
export const aiTrouble = siteId => troubleIn(outcomes.get(siteId) || []);

const SYSTEM = `You are the AI analyst of a professional video surveillance system. You receive one still frame from a CCTV camera and report only what is visible. Be precise and conservative: never invent people, objects or events. Look at the whole frame, including the edges, small and partly hidden people and objects, hands and what they hold. CCTV images can be low resolution, grainy, wide-angle or night infrared (black and white): judge shapes and actions, and lower your confidence when the picture is unclear instead of guessing. Reply with a single JSON object and nothing else.`;

// How sure the model must say it is.
const CONFIDENCE_SCALE = 'confidence: 0.9-1.0 = unmistakable, 0.7-0.89 = clearly visible with small doubt, 0.5-0.69 = likely but partly hidden or blurry, below 0.5 = unsure or only suggestive.';

// What the operator's rule text asks for, read once when the rule is saved (api.js): the situation to detect, what to
// mark on the video, which channels to notify, whether to alert at all, and whether it is a rule about vehicles
// (plates: a vehicle counts as much as a person for its looks, checkPlan and lookKinds). Kept with the text it was read from, so
// a stale reading (text changed since) is never used. Throws when there is no key or the model fails.
// check: for a built-in rule a detector of the server can decide (rules-catalog.js local.asks), that situation in
// plain words: the reading then says whether the rule's words are that situation (local: { covers: 'all' | 'part' |
// 'no', which, number, seconds }), which is what lets the server decide the rule by itself (localPlan). A rule
// operators write as one of two situations (rules-catalog.js local.or: the unattended counter) has both in the check,
// and the reading's which (1 or 2) says which one its words are (formOf).
const READ_V = 8; // raise when the prompt below changes what a reading means: enabled rules are then read again
// The same text is read once (for an hour), however many rules or saves carry it.
export const readRuleText = (text, siteId, check = '') => once('read:' + digest(siteId, text, READ_V, check), () => readText(text, siteId, check), READ_KEEP_MS)
  .then(a => ({ ...a, notify: a.notify && { ...a.notify }, ...(a.local && { local: { ...a.local } }) })); // each rule keeps its own copy
// The reading's check of a rule: what the server could decide of it by itself, in plain words ('' = nothing).
export const localCheck = rule => { const l = ruleGuide(rule)?.local; return !l ? '' : l.or ? `one of these two situations, whichever one the rule's words are. Situation 1: ${l.asks}. Situation 2: ${l.or.asks}` : l.asks; };
// The situation of a rule the server could decide, as its reading has it: the catalog's (local), or its second form
// (local.or) when the reading says the rule's words are that one. Null for a rule with none.
const formOf = rule => { const l = ruleGuide(rule)?.local; return l?.or && ruleActions(rule)?.local?.which === 2 ? l.or : l || null; };
const count = v => { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 ? n : null; };
async function readText(text, siteId, check = '') {
  const cfg = siteSettings(siteId).openrouter;
  const { text: out } = await chat({
    siteId, json: true, temperature: 0, maxTokens: Math.max(600, cfg.maxTokens || 0),
    messages: [{ role: 'user', content: `An operator wrote this alert rule for the vision AI of a CCTV system. It may say what to detect, what to mark on the video, how to be notified, and whether to alert. Split it into parts, keeping the operator's meaning exactly: add nothing, drop nothing.
Rule: "${text}"
Reply with JSON only:
{"detect": "only the situation that should raise an alert, as clear sentences, with every condition, place, time, count, person, object and exception the operator gave. Leave out wording about marks and notifications, and things the operator wants done all the time (mark, count, read or store something, such as cars or plates): those are never the situation. Facts about the scene (\"there are two registers\") stay as context, and so does every mention of a marked zone (\"zone 1 is the register\", \"I marked the register zone\"), in the operator's words. Normal behaviour the operator describes as expected (\"the employee puts the cash in the drawer\") is written as what does NOT count. When the operator alerts only in some cases (\"without X don't send the alert\", \"alert only when X\"), the situation is X alone",
 "mark": "auto" when the rule says nothing about marking, "none" when it says not to mark or draw anything, else what to mark on the video in the operator's words (e.g. "only the hand and the cash"),
 "notify": null when the rule says nothing about notifications, else {"browser": true|false, "telegram": true|false, "webhook": true|false}, true only for the channels the operator asks for (phone, Telegram, message -> telegram; pop-up, desktop, browser, screen -> browser; webhook, API, server, integration -> webhook; all or everyone -> all true; do not notify, silent, quietly -> all false),
 "alert": false only when the operator wants no alerts at all from this rule (for example only mark it on the video); a rule that alerts in some cases only is true,
 "zones": "named" only when the situation that raises the alert is itself about a marked zone as a place: something leaves it, enters it, crosses it, is taken out of it or must happen outside of it for the alert (\"leaves the zone\", \"alert when someone is outside the marked area\"), or when the words say what a zone is (\"zone 1 is the register\"); "only" for every other rule: one that says nothing about zones, one that says to watch, track or detect at, in or only inside its marked zones, and one that says what is outside them must be ignored or never detected (\"never detect a person outside the marked zone\", \"ignore everything outside the zone\": that limits the rule to its zones, it is not a situation outside them),
 "plates": true when the rule is about vehicles (cars, trucks, motorcycles: what they do or what happens to them) or asks to read, recognize, record or store their license (number) plates; false for every other rule, also one that only names a vehicle or a parking area as the place of something else,${check ? `
 "local": {"covers": compare the situation that raises an alert with this one, which the system can measure without you: ${check}. "all" when the rule alerts on exactly that and on nothing else, with no further condition; "part" when that alone, with no further condition, is one of several situations the rule alerts on; "no" when that alone would not make this rule alert, or the rule adds any condition to it (who the person is, what they do, what else must be seen): when in doubt "no", "which": 1 or 2, the number of the situation named above that the rule's words are (1 when only one is named), "number": the number named in that text for this rule, as an integer, or null when the rule gives none, "seconds": the time named in that text for this rule, in seconds, or null when the rule gives none},` : ''}
 "understood": "one short sentence to the operator restating what the AI will do"}` }]
  });
  const j = parseJson(out), m = String(j.mark ?? 'auto').trim();
  const n = j.notify && typeof j.notify === 'object' ? { browser: truthy(j.notify.browser), telegram: truthy(j.notify.telegram), webhook: truthy(j.notify.webhook) } : null;
  return {
    v: READ_V, text, detect: String(j.detect || '').trim() || text, mark: !m || /^auto$/i.test(m) ? 'auto' : /^none$/i.test(m) ? 'none' : m.slice(0, 300),
    notify: n, alert: !(j.alert === false || /^false$/i.test(String(j.alert))), zones: /^named$/i.test(String(j.zones ?? '').trim()) && !zonesOnly(text) ? 'named' : 'only', plates: truthy(j.plates), understood: String(j.understood || '').trim().slice(0, 300),
    ...(check && { local: { covers: /^(all|part)$/i.test(String(j.local?.covers ?? '').trim()) ? String(j.local.covers).trim().toLowerCase() : 'no', which: count(j.local?.which) === 2 ? 2 : 1, number: count(j.local?.number), seconds: count(j.local?.seconds) } })
  };
}
// The reading of a rule's current text, or null (none yet, still pending, failed, or the text changed since).
export const ruleActions = rule => rule.actions && !rule.actions.error && !rule.actions.pending && rule.actions.text === rule.prompt ? rule.actions : null;
// A good reading made by an older readRuleText prompt (READ_V): api.js reads the rule again, once.
export const staleReading = rule => !!ruleActions(rule) && rule.actions.v !== READ_V;

// Words that hold a rule to its marked zones outright, whatever a model makes of them (owner, 2026-12-21: "Never
// detect Human outside the marked Zone" was read as a rule about a place outside its zone, 'named', which the server
// does not hold to its zones, and people on the street behind the marked yard went on alerting): what is outside the
// zone is not to be detected, watched or alerted on, or the rule watches only inside it. A zone here is the word
// "zone", or a marked, drawn or outlined area.
const ZONE_WORD = '(?:zones?|(?:marked|drawn|outlined|highlighted|selected) (?:areas?|regions?|parts?))';
const ZONES_ONLY = new RegExp([
  `\\b(?:never|don'?t|do not|does not|must not|should not|not|no|without|ignor\\w*|exclud\\w*|skip\\w*|disregard\\w*)\\b[^.;!?]{0,70}\\b(?:outside|beyond|out of)\\b[^.;!?]{0,30}\\b${ZONE_WORD}\\b`,
  `\\b(?:outside|beyond)\\b[^.;!?]{0,30}\\b${ZONE_WORD}\\b[^.;!?]{0,50}\\b(?:ignor\\w*|(?:does|do|must|should) not count|never counts?|not (?:be )?(?:detected|alerted|watched|monitored|reported))`,
  `\\bonly\\b[^.;!?]{0,50}\\b(?:in|inside|within|at)\\b[^.;!?]{0,30}\\b${ZONE_WORD}\\b`,
  `\\b(?:in|inside|within|at)\\b[^.;!?]{0,30}\\b${ZONE_WORD}\\b[^.;!?]{0,15}\\bonly\\b`
].join('|'), 'i');
export const zonesOnly = text => ZONES_ONLY.test(String(text || ''));
const ZONE_SAID = new RegExp(`\\b${ZONE_WORD}\\b`, 'i');
// What a rule's words make of its zones: 'only' when they say so outright; else what its reading says; with no
// reading (not read yet, failed), 'only' for words that do not mention a zone at all (a rule whose words say nothing
// about zones watches only inside them: zones.js), and undefined for words that do: the model is then given both
// meanings and decides. boundZones and the rule's text in the prompt (zoneText) go by this one answer.
const zoneReading = rule => zonesOnly(rule.prompt) ? 'only' : ruleActions(rule)?.zones || (ZONE_SAID.test(rule.prompt) ? undefined : 'only');
// A thing in a rule's zones: a person where they stand (their feet, or the lower half of their box, in a zone:
// local-rules.js standsIn, as the rules the server decides by itself count them), so a passer-by whose head shows over
// the zone's far edge is outside; anything else when its box reaches into one (zones.js touches).
const inZones = (label, box, zones) => PERSON.test(label) ? standsIn(box, zones) : zones.some(z => touches(box, z));

// The zones that bound a rule on a camera, or null: the zones the operator marked for it there, when its words watch
// nothing but what is inside them (its reading's zones: 'only'). The server holds the rule to them, whatever the model
// answers (owner, 2026-12-20: each agent monitors and alerts strictly by its own rule, cameras and marked zones):
//  - an object the model ties to the rule that is outside them (inZones) is not the rule's, so it is neither drawn
//    nor kept as its evidence, and a match whose evidence is all outside is no match and no alert (readAnswer:
//    outside; the funnel counts it);
//  - a match of a rule about people (needsPerson) the model gave no boxed evidence for is held to them too: with
//    people in the picture, the model's or the detector's, and none of them in the zones, it is no match and no alert
//    (analyze: outside); and the detector veto asks for a person in the zones, not anywhere in the picture (unseenBy);
//  - a cue of the person tracker asks for a look only where a rule about that cue watches (cueWatched);
//  - on motion, a movement the detector explains by people or vehicles that are all outside the zones of every rule
//    the AI judges on the camera gets no look at all (onFrame: zonesOf, the check's outside).
// Null for a rule without zones on the camera (the whole picture), one whose words use a zone as a place (reading
// 'named': what happens outside can be the very situation), one not read yet whose words mention a zone, and a cash rule: its zones are the
// register (tillZonesOf), and cash taken from it is followed out of them (track.js, cash-watch.js).
const boundZones = (rule, camId) => zoneReading(rule) === 'only' && !pockets(rule) && rule.zones?.[camId]?.length ? rule.zones[camId] : null;
// The zones every one of these rules is bound to on the camera, together, or null when one of them watches the whole
// picture there (or there is no rule): outside them nothing on the camera is anyone's to judge.
const zonesOf = (rules, camId) => rules.length && rules.every(r => boundZones(r, camId)) ? rules.flatMap(r => boundZones(r, camId)) : null;
// Whether a cue of the person tracker (kind, at: its place in the picture) is in what a rule about that cue watches
// on the camera: the whole picture, or its bounding zones (the cue's place with a body's room around it: CUE_ROOM).
const CUE_ROOM = 0.1;
const cueWatched = (rules, camId, cue) => rules.some(r => {
  if (!asksFor(r, cue)) return false;
  const zones = boundZones(r, camId), at = cue.at;
  return !zones || !at || zones.some(z => touches([at[0] - CUE_ROOM, at[1] - CUE_ROOM, 2 * CUE_ROOM, 2 * CUE_ROOM], z));
});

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

// A rule as the model reads it: the operator's own instruction (what to detect: the rule's "What should the AI watch
// for?" text, as its reading has it), first, binding and the whole of what the rule's agent watches for, plus, for
// built-in rules, help to recognize it: how it can look and what does not count. The help only narrows: it never adds
// a situation the operator's words do not name (owner, 2026-12-20: the agents watch "only for the issues" described
// in that box).
function ruleText(rule) {
  const g = ruleGuide(rule), f = formOf(rule); // the help of the situation the rule's words are (local.or's own yes and no)
  return `"${rule.name}": ${ruleActions(rule)?.detect || rule.prompt}` + (g
    ? `\n    Help to recognize only what the words above describe (it never adds a situation they do not name, and never overrides them): it can look like ${f?.yes || g.yes}, where the words include that. Does NOT count: ${f?.no || g.no}.${g.history ? '\n    Use the recent frames of this camera (above), if given: this often shows only over time.' : ''}`
    : '\n    Follow the rule\'s words exactly: every condition in it must hold; similar-looking but different situations do not count.');
}

// What earlier alerts of this rule on this camera tell the model ('' when there are none): alerts the operator
// marked not suspicious (last 7 days, the newest 3) say what does not count here, and a recent alert (30 minutes) is
// not raised again for the same unchanged situation.
const snip = s => String(s || '').replace(/\s+/g, ' ').slice(0, 220);
const minsAgo = (a, now) => Math.max(1, Math.round((now - a.time) / 60e3));
const ago = (a, now) => { const m = minsAgo(a, now); return m < 90 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
const SAFE_MEMORY_MS = 7 * 864e5;
function alertMemory(rule, camId, now = Date.now()) {
  const mine = db.alerts.filter(a => a.ruleId === rule.id && a.camId === camId && now - a.time < SAFE_MEMORY_MS); // newest first
  // A check (checkDue) marked not suspicious says what does not count too; one not marked was never sent as an alert,
  // so it does not hold back the next one.
  const safe = mine.filter(a => a.verdict === 'safe').slice(0, 3), last = mine.find(a => a.verdict !== 'safe' && !a.check && now - a.time < 1800e3);
  return (safe.length ? `\n    The operator reviewed ${safe.length > 1 ? 'earlier alerts' : 'an earlier alert'} of this rule on this camera and marked ${safe.length > 1 ? 'them' : 'it'} a false alarm: ${safe.map(a => `"${snip(a.summary)}" (${ago(a, now)})`).join('; ')}. The same or a similar situation does NOT count.` : '')
    + (last ? `\n    An alert for this rule was already sent ${minsAgo(last, now)} min ago for: "${snip(last.summary)}". If the frame shows that same situation unchanged, matched=false; match only a new event or one that got clearly worse.` : '');
}

// The camera's last few observations (newest first, at most 10 minutes old), for rules that unfold over time.
function recentObs(camId, n = 3, maxAgeMs = 600e3) {
  const out = [], cutoff = Date.now() - maxAgeMs;
  for (const o of observations.items) {
    if (o.t < cutoff) break;
    if (o.camId === camId && !o.local) { out.push(o); if (out.length >= n) break; } // the AI's own looks (not the server's records: localRecord)
  }
  return out;
}

// Model replies vary: "true"/"yes", 85 instead of 0.85.
const truthy = v => v === true || /^(true|yes|1)$/i.test(String(v ?? '').trim());
const conf = v => { let n = (typeof v === 'string' ? parseFloat(v.replace(',', '.')) : Number(v)) || 0; if (n > 1) n /= 100; return Math.max(0, Math.min(1, n)); }; // also "85%", "0,9"

// A rule's hours ('Only between' in the rule form) are New York time.
export function scheduleActive(rule, now = Date.now()) {
  const s = rule.schedule || { mode: 'always' };
  if (s.mode !== 'hours') return true;
  const mins = t => { const [h, m] = String(t || '0:0').split(':').map(Number); return h * 60 + (m || 0); };
  const c = clock(now), cur = c.hour * 60 + c.minute, a = mins(s.start), b = mins(s.end);
  return a <= b ? cur >= a && cur < b : cur >= a || cur < b;
}

// The alert rules that watch a camera now: the enabled rules that have it ticked (db.js camRules), within their hours.
// A camera with none is not analyzed (reconcile); only Analyze now looks at it, with no rule.
export const rulesFor = cam => camRules(cam).filter(r => scheduleActive(r));
// Whether the AI analyzes a camera now: it is enabled and an alert rule watches it.
const monitored = cam => camOn(cam) && rulesFor(cam).length > 0;
// Whether license plates are read on this camera: it is enabled, its site's plate reading is on
// (analysis.plateReading, the Vehicles page's switch: off reads plates on no camera of the site) and it is one of the
// cameras ticked on the Vehicles page (analysis.plateCameras). Owner, 2026-12-21: "Camera configuration should done
// from here", with no AI call: no alert rule decides it (until then the Outside group and the cameras of a rule
// about vehicles read plates, and such a rule is an AI agent that costs calls; db.js moved those cameras into the
// list once). Everything of plates hangs on this one answer: the detector's pictures for them and the plate reader
// (watchPlates, readPlates), the plate log, the plate watchlist, a camera's own reader (reconcile: readers), and the
// Vehicles page's list of reading cameras (api.js).
export const readsPlates = cam => { const a = siteSettings(cam.siteId).analysis; return camOn(cam) && a.plateReading !== false && a.plateCameras.includes(cam.id); };

// rules: the rules the call judges, those of the look's sub-agents that share it (askAgents), or none (Analyze now on
// a camera in no rule).
// groups: the rules' zones on this camera (zones.js zoneGroups), outlined on the frame the model gets.
// moved: where the picture changed since the last look ('' when all over, or unknown).
// closeUp: where the bank note close-up, the second picture, was cut from (cashCloseUp), or null when there is none.
// hint: why the camera is looked at now, when a tracker asked for the look (the cash tracker, the person tracker),
// with the rules it is about when the call carries others too (askAgents).
// people: what the person tracker measured about the people in view (people.js peopleText) and where the cash the
// cash tracker follows went (track.js cashText) and the hands as the cash watch sees them, with what its boxes on the
// picture mean when it drew any (cash-watch.js watchText), and what the boxes the server drew on the picture are
// (look-marks.js legend), or ''.
// strip: the look's video (lookClip): { region } (a null region: the whole picture), or null when the call's video is
// a person's track (sheet). With it, each theft rule (asksHeld) asks whether the item is still in a hand after the
// frame (HELD_TEXT, inHandAfter); with or without it, whether the item was seen being taken from its place
// (TAKEN_TEXT, taken).
// sheet: one person's track (trackSheet), the call's video then, or null: its moments are evidence too.
function buildPrompt(cam, rules, history, hint = '', groups = [], moved = '', closeUp = null, people = '', strip = null, pos = '', sheet = null) {
  const site = db.sites.find(s => s.id === cam.siteId);
  // Only what the earlier frames showed, never their rule verdicts: a model that reads "possible 40%" about the
  // last frame takes it as evidence for this one, and one guess grows into an alert.
  const hist = history.map(o => `- ${Math.round((Date.now() - o.t) / 1000)} s ago: ${o.description}${o.people ? ` (${o.people} people)` : ''}`).join('\n');
  return `Camera: "${cam.name}" (${cam.area || 'Inside'}) at site "${site?.name || ''}". Local time: ${fmtFull()}.
${cam.ai?.context ? 'Operator notes about this camera (trust them for what is normal or restricted here): ' + cam.ai.context + '\n' : ''}${hist ? 'Recent frames of this camera (newest first):\n' + hist + '\n' : ''}${people ? people + '\n' : ''}${pos ? pos + '\n' : ''}${hint ? 'Why you are looking now: ' + hint + '. That is only the reason for this look, not evidence. Judge the rules below by what this frame shows.\n' : moved ? 'Since the last look the picture changed most around the ' + moved + '. Look there closely as well, also for small, distant or partly hidden people and objects. That is only where to look, not evidence of anything.\n' : ''}${groups.length ? 'The colored outlines on the picture, each filled with a light see-through tint of its color (a mask over the zone\'s whole area) and with their numbered boxes, are zone markers the system drew for the alert rules below, not part of the scene: never describe them or list them as objects, and remember that the tint slightly colors what is inside a zone. The description, counts, objects and tags still cover the whole picture.\n' : ''}${closeUp ? closeUpText(closeUp) + '\n' : ''}${strip ? videoText(strip.region, strip.spec || CLIP, rules.some(r => conceals(r) || pockets(r)), strip.repeats) + '\n' : ''}${sheet ? trackText(sheet) + '\n' : ''}
Return JSON with exactly these keys:
{
 "description": "1-2 sentences: the scene and any activity, mention clothing colors and actions of people",
 "people": <integer count of people visible>,
 "vehicles": <integer count of vehicles visible>,
 "objects": [{"label": "person|car|truck|motorcycle|bicycle|bag|weapon|...", "box": [x, y, w, h], "attributes": "short: colors, clothing, action"${rules.length ? ', "rules": ["R1"]' : ''}}],
 "tags": ["short lowercase keywords useful for search, e.g. red jacket, backpack, white suv"],${closeUp ? '\n' + BANKNOTES_KEY : ''}
 "rules": [{"id": "R1", "evidence": "what you see in this frame that is for or against the rule",${rules.some(asksHeld) ? TAKEN_KEY : ''}${strip && rules.some(asksHeld) ? HELD_KEY : ''} "matched": true|false, "confidence": 0.0-1.0, "summary": "only when matched, else \\"\\": one short sentence for the operator, 20 words at most, saying who did what and where. Plain facts, no reasoning, no mention of frames, pictures or the rule"}]
}
"box" is the object's bounding box as fractions of ${closeUp ? 'the first picture\'s' : 'image'} width/height (0-1), top-left origin. List at most 15 objects.${rules.length ? '\nAn object\'s "rules" lists the alert rules (R1, R2...) it is the visual evidence for: the person concealing goods, the weapon, the flames, the left bag. Use [] for everything else, including people who are just present.' : ''}
${rules.length ? `${rules.length === 1 ? 'You are this camera\'s agent for one alert rule, R1 below: watch only for what its words describe, and judge nothing else. ' : 'Each alert rule below is the task of its own agent: judge each one alone, only by its own words, its own zones and its own notes below; what one rule describes, marks or is told never counts for another, and a rule is never matched because another one is. '}Alert rules: return one entry per rule, with its id (R1, R2...), in this order. For each, first write the evidence, then decide. matched=true only when the frame shows the situation with clear visual evidence, and the evidence names the decisive act or object you see (which item, in whose hand, going where); when in doubt, matched=false with a low confidence. Evidence is only what this frame and the video show: a person or thing you cannot see is not proof that it is absent (the camera may not cover it), and the recent frames are context for what changed, never evidence by themselves. Suspicion is not evidence: a person's look or clothing (hood, dark or bulky clothes), hands near pockets or the waist, walking fast, standing around, or an ordinary work step (staff handling stock, cash or tools) never meets a rule unless the act the rule describes is itself visible. ${CONFIDENCE_SCALE}
` + rules.map((r, i) => `- R${i + 1} ${ruleText(r)}${asksHeld(r) ? TAKEN_TEXT : ''}${strip && asksHeld(r) ? HELD_TEXT : ''}${markText(r)}${zoneText(groups.find(g => g.ruleIds.includes(r.id)), zoneReading(r))}${alertMemory(r, cam.id)}`).join('\n') : 'There are no alert rules to evaluate; return "rules": [].'}`;
}

// A rule's entry in the reply, found by "R<n>" (asked for), the rule id or its name (models sometimes echo those).
function findRule(rules, id) {
  const k = String(id ?? '').trim(), n = /^R?(\d+)$/i.exec(k);
  return n ? rules[Number(n[1]) - 1] : rules.find(r => r.id === k || r.name.toLowerCase() === k.toLowerCase());
}

// An alert's text for the operator (alert list, AI finding, notifications): the model's short summary, else its
// evidence, which is its reasoning and can run long, cut to its first sentences (about 200 characters).
function brief(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= 200) return s;
  const cut = s.slice(0, 200), end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > 60 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '') + '…';
}

// A plate as stored and compared: capitals and digits only.
export const normPlate = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// The site's watchlist entry whose plate appears in this read plate, or undefined.
export const plateWatch = (text, siteId) => { const seen = normPlate(text); return seen ? db.plates.find(p => p.siteId === siteId && normPlate(p.plate).length >= 4 && seen.includes(normPlate(p.plate))) : undefined; };
// A reading that can be a plate: 4-10 characters, and not a reading that is no plate's: a word for "cannot read it"
// (UNREADABLE, UNKNOWN: what the AI wrote in the log's older entries), a made-up run (X123456C, ABCD) or one character
// repeated (a grille, a fence).
export const plausiblePlate = p => p.length >= 4 && p.length <= 10
  && !/UNREAD|UNKNOWN|LEGIB|VISIBLE|UNCLEAR|OBSCUR|BLURR|HIDDEN|PARTIAL|NONE|NULL|PLATE|1234|2345|3456|ABCD|XXX/.test(p) && !/^(.)\1+$/.test(p);

// The plate log (vehicles.json, the Vehicles page, /api/vehicles): the plates the plate reader read (readPlates). One
// entry per visit: a plate on one camera, seen there again within PLATE_VISIT_MS of the visit, is the same visit
// (count, lastSeen, and the newest sighting's picture; shot: the newest plate close-up). A parked vehicle read again
// and again is one entry, not hundreds. An entry stays PLATE_DAYS after its last sighting (cleanup), whatever the AI's
// own retention and observation cap; its frame and close-up stay as long as it does. Newest first.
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
      } else { v.firstSeen = Math.min(v.firstSeen, o.t); v.shot ||= x.plateShot; } // an older reading that came in late
      continue;
    }
    const nv = { id: uid('v_'), siteId: o.siteId, camId: o.camId, plate: x.plate, firstSeen: o.t, lastSeen: o.t, count: 1, ...pic, ...(x.plateShot && { shot: x.plateShot }) };
    vehicleLog.visits.unshift(nv);
    if (i < 0 || v.lastSeen < o.t) visitOf.set(key, nv); // an older look that came in late never takes the latest visit's place
  }
  if (!done.size) return;
  if (vehicleLog.visits.length > PLATE_MAX) vehicleLog.visits.length = PLATE_MAX;
  saveVehicles();
  // Told to the browsers once the plates are in the log: an open Vehicles page lists them then.
  broadcast('plate', { camId: o.camId, siteId: o.siteId, plates: [...done] });
}
// Once, when the plate log came in: the plates the observations still held are copied into it, oldest first.
function seedPlateLog() {
  if (vehicleLog.seeded) return;
  for (let i = observations.items.length - 1; i >= 0; i--) logPlates(observations.items[i]);
  vehicleLog.seeded = true; saveVehicles();
}

// ---------- license plates: the server's plate reader ----------
// On a camera that reads plates (readsPlates), each vehicle the detector finds in one of its frames (a car, a
// motorcycle, a bus or a truck, from the detector's SURE score, PLATE_MIN_W of the picture wide at least) is cut out
// of the camera's full-size picture (settings.analysis.plateZoom, on by default: at the frame's moment, from the main
// video the server holds for its clips, else from a new connection to the camera; off: from the frame itself), and
// the plate reader finds the plate in that cut and reads it (detector.js detect's plates). In the frame the AI is
// given, a plate is a few dozen pixels and similar characters run together. A reading counts only when it can be a
// plate (plausiblePlate) and the reader is sure of every one of its characters (PLATE_CHAR_MIN): a plate that is small,
// far, blurred or half hidden is no reading. At most PLATE_CARS vehicles a picture, the largest first, and PLATE_BUSY
// at once on the server; a vehicle that stays where it was (a parked car) is read again only after PLATE_HIT_MS
// (PLATE_MISS_MS when no plate was read on it). A plate read goes into the plate log (logPlates: the Vehicles page)
// with the cut it was read on and where the plate is in it (plateShot: { frame, box }: the page shows that part of it,
// the plate alone), and is checked against the site's watchlist (plateAlerts). When the full-size picture does not
// come, the plate is read from the frame itself (a camera whose main stream fails is told in the log once every
// PLATE_WARN_MS). The detector's pictures for it are the person tracker's where it runs (trackPeople), else the
// camera's own (watchPlates).
const VEHICLE = /\b(car|truck|suv|van|bus|pickup|motorcycle|motorbike|vehicle|sedan|jeep|taxi)\b/;
const BAG = /\b(bag|backpack|handbag|purse|suitcase|luggage)\b/;
const PLATE_VEHICLES = new Set(['car', 'motorcycle', 'bus', 'truck']);
const PLATE_CARS = 2, PLATE_BUSY = 2, PLATE_MIN_W = 0.06, PLATE_PAD = 0.15, PLATE_WIDTH = 1024, PLATE_TIMEOUT = 25000, PLATE_HIT_MS = 10 * 60e3, PLATE_MISS_MS = 3 * 60e3, PLATE_CHAR_MIN = 0.5, PLATE_WARN_MS = 10 * 60e3;
const lately = new Map(); // camId -> [{ box, plate, t, pending }]: the vehicles read lately, by where they stand
const plateWarned = new Map(); // camId -> when its full-size picture last failed (told in the log)
let platesBusy = 0;
async function readPlates(cam, objects, jpeg, t) {
  if (!platesReady()) return;
  const now = Date.now(), seen = (lately.get(cam.id) || []).filter(z => now - z.t < (z.plate ? PLATE_HIT_MS : PLATE_MISS_MS));
  lately.set(cam.id, seen);
  const cars = objects.filter(o => PLATE_VEHICLES.has(o.label) && o.score >= SURE && o.box[2] >= PLATE_MIN_W && !seen.some(z => overlap(z.box, o.box) > 0.6))
    .sort((a, b) => b.box[2] * b.box[3] - a.box[2] * a.box[3]).slice(0, Math.max(0, Math.min(PLATE_CARS, PLATE_BUSY - platesBusy)));
  if (!cars.length) return;
  const zoom = siteSettings(cam.siteId).analysis.plateZoom !== false, read = [];
  platesBusy += cars.length;
  try {
    await Promise.all(cars.map(async o => {
      // Noted at once: the camera's next pictures, which come before this reading is in, do not start it again.
      const entry = { box: o.box, plate: '', t: now, pending: true }; seen.push(entry);
      const drop = () => { const list = lately.get(cam.id) || [], i = list.indexOf(entry); if (i >= 0) list.splice(i, 1); }; // the camera's list as it is by then
      try {
        const [x, y, w, h] = o.box, x0 = Math.max(0, x - w * PLATE_PAD), y0 = Math.max(0, y - h * PLATE_PAD);
        const region = [x0, y0, Math.min(1, x + w * (1 + PLATE_PAD)) - x0, Math.min(1, y + h * (1 + PLATE_PAD)) - y0];
        // The frame's own moment, from the main video the server already holds for the camera's clips; else (none
        // held) a new connection to the camera, whose picture comes seconds later: the first of its live sources that
        // answers (stream.js liveSources: RTSP, else HTTP).
        const held = zoom && (cam.ai?.stream === 'snapshot' ? sourceFor(cam, 'snapshot') : heldVideo(cam.id, t));
        const cut = zoom ? await grabFirst(held ? [held] : liveSources(cam, 'main'), { width: PLATE_WIDTH, region, timeoutMs: PLATE_TIMEOUT }).then(g => g.jpeg, e => {
          if (!(Date.now() - plateWarned.get(cam.id) < PLATE_WARN_MS)) { plateWarned.set(cam.id, Date.now()); console.warn('[plates] no full-size picture, the frame is read instead:', cam.name, e.message); }
          return null;
        }) : null;
        const found = await detect(cut || jpeg, 0, { low: true, plates: cut ? {} : { region } });
        const best = found.plates.find(p => /^[A-Z0-9]+$/.test(p.text) && plausiblePlate(p.text) && p.chars.every(c => c >= PLATE_CHAR_MIN));
        Object.assign(entry, { plate: best?.text || '', t: Date.now(), pending: false });
        if (best) read.push({ o, best, cut });
      } catch { drop(); } // nothing learned (the detector was busy or stopped): a later picture tries again
    }));
  } finally { platesBusy -= cars.length; }
  if (!read.length) return;
  const frame = keepFrame(cam, t, jpeg);
  const rec = { camId: cam.id, siteId: cam.siteId, t, frame, objects: read.map(({ o, best, cut }) => ({ label: o.label, attributes: '', box: o.box, rules: [], plate: best.text, conf: best.conf, plateShot: { frame: cut ? keepFrame(cam, t, cut) : frame, box: best.box } })) };
  logPlates(rec);
  plateAlerts(cam, rec, jpeg);
}
// The site's plate watchlist, on the plates read (o: readPlates' record): a plate on it raises a critical alert (kind
// 'plate'), at most one per plate and camera every PLATE_ALERT_MS.
const PLATE_ALERT_MS = 600e3;
function plateAlerts(cam, o, jpeg) {
  if (!db.plates.some(p => p.siteId === cam.siteId)) return;
  for (const x of o.objects) {
    const hit = plateWatch(x.plate, cam.siteId);
    if (!hit) continue;
    const last = db.alerts.find(a => a.kind === 'plate' && a.camId === cam.id && a.title.includes(hit.plate));
    if (last && o.t - last.time < PLATE_ALERT_MS) continue;
    const a = makeAlert({ cam, t: o.t, frame: o.frame, severity: 'critical', title: `Watchlist plate ${hit.plate}`, summary: `${x.label} with the plate ${x.plate}${hit.note ? ' · ' + hit.note : ''}`, confidence: x.conf, ruleId: null, objects: o.objects, kind: 'plate' });
    notifyAlert(a, cam, db.sites.find(s => s.id === cam.siteId), jpeg).catch(e => console.warn('[notify]', e.message));
  }
}
// A camera's own pictures for its plates, while the person tracker takes none of them (its pictures go to readPlates
// themselves: trackPeople): one every PLATE_MS while the picture moves (s.plateMovedAt: its last frame that moved, no
// longer than PLATE_MOVE_MS ago), to the detector at a low priority. A vehicle that drives in, parks or leaves moves; a
// parked one, once read, is left alone. s: the camera's worker, or its reader (readers).
const PLATE_MS = 2000, PLATE_MOVE_MS = 3000;
function watchPlates(cam, s, jpeg, at) {
  if (s.plateBusy || at - s.plateAt < PLATE_MS || at - s.plateMovedAt > PLATE_MOVE_MS || at - (s.trackAt || 0) < PLATE_MS || !detectorReady() || !platesReady()) return;
  s.plateAt = at; s.plateBusy = true;
  detect(jpeg, CHECK_SCORE, { low: true }).then(objects => readPlates(cam, objects, jpeg, at), () => {}) // the detector refused or failed the picture: a later frame tries again
    .catch(e => console.warn('[plates]', cam.name, e.message)).finally(() => { s.plateBusy = false; });
}

// The bank note close-up (settings.analysis.cashZoom; closeup.js), for a look at the frame jpeg taken at t:
// { jpeg, region } or null. Only on a camera that an active rule with tracked objects watches (the cash rule), and
// only while someone may be at the cash: present (the camera's last look saw someone, the tracker asked for the
// look, the person check found someone, Analyze now), or a person the person check's detector finds in the frame
// within the cash area. The area is around the rule's zones on the camera (the registers) and the people the
// detector finds at them, else around the people it finds (closeup.js cashArea). It is cut from the camera's main
// video the server already holds for its alert clips, at the frame's moment (clips.js heldVideo): no new connection
// to the camera, and none at all without that video (clips off, or from the sub-stream). A camera whose main video is not sharper than its AI frames (CLOSE_GAIN) gets
// none for CLOSE_NO_GAIN_MS. Anything that fails or takes longer than CLOSE_TIMEOUT leaves the look without it,
// never without the look.
const CLOSE_TIMEOUT = 3000, CLOSE_GAIN = 1.2, CLOSE_NO_GAIN_MS = 10 * 60e3, CLOSE_WIDTH = 0.75, BANKNOTES_MAX = 8;
const closeStats = new Map(); // camId -> { made, failed, noGainUntil } since the server started (aiStatus)
const closeOf = camId => closeStats.get(camId) || closeStats.set(camId, { made: 0, failed: 0, noGainUntil: 0 }).get(camId);
async function cashCloseUp(cam, rules, jpeg, t, present) {
  const cash = rules.filter(r => trackOf(r)), d = camDetect(cam);
  if (!cash.length || siteSettings(cam.siteId).analysis.cashZoom === false || cam.ai?.stream === 'snapshot') return null;
  const stats = closeOf(cam.id), held = Date.now() > stats.noGainUntil && heldVideo(cam.id, t);
  if (!held) return null;
  const zones = cash.flatMap(r => r.zones?.[cam.id] || []);
  // The people in the frame, from the person check's detector (one run per frame, shared with the check: objectsIn):
  // the cash area takes in those at the registers, whose hands hold the cash.
  const people = detectorReady() ? (await objectsIn(jpeg).catch(() => [])).filter(o => o.label === 'person').map(o => o.box) : [];
  const region = cashArea(zones, people);
  if (!region || (!present && !people.some(b => meets(b, region)))) return null;
  try {
    // At least three quarters of the frame width wide (a small cash area is enlarged), at most twice that.
    const { jpeg: shot, info } = await grabOnce(held, { width: Math.round(d.frameWidth * CLOSE_WIDTH), region, timeoutMs: CLOSE_TIMEOUT });
    if (info?.width && info.width < d.frameWidth * CLOSE_GAIN) { stats.noGainUntil = Date.now() + CLOSE_NO_GAIN_MS; return null; }
    stats.made++;
    return { jpeg: shot, region };
  } catch (e) { stats.failed++; console.warn('[ai] bank note close-up', cam.name, e.message); return null; }
}

// When the incident a look's alert is about began (alerts.js makeAlert began): when the people the person tracker
// follows in view at t came into view (people.js inViewSince), else when the camera's motion event began (eventAt),
// else 0 (the clip then starts as the clip settings say). The alert's clip is cut from there (clips.js clipBefore).
const incidentStart = (camId, t, eventAt) => inViewSince(camId, t) || (eventAt > 0 && eventAt < t ? eventAt : 0);

// The look's video (stream.js grabOnce strip, stripVideo), for a look at the frame jpeg taken at t. Every look of
// every rule goes to the AI as that frame and this video, and none without it (owner, 2026-12-22: "keep only Video
// Clip sending to AI model for all alert rules"; a look that cannot have one is not made and says why: lookClip).
// Why a video: hiding an item in a pocket or a waistband takes about a second, and a look is one picture at least 5 s
// from the last: the moment the hand goes there is almost never in it, and in the frame the look is given (the
// strongest movement, which is the most blurred) a hand at the waist is all there is to see. Seen on MOBIL,
// 2026-12-18: 12,281 looks at the 12 shoplifting cameras in 72 h, 9,342 of them with people, made 2 matches, both
// guesses from an item no longer seen in a hand.
// It is CLIP.frames moments a third of a second apart (stepOf), from 3.3 s before the frame (the moment numbered
// CLIP.at is the frame's) to 1.3 s after it, each CLIP.width of the frame width wide: tiled into one picture by one
// ffmpeg run, the server's marks drawn on each moment (markStrip), then made into an MP4 in which each moment lasts a
// second (stream.js stripVideo says why: a model reads a video at about one picture a second). On a look with a rule
// about what hands do (theft: conceals; cash: pockets) it is cut around the people, with room for where they walk in
// those seconds (closeup.js cashArea without zones; the whole picture when they fill most of it or nobody is found);
// on every other look it is the whole picture.
// The moments after the frame are what tells a hidden item from one carried: a strip that ended at the frame showed a
// hand lowering a bottle toward an open handbag, and the model called it putting it in, while the next second showed
// the bottle still in her hand (MOBIL, GROCERY-03, 2026-12-18). So a theft rule's entry says whether the item is still
// in a hand afterwards (closeup.js HELD_TEXT, inHandAfter), and such a match is no alert (analyze).
// It is made from pictures the server already has, with no new connection to the camera and no extra call: the
// compressed video of the stream the AI reads (clips.js lookBuffers: kept for the looks while the clips are cut from
// the other stream, so a camera whose AI reads the main stream gets its looks' videos from the main stream), else the
// compressed video it holds for alert clips (clips.js heldVideo, main or sub-stream, whichever the clips are cut
// from; the default is the sub-stream), else the AI stream's own recent frames (w.recent: clips off, a source that is
// no RTSP stream). The frame was often taken while the server already holds what came after it (a look gets the
// frame of the strongest movement); else the video waits for those moments, CLIP_WAIT_MS at most (the held video
// runs a second ahead of the AI's frames, so it rarely waits long).
// A clip's make-up: frames moments, one every seconds/frames (stepOf), the first beforeMs before the frame, each
// `width` of the frame width wide, cols to a row while tiled (stream.js grabOnce's strip).
// backMs: how far before the frame a video begins at most, when it begins where the last look's ended (closeup.js
// videoSpec: every look's video has its own make-up, this one when no look was made lately).
const CLIP = { frames: 15, seconds: 5, cols: 5, beforeMs: 10 * 5000 / 15, width: 0.6, at: 10, backMs: 15e3 }, stepOf = spec => spec.seconds * 1000 / spec.frames;
// CLIP_NEAR_MS: from the AI's own frames, a moment takes the frame this near it at most (a camera read once a second
// still makes a video, also when a picture of it comes late; a recorder's snapshot every 5 s does not).
const CLIP_TIMEOUT = 4000, CLIP_WAIT_MS = 2000, CLIP_MIN_PICTURES = 3, CLIP_NEAR_MS = 1500, CLIP_MOVE_PAD = 0.25, RECENT_MS = CLIP.backMs + 2000;
const even = v => 2 * Math.round(v / 2); // a video's pictures have even sides
// camId -> { made, failed, held, frames, joined, filled, damaged } since the server started (aiStatus): the looks'
// videos made and not made (those looks were not made either); held, frames: made from held video, from the AI's own
// frames; source: what the last one was cut from ('main' or 'sub': that stream's held video; 'frames'); joined: made
// beginning where the last look's video ended; filled: made with good moments in place of
// damaged ones; damaged: not made because the camera's video was damaged at nearly all of its moments (counted in
// failed too).
const clipStats = new Map();
const clipOf = camId => clipStats.get(camId) || clipStats.set(camId, { made: 0, failed: 0, held: 0, frames: 0, source: '', joined: 0, filled: 0, damaged: 0 }).get(camId);
// A look that cannot have its video, and why. code NO_VIDEO: one that is not made again with its frame, since it would
// fail the same way (a model that takes no video, a camera with too few pictures, a moment the server has no good
// video of): the camera's next look is made when it is due.
const noVideo = why => Object.assign(new Error(why), { code: 'NO_VIDEO' });
// A rule about theft (the conceal cue: Shoplifting detection, or a rule of the operator's own that says conceal,
// shoplift, steal...): the inHandAfter answer is for it. A rule about cash (the pocket cue: Suspicious cash
// movement): its looks' videos show where the hand took the cash, without the inHandAfter answer (cash still in a
// hand can be a sale's change). A look with either has its video cut around the people (lookClip).
const conceals = r => ruleCues(r).includes('conceal');
const pockets = r => ruleCues(r).includes('pocket');
// The rules about taking merchandise: a theft rule that is not also about cash (one whose words say both, "an employee
// pockets cash", is a cash rule here). They are asked whether the item is still in a hand after the frame (inHandAfter,
// the "still held" veto) and whether it was seen being taken (taken, the "taken" veto: untaken), and on the cameras they
// watch the item tracker follows what people take (trackPlan).
const asksHeld = r => conceals(r) && !pockets(r);
// The register zones of a camera: the cash rules' zones there (the register or the cash drawer the operator marked),
// for the pocket cue (people.js follow's tillZones) and the cash path (track.js noteLook's registers).
const tillZonesOf = (cam, rules) => rules.filter(pockets).flatMap(r => r.zones?.[cam.id] || []);

// The minimum confidence (owner, 2026-12-20: "Without reaching Minimum Confident level, never send any alerts for any
// alerts rules"). A rule's match is an alert, or a check, only from the rule's own minimum confidence (the camera's
// own, camDetect, raises it, never lowers it): the AI's answers (analyze) and the rules the server decides by itself
// (localAlert, on the detector's own score) alike. Below it nothing is raised, saved or sent, on any channel; the
// look's record keeps the verdict (the funnel's Matches).
const minOf = (rule, d) => Math.max(rule.minConfidence ?? 0.6, d.minConfidence);
// Checks: a match the AI is sure enough of (minOf) that the server's own detectors do not bear out (unseenBy,
// noCashSeen, untaken) becomes a quiet alert (alert.check, severity info: the Alerts page's "To check"), seen and marked instead
// of lost: no sound, no desktop pop-up, no webhook, and on Telegram without a ring (quietNotify; the rule's own
// channels still decide whether Telegram gets it at all). None while the rule's own cooldown after a real alert runs. A
// theft rule's (asksHeld) have no other limit than that cooldown, after its last check too (owner, 2026-12-22: the item
// tracker misses more than half of what is taken, so a real theft is often a check); of the other rules' at most one per
// rule and camera every TO_CHECK_GAP_MS and TO_CHECK_HOUR_MAX per camera an hour. A check never holds back a real alert
// (coolsDown) nor counts as one sent (alertMemory); one marked not suspicious teaches the model like a false alarm
// (alertMemory). Reports count them apart.
const TO_CHECK_GAP_MS = 600e3, TO_CHECK_HOUR_MAX = 4;
// The rule's cooldown after its last real alert (check: its last check) on the camera is still running at t.
const coolsDown = (rule, camId, t, check = false) => { const last = db.alerts.find(a => a.ruleId === rule.id && a.camId === camId && !!a.check === check); return !!last && t - last.time < (rule.cooldownSec ?? 180) * 1000; };
function checkDue(rule, camId, t) {
  if (coolsDown(rule, camId, t)) return false;
  if (asksHeld(rule)) return !coolsDown(rule, camId, t, true);
  const theft = new Set(db.rules.filter(asksHeld).map(r => r.id)), mine = db.alerts.filter(a => a.check && a.camId === camId && t - a.time < 3600e3 && !theft.has(a.ruleId));
  return mine.length < TO_CHECK_HOUR_MAX && !mine.some(a => a.ruleId === rule.id && t - a.time < TO_CHECK_GAP_MS);
}
// The detector veto (owner, 2026-12-20). A vision model sees people who are not there: at night it took a tree trunk
// and a stand with garden hoses for "a person in dark clothing" in half its looks at an empty yard, and a rule whose
// zone covers the yard alerted on each one it was sure enough of. So a match of a rule that can only be met with
// someone in view (rules-catalog.js needs: 'person') is an alert only when the person check's detector finds a person
// in the look's frame too: in the whole picture (objectsIn: the run the check already made), else enlarged where the
// AI marked its people (the zoomed pass, VETO_ZOOMS of them at most, the largest first). Found nowhere, the match is
// a check instead (alert.unseen; checkDue's limits): seen and marked, never lost, since the detector misses people
// too (far, dark, half hidden). A rule is in the answer when the detector looked and found no one for it; none is
// when it could not tell (the site has the person check off, the detector is not running, busy or failed): the alert
// then goes out as without the veto.
const VETO_ZOOMS = 2;
// A rule bound to its zones on the camera (boundZones) asks for the person there: one the detector finds standing in
// its zones, else enlarged where the AI marked a person in them. A passer-by on the street no longer bears out "a
// person in the yard" (owner, 2026-12-21). Resolves the rules whose match the detector does not bear out (a Set).
const needsPerson = r => ruleGuide(r)?.needs === 'person';
async function unseenBy(cam, jpeg, verdicts, objects, d) {
  const out = new Set(), need = verdicts.filter(v => v.matched && needsPerson(v.rule));
  if (!d.personCheck || !detectorReady() || !need.length) return out;
  try {
    const seen = (await objectsIn(jpeg)).filter(o => o.label === 'person').map(o => o.box);
    const who = objects.filter(o => o.box && PERSON.test(o.label)).sort((a, b) => b.box[2] * b.box[3] - a.box[2] * a.box[3]), zoomed = new Map();
    const zoom = o => zoomed.get(o) || zoomed.set(o, (async () => { const region = zoomRegion(o.box); return !!region && (await detect(jpeg, CHECK_SCORE, { region, want: ['person'] })).some(x => x.label === 'person'); })()).get(o);
    for (const { rule } of need) {
      const zones = boundZones(rule, cam.id), inside = box => !zones || standsIn(box, zones);
      if (seen.some(inside)) continue;
      let found = false;
      for (const o of who.filter(x => inside(x.box)).slice(0, VETO_ZOOMS)) if (await zoom(o)) { found = true; break; }
      if (!found) out.add(rule);
    }
    return out;
  } catch { return new Set(); }
}
// The bank note veto (owner, 2026-12-20: "why so many false alerts"). A vision model reports cash that is not there:
// a clerk with a phone in both hands was "cash moved from the register towards the waist", a clerk waving a hand
// "concealed an item near the waist", a counter with nobody at it "cash taken from the register": seventeen alerts of
// the cash rule in forty minutes of one night on three cameras, while the server's own bank note model saw no bank
// notes on any of them. So a sure match of a rule that follows cash (trackOf) is an alert only when the server saw
// bank notes there too (cash-watch.js cashEvidence: in a hand or in a mark of the AI's within the last minute, or in
// the look's own picture, at its hands and around its people). Seen nowhere, the match is a check instead
// (alert.unseen 'cash'; checkDue's limits), as with a person the detector does not find (unseenBy): seen and
// marked, since bank notes can be too small, folded or covered for the model. Resolves true when it looked and saw
// none; false when it saw some or could not tell (the site has the cash watch off, its models are not there, the
// detector is busy or failed): the alert then goes out as without the veto.
// sure: a cash mark of this look that the bank note model scored from CASH_SURE (analyze).
const CASH_SURE = 0.5;
async function noCashSeen(cam, jpeg, t, verdicts, objects, sure) {
  if (siteSettings(cam.siteId).analysis.cashWatch === false || !verdicts.some(v => v.matched && trackOf(v.rule))) return false;
  const people = [...objects.filter(o => o.box && PERSON.test(o.label)).map(o => o.box), ...peopleMarks(cam.id, t).map(p => p.box)];
  return (await cashEvidence(cam.id, jpeg, t, { people, sure })) === false;
}
// What the server's own detectors found in a look's frame, as the marks drawn on the picture the AI gets (look-marks.js
// lookMarks; zones.js outlineZones draws them): { marks, kinds }. found: the person check's objects in that frame (null
// when the detector gave none in time); with them the people the person tracker had at that moment (their letters,
// staff), the items in their hands, the vehicles with the plates read on them, bags and what a rule asks the detector
// for (a knife, a bat), and on a camera a cash rule watches the cash watch's hands and cash (track.js watchAt: "HAND 3
// 4%", "HAND 3 LOTTERY TICKET", "HAND 3 CASH 90%"). The model then sees who and what the prompt's measurements are
// about, and that a thing was looked at (the legend says what the boxes are). With the site's marks off
// (settings.analysis.lookMarks), only the cash watch's, as before; none of those while the cash watch is off.
const MARKS_WAIT_MS = 1500, STRIP_NEAR_MS = 1200; // a look waits this long for the detector's objects of its frame; a strip's moment takes the tracker's pictures this near
// Vehicles are named only where one can be: an outside camera, one that reads plates, or one a rule about vehicles
// watches. Inside a store the detector takes a display of products for a car now and then, and the box went onto the
// tile and the AI's picture as "Car" (AMOCO, COUNTER FRONT, 2026-12-22: in four of fourteen looks' descriptions).
const NO_VEHICLES = new Set();
const seesVehicles = (cam, rules) => cam.area === 'Outside' || readsPlates(cam) || rules.some(r => lookKinds(r).vehicle);
const thingOpts = (cam, rules) => ({ vehicles: seesVehicles(cam, rules) ? VEHICLES : NO_VEHICLES, bags: BAGS, wanted: rules.flatMap(r => lookKinds(r).objects), plates: lately.get(cam.id) || [] });
const watchOn = (cam, rules) => rules.some(r => trackOf(r)) && siteSettings(cam.siteId).analysis.cashWatch !== false;
const marksOn = cam => siteSettings(cam.siteId).analysis.lookMarks !== false;
function lookDrawn(cam, rules, t, found) {
  const watch = watchOn(cam, rules) ? watchAt(cam.id, t) : [];
  if (!marksOn(cam)) return lookMarks({ objects: [], watch });
  return lookMarks({ objects: found, people: peopleAt(cam.id, t), doubted: doubtedBoxes(cam.id), items: itemsAt(cam.id, t), watch, ...thingOpts(cam, rules) });
}
// The moments of a look's video with the server's marks on each (look-marks.js stripMarks): the people where the
// person tracker had them then (track.js peopleAt: between two of its pictures, on the way), the items in their hands
// and the cash watch's hands and cash. As they are when the site's marks are off or there is nothing to draw.
// momentOf: what the trackers had at one moment of a look's video or of a person's track, for its marks: the people
// the tracker found then (not one it only still draws at their last place), the items in their hands and, with cash,
// the cash watch's hands and cash. staff: who is staff is what the tracker knows at the look (staffAt: someone it
// learned to be staff a moment ago is staff in every moment). cashNear: with the cash watch's hands and cash, those
// this near the moment in ms (half the time between two moments); 0: without them.
const staffAt = (cam, t) => new Set(peopleAt(cam.id, t).filter(p => p.staff).map(p => p.key));
const momentOf = (cam, at, staff, cashNear = 0) => ({ people: peopleAt(cam.id, at, STRIP_NEAR_MS).filter(p => !p.lost).map(p => staff.has(p.key) ? { ...p, staff: true } : p), items: itemsAt(cam.id, at, STRIP_NEAR_MS), watch: cashNear ? watchNear(cam.id, at, cashNear) : [] });
// strip: the clip's moments tiled in one picture ({ jpeg, region }), for the look at the frame taken at t; spec: the
// video's make-up (videoSpec).
async function markStrip(cam, rules, strip, t, spec) {
  if (!marksOn(cam)) return strip;
  const step = stepOf(spec), first = t - spec.beforeMs, cash = watchOn(cam, rules), staff = staffAt(cam, t);
  const moments = Array.from({ length: spec.frames }, (_, k) => momentOf(cam, first + k * step, staff, cash ? step / 2 : 0));
  const marks = stripMarks(moments, strip.region);
  return marks.length ? { ...strip, marked: true, items: moments.some(m => m.items.length), jpeg: await drawZones(strip.jpeg, [], marks, { cols: spec.cols, rows: Math.ceil(spec.frames / spec.cols) }) } : strip;
}
const quietNotify = notify => ({ browser: false, webhook: false, telegram: notify ? !!notify.telegram : true });
// The AI stream's recent frames of a camera whose video the server does not hold (onFrame), for its looks' videos:
// w.recent, [{ t, jpeg }] oldest first, RECENT_MS of them; none otherwise.
function keepRecent(cam, w, jpeg, at) {
  if (heldStream(cam.id)) { w.recent = null; return; }
  const list = w.recent ||= [];
  list.push({ t: at, jpeg });
  while (list[0].t < at - RECENT_MS) list.shift();
}
// A video's moments from the AI stream's own frames (list: w.recent): for each, the frame nearest it, no farther than
// CLIP_NEAR_MS; null when a moment has none, when fewer than CLIP_MIN_PICTURES different frames make them up, or when
// none is from after the frame's moment t (the video is there to show how a movement ended).
function frameMoments(list, first, t, spec) {
  const picked = [], step = stepOf(spec);
  for (let k = 0; k < spec.frames; k++) {
    const m = first + k * step;
    let best = null;
    for (const f of list) if (Math.abs(f.t - m) <= CLIP_NEAR_MS && (!best || Math.abs(f.t - m) < Math.abs(best.t - m))) best = f;
    if (!best) return null;
    picked.push(best);
  }
  return new Set(picked).size >= CLIP_MIN_PICTURES && picked.at(-1).t > t ? picked.map(f => f.jpeg) : null;
}
// The video of a look at the frame jpeg taken at t (CLIP says what it is): { jpeg (its moments tiled in one picture,
// as drawn on), region (where they were cut: null for the whole picture), marked, items (markStrip), video (the MP4),
// spec (its make-up: videoSpec, with began: analyze's incidentStart), end (its last moment's time) }.
// Rejects when there is none, with the reason: the look is then not made (analyze). With code NO_VIDEO but when
// ffmpeg failed to make it or a picture came late (again: that look is tried again within seconds, like a failed call).
// videoFrom: from which moment the server has video of the camera to make one of (0: none): the compressed video it
// holds, else the AI stream's own recent frames. The worker begins no look at a frame from before it has the video's
// first moment (hasVideo: a stream that has just started; such a look could only fail).
const videoFrom = (cam, w) => heldStream(cam.id, true) ? heldFrom(cam.id, true) : w?.recent?.[0]?.t || 0;
const hasVideo = (cam, w, t) => { const from = videoFrom(cam, w); return !!from && from <= t - CLIP.beforeMs; };
async function lookClip(cam, rules, jpeg, t, began = 0) {
  const stream = heldStream(cam.id, true), w = workers.get(cam.id), stats = clipOf(cam.id);
  const none = (why, again = false) => { stats.failed++; const text = `No video for this look, so it was not made: ${why}`; return again ? new Error(text) : noVideo(text); };
  if (!stream && !w?.recent) throw none('the server holds no video of this camera (it keeps some only of a camera an active rule watches)');
  // Around the people for a rule about what hands do: the detector's people in the frame (one run per frame: objectsIn).
  const hands = rules.some(r => conceals(r) || pockets(r));
  const people = hands && detectorReady() ? (await objectsIn(jpeg).catch(() => [])).filter(o => o.label === 'person').map(o => o.box) : [];
  // The moments after the frame: waited for while the server does not have them yet.
  const spec = videoSpec(CLIP, t, { prev: w?.clipEnd, began, from: videoFrom(cam, w) });
  const step = stepOf(spec), first = t - spec.beforeMs, last = first + (spec.frames - 1) * step, until = Date.now() + CLIP_WAIT_MS;
  const reach = () => stream ? heldUntil(cam.id, true) : w.recent?.at(-1)?.t || 0;
  while (reach() < last + step / 2 && Date.now() < until) await sleep(100);
  // From the AI's own frames, a first picture from after the frame is waited for as long again: on a camera read
  // once a second one that comes late would leave the video without its end.
  for (const end = until + CLIP_WAIT_MS; !stream && reach() <= t && Date.now() < end;) await sleep(100);
  // Damaged video (stream.js damagedBetween: gray but for what moves): a damaged moment shows the nearest good one in
  // its place (owner, 2026-12-22: "Send good moments"; fill, [[the moment, the good one]]: stripVideo copies the
  // picture, with its boxes, and the prompt says which moments repeat). With fewer than CLIP_MIN_PICTURES good
  // moments there is no video.
  const good = [], bad = [];
  for (let k = 0; stream && k < spec.frames; k++) (damagedBetween(cam.id, first + (k - 0.5) * step, first + (k + 0.5) * step, true) ? bad : good).push(k);
  if (bad.length && good.length < CLIP_MIN_PICTURES) { stats.damaged++; throw none('the camera\'s video was damaged at that moment'); }
  const fill = bad.map(k => [k, good.reduce((a, g) => Math.abs(g - k) < Math.abs(a - k) ? g : a)]);
  const list = (!stream && w.recent) || [], moments = stream ? null : frameMoments(list, first, t, spec);
  const src = stream ? heldVideo(cam.id, first, stream, first + spec.seconds * 1000) : moments && { type: 'jpegs', jpegs: moments };
  // Too seldom: the frames the server has are more than twice CLIP_NEAR_MS apart on average; else one came late, and
  // the look is tried again (by then the pictures after its frame are there).
  const seldom = list.length < 2 || (list.at(-1).t - list[0].t) / (list.length - 1) > 2 * CLIP_NEAR_MS;
  if (!src) throw !hasVideo(cam, w, t) ? none('the camera\'s stream has only just started') : stream ? none('the server no longer holds the video of that moment')
    : seldom ? none('this camera\'s pictures come too seldom to make a video of (a recorder\'s snapshot every few seconds): connect it by its video stream')
    : none('no picture came from the camera for a moment', true);
  // With room for where they walk in those seconds (CLIP_MOVE_PAD of each one's size on each side): cut tight around
  // where they stood at the frame, a customer walking toward the camera left it by the last moment.
  // A video that reaches further back also holds where the person tracker had the people at each of its moments:
  // they walked on since (the shopper who stood at the cooler is at the front of the aisle in the frame).
  const walked = hands && spec !== CLIP ? Array.from({ length: spec.frames }, (_, k) => peopleAt(cam.id, first + k * step, STRIP_NEAR_MS)).flat().filter(p => !p.lost).map(p => p.box) : [];
  const region = people.length || walked.length ? cashArea([], [...people, ...walked].map(b => padded(b, CLIP_MOVE_PAD, 0.05))) : null;
  try {
    const { jpeg: tiles } = await grabOnce(src, { width: even(camDetect(cam).frameWidth * CLIP.width), region, strip: spec, timeoutMs: CLIP_TIMEOUT });
    const strip = await markStrip(cam, rules, { jpeg: tiles, region }, t, spec);
    const video = await stripVideo(strip.jpeg, { ...spec, fill }, CLIP_TIMEOUT);
    stats.made++; stats[stream ? 'held' : 'frames']++; stats.source = stream || 'frames'; if (bad.length) stats.filled++; if (spec.joined) stats.joined++;
    return { ...strip, video, repeats: bad, spec, end: last };
  } catch (e) { console.warn('[ai] look video', cam.name, e.message); throw none(e.message, true); }
}

// The person track review (settings.analysis.trackReview, on by default; person-track.js says why, and what the track
// is). On a camera a rule about taking merchandise watches (sheetFor), with the person tracker on:
//  - the tracker's pictures of the track's time are kept (trackPeople: w.trackShots);
//  - a shopper who was in view LEFT_MIN_MS and leaves it with LEFT_UNSEEN_MS no look's video showed (sawPeople) gets
//    a look of their own (the 'left' cue: leftCues), made at the last picture they were found in while that is
//    LEFT_SHOT_MS old at most. On AMOCO ROSEDALE, whose looks are 20 s apart, someone who hid an item and walked on
//    was out of the picture before the next look. Such a look is one of the camera's looks in hand, like every look
//    a cue asks for;
//  - that look's video, for its theft rules, is the shopper's track in place of the clip (trackSheet; staff are not
//    reviewed): their last TRACK.seconds in view, each moment cut around them.
// The call's theft rules judge the sequence (trackText), and a match of theirs that neither the AI nor the item
// tracker saw the item being taken for is then a check instead of nothing (analyze: reviewed). A theft alert's page
// shows the track's moments as one picture (alert.track).
// The moments are cut by one ffmpeg run from pictures the server already has (grabOnce: strip with follow) and made
// into the video by a second (stripVideo): no new connection, no picture decoded in JavaScript and no extra call; a
// track that fails or takes longer than CLIP_TIMEOUT leaves the look with its clip, never without the look.
const LEFT_MIN_MS = 6000, LEFT_UNSEEN_MS = 4000, LEFT_SHOT_MS = 15e3, LEFT_FORGET_MS = 60e3;
const sheetStats = new Map(); // camId -> { made, failed, left } since the server started (aiStatus)
const sheetCount = camId => sheetStats.get(camId) || sheetStats.set(camId, { made: 0, failed: 0, left: 0 }).get(camId);
const sheetFor = rule => asksHeld(rule);
const sheetWanted = (cam, rules = rulesFor(cam)) => siteSettings(cam.siteId).analysis.trackReview !== false && rules.some(sheetFor);
// Whose track the look the 'left' cue asked for gets: the shopper its words name (hint), as the tracker had them at t
// (not staff); null when it had nobody of that letter then. w.reviewed: person key -> { id, first, last (the last
// picture they were found in), mid (where), staff, at (the moment of the last look's video that showed them), left
// (the 'left' cue asked for their look) }.
function sheetPerson(cam, t, hint) {
  const named = namedIn(hint);
  return peopleAt(cam.id, t).find(p => !p.staff && named.has(p.id)) || null;
}
// The shoppers a look's video showed (the people the tracker had at its frame's moment t): the 'left' cue asks for a
// look of their own only when they stayed LEFT_UNSEEN_MS after it (leftCues).
function sawPeople(cam, t) {
  const w = workers.get(cam.id);
  if (w) for (const p of peopleAt(cam.id, t)) { const e = w.reviewed.get(p.key); if (e) e.at = Math.max(e.at, t); }
}
// A shopper's track as the video of the look the 'left' cue asked for (t: the last picture they were found in): {
// jpeg (its moments tiled in one picture, as drawn on: a theft alert keeps it), who (the person's letter), frames,
// seconds (the time its moments cover), left, marked, items (the server's boxes are on its moments; an item's among
// them), video (the MP4, each moment one second: stream.js stripVideo) } or null. Its moments are the tracker's own
// pictures, so each cut is where the person was found in that very picture; the marks (look-marks.js stripMarks, each
// moment with its own cut) as on the look's video.
async function trackSheet(cam, rules, t, hint, cue) {
  const w = workers.get(cam.id);
  if (cue !== 'left' || !w?.trackShots.length || !sheetWanted(cam, rules)) return null;
  const who = sheetPerson(cam, t, hint), shots = new Map(w.trackShots.map(s => [s.t, s.jpeg]));
  const picks = who && trackMoments(personPath(cam.id, who.key, t - TRACK.seconds * 1000, t + TRACK.afterMs).filter(m => shots.has(m.t)));
  // How wide a moment is, by the size of the tracker's pictures in pixels (trackPeople; else as the camera's frame
  // width has it): 0 for a person too small in them.
  const win = picks && trackWindow(picks.map(m => m.box)), tile = win ? trackTile(win, w.shotSize || [camDetect(cam).frameWidth, camDetect(cam).frameWidth * 9 / 16]) : 0;
  if (!tile) return null;
  const seen = w.reviewed.get(who.key) || w.reviewed.set(who.key, { id: who.id, first: picks[0].t, last: picks.at(-1).t, at: 0, left: false }).get(who.key);
  seen.at = picks.at(-1).t;
  const cols = Math.min(TRACK.cols, picks.length), rows = Math.ceil(picks.length / cols), stats = sheetCount(cam.id);
  try {
    let { jpeg } = await grabOnce({ type: 'jpegs', jpegs: picks.map(m => shots.get(m.t)) }, { width: even(tile), region: [0, 0, ...win.size], follow: win.at, strip: { frames: picks.length, seconds: 1, cols }, timeoutMs: CLIP_TIMEOUT });
    const sheet = { who: who.id, frames: picks.length, seconds: (picks.at(-1).t - picks[0].t) / 1000, left: true };
    if (marksOn(cam)) {
      const staff = staffAt(cam, t), moments = picks.map((m, k) => ({ ...momentOf(cam, m.t, staff), region: [...win.at[k], ...win.size] })), marks = stripMarks(moments);
      if (marks.length) { jpeg = await drawZones(jpeg, [], marks, { cols, rows }); Object.assign(sheet, { marked: true, items: moments.some(m => m.items.length) }); }
    }
    const video = await stripVideo(jpeg, { frames: picks.length, cols }, CLIP_TIMEOUT);
    stats.made++;
    return { ...sheet, jpeg, video };
  } catch (e) { stats.failed++; console.warn('[ai] person track', cam.name, e.message); return null; }
}
// The 'left' cues of one picture of the person tracker (marks: people.js peopleMarks of it, at: its time): each
// shopper the tracker no longer has (their mark is gone: MARK_MS after the last picture they were found in) who was
// in view LEFT_MIN_MS, with LEFT_UNSEEN_MS of it after the last look's video that showed them. The cue's frame is that last picture (t); it
// is asked for until a look takes it (trackPeople sets left) or the picture is too old for it; someone found again
// (they were behind a shelf) can leave again. Keeps w.reviewed.
function leftCues(w, marks, at) {
  const here = new Set(marks.map(personKey)), out = [];
  for (const p of marks) if (!p.lost) Object.assign(w.reviewed.get(personKey(p)) || w.reviewed.set(personKey(p), { id: p.id, first: p.since, at: 0, left: false }).get(personKey(p)), { last: at, left: false, staff: !!p.staff, mid: [p.box[0] + p.box[2] / 2, p.box[1] + p.box[3] / 2] });
  for (const [key, e] of w.reviewed) {
    if (at - e.last > LEFT_FORGET_MS) { w.reviewed.delete(key); continue; }
    if (here.has(key) || e.left || e.staff || !e.mid || at - e.last > LEFT_SHOT_MS - URGENT_GAP_MS || e.last - e.first < LEFT_MIN_MS || e.last - e.at < LEFT_UNSEEN_MS) continue;
    out.push({ kind: 'left', key, t: e.last, at: e.mid, text: `the server's person tracker followed person ${e.id} for ${dur(e.last - e.first)}, and they have now left the view: the video shows their last moments in it, which no look has judged yet (most people who leave have done nothing)` });
  }
  return out;
}

// A look's calls: the camera's sub-agents grouped by their agents' model, one call per model (an agent on Default asks
// the site's default vision model). While the agents keep one model (Default, as every agent starts) a look is one
// call, however many rules watch the camera: no agent costs a call of its own (owner, 2026-12-20: "without
// increasing AI calls and cost"). In it each sub-agent's rule is its own entry, judged on its own words alone
// (buildPrompt). An agent given another model adds a call for the cameras it watches. A look with no rule (Analyze now
// on a camera no rule watches) is one call to the default model.
function callGroups(cam, rules) {
  if (!rules.length) return [{ model: '', rules: [] }];
  const by = new Map(), fallback = siteSettings(cam.siteId).openrouter.model;
  for (const r of rules) { const m = agentModel(r) || fallback; (by.get(m) || by.set(m, []).get(m)).push(r); }
  return [...by].map(([model, list]) => ({ model, rules: list }));
}

// One call of a look, for the sub-agents of the rules it carries (rules: theirs, of one model): the frame with their
// rules' zones outlined and tinted and the server's detections boxed and named (image, drawZones; boxed: the kinds of
// boxes on it, for the legend), the call's video (the look's clip: lookClip; for the theft rules of a look made
// because a shopper left, that shopper's track in its place: trackSheet), and what is for those rules only: the bank
// note close-up and the cash paths when a cash rule is among them (trackOf), the POS transactions for a rule about
// the register (posText), the person tracker's times (not when every rule is about something with nobody in view:
// fire, a spill), and the look's reason when it is about one of them (hintFor: said with the rules it is about when
// the call carries others too). License plates are never asked for: the server's plate reader reads them
// (readPlates). The sub-agents' numbers (subOf) and the site's outcomes (noteOutcome) count it, and when a provider
// refuses it for a rate limit its agents rest (agentOf). Resolves the answer: { rules, r (the reply), usage, model,
// close, strip (the clip, when it was the call's video), sheet (the person's track, when that was), sent (the request
// as it went, for a compared model: shadowLook), ms }.
const REPLY_PER_PICTURE = 250;
// Why a reply could not be read, for its error: cut off at the call's reply limit (finish 'length': openrouter.js
// send, from every provider), or no JSON in it.
const unread = ({ finish }, limit) => finish === 'length' ? `cut off at the reply limit of ${limit} tokens` : 'not JSON';
async function askAgents(cam, { model, rules }, { image, t, hint, cue, moved, history, close, clip, sheet, boxed }) {
  const groups = zoneGroups(rules, cam.id);
  const cash = rules.some(r => trackOf(r)), closeUp = cash ? close : null, track = rules.some(sheetFor) ? sheet : null;
  const shown = track ? null : clip; // the call's video is the track, else the clip
  const about = rules.map((r, i) => hintFor(r, hint, cue) ? `R${i + 1}` : '').filter(Boolean);
  const why = !about.length ? '' : about.length < rules.length ? `${hint} (this reason is about ${about.join(', ')} only: it says nothing for or against the other rules)` : hint;
  const mine = rules.map(r => subOf(r.id, cam.id)), began = Date.now();
  for (const s of mine) s.busy++;
  calling.set(cam.siteId, (calling.get(cam.siteId) || 0) + 1);
  const told = [!rules.length || rules.some(r => ruleGuide(r)?.people !== false) ? peopleText(cam.id, groups) : '', cash ? cashText(cam.id) : '', cash ? watchText(cam.id) : '', boxed ? legend(boxed, !!shown?.marked, !!shown?.items) : ''].filter(Boolean).join('\n');
  const sent = {
    siteId: cam.siteId, camId: cam.id, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: buildPrompt(cam, rules, history, why, groups, moved, closeUp?.region, told, shown, posText(cam, rules, t), track) }],
    images: [image, closeUp?.jpeg].filter(Boolean), video: (track || clip).video, json: true,
    // No thinking: the alerts of this look are sent the moment its reply is in.
    think: false,
    // Each rule's evidence needs room: never let the reply be cut off before the last rule, nor before what the
    // close-up and the video show (REPLY_PER_PICTURE each: a three-picture look was cut off at 900 tokens).
    maxTokens: Math.max(siteSettings(cam.siteId).openrouter.maxTokens || 0, 500 + rules.length * 90 + (closeUp ? 2 : 1) * REPLY_PER_PICTURE)
  };
  try {
    const reply = await chat({ ...sent, model: model || undefined }), { text, usage, model: used } = reply;
    // A reply that cannot be read (cut off, not JSON) is a failed call, never a look that saw nobody.
    let r;
    try { r = parseJson(text); } catch { throw new Error(`The AI reply could not be read (${unread(reply, sent.maxTokens)})`); }
    noteOutcome(cam.siteId, true);
    const ms = Date.now() - began;
    for (const s of mine) Object.assign(s, { runs: s.runs + 1, lastAt: Date.now(), lastError: '', avgMs: s.avgMs ? Math.round(s.avgMs * 0.8 + ms * 0.2) : ms });
    return { rules, r, usage, model: used, asked: model, close: closeUp, strip: shown, sheet: track, sent, ms };
  } catch (e) {
    noteOutcome(cam.siteId, false, e.message);
    for (const s of mine) Object.assign(s, { errors: s.errors + 1, lastAt: Date.now(), lastError: e.message });
    const stats = statsOf(cam.siteId); stats.lastError = `${cam.name}${rules.length ? ` (${rules.map(x => x.name).join(', ')})` : ''}: ${e.message}`; stats.lastErrorAt = Date.now();
    console.warn('[ai]', cam.name, e.message);
    if (rateLimited(e)) for (const x of rules) agentOf(x.id).restUntil = Date.now() + RATE_LIMIT_REST;
    throw e;
  } finally { for (const s of mine) s.busy--; calling.set(cam.siteId, calling.get(cam.siteId) - 1); }
}

// Whether the reason for a look (a tracker's cue, the POS feed, the cash tracker) is about a rule, so that its
// sub-agent is told it: a cue of the person tracker, for the rules about that cue (ruleCues); the POS feed's ('pos'),
// for the rules about the register (pos.js aboutRegister); the cash tracker's (no cue), for the rules whose cash it
// follows (trackOf); one of the looks on cues (arrive, vehicle, object, scene), for the rules that ask for it (asksFor).
const hintFor = (rule, hint, cue) => !!hint && (cue === 'pos' ? aboutRegister(rule) : cue ? asksFor(rule, { kind: cue }) : !!trackOf(rule));

// One call's answer read (analyze): the verdicts on its rules, and the objects it gave. An object's rules are kept
// only for rules the look matched: a verdict's confidence is how sure the model is of its answer, so a sure "no" (0.7,
// 0.9) is no reason to mark anyone. Marking on those tied a customer to the shoplifting rule on most looks, and an
// alert's clip then drew a box where that customer had stood a look before (MOBIL, 2026-12-18). The screens mark only
// such objects, and only while their rule is on (ruleMarks in public/js/core.js). Tracked objects (cash for the cash
// rule) are marked whenever they are visible, whatever the verdict, under the rule's label, and followed between looks
// (track.js: followed). held: a theft rule's match whose item the model still saw in a hand after the frame, in the
// look's video (inHandAfter): carried, not hidden, so it is no match and no alert (lookClip); kept to count them.
// taken: whether the model saw a theft rule's item being taken from its place (true, false; none: it did not say).
// outside: a match of a rule bound to its zones on the camera (boundZones) whose evidence the model marked is all
// outside them: no match and no alert; kept to count them. An object outside them is not tied to the rule.
// reviewed: a theft rule's match from a call whose video was a person's track (trackSheet): the sequence was judged.
function verdictsOf({ rules, r, strip, sheet }) {
  const verdicts = [];
  for (const m of Array.isArray(r.rules) ? r.rules : []) {
    const rule = findRule(rules, m?.id);
    if (!rule || verdicts.some(v => v.rule === rule)) continue;
    const matched = truthy(m.matched), held = matched && !!strip && asksHeld(rule) && truthy(m.inHandAfter);
    verdicts.push({ rule, matched: matched && !held, ...(held && { held }), ...(matched && !held && sheet && sheetFor(rule) && { reviewed: true }), ...(asksHeld(rule) && m.taken != null && { taken: truthy(m.taken) }), confidence: conf(m.confidence), evidence: String(m.evidence || m.reason || ''), summary: String(m.summary || '') });
  }
  return verdicts;
}
function readAnswer({ rules, r, close, strip, sheet }, camId) {
  const verdicts = verdictsOf({ rules, r, strip, sheet });
  const likely = new Set(verdicts.filter(v => v.matched).map(v => v.rule.id));
  const trackRules = rules.filter(tracks), followed = new Set();
  // The tracked label (cash) and its rule, for the bank notes of the close-up.
  const cashRule = trackRules[0], cashTrack = trackOf(cashRule || rules.find(x => trackOf(x)));
  // The reply's boxes, read as the model gave them: [x, y, w, h], or corners (normBox, cornerBoxes).
  const given = (Array.isArray(r.objects) ? r.objects : []).slice(0, 20), corners = cornerBoxes(given.map(o => o?.box));
  const objects = given.map(o => {
    const obj = {
      // A plate a model gives unasked is not kept: the server's plate reader reads them (readPlates).
      label: String(o.label || 'object').toLowerCase(), attributes: String(o.attributes || ''),
      box: normBox(o.box, corners),
      rules: [...new Set((Array.isArray(o.rules) ? o.rules : []).map(id => findRule(rules, id)).filter(x => x && likely.has(x.id) && ruleActions(x)?.mark !== 'none').map(x => x.id))]
    };
    const tr = obj.box && trackRules.find(x => trackOf(x).match.test(obj.label));
    if (tr) { obj.label = trackOf(tr).label; if (!obj.rules.includes(tr.id)) obj.rules.push(tr.id); followed.add(obj); }
    return obj;
  });
  // The bank notes the model found in the close-up, back on the frame, as the cash rule's marks (followed like any
  // other). They take the place of the cash the model marked on the first picture inside the close-up's part.
  const bills = !close || !cashTrack ? [] : (Array.isArray(r.banknotes) ? r.banknotes : []).slice(0, BANKNOTES_MAX), billCorners = cornerBoxes(bills.map(b => b?.box));
  const notes = bills.map(b => ({ b, box: normBox(b?.box, billCorners) })).filter(n => n.box && n.box[2] > 0 && n.box[3] > 0)
    .map(({ b, box }) => ({ label: cashTrack.label, attributes: [b.in, b.attributes].filter(x => x && typeof x === 'string').join(': ').slice(0, 200), box: toFrame(box, close.region), rules: cashRule ? [cashRule.id] : [] }));
  if (notes.length) {
    for (let i = objects.length - 1; i >= 0; i--) if (objects[i].box && cashTrack.match.test(objects[i].label) && centerIn(objects[i].box, close.region)) objects.splice(i, 1);
    for (const n of notes) { objects.push(n); if (cashRule) followed.add(n); }
  }
  for (const rule of rules) {
    const zones = boundZones(rule, camId), v = zones && verdicts.find(x => x.rule === rule);
    if (!zones) continue;
    let tied = 0, inside = 0;
    for (const o of objects) {
      if (!o.box || !o.rules.includes(rule.id)) continue;
      tied++;
      if (inZones(o.label, o.box, zones)) inside++; else o.rules = o.rules.filter(id => id !== rule.id);
    }
    if (v?.matched && tied && !inside) { v.matched = false; v.outside = true; }
  }
  return { verdicts, objects, followed, description: String(r.description || ''), people: Number(r.people) || 0, vehicles: Number(r.vehicles) || 0, tags: (Array.isArray(r.tags) ? r.tags : []).map(x => String(x).toLowerCase()).slice(0, 20) };
}
// What kind of thing an object is, to find the same one in the answers of a look's calls: a person or a vehicle by any
// of the names models give them, else its label.
const kindOf = label => PERSON.test(label) ? 'person' : VEHICLE.test(label) ? 'vehicle' : label;

// The look, made by the camera's sub-agents (rules: their rules, the camera's rules that are active now; onFrame leaves
// out those whose agent rests after a rate limit, and a look made again asks only those whose call failed), in as few
// calls as their agents' models allow (callGroups: one while they share a model), all at the same time (askAgents).
// The answers make the look's one observation and its alerts.
// hint: why the camera is looked at now (onFrame: a tracker's cue, the POS feed), told to a call when it is about one
// of its rules (hintFor).
// moved: where the picture changed since the last look (onFrame), for the prompt.
// t: when the frame was taken (onFrame sends the frame of the strongest movement, which is not the newest one).
// still: the frame is the camera's still picture, with nothing moving in it (onFrame: the still look).
// present: someone may be at the cash (onFrame), for the bank note close-up (cashCloseUp); Analyze now always is.
// cue: the person tracker's cue that asked for the look ('dwell', 'fall', 'scuffle', 'conceal'), kept on the
// observation (its `cue`), so how often each one led to a rule match can be counted afterwards.
// eventAt: when the camera's motion event the frame is part of began (onFrame), 0 for none. With the people the person
// tracker follows it dates the incident, so an alert's clip starts there (incidentStart, clips.js clipBefore).
// Resolves { observation, alerts, failed }: failed, the sub-agents whose call failed ({ rule, error }), whose rules the
// look has no verdict on. When every call failed it throws the first one's error, with failed on it.
// The look's picture, stored for its observation and alerts. One that cannot be stored (a full disk) leaves them
// without a picture ('') and never without the look: its AI answer is in, and paid for.
const keepFrame = (cam, t, jpeg) => { try { return saveFrame(cam, t, jpeg); } catch (e) { console.error('[ai] a look\'s picture could not be stored:', e.message); return ''; } };
// An observation into the store (a look's, or a record of the server's own detectors: localRecord), and to the browsers.
function keepObs(obs) {
  observations.items.unshift(obs);
  // The site's cap: its oldest observations beyond it go (counted only once the whole store is past the cap).
  const max = siteSettings(obs.siteId).analysis.maxObservations || 20000;
  if (observations.items.length > max) { let n = 0; observations.items = observations.items.filter(o => o.siteId !== obs.siteId || ++n <= max); }
  saveObs();
  broadcast('observation', obs);
}
// ---------- compare a model (shadow looks) ----------
// Settings → AI models → Compare a model (settings.analysis.shadowModel): a look's request, the same prompt and the
// same pictures, also goes to that model, and its verdicts are kept beside the real ones (db.js siteShadow, the last
// SHADOW_KEEP of the site). Nothing comes of its answer: no observation, no alert, no notification, and the AI
// failure watch does not count it; its calls are in the AI usage like any call. One at a time per site, and only a
// model that is free: a look that comes while the last one is still being answered is not compared, so a slow model
// never falls behind the cameras. A look of several calls (agents on different
// models) is compared on its first call that asked another model than this one. The request is the same, video and
// all, so only a model that takes video is compared (openrouter.js videoGap).
// A row: { t, camId, frame, model, ms, other, otherMs, rules: [{ id, name, a: [matched, confidence], b: the other
// model's }], agree (every rule matched for both or for neither) } or, when the other model failed, error.
const SHADOW_KEEP = 300, shadowing = new Set();
function shadowLook(cam, answers, obs) {
  const set = siteSettings(cam.siteId), other = set.analysis.shadowModel;
  const a = other && !videoGap(cam.siteId, other) && answers.find(x => x.rules.length && (x.asked || set.openrouter.model) !== other);
  if (!a || shadowing.has(cam.siteId)) return;
  shadowing.add(cam.siteId);
  const began = Date.now(), mine = verdictsOf(a), pair = v => v ? [v.matched, v.confidence] : [false, 0];
  const keep = (theirs, error = '') => {
    const rules = a.rules.map(r => ({ id: r.id, name: r.name, a: pair(mine.find(v => v.rule === r)), ...(theirs && { b: pair(theirs.find(v => v.rule === r)) }) }));
    const list = siteShadow(cam.siteId);
    list.unshift({ t: obs.t, camId: cam.id, frame: obs.frame, model: a.model || a.asked || set.openrouter.model, ms: a.ms, other, otherMs: Date.now() - began, ...(error ? { error: error.slice(0, 300) } : { agree: rules.every(r => r.a[0] === r.b[0]) }), rules });
    if (list.length > SHADOW_KEEP) list.length = SHADOW_KEEP;
    saveDb(5000);
  };
  chat({ ...a.sent, model: other }).then(reply => {
    let r;
    try { r = parseJson(reply.text); } catch { return keep(null, `The reply could not be read (${unread(reply, a.sent.maxTokens)})`); }
    keep(verdictsOf({ ...a, r }));
  }, e => keep(null, e.message)).catch(e => console.warn('[ai] compare', cam.name, e.message)).finally(() => shadowing.delete(cam.siteId));
}
// The site's compared looks, for Settings: the model compared now, the rows (newest first), and over the rows of
// that model: how many were compared, failed and agreed, and each model's average and slowest answer in ms.
export function shadowReport(siteId) {
  const model = siteSettings(siteId).analysis.shadowModel, rows = siteShadow(siteId), mine = rows.filter(x => x.other === model), ok = mine.filter(x => !x.error);
  const avg = k => ok.length ? Math.round(ok.reduce((n, x) => n + x[k], 0) / ok.length) : 0, max = k => ok.reduce((n, x) => Math.max(n, x[k]), 0);
  return { model, rows, looks: mine.length, failed: mine.length - ok.length, agreed: ok.filter(x => x.agree).length, ms: { avg: avg('ms'), max: max('ms') }, otherMs: { avg: avg('otherMs'), max: max('otherMs') } };
}

// What a match of a rule about taking merchandise lacks: how many of the two that watch for it did not see the item
// being taken from its place. The owner's shoplifting rule needs both acts on the camera, taking and hiding
// (2026-12-21: "Only track the merchandise items that take from any shelf, aisle or cooler"; of some 25 shoplifting
// alerts looked at on AMOCO that day none clearly showed an item leaving a shelf: a customer walking in, hands in
// their own pockets, their own cup or phone, the cashier bagging a sale). The AI says whether it saw that (taken; it
// says nothing: that counts for it); the server's item tracker follows only what it saw being taken (track.js
// itemTaken), and is left out where it cannot say (not running on the camera, its models not there). None lacking:
// the alert, with the item marked in its clips; one: a check (alert.unseen 'item'); both: no match and no alert.
const untaken = (cam, t, v, objects, d) => (v.taken === false ? 1 : 0)
  + (trackPlan(cam, d)?.items && goodsReady() && itemTaken(cam.id, t, objects.filter(o => o.box && o.rules.includes(v.rule.id) && PERSON.test(o.label)).map(o => o.box)) === false ? 1 : 0);
// Whether a rule's match was taken back (held, untaken, outside, attended): no match and no alert, counted as one.
const vetoed = v => !!(v.held || v.untaken || v.outside || v.attended);

// video: the look's video and track when they are made already ({ clip, sheet }: a look whose calls failed, made again
// with its own frame); the result has them, and so has the error of a look whose every call failed.
export async function analyze(cam, jpeg, { manual = false, rules = rulesFor(cam), hint = '', moved = '', t = Date.now(), still = false, present = false, cue = '', eventAt = 0, video = null } = {}) {
  const det = camDetect(cam), started = Date.now(), failed = [];
  // A call whose model takes no video is not made (openrouter.js videoGap): its rules fail with the reason, and with
  // no call left there is no look.
  const parts = callGroups(cam, rules).filter(p => {
    const gap = videoGap(cam.siteId, p.model);
    if (!gap) return true;
    const error = noVideo(`The ${gap}`);
    for (const r of p.rules) Object.assign(subOf(r.id, cam.id), { lastAt: Date.now(), lastError: error.message });
    failed.push(...(p.rules.length ? p.rules : [null]).map(rule => ({ rule, error })));
    return false;
  });
  if (!parts.length) throw Object.assign(failed[0].error, { failed });
  // Each call's frame has its rules' zones outlined and tinted and what the server's own detectors found in it boxed
  // and named (lookDrawn: for every rule; with the site's marks off, the cash watch's alone on a cash rule's call); the
  // stored frame stays clean. The bank note close-up (cashCloseUp), the look's video (lookClip, with the same marks on
  // its moments: markStrip; without it there is no look: it rejects with the reason) and, for a shopper who left,
  // their track (trackSheet) are made meanwhile, once for the look.
  // found: the detector's objects in the frame (one run per frame: objectsIn), waited for MARKS_WAIT_MS at most.
  const found = detectorReady() ? await Promise.race([objectsIn(jpeg).catch(() => null), sleep(MARKS_WAIT_MS).then(() => null)]) : null;
  const drawn = lookDrawn(cam, rules, t, found), boxesOf = p => marksOn(cam) || p.rules.some(r => trackOf(r)) ? drawn.marks : [];
  const making = video || Promise.all([lookClip(cam, rules, jpeg, t, incidentStart(cam.id, t, eventAt)), trackSheet(cam, rules, t, hint, cue).catch(e => { console.warn('[ai] person track', cam.name, e.message); return null; })]).then(([clip, sheet]) => ({ clip, sheet }));
  const [close, made, ...images] = await Promise.all([cashCloseUp(cam, rules, jpeg, t, manual || present), making, ...parts.map(p => drawZones(jpeg, zoneGroups(p.rules, cam.id), boxesOf(p)))]);
  const { clip, sheet } = made;
  sawPeople(cam, t);
  const history = recentObs(cam.id);
  const answers = (await Promise.allSettled(parts.map((p, i) => askAgents(cam, p, { image: images[i], t, hint, cue, moved, history, close, clip, sheet, boxed: boxesOf(p).length ? drawn.kinds : null }))))
    .flatMap((x, i) => {
      if (x.status === 'fulfilled') return [x.value];
      const error = x.reason instanceof Error ? x.reason : new Error(String(x.reason));
      failed.push(...(parts[i].rules.length ? parts[i].rules : [null]).map(rule => ({ rule, error })));
      return [];
    });
  if (!answers.length) throw Object.assign(failed[0].error, { failed, video: made });
  // The AI has seen the video: the camera's next look's begins where it ended (w.clipEnd: closeup.js videoSpec). A
  // look whose call failed leaves it, so the next video reaches back over what no call showed.
  const worker = workers.get(cam.id);
  if (worker && clip.end > (worker.clipEnd || 0)) worker.clipEnd = clip.end;
  const frame = keepFrame(cam, t, jpeg);
  // The look's scene (description, tags and the objects in view) is the answer of a call with a rule that matched,
  // else the first one's (a look is one call while the agents share a model). From the others come only what their
  // rules tie to themselves (evidence, the cash they follow), put on the scene's own object where it has the same one
  // (the same kind of thing, mostly in the same place). The counts are the highest any call gave: someone one of them
  // saw is there.
  const read = answers.map(a => readAnswer(a, cam.id)), scene = read.find(x => x.verdicts.some(v => v.matched)) || read[0];
  const objects = [...scene.objects], followed = new Set(scene.followed), verdicts = read.flatMap(x => x.verdicts);
  for (const x of read) if (x !== scene) for (const o of x.objects) {
    if (!o.rules.length) continue;
    const same = o.box && objects.find(y => y.box && kindOf(y.label) === kindOf(o.label) && overlap(y.box, o.box) > 0.5);
    if (!same) { objects.push(o); if (x.followed.has(o)) followed.add(o); continue; }
    for (const id of o.rules) if (!same.rules.includes(id)) same.rules.push(id);
    if (x.followed.has(o)) { same.label = o.label; followed.add(same); }
  }
  // The AI's boxes of people, vehicles and bags, as large as the detector found them in the same frame (look-marks.js
  // fitBoxes: a model's box is often loose); the cash it marked keeps its own box (no detector of the server boxes it).
  fitBoxes(objects.filter(o => !followed.has(o)), found, label => PERSON.test(label) ? 'person' : VEHICLE.test(label) ? 'vehicle' : BAG.test(label) ? 'bag' : '', label => label === 'person' ? 'person' : VEHICLES.has(label) ? 'vehicle' : BAGS.has(label) ? 'bag' : '');
  // A rule that is "nobody in its zone for a time" (formOf: empty) is the AI's to judge only where the server does
  // not measure it (aiRules: the detector not running, or words that ask for more than the empty zone). There it
  // cannot be met while the detector finds a person standing in that zone in this very frame (owner, 2026-12-21: an
  // unattended counter alert with the clerk at the counter): such a match is no match and no alert (attended),
  // whatever the model saw.
  const standing = (found || []).filter(o => o.label === 'person').map(o => o.box);
  for (const v of verdicts) if (v.matched && formOf(v.rule)?.by === 'empty' && standing.some(b => standsIn(b, v.rule.zones?.[cam.id]))) { v.matched = false; v.attended = true; }
  // A rule about people that is bound to its zones on the camera (boundZones) is met only by someone in them. The
  // model's own boxes tied to it were held to them in readAnswer; here the match it gave no such box for: with people
  // in the picture (the model's boxes of people and the detector's, in this very frame) and none of them standing in
  // the rule's zones, it is no match and no alert (outside), whatever the model wrote (owner, 2026-12-21: "Prevent AI
  // analysis and alerts for detections outside configured zones"). With no person boxed by either, the detector veto
  // below decides (a check).
  for (const v of verdicts) {
    const zones = v.matched && needsPerson(v.rule) && boundZones(v.rule, cam.id);
    if (!zones) continue;
    const people = [...objects.filter(o => o.box && PERSON.test(o.label)).map(o => o.box), ...standing];
    if (people.length && !people.some(b => standsIn(b, zones))) { v.matched = false; v.outside = true; }
  }
  // A match of a rule about taking merchandise (asksHeld) that neither the AI (taken) nor the item tracker saw an item
  // being taken for is no match and no alert (untaken; one of the two: a check, below). Not one that judged a person's
  // track (reviewed): hiding an item seen over the sequence is a check without the taking too (owner, 2026-12-22:
  // "Implement person track video analysis like Spacture", which flags the gesture; as a check, never an alert).
  const noItem = new Map(verdicts.filter(v => v.matched && asksHeld(v.rule)).map(v => [v.rule, untaken(cam, t, v, objects, det)]));
  for (const v of verdicts) if (noItem.get(v.rule) > 1 && !v.reviewed) { v.matched = false; v.untaken = true; }
  // The person of a match the AI tied nobody to (track.js incidentPeople says who), in the rule's zones when it is
  // bound to some: tied to the rule here, so the alert's picture boxes them and its clips follow them as the incident's
  // (noteIncident below), as when the model ties them itself. Not for a rule whose marks the operator worded.
  for (const v of verdicts) {
    const { rule } = v, mark = ruleActions(rule)?.mark, people = objects.filter(o => o.box && PERSON.test(o.label)), zones = boundZones(rule, cam.id);
    if (!v.matched || !needsPerson(rule) || (mark && mark !== 'auto') || people.some(o => o.rules.includes(rule.id))) continue;
    for (const box of incidentPeople(cam.id, t, `${v.summary} ${v.evidence}`, people.map(o => o.box), { staff: !asksHeld(rule) })) {
      if (zones && !standsIn(box, zones)) continue;
      const o = people.find(x => x.box === box);
      if (o) o.rules.push(rule.id); else objects.push({ label: 'person', attributes: '', box, rules: [rule.id] });
    }
  }
  // The cash the AI marked, checked by the server's own bank note model on the same frame (cash-watch.js cashScores,
  // while the cash watch is on): a mark that does not look like bank notes to it (under CASH_MARK_MIN) is dropped, so
  // it is neither drawn nor followed (a touchscreen and a black thing on the counter were marked as cash for a whole
  // alert clip: MOBIL, COUNTER-REG01, 2026-12-20). The verdicts stay the AI's own.
  const marked = siteSettings(cam.siteId).analysis.cashWatch === false ? [] : objects.filter(o => followed.has(o));
  const like = await cashScores(jpeg, marked.map(o => o.box));
  if (like) {
    const no = marked.filter((o, i) => !(like[i] >= CASH_MARK_MIN));
    for (const o of no) { objects.splice(objects.indexOf(o), 1); followed.delete(o); }
    if (no.length) noteDropped(cam.id, no.length);
    if (like.some(v => v >= CASH_SURE)) noteSeen(cam.id, t); // bank notes to the model: they count for a minute (noCashSeen)
  }
  const obs = {
    id: uid('o_'), t, camId: cam.id, siteId: cam.siteId, frame, model: [...new Set(answers.map(a => a.model).filter(Boolean))].join(', '), ms: Date.now() - started, manual, ...(still && { still: true }), ...(cue && { cue }), ...(close && { closeUp: close.region }), ...(sheet && { track: sheet.who }),
    description: scene.description, people: Math.max(...read.map(x => x.people)), vehicles: Math.max(...read.map(x => x.vehicles)),
    objects, tags: [...new Set([scene, ...read].flatMap(x => x.tags))].slice(0, 20),
    tokens: answers.reduce((n, a) => n + (a.usage?.total_tokens || 0), 0),
    rules: verdicts.filter(v => v.matched || vetoed(v) || v.confidence >= 0.3).map(v => ({ id: v.rule.id, matched: v.matched, confidence: v.confidence, ...(v.held && { held: true }), ...(v.untaken && { untaken: true }), ...(v.outside && { outside: true }), ...(v.attended && { attended: true }) }))
  };
  keepObs(obs);
  shadowLook(cam, answers, obs);
  // The look's marks, for the tracker and the alert clips (track.js): the tracked ones (cash) are followed, and one of
  // a thing that stays where it is (rules-catalog.js still: flames, a spill, a bag left behind) is held in the clips.
  const stays = o => !PERSON.test(o.label) && o.rules.some(id => ruleGuide(rules.find(r => r.id === id))?.still);
  noteLook(cam.id, jpeg, t, objects.filter(o => o.rules.length).map(o => ({ ...o, track: followed.has(o), ...(!followed.has(o) && stays(o) && { still: true }) })), tillZonesOf(cam, rulesFor(cam)));

  // Rule matches -> alerts (with per-rule, per-camera cooldown), each raised and sent at once, from the rule's minimum
  // confidence only (minOf): a match below it raises nothing. A sure match of a rule about people in whose frame the
  // detector finds no person, in the rule's zones when it is bound to some (unseenBy), and one of a rule that follows cash where the server's bank note model
  // saw no bank notes (noCashSeen), or a theft whose item was not surely seen being taken (untaken), is a check instead
  // (checkDue): a quiet alert to look at.
  const alerts = [], nobody = await unseenBy(cam, jpeg, verdicts, objects, det);
  const noCash = await noCashSeen(cam, jpeg, t, verdicts, objects, !!like && marked.some((o, i) => like[i] >= CASH_SURE));
  const site = db.sites.find(s => s.id === cam.siteId), began = incidentStart(cam.id, t, eventAt);
  let closeFrame = null; // the close-up, kept with an alert of the cash rule (the alert page shows it)
  let trackFrame = null; // the person's track sheet, kept with an alert of a theft rule (the same)
  for (const v of verdicts) {
    const { rule } = v, act = ruleActions(rule);
    const quiet = !(v.confidence >= minOf(rule, det)), unseen = v.matched && !quiet && (nobody.has(rule) ? true : noCash && trackOf(rule) ? 'cash' : noItem.get(rule) ? 'item' : false);
    const outcome = !v.matched || act?.alert === false ? '' // alert: false = the rule only marks
      : unseen ? (checkDue(rule, cam.id, t) ? 'checks' : '')
      : !quiet ? (!coolsDown(rule, cam.id, t) ? 'alerts' : 'cooled') : '';
    // The rule's detection funnel on this camera today (Reports): what the look saw and what came of it.
    countLook(cam.siteId, cam.id, rule.id, ['looks', obs.people > 0 && 'people', cue && `cue:${cue}`, (v.matched || vetoed(v)) && 'matched', v.held && 'held', v.untaken && 'untaken', (v.outside || v.attended) && 'outside', unseen && 'unseen', outcome].filter(Boolean));
    if (v.matched) subOf(rule.id, cam.id).matches++; // the sub-agent's matches (aiStatus)
    // The incident's people, for the alert clips: those the AI tied to the rule are followed there by the person
    // tracker and drawn as the rule's (track.js noteIncident); also for a match in the alert's cooldown, whose clips
    // may still be recording.
    if (outcome) noteIncident(cam.id, t, rule.name, objects.filter(o => o.box && o.rules.includes(rule.id) && PERSON.test(o.label)).map(o => o.box));
    if (outcome !== 'alerts' && outcome !== 'checks') continue;
    if (close && trackOf(rule)) closeFrame ||= { frame: keepFrame(cam, t, close.jpeg), box: close.region };
    if (sheet && sheetFor(rule)) trackFrame ||= { frame: keepFrame(cam, t, sheet.jpeg), who: sheet.who, frames: sheet.frames, seconds: Math.round(sheet.seconds) };
    const check = outcome === 'checks', notify = check ? quietNotify(act?.notify) : act?.notify;
    const a = makeAlert({ cam, t, frame, severity: check ? 'info' : rule.severity, title: rule.name, summary: brief(v.summary || v.evidence || obs.description), confidence: v.confidence, ruleId: rule.id, objects, notify, began, check, unseen, ...(close && trackOf(rule) && { closeUp: closeFrame }), ...(sheet && sheetFor(rule) && { track: trackFrame }) });
    alerts.push(a);
    notifyAlert(a, cam, site, jpeg, notify).catch(e => console.warn('[notify]', e.message));
  }
  return { observation: obs, alerts, failed, video: made };
}

// Manual "Analyze now" from the UI: one look per camera, whoever asks. Users who press it for the same camera at the
// same moment (or within MANUAL_REUSE_MS of its answer) all get that one look's result; its observation reaches
// every other browser as an event, like any look's. It asks about every rule of the camera but an empty zone's the
// server measures there (aiRules: one picture cannot show how long nobody has been in the zone).
export const analyzeNow = cam => once(`look:${cam.id}`, async () => { const { video, ...result } = await analyze(cam, await latestFrame(cam, { width: camDetect(cam).frameWidth }), { manual: true, rules: aiRules(cam, rulesFor(cam), false) }); return result; }, MANUAL_REUSE_MS); // without the look's video: the result goes to the browser

// Seconds between two looks at a camera, at most: its interval (camDetect).
const camIntervalSec = cam => camDetect(cam).intervalSec;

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

// Whether the person check applies to a camera now (stage 1b), and what it looks for: null when it does not (the
// site has it off, the camera is analyzed continuously, or one of its active rules can be met with nobody in view:
// fire, a spill, a bag left behind, an unattended counter, a rule of the operator's own that is not about vehicles),
// else { vehicles }: a vehicle counts as much as a person (a rule about vehicles has the camera ticked).
function checkPlan(cam, d = camDetect(cam), rules = rulesFor(cam)) {
  if (!d.personCheck || !d.motionGate || !rules.length) return null;
  let vehicles = false;
  for (const r of rules) {
    if (ruleActions(r)?.plates === true) vehicles = true;
    else if (ruleGuide(r)?.needs !== 'person') return null;
  }
  return { vehicles };
}
// Whether the person tracker runs on a camera now (stage 1c), and which of its cues get the camera a look at once:
// null when it does not (the site has it off, or every active rule is about something with nobody in view: fire, a
// spill; rules-catalog.js `people: false`), else { cues, pose, items }: cues, a Set of 'dwell' (a long stay:
// loitering, waiting), 'fall', 'scuffle', 'conceal' (a hand from reaching out to the body, an item gone out of sight
// at a bag or the body: shoplifting), 'run' (an item held or just hidden, moving fast) and 'pocket' (a hand from the
// register to the body, staff too: cash), from the built-in rules' guides (`cues`) and from the words of every rule
// (cuesIn); pose: the tracker's pictures ask the detector for the people's poses (for the conceal and pocket cues),
// items: and for the merchandise in their hands (the hands pass), only where a rule about taking merchandise watches
// (asksHeld): on a register camera a cash rule alone watches, what hands hold is the sale's or the clerk's own.
const CUE_WORDS = {
  dwell: /\b(loiter\w*|linger\w*|hang(s|ing)? (around|about|out)|dwell\w*|too long|(a )?long time|(more|longer|over) than \d+ ?(s|sec\w*|min\w*|h|hours?)|for \d+ ?(min\w*|h|hours?))\b/i,
  fall: /\b(falls?|fell|fallen|falling|collaps\w*|lying (on|down)|passed out|faint\w*|unconscious)\b/i,
  scuffle: /\b(fight\w*|violen\w*|assault\w*|punch\w*|shov\w*|attack\w*|scuffle\w*|brawl\w*|hit(s|ting)? (someone|somebody|a person|another|each other))\b/i,
  conceal: /\b(conceal\w*|shoplift\w*|steal\w*|stole\w*|theft|thie(f|ves)|pocket\w*|hid(e|es|ing|den) (an? |the )?(item|merchandise|product|goods)\w*)\b/i,
  run: /\b(grab[- ]and[- ]run|run(s|ning)? (off|away|out)|ran (off|away|out)|dash(es|ing)? (off|out)|flee\w*|fled|walk[- ]?outs?)\b/i,
  pocket: /\b(cash|money|banknotes?|bills|till|skim\w*|sweetheart\w*)\b/i
};
const cuesIn = text => Object.keys(CUE_WORDS).filter(k => CUE_WORDS[k].test(String(text || '')));
// The cues a rule is about: its built-in guide's and its own words' (none for a rule about something with nobody in
// view: fire, a spill). trackPlan's cues, and what tells the theft rules (the conceal cue: conceals) and the cash
// rules (the pocket cue: pockets).
const ruleCues = r => ruleGuide(r)?.people === false ? [] : [...(ruleGuide(r)?.cues || []), ...cuesIn(ruleActions(r)?.detect || r.prompt)];

// Looks on cues (stage 1d). cuesWanted: the camera's settings ask for it (on motion, the site's "The AI looks" on
// cues, the person tracker on); cueMode: and it is so now, the detector running and, for a camera a rule with a scene
// watches, the picture model there (detector.js cashReady, which asks for it). Else the camera is looked at on motion.
const cuesWanted = d => d.lookMode === 'cues' && d.motionGate && d.personTrack;
const cueMode = (cam, d = camDetect(cam), rules = rulesFor(cam)) => cuesWanted(d) && detectorReady() && (!rules.some(r => lookKinds(r).scene) || cashReady());
// What gets a rule an AI look there, besides the tracker's cues it is about (ruleCues), the cash watch and the POS
// feed: { arrive, vehicle, objects, scene, atRest } (rules-catalog.js says what each is). A built-in rule's from its
// guide; a rule of the operator's own gets a look when its subject comes into view (a vehicle for a rule about
// vehicles, as its reading says, else a person; both while it is not read yet) and at the picture at rest.
function lookKinds(r) {
  const g = ruleGuide(r), act = ruleActions(r), vehicles = act?.plates === true;
  return g ? { arrive: !!g.arrive, vehicle: !!g.vehicle || vehicles, objects: g.objects || [], scene: g.scene || '', atRest: !!g.atRest }
    : { arrive: !act || !vehicles, vehicle: !act || vehicles, objects: [], scene: '', atRest: true };
}
// Whether a rule asks for a look at a cue ({ kind, scene? }): one of the kinds above, or a tracker's cue it is about.
function asksFor(r, cue) {
  const k = cue.kind;
  if (k === 'left') return sheetFor(r); // the person track review's: a shopper left the view (leftCues)
  if (k !== 'arrive' && k !== 'vehicle' && k !== 'object' && k !== 'scene') return ruleCues(r).includes(k);
  const l = lookKinds(r);
  return k === 'arrive' ? l.arrive : k === 'vehicle' ? l.vehicle : k === 'object' ? l.objects.length > 0 : !!l.scene && (!cue.scene || l.scene === cue.scene);
}
// What the server decides of a rule on a camera by itself (local-rules.js), where the camera's looks are on cues:
// { by, covers, number, seconds, zones } or, for a rule a detector could decide but does not there, { why }; null for
// every other rule. covers 'all': the rule is that situation and nothing else, so the AI is not asked about it on
// this camera at all; 'part': the server alerts on that part and the AI still judges the rule at its looks. It hangs
// on the reading of the rule's own words (readRuleText local) and on what the decider needs on the camera: a number
// of people in the words (count), a zone marked for the rule (presence), the camera's staff area (unattended; its
// second form, nobody in the rule's zone for a time (empty: formOf), needs none).
// The empty form is the server's alone ('all', whatever the reading says of the rest), and on every camera the
// detector runs for, also one looked at on motion (localOf): its time cannot be seen in a look's pictures. MOBIL,
// which looks on motion, got the alert from the AI at 100 % the moment the clerk stepped out of the zone, with its
// rule asking for 5 minutes (2026-12-21, the first minutes of 1.0.91).
function localPlan(rule, cam) {
  const loc = formOf(rule); if (!loc) return null;
  const act = ruleActions(rule), read = act?.local, zones = rule.zones?.[cam.id] || [];
  const why = !act ? 'its text has not been read yet' : !read || read.covers === 'no' ? 'its words ask for more than the server can measure by itself'
    : loc.by === 'count' && !read.number ? 'its words give no number of people'
    : loc.by === 'presence' && !zones.length ? 'no zone is marked for it on this camera'
    : loc.by === 'unattended' && !cam.ai?.staffZones?.length ? 'this camera has no staff area marked' : '';
  return why ? { why } : { by: loc.by, covers: loc.by !== 'empty' && (loc.rest || read.covers !== 'all') ? 'part' : 'all', number: read.number, seconds: read.seconds, zones };
}
const localOf = (rule, cam, cueing) => { const p = localPlan(rule, cam); return p?.by && (cueing || (p.by === 'empty' && detectorReady())) ? p : null; };
// The rules of a camera the AI judges at its looks: all of them, but those the server decides wholly by itself there.
const aiRules = (cam, rules, cueing) => rules.filter(r => localOf(r, cam, cueing)?.covers !== 'all');

function trackPlan(cam, d = camDetect(cam), rules = rulesFor(cam)) {
  if (!d.personTrack) return null;
  const cues = new Set(); let any = false;
  for (const r of rules) {
    if (ruleGuide(r)?.people === false) continue;
    any = true;
    for (const c of ruleCues(r)) cues.add(c);
  }
  // On cues the tracker's pictures are every camera's: the cues, the rules decided on the server and the records come
  // from them, also where every rule is about something with nobody in view (a vehicle that arrives, a bag).
  return any || cuesWanted(d) ? { cues, pose: cues.has('conceal') || cues.has('pocket'), items: rules.some(asksHeld) } : null;
}
// The person tracker's frame (stage 1c): at most one every TRACK_MS (HELD_TRACK_MS while a shopper is in view where the
// item tracker runs, or a hand holds cash the cash tracker follows: track.js cashInHand), while the camera may have someone in view (a motion event, people the tracker follows, or a last look
// that saw someone not long ago), to the detector at a low priority (refused while it is busy: the next frame tries
// again). A cue the plan has (a rule is about it), in what such a rule watches on the camera (cueWatched: not one
// outside the marked zones a rule is bound to), becomes the reason for a look at once (w.urgent), unless one is
// owed already, made at the cue's own frame (w.urgentShot: the moment the hand reached the body, the outline lay
// down, the picture in which an item was first missing: one of w.trackShots). The people found and the items in
// their hands go to the live tiles too (the 'people' event: public/js/video.js draws them), the items also to the
// alert clips' marks (track.js noteItems).
// One tracker picture at a time per camera (w.tracking): the sharper poses can take a second, and the tracker must
// get its pictures in order. The staff area (camera.ai.staffZones) and the cash rules' zones (the pocket cue) go to
// the tracker with them (people.js follow opts).
// On cues (stage 1d, cueMode) the same picture also gives: the arrive cue, where a rule the AI judges asks for it (in
// those rules' bounding zones, when each of them has some); a vehicle that has arrived, a knife or a bat, the rules
// the server decides by itself and the camera's record (localWork); and every cue a rule asks for is kept for the
// next look, not only the first (askLook). On a camera that reads plates, its vehicles go to the plate reader
// (readPlates).
function trackPeople(cam, w, jpeg, at, d) {
  if (w.tracking || at - w.trackAt < ((w.itemsWanted && hasShoppers(cam.id, at)) || cashInHand(cam.id, at) ? HELD_TRACK_MS : TRACK_MS) || !detectorReady()) return;
  if (!w.eventAt && !hasPeople(cam.id, at) && !(w.inView && at - w.lastRun < INVIEW_TRACK_MS)) return;
  const rules = rulesFor(cam), plan = trackPlan(cam, d, rules); if (!plan) return;
  w.trackAt = at; w.tracking = true; w.itemsWanted = plan.items;
  const cueing = cueMode(cam, d, rules), ai = aiRules(cam, rules, cueing), arrivers = cueing ? ai.filter(r => lookKinds(r).arrive) : [];
  const opts = { staffZones: cam.ai?.staffZones || [], tillZones: tillZonesOf(cam, rules), pocket: plan.cues.has('pocket'), arrive: !arrivers.length ? null : arrivers.every(r => boundZones(r, cam.id)) ? arrivers.flatMap(r => boundZones(r, cam.id)) : [] };
  // The faint people (detector.js FAINT_SCORE) only keep the tracker's tracks (people.js), and the goods detector's things
  // (detector-worker.js, the hands pass) are the item tracker's: nothing else counts either (objects).
  detect(jpeg, CHECK_SCORE, { low: true, pose: plan.pose, hands: plan.items ? handsTurn(cam.id, at) : null, still: plan.items, faint: FAINT_SCORE }).then(all => sharpPoses(cam, w, all, at, plan)).then(all => {
    if (workers.get(cam.id) !== w) return; // the worker was taken down meanwhile
    const objects = Object.assign(all.filter(o => !o.faint && !o.goods), { aspect: all.aspect, width: all.width, height: all.height });
    if (readsPlates(cam)) readPlates(cam, objects, jpeg, at).catch(e => console.warn('[plates]', cam.name, e.message));
    // The tracker's pictures: the last TRACK_SHOTS, and where a person's track may be reviewed (sheetWanted) those of
    // the sheet's time and of the wait for the look that gets it.
    const keepMs = sheetWanted(cam, rules) ? TRACK.seconds * 1000 + LEFT_SHOT_MS : 0;
    if (all.width && all.height) w.shotSize = [all.width, all.height];
    w.trackShots.push({ t: at, jpeg }); while (w.trackShots.length > TRACK_SHOTS && w.trackShots[0].t < at - keepMs) w.trackShots.shift();
    // What a hand holds that the cash watch knows as something else (bank notes, a receipt, a card, a phone) is no merchandise.
    const things = plan.items ? notMoney(all.filter(o => isGoods(o.label)), watchNear(cam.id, at, TRACK_MS)) : [];
    const cues = followPeople(cam.id, all.filter(o => o.label === 'person'), at, objects.aspect, zoneGroups(rules, cam.id), things, { ...opts, gray: all.gray });
    // The people and their items, to the live tiles; once more with none when the last of them is gone, so the tiles
    // clear at once; the items to the clips' marks the same way.
    // things: the vehicles (with the plates read on them), bags and rule's objects the detector found, by name (look-marks.js).
    const marks = peopleMarks(cam.id, at), items = itemMarks(cam.id, at), seenThings = thingMarks(objects, thingOpts(cam, rules));
    if (marks.length) notePeople(cam.id, at, marks); // for the incidents in alert clips and the AI's pictures (track.js)
    if (marks.length || items.length || seenThings.length || w.drawn) broadcast('people', { camId: cam.id, t: at, people: marks, items, things: seenThings });
    w.drawn = marks.length + items.length + seenThings.length > 0;
    if (items.length || w.itemsDrawn) noteItems(cam.id, at, items);
    w.itemsDrawn = items.length > 0;
    const shotOf = c => (c.t && w.trackShots.find(s => s.t === c.t)) || { t: at, jpeg };
    if (cueing) cues.push(...localWork(cam, w, rules, ai, objects, cues, shotOf, at));
    else decideEmpty(cam, w, rules, objects, { t: at, jpeg });
    if (keepMs) cues.push(...leftCues(w, marks, at)); // after the tracker's own: what someone does counts before that someone left
    for (const c of cues) {
      // A fall is not asked of the AI for a rule whose falls the server alerts on by itself.
      if (!cueWatched(c.kind === 'fall' ? ai.filter(r => localOf(r, cam, cueing)?.by !== 'fall') : ai, cam.id, c)) continue;
      if (askLook(w, c, shotOf(c), cueing) && c.kind === 'left') { w.reviewed.get(c.key).left = true; sheetCount(cam.id).left++; }
      if (!cueing) break;
    }
  }, () => {}) // the detector refused or failed the picture: the next frame tries again
    .catch(e => console.warn('[track]', cam.name, e.message)).finally(() => { w.tracking = false; });
}

// A cue asks for a look at once (w.urgent: its reason, as the prompt says it; w.urgentShot: its frame and kind). While
// one waits already, the new one is dropped, or with more its reason is added to the one waiting (on cues: a person
// who came in is told once, so the cue must not be lost behind another).
// Whether the cue was taken (its reason is the waiting look's, or part of it).
function askLook(w, cue, shot, more = false) {
  if (!w.urgent) { w.urgent = cue.text; w.urgentShot = { t: shot.t, jpeg: shot.jpeg, cue: cue.kind }; }
  else if (more && !w.urgent.includes(cue.text)) w.urgent = `${w.urgent}; also ${cue.text}`.slice(0, ASK_MAX);
  else return false;
  w.cues++;
  return true;
}

// On cues, what one picture of the person tracker gives besides the tracker's own cues (objects: the detector's, of
// that picture; cues: the tracker's; shotOf: a cue's frame). Returns the cues it adds: a vehicle that has arrived and
// stays, a knife or a bat in view (the detector also takes tools and utensils for them: the AI decides). The rules the
// server decides by itself are decided here (localOf, local-rules.js decideLocal; a fall is the tracker's cue), and
// the camera's record is written (localRecord).
function localWork(cam, w, rules, ai, objects, cues, shotOf, at) {
  const st = w.local, facts = peopleFacts(cam.id, at), kinds = ai.map(lookKinds), out = [], now = shotOf({}); // now: this picture
  const mid = b => [b[0] + b[2] / 2, b[1] + b[3] / 2];
  const arrived = vehicleCue(st, objects.filter(o => VEHICLES.has(o.label)), at, where);
  if (arrived && kinds.some(k => k.vehicle)) out.push(arrived);
  const labels = new Set(kinds.flatMap(k => k.objects)), thing = labels.size && at - w.objectAt >= OBJECT_GAP_MS && objects.find(o => labels.has(o.label) && o.score >= SURE);
  if (thing) { w.objectAt = at; out.push({ kind: 'object', at: mid(thing.box), text: `the server's object detector saw what may be a ${thing.label} at the ${where(mid(thing.box))} of the picture (it also takes tools, utensils and other long things for one)` }); }
  const bags = objects.filter(o => BAGS.has(o.label)), staffZones = cam.ai?.staffZones || [], persons = objects.filter(o => o.label === 'person').map(o => o.box);
  for (const rule of rules) {
    const loc = localOf(rule, cam, true); if (!loc) continue;
    if (loc.by !== 'fall') { const m = decideLocal(st, rule.id, loc, { t: at, people: facts, bags, staffZones, persons }); if (m) localAlert(cam, rule, m, now, w.eventAt); continue; }
    for (const c of cues) { const m = c.kind === 'fall' && cueWatched([rule], cam.id, c) && fallMatch(rule.id, c, facts); if (m) localAlert(cam, rule, m, shotOf(c), w.eventAt); }
  }
  localRecord(cam, w, facts, objects, now);
  return out;
}
// The empty zone's pictures (local-rules.js empty: a rule that is "nobody in its zone for a time"). The person tracker
// takes a picture only while something moves or someone is in view, and an empty counter is neither: so on a camera
// such a rule is decided on, a frame goes to the detector every EMPTY_TICK_MS while the tracker took none for as long
// (at a low priority: refused while the detector is busy, the next frame tries again), and the rule is decided on what
// it finds, with the people the tracker still follows. So the time with nobody is measured over pictures the detector
// really looked at, and the alert's own picture is one of them. On every camera such a rule is decided on, however
// its looks are made (localOf).
const EMPTY_TICK_MS = 5000;
const emptyOf = (rule, cam) => { const loc = localOf(rule, cam, false); return loc?.by === 'empty' ? loc : null; };
function watchEmpty(cam, w, jpeg, at, rules) {
  if (w.tracking || w.emptyBusy || at - Math.max(w.trackAt || 0, w.emptyAt || 0) < EMPTY_TICK_MS || !rules.some(r => emptyOf(r, cam))) return;
  w.emptyAt = at; w.emptyBusy = true;
  detect(jpeg, CHECK_SCORE, { low: true }).then(objects => { if (workers.get(cam.id) === w) decideEmpty(cam, w, rules, objects, { t: at, jpeg }); }, () => {})
    .catch(e => console.warn('[empty]', cam.name, e.message)).finally(() => { w.emptyBusy = false; });
}
// A camera's empty-zone rules decided on one picture the detector looked at (objects: what it found there; shot: the
// picture): watchEmpty's, and the person tracker's on a camera looked at on motion (on cues localWork decides them
// with the other rules of the server's own).
function decideEmpty(cam, w, rules, objects, shot) {
  const facts = { t: shot.t, people: peopleFacts(cam.id, shot.t), persons: objects.filter(o => o.label === 'person').map(o => o.box) };
  for (const rule of rules) { const loc = emptyOf(rule, cam), m = loc && decideLocal(w.local, rule.id, loc, facts); if (m) localAlert(cam, rule, m, shot, w.eventAt); }
}
// A rule the server decided by itself matched on a camera (m: local-rules.js: { confidence, summary, boxes, objects };
// shot: its picture): the rule's alert, raised and sent at once, as a look's is (analyze), out of the rule's cooldown
// and unless its words say not to alert. The rule's minimum confidence holds here as for the AI's answers (minOf):
// m.confidence is the detector's score of what it saw (local-rules.js sure), and a match below the rule's minimum
// raises nothing. The funnel counts it (Reports: local, and alerts or cooled; below the minimum, local alone).
function localAlert(cam, rule, m, shot, eventAt) {
  const act = ruleActions(rule);
  if (act?.alert === false) return;
  if (!(m.confidence >= minOf(rule, camDetect(cam)))) { countLook(cam.siteId, cam.id, rule.id, ['local']); return; }
  const cooled = coolsDown(rule, cam.id, shot.t);
  countLook(cam.siteId, cam.id, rule.id, ['local', cooled ? 'cooled' : 'alerts']);
  subOf(rule.id, cam.id).matches++;
  noteIncident(cam.id, shot.t, rule.name, m.boxes);
  if (cooled) return;
  const a = makeAlert({ cam, t: shot.t, frame: keepFrame(cam, shot.t, shot.jpeg), severity: rule.severity, title: rule.name, summary: m.summary, confidence: m.confidence, ruleId: rule.id, objects: act?.mark === 'none' ? [] : m.objects, notify: act?.notify, began: incidentStart(cam.id, shot.t, eventAt), local: true });
  notifyAlert(a, cam, db.sites.find(s => s.id === cam.siteId), shot.jpeg, act?.notify).catch(e => console.warn('[notify]', e.message));
}
// The camera's record of what the server's own detectors see while no AI look is made (on cues): an observation with
// the people the tracker follows and the vehicles and other objects the detector found, their boxes and labels as
// tags, and no AI text (local: true, model 'local', no tokens, no rule verdicts). So the people and vehicle counts of
// Analytics, the timeline and the searches by object keep their data on a camera the AI is asked about only on cues.
function localRecord(cam, w, facts, objects, shot) {
  const who = facts.filter(p => p.score >= SURE && p.inMs >= TRACK_MS), cars = vehiclesNow(w.local, shot.t), last = w.record;
  if (!who.length && hasPeople(cam.id, shot.t)) return; // people only just found, or lost a moment ago: the next pictures tell
  const n = who.length, v = cars.length, was = last ? last.people + last.vehicles : 0, changed = !last || last.people !== n || last.vehicles !== v;
  if (!(n + v) ? !was : !!last && shot.t - last.t < (changed ? RECORD_CHANGE_MS : RECORD_MS)) return;
  w.record = { t: shot.t, people: n, vehicles: v };
  const other = objects.filter(o => o.label !== 'person' && !VEHICLES.has(o.label) && o.score >= SURE);
  const list = [...who.map(p => ({ label: 'person', attributes: p.staff ? 'staff' : '', box: p.box.map(x => Math.round(x * 1000) / 1000), rules: [] })), ...[...cars, ...other].map(o => ({ label: o.label, attributes: '', box: o.box, rules: [] }))].slice(0, RECORD_OBJECTS);
  const said = [n && `${n} ${n === 1 ? 'person' : 'people'}`, v && `${v} vehicle${v === 1 ? '' : 's'}`, ...new Set(other.map(o => o.label))].filter(Boolean).join(', ');
  keepObs({ id: uid('o_'), t: shot.t, camId: cam.id, siteId: cam.siteId, frame: keepFrame(cam, shot.t, shot.jpeg), model: 'local', ms: 0, manual: false, local: true,
    description: `Seen by the server's own detectors, with no AI look: ${said || 'nobody and no vehicle'} in view.`, people: n, vehicles: v, objects: list, tags: [...new Set(list.map(o => o.label))], tokens: 0, rules: [] });
}

// The scene pictures (stage 1d; detector.js detect's scene): on cues, while something goes on at a camera (a motion
// event, people in view) that a rule with a scene watches (rules-catalog.js `scene`, of the rules the AI judges), one
// of its frames every SCENE_MS goes to the server's picture model, at a low priority, with the people in view. A part
// of the picture that looks like a rule's scene from SCENE_MIN asks for a look, told which part and what it looks
// like, where that rule watches (cueWatched: its bounding zones); the part is then left alone for a while (w.sceneMute).
function watchScene(cam, w, jpeg, at, ai) {
  const names = [...new Set(ai.map(r => lookKinds(r).scene).filter(Boolean))];
  if (!names.length || w.sceneBusy || at - w.sceneAt < SCENE_MS || (!w.eventAt && !hasPeople(cam.id, at))) return;
  w.sceneAt = at; w.sceneBusy = true;
  detect(jpeg, 0, { low: true, scene: { names, people: peopleFacts(cam.id, at).map(p => p.box) } }).then(found => {
    if (workers.get(cam.id) !== w) return;
    for (const name of names) (found.scene?.[name] || []).forEach(part => {
      const whole = part.tile === 0, person = part.tile < 0, key = `${name}:${person ? 'p' : part.tile}`;
      if (part.score < SCENE_MIN || w.sceneMute[key] > at) return;
      const mid = [part.box[0] + part.box[2] / 2, part.box[1] + part.box[3] / 2], cue = { kind: 'scene', scene: name, at: whole ? null : mid, text: `the server's picture model finds that ${whole ? 'the picture' : `the ${where(mid)} of the picture`} may show ${part.like || name} (it compares the picture with a few phrases and is often wrong)` };
      if (!cueWatched(ai, cam.id, cue)) return;
      w.sceneMute[key] = at + (person ? SCENE_PERSON_MUTE_MS : SCENE_MUTE_MS);
      askLook(w, cue, { t: at, jpeg }, true);
    });
  }, () => {}) // the detector refused or failed the picture: a later frame tries again
    .catch(e => console.warn('[scene]', cam.name, e.message)).finally(() => { w.sceneBusy = false; });
}

// The cash watch's frame (settings.analysis.cashWatch, on by default; cash-watch.js): on a camera a cash rule that
// marks its cash watches (tracks), while the camera may have someone in view, as the person tracker's frames are, or
// the watch still follows a hand there. The watch takes the frames its pace allows, finds the hands and the cash in
// them on the server, and sends them to the live tiles and the clips; what it reports comes back as the cash
// tracker's reports do (onMovement). No AI call.
function watchCash(cam, w, jpeg, at) {
  if (!w.eventAt && !hasPeople(cam.id, at) && !(w.inView && at - w.lastRun < INVIEW_TRACK_MS) && !cashActive(cam.id, at)) return;
  if (!detectorReady() || siteSettings(cam.siteId).analysis.cashWatch === false) return;
  const all = rulesFor(cam), rules = all.filter(tracks);
  if (rules.length) cashWatch(cam.id, jpeg, at, { zones: tillZonesOf(cam, all), rules: rules.map(r => r.id), label: trackOf(rules[0]).label });
}

// Sharper poses (settings.analysis.sharpPose, on by default): on a camera whose tracker asks for poses (a theft or
// cash rule watches it), the people the detector found in the tracker's picture who are too small there for the pose
// model (between SHARP_MIN_PX and the pose model's POSE_MIN_PX of the picture's height: a shopper down an aisle is
// 60 to 70 px of a 432 px frame) are cut out of the camera's full-resolution video at the same moment (clips.js
// heldVideo, the main stream the alert clips are cut from: no new connection to the camera), and the pose model and
// the hands pass look at them there (detector.js detect's people), where they are two to four times as large. Their
// poses and the items in their hands then come back onto the frame (people.js follows them as any others). At most one
// such cut per camera every SHARP_MS and SHARP_MAX at once on the server; a camera whose held video is no sharper than
// its frames (SHARP_GAIN: the sub-stream, or a small main stream) is not asked again for SHARP_NO_GAIN_MS. Never
// throws: without the cut, the tracker has the frame's own objects.
const SHARP_MIN_PX = 28, SHARP_POSE_PX = 72, SHARP_MS = 2000, SHARP_MAX = 2, SHARP_PAD = 0.2, SHARP_WIDTH = 0.5, SHARP_TIMEOUT = 2500, SHARP_GAIN = 1.5, SHARP_NO_GAIN_MS = 600e3;
let sharpBusy = 0;
const sharpStats = new Map(); // camId -> { made, failed, people, posed, noGainUntil } since the server started (aiStatus)
const sharpOf = camId => sharpStats.get(camId) || sharpStats.set(camId, { made: 0, failed: 0, people: 0, posed: 0, noGainUntil: 0 }).get(camId);
async function sharpPoses(cam, w, objects, at, plan) {
  const H = objects.height, W = objects.width;
  if (!plan.pose || !H || siteSettings(cam.siteId).analysis.sharpPose === false || sharpBusy >= SHARP_MAX || at - (w.sharpAt || 0) < SHARP_MS) return objects;
  const small = objects.filter(o => o.label === 'person' && !o.faint && !o.pose && o.box[3] * H >= SHARP_MIN_PX && o.box[3] * H < SHARP_POSE_PX);
  const st = sharpOf(cam.id), held = small.length && Date.now() > st.noGainUntil && heldVideo(cam.id, at);
  const region = held && cashArea([], small.map(o => padded(o.box, SHARP_PAD, 0.02))); // around them all (none when that is most of the picture)
  if (!region) return objects;
  w.sharpAt = at; sharpBusy++;
  try {
    const { jpeg, info } = await grabOnce(held, { width: Math.round(W * SHARP_WIDTH), region, timeoutMs: SHARP_TIMEOUT });
    if (info?.width && info.width < W * SHARP_GAIN) { st.noGainUntil = Date.now() + SHARP_NO_GAIN_MS; return objects; }
    const turn = plan.items && handsTurn(cam.id, at), inCut = b => [(b[0] - region[0]) / region[2], (b[1] - region[1]) / region[3], b[2] / region[2], b[3] / region[3]];
    const found = await detect(jpeg, CHECK_SCORE, { low: true, pose: true, people: small.map(o => inCut(o.box)), hands: turn ? { first: turn.first.map(inCut), skip: turn.skip.map(inCut) } : null });
    const back = ([x, y, v]) => [Math.round((region[0] + x * region[2]) * 1000) / 1000, Math.round((region[1] + y * region[3]) * 1000) / 1000, v];
    // The people come back in the order they were given (with their hands, when the hands pass looked at them); the items
    // of the hands pass after them.
    found.filter(o => o.label === 'person').forEach((o, i) => {
      if (small[i] && o.pose) { small[i].pose = { score: o.pose.score, kp: o.pose.kp.map(back) }; st.posed++; }
      if (small[i] && o.hands) small[i].hands = o.hands.map(h => ({ ...h, box: toFrame(h.box, region) }));
    });
    st.made++; st.people += small.length;
    return Object.assign([...objects, ...found.filter(o => o.label !== 'person').map(o => ({ ...o, box: toFrame(o.box, region), zoomed: true }))], { aspect: objects.aspect, width: W, height: H, gray: objects.gray });
  } catch { st.failed++; return objects; } finally { sharpBusy--; }
}

// What the check looks for, in a look's result (the AI's counts) and in the detector's objects.
const seesSomeone = (o, plan) => o.people > 0 || (!!plan?.vehicles && o.vehicles > 0);
const findsSomeone = (objects, plan) => objects.some(o => o.label === 'person' || (plan.vehicles && VEHICLES.has(o.label)));
// The detector's labels that count for the check (the zoomed pass is made when the frame shows none of them).
const wanted = plan => plan?.vehicles ? ['person', ...VEHICLES] : ['person'];
// Whether a look counts in the camera's record (learn): it was given a movement (box: where the picture moved, null
// for a still picture), and the someone the AI marked with a box is where it moved (or it marked none with a box).
function learnsFrom(o, plan, box) {
  if (!box) return false;
  const who = o.objects.filter(x => x.box && (PERSON.test(x.label) || (plan?.vehicles && VEHICLE.test(x.label))));
  const near = padded(box, 0.25, 0.05);
  return !who.length || who.some(x => meets(x.box, near));
}
// The detector's objects in a frame: one run per frame, however many ask (the gate, then the look at that frame, the
// bank note close-up). region, plan: the zoomed pass on the part that moved (zoomRegion), for the first to ask.
const checked = new WeakMap(); // jpeg -> promise of its objects
const objectsIn = (jpeg, region = null, plan = null) => checked.get(jpeg) || checked.set(jpeg, detect(jpeg, CHECK_SCORE, { region, want: wanted(plan) })).get(jpeg);
// A camera's record (db.checks, kept across restarts): hit, miss = looks that saw someone, in which the check did or
// did not find anyone; the oldest weigh less and less once there are CHECK_WINDOW of them.
function trustOf(camId) {
  let t = db.checks[camId];
  if (t?.v !== CHECK_V) t = db.checks[camId] = { v: CHECK_V, hit: 0, miss: 0 };
  return t;
}
const trusted = t => t.hit + t.miss >= CHECK_MIN && t.hit >= CHECK_RECALL * (t.hit + t.miss);
function learn(camId, found, weight) {
  const t = trustOf(camId), was = trusted(t);
  if (found) t.hit += weight; else t.miss += weight;
  const n = t.hit + t.miss, k = n > CHECK_WINDOW ? CHECK_WINDOW / n : 1;
  t.hit = Math.round(t.hit * k * 1000) / 1000; t.miss = Math.round(t.miss * k * 1000) / 1000;
  if (trusted(t) !== was) console.log(`[check] ${db.cameras.find(c => c.id === camId)?.name || camId}: person check ${was ? 'off again, learning' : 'on'} (found someone in ${Math.round(t.hit / (t.hit + t.miss) * 100)}% of the looks that saw someone)`);
  saveDb(2000);
}
// Checks the frame a look would be given (w.check, read by onFrame at the next frames). found: the detector saw
// someone; failed: it could not tell (the look then goes ahead, as without the check); audit: it saw nobody, and
// this one of AUDIT_EVERY is looked at all the same.
// region: where the picture moved, for the zoomed pass (zoomRegion).
// zones: the zones every rule the AI judges on the camera is bound to (zonesOf), or null; outside: the detector found
// someone, and every person and vehicle it found is outside those zones.
function runCheck(w, shot, plan, region, zones = null) {
  const c = w.check = { t: shot.t, jpeg: shot.jpeg, at: Date.now(), pending: true, found: false, outside: false, failed: false, audit: false };
  w.checks.runs++;
  objectsIn(shot.jpeg, region, plan).then(objects => {
    c.found = findsSomeone(objects, plan);
    c.outside = !!zones && c.found && !objects.some(o => (o.label === 'person' || (plan.vehicles && VEHICLES.has(o.label))) && inZones(o.label, o.box, zones));
  }, () => { c.failed = true; })
    .finally(() => { c.pending = false; if (!c.found && !c.failed && ++w.checks.empty % AUDIT_EVERY === 0) c.audit = true; });
}

// g: the frame's motion grid from its pipeline (stream.js: ffmpeg's, or a snapshot's own); should one come without,
// the JPEG is decoded here (NO_GRID_MS).
function onFrame(cam, w, jpeg, g) {
  const at = w.lastFrameAt = Date.now();
  healthFrame(cam.id, jpeg, g, at); // the camera health service (camera-health.js) goes by these frames
  keepRecent(cam, w, jpeg, at); // every frame, for the looks' videos of a camera whose video the server does not hold
  if (!g && at - w.sampledAt < NO_GRID_MS) return;
  const gap = at - w.sampledAt; w.sampledAt = at; // since the frame before this one
  const d = camDetect(cam), rules = rulesFor(cam);
  // On cues (stage 1d): a movement alone gets no look; ai: the rules the AI judges at this camera's looks.
  const cueing = cueMode(cam, d, rules), ai = aiRules(cam, rules, cueing);
  let blank = false, moving = false, cur = null; // cur: this frame's motion grid
  // How much of the picture must move for a look: the camera's threshold, or the smallest real movement while the
  // last look found something that keeps the camera busy (keepsBusy); on cues, while the tracker follows someone there.
  const gate = (cueing ? hasPeople(cam.id, at) : w.occupied) ? Math.min(d.motionThreshold, OCCUPIED_MOTION) : d.motionThreshold;
  try {
    // The strongest movement since the last look, where it was, and its frame: the one the look is given.
    cur = g || grid(jpeg);
    const m = w.gate.update(cur, SENSITIVITY[d.motionSensitivity], at);
    blank = m.blank;
    if (m.score >= w.motion) { w.motion = m.score; w.box = m.box; w.peak = blank ? null : { t: at, jpeg }; }
    // movedAt: when the movement since the last look began; hits: in how many frames it was.
    moving = !blank && m.score >= gate;
    if (moving) { w.movedAt ||= at; w.hits++; w.plateMovedAt = at; }
    // What moved counted only while someone was in view (OCCUPIED_MOTION), and the look since then saw nobody: it
    // is no movement now, and a later one does not begin with it.
    else if (w.motion < gate) { w.movedAt = 0; w.hits = 0; }
  } catch { blank = true; } // a frame that cannot be decoded has no usable picture: it waits for the heartbeat like a blank one
  // A look whose AI call failed is owed again with its frame (w.retry), while that frame is recent enough.
  if (w.retry && at - w.retry.t > RETRY_MAX_MS) w.retry = null;
  // On motion: the interval grows while the looks keep finding nothing (w.quiet), unless the movement is strong.
  const strong = w.motion >= Math.max(STRONG_MIN, d.motionThreshold * STRONG_MOTION);
  // The motion event (EVENT_END_MS): a real movement begins one or goes on with it; it ends once the camera has
  // been still for EVENT_END_MS and no look is owed for its last movement.
  if (moving && (w.hits > 1 || strong || gap >= SETTLE_MS)) inEvent(cam, w, at);
  else if (w.eventAt && !w.busy && !w.retry && w.motion < gate && at - w.lastMotionAt > EVENT_END_MS) endEvent(cam.id, w);
  // The person tracker follows the people in view (stage 1c), also on a still picture (not on one with no picture);
  // then the plate watch, which takes a picture of its own when the tracker took none.
  if (!blank) { trackPeople(cam, w, jpeg, at, d); watchCash(cam, w, jpeg, at); if (cueing) watchScene(cam, w, jpeg, at, ai); watchEmpty(cam, w, jpeg, at, rules); if (readsPlates(cam)) watchPlates(cam, w, jpeg, at); }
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
  // The frame a look at that movement takes: the peak while the server has the video of its moment (hasVideo: not a
  // frame from a stream's first seconds, nor, on a camera whose video the server does not hold, one older than its
  // recent frames reach: RECENT_MS), else the newest frame.
  const best = peak && hasVideo(cam, w, peak.t) ? peak : { t: now, jpeg };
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
  // A look has its video or is not made: while even the newest frame has none (hasVideo: the camera's stream has
  // just started), there is nothing to look at yet.
  if (!hasVideo(cam, w, at)) return;
  // The heartbeat: 0 = none, so on motion an idle camera makes no AI call at all.
  const beatSec = d.heartbeatSec || (d.motionGate ? 0 : CONTINUOUS_BLANK_SEC);
  const heartbeatDue = beatSec > 0 && now - w.lastRun >= beatSec * 1000;
  // Monitoring mode "on motion": a still picture is skipped (until the heartbeat, when one is set). "Continuous"
  // looks every interval. A frame with no usable picture (motion.js blankFrame: a covered lens, a black or broken
  // frame) waits for the heartbeat in both modes, and is never the frame an urgent look uses. A look made again
  // has its own frame and waits for neither.
  if (blank && !heartbeatDue && !again) { w.skipped++; return; }
  // On cues, the look at the picture at rest is made only when the picture differs from the last still one the AI saw
  // (restChanged), and REST_GAP_MS after the last such look at the earliest (it stays owed until then).
  if (cueing && stillLook) {
    if (at - w.restAt < REST_GAP_MS) return;
    if (!restChanged(cam, w, cur, d, at)) { w.owesStill = false; w.skipped++; return; }
  }
  const plan = checkPlan(cam, d);
  let checkedShot = null; // the frame the person check let through: the look is given that one
  if (!urgent && !heartbeatDue && !again && !stillLook && d.motionGate) {
    // Nothing moved since the last look: the camera is idle, or its event's movement has been looked at.
    if (w.motion < gate) { w.skipped++; return; }
    if (!strong && gap < SETTLE_MS) {
      // The movement has only just begun: the next frames show more of it (SETTLE_MS).
      if (now - w.movedAt < SETTLE_MS) return;
      // It was in one frame and in none since: not a movement, no event, and no AI call.
      if (w.hits === 1) { w.motion = 0; w.movedAt = 0; w.hits = 0; w.box = null; w.peak = null; w.skipped++; return; }
    }
    // On cues the movement is no reason for a look: it is the camera's event (the tracker, the cash watch and the
    // scene pictures follow it, and their cues ask for the looks), and it is over for the gate as after a look. A
    // rule that is about what is there once things are still (lookKinds atRest) is owed the look at the picture at
    // rest. No look in hand is spent.
    if (cueing) {
      inEvent(cam, w, w.eventAt ? w.lastMotionAt : now);
      if (w.unlookedAt !== w.eventAt) { w.unlookedAt = w.eventAt; w.unlooked++; } // once per event
      w.motion = 0; w.movedAt = 0; w.hits = 0; w.box = null; w.peak = null; w.skipped++;
      if (ai.some(r => lookKinds(r).atRest)) w.owesStill = true;
      return;
    }
    // The person check (stage 1b), on a camera whose last look saw nobody, once the check is trusted there: the
    // look waits for the check of the frame it would be given (a few hundred ms).
    // A camera whose every rule the AI judges is bound to its zones (zonesOf) is checked at every movement, trusted
    // or not, in view or not: a movement the detector explains by people or vehicles that are all outside those
    // zones is nobody's to judge, and gets no look (ZONE_CHECK_MS apart at most; the next movement is checked anew,
    // so someone who then steps into a zone is looked at at once: no look in hand is spent and no wait begins).
    const zones = plan && detectorReady() ? zonesOf(ai, cam.id) : null, sure = !w.inView && trusted(trustOf(cam.id));
    if (zones && !sure && now - w.zoneCheckAt < ZONE_CHECK_MS && !w.check) return;
    if (plan && detectorReady() && (zones || sure)) {
      let c = w.check;
      if (c?.pending) return;
      // An answer about an older frame: check again. Not one a frame old, however far apart the camera's frames come
      // (a recorder's snapshots, every 5 s; keyframes only): each frame's check would be too old at the next frame,
      // and the camera would never get a look.
      if (c && !c.failed && now - c.at > Math.max(CHECK_STALE_MS, gap * 1.5)) c = null;
      if (!c) { runCheck(w, best, plan, zoomRegion(w.box), zones); return; }
      w.check = null;
      if (c.outside && !c.failed) {
        w.zoneCheckAt = now; w.motion = 0; w.movedAt = 0; w.hits = 0; w.box = null; w.peak = null; w.skipped++; w.checks.outside++;
        return;
      }
      if (sure && !c.found && !c.failed && !c.audit) {
        // Nobody in view: a look not made. The movement is over for the camera as after a look that saw nobody
        // (the next look waits as long), but no look in hand is spent.
        w.lastRun = now; w.motion = 0; w.movedAt = 0; w.hits = 0; w.box = null; w.peak = null;
        w.quiet = Math.min(QUIET_STEPS, w.quiet + 1); w.skipped++; w.checks.skipped++;
        return;
      }
      if (c.audit && sure) w.checks.audits++;
      if (!c.failed && (c.found || sure)) checkedShot = c;
    }
    // On motion, every look is part of an event (a movement too small to count when it was seen counts once
    // someone is in view: OCCUPIED_MOTION).
    inEvent(cam, w, w.eventAt ? w.lastMotionAt : now);
  }
  // The camera's sub-agents that make this look (subAgents); a look made again asks only those whose call failed.
  const asked = subAgents(ai, now, again ? w.retry.rules : null);
  if (!asked.length) { if (again) w.retry = null; return; } // every agent of the camera (or of the look owed) rests after a rate limit: a later frame tries again
  const hint = again ? '' : w.urgent || '';
  // The frame to look at: the one of the strongest movement since the last look (a quick crossing is gone from the
  // newest frame by the time the look is due). The person tracker's cue frame when it asked for the look (while
  // fresh), the newest frame when the cash tracker did, when nothing
  // moved enough (the still look, heartbeat, continuous mode), or when that movement is too long ago. A look made
  // again with the frame of the look that failed (again) leaves what moved since then (and what the tracker asked
  // for) owed for the look after it: that frame was the best of its stretch of the movement, and the few seconds
  // since are not.
  const shot = checkedShot || (again ? w.retry : urgent ? (w.urgentShot?.jpeg && now - w.urgentShot.t <= (w.urgentShot.cue === 'left' ? LEFT_SHOT_MS : CUE_SHOT_MS) && hasVideo(cam, w, w.urgentShot.t) ? w.urgentShot : { t: now, jpeg }) : best);
  // The cue whose reason this look is told (hint): the person tracker's, or 'pos' (the POS feed's onException); the
  // observation keeps it. Also when the camera's own interval made the look before the cue's turn came (URGENT_GAP_MS):
  // the reason goes to the rules that cue is about (hintFor), as it does at a look the cue asked for.
  const cue = hint ? w.urgentShot?.cue || '' : '';
  // The tracker's cue frame too is taken only while the server has the video of its moment (best, above), else the
  // newest frame. A look made again has the video the failed look made (w.retry.video); with none (it was the video
  // that failed) and its moment no longer held, it is given up, and so is a frame the person check let through
  // whose video is gone by now: a later frame is looked at.
  const kept = again ? w.retry.video || null : null;
  if (!kept && !hasVideo(cam, w, shot.t)) { if (again) w.retry = null; if (checkedShot) w.check = null; return; }
  // settled: this look is at the camera's still picture (the still look, or any look that falls on one): its result
  // holds for as long as nothing moves, and the camera owes no still look after it.
  const settled = again ? !!w.retry.still : shot.jpeg === jpeg && still;
  // On cues: the still picture the AI sees now is what the next picture at rest is compared with (restChanged).
  if (cueing && settled && !again && cur) { w.restRef = { g: cur, people: restPeople(cam, at) }; w.restAt = at; }
  // Where the picture moved, when that is one part of it (a small or distant mover is easy to overlook).
  const moved = again ? w.retry.moved : !settled && w.box && w.box[2] * w.box[3] <= 0.25 ? where([w.box[0] + w.box[2] / 2, w.box[1] + w.box[3] / 2]) : '';
  // Where the picture moved for this look (null: a still picture, or a look not at a movement): the person check's
  // zoomed pass and its record (learnsFrom).
  const moveBox = again ? w.retry.box : !settled && !urgent ? w.box : null;
  w.busy = true; w.lookAt = w.lastRun = now; w.credit = Math.max(0, w.credit - 1); w.retry = null; w.check = null;
  tell(cam.id, w);
  if (!again) { w.motion = 0; w.movedAt = 0; w.hits = 0; w.box = null; w.peak = null; w.urgent = ''; w.urgentShot = null; }
  // On a camera with the person check, every look's frame is checked too (the frame the check let through already
  // was): what the check finds there against what the AI sees is the camera's record (learn). null: no answer.
  const audit = !!checkedShot?.audit, checking = plan && detectorReady() ? objectsIn(shot.jpeg, zoomRegion(moveBox), plan).then(objects => findsSomeone(objects, plan), () => null) : null;
  // The sub-agents whose call failed (all of them when the look failed: missed returns whether they are owed again):
  // the movement is not lost with a failed call, their rules are asked again within seconds (RETRY_GAP_MS), with this
  // frame or, when it is old by then and the camera has moved since, the newer movement (RETRY_FRESH_MS). Not when the
  // provider refused the picture for its content (REFUSED: it would again, and every try is paid), nor while a rate
  // limit rests their agent, nor when the call was not sent because its model is not running (NOT_RUNNING,
  // openrouter.js send: no call waits for a model; the camera's next look is made when it is due) or because the look
  // can have no video (NO_VIDEO: noVideo), and RETRIES times at most.
  const missed = (failed, video = null) => {
    w.error = failed.map(f => (f.rule ? f.rule.name + ': ' : '') + f.error.message).join(' · ');
    if (!failed.length) { w.fails = 0; return false; }
    w.errors++;
    const rules = failed.filter(f => f.rule && !REFUSED.test(f.error.message) && !rateLimited(f.error) && f.error.code !== 'NOT_RUNNING' && f.error.code !== 'NO_VIDEO').map(f => f.rule.id);
    if (!rules.length || ++w.fails > RETRIES) return false;
    w.retry = { t: shot.t, jpeg: shot.jpeg, moved, box: moveBox, still: settled, rules, video };
    return true;
  };
  // present: someone may be at the cash, for the bank note close-up (cashCloseUp).
  analyze(cam, shot.jpeg, { rules: asked, hint, moved, t: shot.t, still: settled, present: w.inView || w.occupied || urgent || !!checkedShot?.found, cue, eventAt: w.eventAt, video: kept })
    .then(({ observation: o, failed, video }) => {
      // Someone the person check looks for is in view: the camera's next looks do not wait for a check.
      w.inView = seesSomeone(o, plan);
      // The AI saw nobody: whom the person tracker followed when the frame was taken is no one (stage 1c, people.js doubtPeople).
      if (!o.people) doubtPeople(cam.id, o.t);
      if (checking && w.inView && learnsFrom(o, plan, moveBox)) checking.then(found => { if (found !== null) learn(cam.id, found, audit && !found ? AUDIT_EVERY : 1); })
        .catch(e => console.warn('[check]', cam.name, e.message));
      // Nothing in view that keeps the camera busy: one more quiet look in a row (a look at the still picture is not
      // one more look that found nothing in a moving one).
      w.occupied = keepsBusy(o);
      w.quiet = w.occupied ? 0 : settled ? w.quiet : Math.min(QUIET_STEPS, w.quiet + 1);
      // People in a picture that was moving: the still picture after it is looked at once more (the still look). On
      // cues that look is owed by the movement itself (above), and paid by any look at a still picture.
      if (!cueing) w.owesStill = !settled && o.people > 0; else if (settled) w.owesStill = false;
      w.runs++; missed(failed, video);
    })
    .catch(e => {
      // Every call of the look failed (e.failed: askAgents logged each), or the look itself did.
      if (!e.failed) console.warn('[ai]', cam.name, e.message);
      if (!missed(e.failed || asked.map(rule => ({ rule, error: e })), e.video) && settled) w.owesStill = false; // the still look is given up with its last try: an idle camera does not keep calling a failing API
    })
    .finally(w.release = release);
  // Once only: the watchdog (reconcile) gives up a look that never ends, and the look may still end later.
  let released = false;
  function release() { if (released) return; released = true; w.busy = false; tell(cam.id, w); }
}

// The sub-agents a look at a camera is made by: one per rule of the camera that is active now and that the AI judges
// there (rules: aiRules, which on cues leaves out the rules the server decides wholly by itself), but not those whose
// agent rests after a rate limit (agentOf); only: the rules of a look made again, those whose call failed.
const subAgents = (rules, now, only = null) => rules.filter(r => (!only || only.includes(r.id)) && !(agentOf(r.id).restUntil > now));

// The people in view as boxes with REST_PAD of their size around them: left out when two still pictures are compared.
const restPeople = (cam, at) => peopleFacts(cam.id, at).map(p => padded(p.box, REST_PAD, 0.02));
// Whether the camera's picture at rest (cur: its motion grid) differs from the last still picture the AI saw
// (w.restRef; none yet: it does), the people in view then and now apart (motion.js gridChange).
function restChanged(cam, w, cur, d, at) {
  if (!cur || !w.restRef) return true;
  return gridChange(w.restRef.g, cur, SENSITIVITY[d.motionSensitivity], [...w.restRef.people, ...restPeople(cam, at)]) >= REST_CHANGE;
}

// The cameras the server reads with no worker (reconcile): one an active rule watches on a site whose AI is not set
// up, and one that reads plates (a camera that no active rule watches, or one of a site whose AI is not set
// up). A reader follows the camera's AI stream (no AI call, no tracker) for the camera health service and, when the
// camera reads plates, the plate watch, with a motion gate of its own for when the picture moves.
const readers = new Map(); // camId -> { unsub, gate, plateAt, plateBusy, plateMovedAt, lastFrameAt, sampledAt, since, restarts }
function onReaderFrame(cam, r, jpeg, g) {
  const at = r.lastFrameAt = Date.now();
  healthFrame(cam.id, jpeg, g, at); // the camera health service (camera-health.js) goes by these frames
  if ((!g && at - r.sampledAt < NO_GRID_MS) || !readsPlates(cam)) return; // no plates here (or the switch turned off)
  r.sampledAt = at;
  const d = camDetect(cam);
  let m;
  try { m = r.gate.update(g || grid(jpeg), SENSITIVITY[d.motionSensitivity], at); } catch { return; } // a frame that cannot be decoded
  if (m.blank) return;
  if (m.score >= d.motionThreshold) r.plateMovedAt = at;
  watchPlates(cam, r, jpeg, at);
}

// Start/stop workers so they match the current settings: a camera runs while an alert rule watches it (monitored: a
// rule's hours start and end it) and its site's AI is set up: a provider's key and a default vision model of a
// provider with a key (openrouter.js aiMissing). A camera with no worker that an active rule watches (its site's AI is
// not set up) or that reads plates (readsPlates) gets a reader (readers). The camera health service watches the
// cameras of both (camera-health.js). Called on a timer and after changes.
export function reconcile() {
  const on = new Map(db.sites.map(s => [s.id, hasKey(s.id)]));
  const want = new Set(db.cameras.filter(c => on.get(c.siteId) && monitored(c)).map(c => c.id));
  const own = new Set(db.cameras.filter(c => !want.has(c.id) && (monitored(c) || readsPlates(c))).map(c => c.id));
  // A camera that the server reads no more leaves the camera health service (one that only changes from a worker to a
  // reader, or back, stays watched: a site's AI set up or taken away).
  const unwatch = id => { if (!want.has(id) && !own.has(id)) forgetHealth(id); };
  for (const [id, w] of workers) if (!want.has(id)) { w.unsub(); workers.delete(id); forgetPeople(id); unwatch(id); motionState(id, false, Date.now(), false); }
  for (const [id, r] of readers) if (!own.has(id)) { r.unsub(); readers.delete(id); unwatch(id); }
  for (const id of want) if (!workers.has(id)) {
    // inView, check, checks: the person check (stage 1b): its last look saw someone the check looks for, the
    // check of the frame a look would be given, and its checks, looks skipped and audits since the start.
    // trackAt, cues: the person tracker (stage 1c): when it last took a frame, and the looks its cues asked for;
    // drawn, itemsDrawn: the live tiles and the clips' marks have people or items of it; trackShots: its last pictures (shotSize: their size in pixels); reviewed: whose track was reviewed when (sheetPerson).
    // recent: the AI stream's last frames, for the looks' videos of a camera whose video the server does not hold (keepRecent).
    // local, record, objectAt, sceneAt, sceneBusy, sceneMute, restRef, restAt, unlooked: the looks on cues (stage 1d): the
    // state of the rules the server decides and of the things standing in view (local-rules.js), the camera's last
    // record (localRecord), when a knife or bat last asked for a look, the scene pictures (watchScene), the last still
    // picture the AI saw and when (restChanged), and the movements that got no look since the start.
    // plateAt, plateBusy, plateMovedAt: the plate watch (watchPlates): its last picture, one in hand, the last frame that moved.
    const w = { local: localState(), record: null, objectAt: 0, sceneAt: 0, sceneBusy: false, sceneMute: {}, restRef: null, restAt: 0, unlooked: 0, trackAt: 0, cues: 0, drawn: false, itemsWanted: false, itemsDrawn: false, trackShots: [], shotSize: null, reviewed: new Map(), urgentShot: null, urgentCash: null, since: Date.now(), lookAt: 0, release: null, stuck: 0, restarts: 0, lastRun: 0, credit: LOOKS_IN_HAND, creditAt: Date.now(), busy: false, motion: 0, box: null, gate: new MotionGate(), quiet: 0, occupied: false, owesStill: false, runs: 0, skipped: 0, errors: 0, fails: 0, retry: null, motionEvents: 0, eventAt: 0, endedAt: 0, lastMotionAt: 0, movedAt: 0, hits: 0, error: '', streamError: '', status: 'starting', lastFrameAt: 0, sampledAt: 0, peak: null, recent: null, inView: false, check: null, checks: { runs: 0, empty: 0, skipped: 0, audits: 0, outside: 0 }, zoneCheckAt: 0, plateAt: 0, plateBusy: false, plateMovedAt: 0 };
    w.unsub = follow(id, 'ai', (jpeg, g) => { const cam = db.cameras.find(c => c.id === id); if (cam) onFrame(cam, w, jpeg, g); }, s => { w.status = s.status; w.streamError = s.status === 'live' ? '' : s.error || w.streamError; });
    workers.set(id, w);
    watchHealth(id); // the camera health service (camera-health.js): offline from here if no frame comes
  }
  for (const id of own) if (!readers.has(id)) {
    const r = { gate: new MotionGate(), plateAt: 0, plateBusy: false, plateMovedAt: 0, lastFrameAt: 0, sampledAt: 0, since: Date.now(), restarts: 0 };
    r.unsub = follow(id, 'ai', (jpeg, g) => { const cam = db.cameras.find(c => c.id === id); if (cam) onReaderFrame(cam, r, jpeg, g); });
    readers.set(id, r);
    watchHealth(id);
  }
  // Health: every worker must keep getting frames and must finish its looks; every reader must keep getting frames.
  const now = Date.now();
  for (const [id, w] of [...workers, ...readers]) {
    if (w.busy && now - w.lookAt > LOOK_STUCK_MS) {
      w.release?.(); w.stuck++; w.error = `A look did not end within ${LOOK_STUCK_MS / 60e3} minutes and was given up`;
      console.warn('[ai] watchdog: look given up,', db.cameras.find(c => c.id === id)?.name || id);
    }
    if (now - Math.max(w.lastFrameAt, w.since) > STREAM_STALE_MS) {
      w.since = now; w.restarts++; restartProfile('ai', [id], true);
      console.warn('[ai] watchdog: no frames, AI stream restarted,', db.cameras.find(c => c.id === id)?.name || id);
    }
  }
  // The cameras reading plates now: the plate reader's models stay loaded while there are any (detector.js wantPlates),
  // and the vehicles read lately are forgotten on the others.
  const reading = new Set([...workers.keys(), ...readers.keys()].filter(id => { const cam = db.cameras.find(c => c.id === id); return !!cam && readsPlates(cam); }));
  for (const id of lately.keys()) if (!reading.has(id)) lately.delete(id);
  wantPlates(reading.size > 0);
  // The detector runs while a camera has the person check (also to learn, before it decides anything), the person
  // tracker, or reads plates.
  wantDetector(reading.size > 0 || [...workers.keys()].some(id => { const cam = db.cameras.find(c => c.id === id); return !!cam && (!!checkPlan(cam) || !!trackPlan(cam)); }));
}

// After a settings or camera save (api.js): how many of the site's cameras in an alert rule (db.js camRules) are
// analyzed with the settings as they are now, and why each of the others is not. Call it after reconcile().
export function applyReport(siteId) {
  const missing = aiMissing(siteId), idle = [];
  let running = 0;
  for (const c of db.cameras) {
    if (c.siteId !== siteId || !camRules(c).length) continue;
    const reason = c.enabled === false ? 'the camera is disabled' : !rulesFor(c).length ? 'its alert rules are outside their hours' : missing || (!workers.has(c.id) ? 'its AI worker did not start' : '');
    if (reason) idle.push({ id: c.id, name: c.name, reason }); else running++;
  }
  return { running, idle };
}

// One site's AI status: its switch and key (hasKey: its AI can be called; missing: what keeps it from being called,
// openrouter.js aiMissing; keyed: the providers it has a key for; inFlight: its AI calls being answered now), its
// agents (agentsOf), and the workers of its cameras. A camera's error is its last look's (each failed call, with the
// rules it was for); its stream's trouble is apart: streamError (cleared when the stream is live again) and
// via, the HTTP source it reads because RTSP cannot be reached (stream.js aiVia; '' on RTSP), and
// lastFrameAt, when the AI stream's last frame came (a stream that is "live" but sends too few frames shows there).
// Per camera also: its motion (eventAt: when the motion event it is in began, 0 = idle; motionEvents since the
// server started; lastMotionAt; onCues: its looks are made on cues now, stage 1d, and unlooked: the motion events that
// began with no look there since the server started (a cue may still have asked for one later in the event)), its looks (runs, skipped: frames that were not sent,
// errors, retry: a failed look is owed again, inHand: the looks it has in hand, LOOKS_IN_HAND), its health (restarts: its AI stream was started anew after sending
// nothing; stuck: looks given up) and today's AI calls made for it (usage: openrouter.js camUsageToday).
// check: the person check on the camera (stage 1b), null where it does not apply: state (learning, on, or waiting
// while the detector is not running), its record (looks that saw someone, the share of them it found someone in),
// and since the server started its checks, the looks it skipped and its audits.
// people: the person tracker on the camera (stage 1c), null where it does not run: the people it follows in view now,
// the longest of them in view (seconds), and the looks its cues asked for since the server started.
// cash: the cash paths on the camera (track.js cashStatus), null until the cash tracker first followed a mark there.
// watch: the cash watch on the camera (cash-watch.js watchStatus), null until it first looked at a picture of it.
// closeUp: the bank note close-up on the camera (cashCloseUp), null until it was first tried: since the server started
// the close-ups made and failed, and noGain: its main video is not sharper than its AI frames (none for a while).
// video: the looks' videos of the camera (lookClip), null until one was first tried: those made and failed since the
// server started (a look whose video failed was not made), of those made how many came from held video (held) and
// from the AI's own frames (frames), those made with good moments in place of damaged ones (filled), and those not
// made because the video was damaged at nearly all of its moments (damaged).
// track: the person track review on the camera (trackSheet), null until a track was first tried: the tracks made and
// failed and the looks asked for because a shopper left the view (left), since the server started.
// sharp: the sharper poses (sharpPoses), null until one was first tried: the cuts made and failed, the people in
// them and how many got a pose there, and noGain (the camera's held video is no sharper than its frames).
// engine: the one AI engine of this server: its running camera workers (all sites), the browsers listening now
// (they only receive), requests that were answered by another's call (joined) or by a kept result (reused:
// shared.js), how long it has run, and the person check's detector (detector.js detectorStatus).
// The site's AI agents, one per enabled alert rule, by rule id: its name, its model (the one picked for it, '' = the
// default vision model), whether it is within its hours (active) and resting after a rate limit, the calls of its
// sub-agents added up (busy, runs, errors, matches, and avgMs, the time of a call), and its sub-agents (cameras): one per
// camera of the site ticked in the rule, by camera id, named after the camera (owner, 2026-12-20), each with its own numbers since the server started (runs, errors,
// matches, avgMs, lastAt: its last call, lastError) and off when the camera is disabled. A rule turned off has no agent.
// how: how the rule is judged on a camera now (stage 1d): 'local' (the server decides it by itself, the AI is not
// asked: on cues, and an empty zone's rule wherever the detector runs), 'part' (the server alerts on what it can measure and the AI judges the rule at its looks on cues), 'cues'
// (the AI, at looks on cues) or 'looks' (the AI, at every look of a movement: the site looks on motion, the camera
// is continuous, or the detectors are not running); why: for a rule a detector could decide but does not there, what
// is missing (localPlan). The agent's own how is its cameras' (the disabled apart): theirs when they agree, else
// 'part' when the server decides any of it, else 'looks' when any camera is looked at on motion.
function agentsOf(siteId, now = Date.now()) {
  const blank = { busy: 0, runs: 0, errors: 0, matches: 0, avgMs: 0, lastAt: 0, lastError: '' }, sum = (list, k) => list.reduce((n, x) => n + x[k], 0);
  const cueing = new Map(db.cameras.filter(c => c.siteId === siteId).map(c => [c.id, cueMode(c)]));
  const howOf = (r, c) => { const cue = cueing.get(c.id), loc = localOf(r, c, cue), why = cue && !loc && localPlan(r, c)?.why; return { how: loc ? (loc.covers === 'all' ? 'local' : 'part') : cue ? 'cues' : 'looks', ...(why && { why }) }; };
  return Object.fromEntries(db.rules.filter(r => r.siteId === siteId && r.enabled).map(r => {
    const cameras = Object.fromEntries(db.cameras.filter(c => c.siteId === siteId && r.cameraIds?.includes(c.id))
      .map(c => [c.id, { name: c.name, ...(subs.get(`${r.id}|${c.id}`) || blank), ...howOf(r, c), ...(c.enabled === false && { off: true }) }]));
    const all = Object.values(cameras), runs = sum(all, 'runs'), hows = new Set(all.filter(x => !x.off).map(x => x.how));
    const how = hows.size < 2 ? [...hows][0] || '' : hows.has('local') || hows.has('part') ? 'part' : hows.has('looks') ? 'looks' : 'cues';
    return [r.id, { name: r.name, model: agentModel(r), active: scheduleActive(r, now), resting: (agents.get(r.id)?.restUntil || 0) > now, busy: sum(all, 'busy'), runs, errors: sum(all, 'errors'), matches: sum(all, 'matches'), avgMs: runs ? Math.round(all.reduce((n, x) => n + x.avgMs * x.runs, 0) / runs) : 0, how, why: how === 'cues' || how === 'looks' ? all.find(x => x.why)?.why || '' : '', cameras }];
  }));
}
export function aiStatus(siteId) {
  const stats = statsOf(siteId);
  const mine = id => db.cameras.find(c => c.id === id)?.siteId === siteId, now = Date.now();
  const checkOf = (cam, w) => {
    if (!checkPlan(cam)) return null;
    const t = trustOf(cam.id), n = t.hit + t.miss;
    return { state: !detectorReady() ? 'waiting' : trusted(t) ? 'on' : 'learning', samples: Math.round(n), found: n ? Math.round(t.hit / n * 100) : null, ...w.checks };
  };
  return {
    engine: { workers: workers.size, viewers: clientCount(), ...sharedStats, upSec: Math.round((Date.now() - startedAt) / 1000), detector: detectorStatus() },
    hasKey: hasKey(siteId), missing: aiMissing(siteId), keyed: keyedProviders(siteId), inFlight: calling.get(siteId) || 0,
    lastError: stats.lastError, lastErrorAt: stats.lastErrorAt, trouble: aiTrouble(siteId),
    agents: agentsOf(siteId, now),
    cameras: Object.fromEntries([...workers].filter(([id]) => mine(id)).map(([id, w]) => {
      const cam = db.cameras.find(c => c.id === id), d = camDetect(cam), tp = trackPlan(cam, d);
      return [id, { status: w.status, runs: w.runs, skipped: w.skipped, error: w.error, streamError: w.streamError, via: aiVia(id), lastFrameAt: w.lastFrameAt, lastRun: w.lastRun, busy: w.busy, errors: w.errors, retry: !!w.retry, inHand: Math.floor(inHand(w, lookGapMs(cam, w, d, false), now)), restarts: w.restarts, stuck: w.stuck, motionEvents: w.motionEvents, eventAt: w.eventAt, lastMotionAt: w.lastMotionAt, onMotion: d.motionGate, onCues: cueMode(cam, d), unlooked: w.unlooked, usage: camUsageToday(siteId, id), intervalSec: camIntervalSec(cam), check: checkOf(cam, w), people: tp ? { ...(peopleStatus(id) || { now: 0, longestSec: 0, items: 0 }), cues: w.cues, ...(tp.pose && { found: itemCounts(id) }) } : null, cash: cashStatus(id), watch: watchStatus(id), closeUp: closeStats.has(id) ? { made: closeOf(id).made, failed: closeOf(id).failed, noGain: closeOf(id).noGainUntil > now } : null, video: clipStats.has(id) ? { ...clipOf(id) } : null, track: sheetStats.has(id) ? { ...sheetCount(id) } : null, sharp: sharpStats.has(id) ? { made: sharpOf(id).made, failed: sharpOf(id).failed, people: sharpOf(id).people, posed: sharpOf(id).posed, noGain: sharpOf(id).noGainUntil > now } : null }];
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
  const keep = new Set(db.alerts.flatMap(a => [a.frame, a.closeUp?.frame]));
  observations.items = observations.items.filter(o => o.t >= (cuts.get(o.siteId) ?? oldest) || keep.has(o.frame));
  // The frames of the observations that stay, and the plate close-ups older ones carry (from when the AI read plates).
  for (const o of observations.items) { keep.add(o.frame); for (const x of o.objects || []) if (x.plateShot) keep.add(x.plateShot.frame); }
  saveObs();
  const plateCut = Date.now() - PLATE_DAYS * 864e5, visits = vehicleLog.visits.length;
  vehicleLog.visits = vehicleLog.visits.filter(v => v.lastSeen >= plateCut); visitOf.clear();
  if (vehicleLog.visits.length !== visits) { saveVehicles(); console.log(`[ai] Deleted ${visits - vehicleLog.visits.length} plate log entries older than ${PLATE_DAYS} days.`); }
  for (const v of vehicleLog.visits) { keep.add(v.frame); if (v.shot) keep.add(v.shot.frame); }
  // Each site's own images folder, its camera folders only: a file put next to them (Thumbs.db) is left alone. This
  // runs from a timer, where an error would stop the server, so a folder that cannot be listed is skipped and a file
  // that cannot be removed stays for the next sweep (storage.js removeStored).
  const settled = Date.now() - ORPHAN_GRACE_MS;
  for (const site of db.sites) {
    const images = siteDir(site.id, 'images');
    let dirs; try { dirs = fs.readdirSync(images, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { continue; } // nothing stored yet
    for (const dir of dirs) {
      if (dir === 'faces') continue; // face crops have their own retention (faces.js)
      const full = path.join(images, dir);
      let files; try { files = fs.readdirSync(full); } catch { continue; }
      for (const f of files) {
        const t = parseInt(f, 10);
        if (t < settled && !keep.has(`${dir}/${f}`)) removeStored(path.join(full, f));
      }
    }
  }
}

// The cash tracker saw a marked object (cash) leave the register, move far or go out of sight after moving, outside
// the register zones (track.js): the camera's next frame gets a look at once (onFrame), with the mark's path in the
// prompt (w.urgent: the reason for the look, as the prompt says it), so the AI decides whether it is suspicious and
// alerts. A mark it reported that then went out of sight inside a register zone (into the register) calls off that
// look while it has not been made (w.urgentCash: the reason it gave, while it is the one waiting). The cash watch
// reports the same way (cash-watch.js: cash a hand took from a register zone went out of sight outside the zones),
// with the whole reason in its own words (m.reason).
onMovement((camId, m) => {
  const w = workers.get(camId); if (!w) return;
  if (m.end === 'register') {
    if (w.urgentCash?.id === m.id && w.urgent === w.urgentCash.text) { w.urgent = ''; w.urgentShot = null; }
    w.urgentCash = null;
    return;
  }
  w.urgentShot = null;
  w.urgent = m.reason || `the server's motion tracker followed the ${m.label} you marked: ${m.text} (marked things move all the time in normal work)`;
  w.urgentCash = { id: m.id, text: w.urgent };
});

// A look asked for by the POS feed (pos.js): an exception (a no sale, a void...) at a register this camera sees. It
// is made at once at the newest frame, as a tracker's cue is (w.urgent: at most one per URGENT_GAP_MS), when an
// enabled rule about the register watches the camera (pos.js aboutRegister); else nothing is called. The transaction
// is the look's reason, never its evidence (buildPrompt says so); a pending reason is kept and this one added.
const ASK_MAX = 400; // characters of reasons one look carries
onException((camId, reason) => {
  const w = workers.get(camId), cam = db.cameras.find(c => c.id === camId);
  if (!w || !cam || !rulesFor(cam).some(aboutRegister)) return false;
  if (!w.urgent) { w.urgent = reason; w.urgentShot = { t: Date.now(), cue: 'pos' }; }
  else if (!w.urgent.includes(reason)) w.urgent = `${w.urgent}; also ${reason}`.slice(0, ASK_MAX);
  return true;
});

export function startAnalyzer() {
  seedPlateLog();
  reconcile();
  setInterval(reconcile, 5000);
  setInterval(cleanup, 3600e3);
  setTimeout(cleanup, 60e3);
}
