// ByteTrack (Zhang et al., "ByteTrack: Multi-Object Tracking by Associating Every Detection Box", ECCV 2022: the
// algorithm of its MIT code, written anew here): the one way the server follows what its own detectors find from
// picture to picture (README "Detection engine"): the people (people.js), the bags and vehicles the server's own
// rules watch (local-rules.js), the goods around people's hands (people.js followItems) and the hands of the cash
// watch (cash-watch.js). Each tracker has its own settings (below). Every track has a Kalman filter of its box (the
// box's middle, height and width / height, and how fast each changes), so a thing that moves is looked for where it
// was heading. A picture's boxes are matched in two rounds, each the cheapest one-to-one assignment (the Hungarian
// method) by how much a box overlaps where a track should be now: first the sure ones (from `high`) with every track;
// then the faint ones (from `low`: a person half behind a shelf, a hand in motion blur) with the tracks still
// unmatched that were found in the picture before, so a track is not lost when the detector grows unsure of it for a
// moment. A faint box never starts a track. A sure box no track takes starts one, which counts once it has been found
// minHits times; a track not found for lostMs (or lostFrames pictures in a row) has gone. The pictures come about a
// second apart, slower than the video ByteTrack was made for, so the overlap is measured on boxes grown by `buffer`
// of their size (more for a longer gap: the buffered IoU of C-BIoU), and the Kalman filter's speeds are per `step`
// ms. square: a box is matched as the square of its longer side (its body's length), so a person who goes from
// standing to lying is still the same track. minSide: small boxes (hands) are matched as at least that wide (of the
// picture's width). Boxes are fractions of the picture ([x, y, w, h]); aspect: its width / height. pos, vel: how much
// a thing's place and speed may change from step to step, of its box's height (the Kalman filter's process noise:
// ByteTrack's own 1/20 and 1/160, made for video at 30 frames a second, by default; a thing that changes its speed at
// once between pictures, as a hand does, needs more, or the filter follows it only half way and loses it). A tracker
// keeps what it knows of each thing in track.data (null until it sets it). One that knows better than the filter
// where a thing is by now (an item in a hand: where the hand is) says so before the picture (carry).
const POS = 1 / 20, VEL = 1 / 160; // ByteTrack's: the measurement noise (how exact a detector's box is) is POS too
const DEFAULTS = { high: 0.5, low: 0.1, match: 0.8, lowMatch: 0.5, newMatch: 0.7, buffer: 0, square: false, minSide: 0, step: 1000, lostMs: Infinity, lostFrames: Infinity, coastMs: 2000, minHits: 2, maxTracks: 50, same: 0.85, pos: POS, vel: VEL };

export class ByteTrack {
  constructor(opts = {}) { this.o = { ...DEFAULTS, ...opts }; this.tracks = []; this.seq = 0; }
  // The track's thing is at box ([x, y, w, h]) now, whatever its filter thinks: the next picture looks for it there.
  carry(track, box) { const [cx, cy] = toXyah(shape(box, track.aspect, this.o)); track.mean[0] = cx; track.mean[1] = cy; track.mean[4] = track.mean[5] = 0; }
  // The track is over: what it followed is known to be gone.
  drop(track) { const i = this.tracks.indexOf(track); if (i >= 0) this.tracks.splice(i, 1); }
  // One picture's boxes ([{ box, score, ... }]) taken at t. Returns { matched: [{ track, det }], started: [{ track,
  // det }], ended: [track] }: matched, every counted track found in this picture (one just counted too, its data
  // still null) with its box; started, the tracks this picture's boxes began (in matched too where one finding
  // counts); ended, the tracks that have gone (removed from this.tracks).
  update(dets, t, aspect = 1) {
    const o = this.o, ended = [];
    // A track lost for longer than lostMs has gone before this picture is matched (also when no picture came since).
    for (const tr of this.tracks.filter(tr => t - tr.last > o.lostMs)) { this.tracks.splice(this.tracks.indexOf(tr), 1); ended.push(tr); }
    const valid = dets.filter(d => d.box && d.box[2] > 0 && d.box[3] > 0 && (d.score ?? 1) >= o.low);
    const high = valid.filter(d => (d.score ?? 1) >= o.high), low = valid.filter(d => (d.score ?? 1) < o.high);
    for (const tr of this.tracks) predict(tr, t, o);
    const counted = this.tracks.filter(tr => tr.hits >= o.minHits), fresh = this.tracks.filter(tr => tr.hits < o.minHits);
    const first = pairUp(counted, high, o.match, t, aspect, o);
    const second = pairUp(counted.filter(tr => !first.tracks.has(tr) && tr.state === 'tracked'), low, o.lowMatch, t, aspect, o);
    const third = pairUp(fresh, high.filter(d => !first.dets.has(d)), o.newMatch, t, aspect, o);
    const pairs = [...first.pairs, ...second.pairs, ...third.pairs], found = new Set(pairs.map(p => p[0])), used = new Set(pairs.map(p => p[1]));
    for (const [tr, d] of pairs) correct(tr, d, t, aspect, o);
    for (const tr of this.tracks) if (!found.has(tr)) { tr.state = 'lost'; tr.misses++; }
    // A new track counts from its minHits-th finding: one found once and missed in the next picture was nothing.
    const gone = tr => (tr.hits < o.minHits && !found.has(tr)) || t - tr.last > o.lostMs || tr.misses >= o.lostFrames;
    for (const tr of this.tracks.filter(gone)) { this.tracks.splice(this.tracks.indexOf(tr), 1); ended.push(tr); }
    const started = [];
    for (const d of high) {
      if (used.has(d) || this.tracks.length >= o.maxTracks) continue;
      const tr = start(++this.seq, d, t, aspect, o); this.tracks.push(tr); found.add(tr); started.push({ track: tr, det: d });
      if (o.minHits <= 1) pairs.push([tr, d]);
    }
    // A track found in this picture on the place of one lost (a new track over a thing whose track missed it): the one
    // followed for less time goes.
    const kept = this.tracks;
    for (const a of kept.filter(tr => found.has(tr))) for (const b of kept.filter(tr => !found.has(tr))) {
      if (!kept.includes(a) || !kept.includes(b) || iou(boxOf(a), boxOf(b)) < o.same) continue;
      const drop = a.last - a.first > b.last - b.first ? b : a;
      kept.splice(kept.indexOf(drop), 1); ended.push(drop);
    }
    return { matched: pairs.filter(([tr]) => tr.hits >= o.minHits && this.tracks.includes(tr)).map(([track, det]) => ({ track, det })), started: started.filter(x => this.tracks.includes(x.track)), ended };
  }
}

// ---------- matching ----------
// A found box as it is followed and matched: square, at least minSide (the Kalman filter follows that box, so a fall
// is only a move of it), and for the overlap grown by the buffer.
function shape(b, aspect, o, grow = 0) {
  let [x, y, w, h] = b;
  if (o.square) { const s = Math.max(w, h / aspect); x += w / 2 - s / 2; y += h / 2 - s * aspect / 2; w = s; h = s * aspect; }
  if (w < o.minSide) { x -= (o.minSide - w) / 2; w = o.minSide; }
  if (h < o.minSide * aspect) { y -= (o.minSide * aspect - h) / 2; h = o.minSide * aspect; }
  return grow ? [x - w * grow, y - h * grow, w * (1 + 2 * grow), h * (1 + 2 * grow)] : [x, y, w, h];
}
export function iou(a, b) {
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]), h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const i = w * h;
  return i / (a[2] * a[3] + b[2] * b[3] - i);
}
// The tracks and boxes that are one another's this round: the cheapest assignment by 1 - buffered IoU, each pair at
// most limit.
function pairUp(tracks, dets, limit, t, aspect, o) {
  const out = { pairs: [], tracks: new Set(), dets: new Set() };
  if (!tracks.length || !dets.length) return out;
  const cost = tracks.map(tr => {
    const grow = o.buffer * Math.min(3, Math.max(1, (t - tr.last) / o.step)), at = shape(boxOf(tr), aspect, o, grow);
    return dets.map(d => 1 - iou(at, shape(d.box, aspect, o, grow)));
  });
  for (const [i, j] of assign(cost, limit)) { out.pairs.push([tracks[i], dets[j]]); out.tracks.add(tracks[i]); out.dets.add(dets[j]); }
  return out;
}
// The cheapest one-to-one assignment of rows to columns of a cost matrix, keeping the pairs that cost at most limit:
// [[row, column]]. The Hungarian method on the matrix made square, where a pair over the limit costs the same as
// none (as lapjv's cost limit in ByteTrack's code).
export function assign(cost, limit) {
  const n = cost.length, m = n ? cost[0].length : 0;
  if (!n || !m) return [];
  const N = Math.max(n, m), none = limit + 1e-3;
  const a = (i, j) => i < n && j < m && cost[i][j] <= limit ? cost[i][j] : none;
  const u = new Float64Array(N + 1), v = new Float64Array(N + 1), p = new Int32Array(N + 1), way = new Int32Array(N + 1);
  for (let i = 1; i <= N; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(N + 1).fill(Infinity), used = new Uint8Array(N + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity, j1 = 0;
      for (let j = 1; j <= N; j++) {
        if (used[j]) continue;
        const cur = a(i0 - 1, j - 1) - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= N; j++) if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta;
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  const out = [];
  for (let j = 1; j <= N; j++) { const i = p[j] - 1; if (i >= 0 && i < n && j - 1 < m && cost[i][j - 1] <= limit) out.push([i, j - 1]); }
  return out;
}

// ---------- the Kalman filter of a box: state [cx, cy, w/h, h, and their speeds per step] ----------
const toXyah = ([x, y, w, h]) => [x + w / 2, y + h / 2, w / h, h];
// A track's box now (as followed: shape): where its filter has it.
const boxOf = tr => { const [cx, cy, a, h] = tr.mean, w = a * h; return [cx - w / 2, cy - h / 2, w, h]; };
const diag = v => v.map((x, i) => v.map((_, j) => (i === j ? x * x : 0)));
function start(id, d, t, aspect, o) {
  const z = toXyah(shape(d.box, aspect, o)), h = z[3];
  return { id, box: d.box, score: d.score ?? 1, label: d.label, state: 'tracked', hits: 1, misses: 0, first: t, last: t, kfAt: t, data: null, aspect,
    mean: [...z, 0, 0, 0, 0], cov: diag([2 * o.pos * h, 2 * o.pos * h, 1e-2, 2 * o.pos * h, 10 * o.vel * h, 10 * o.vel * h, 1e-5, 10 * o.vel * h]) };
}
// The filter moved on to t (at most coastMs past the track's last finding: a track lost longer stays where it was
// heading then, and is not carried off).
function predict(tr, t, o) {
  const until = Math.min(t, tr.last + o.coastMs), dt = (until - tr.kfAt) / o.step;
  if (dt <= 0) return;
  const m = tr.mean, P = tr.cov, h = m[3];
  for (let i = 0; i < 4; i++) m[i] += dt * m[i + 4];
  // P = F P F' + Q, F = [[I, dt I], [0, I]]
  const FP = P.map((row, i) => (i < 4 ? row.map((x, j) => x + dt * P[i + 4][j]) : row.slice()));
  const next = FP.map(row => row.map((x, j) => (j < 4 ? x + dt * row[j + 4] : x)));
  const q = [o.pos * h, o.pos * h, 1e-2, o.pos * h, o.vel * h, o.vel * h, 1e-5, o.vel * h];
  for (let i = 0; i < 8; i++) next[i][i] += q[i] * q[i] * dt;
  tr.cov = next; tr.kfAt = until;
}
// The track found at box d at t: the filter corrected by it.
function correct(tr, d, t, aspect, o) {
  const z = toXyah(shape(d.box, aspect, o)), m = tr.mean, P = tr.cov, h = m[3];
  const r = [POS * h, POS * h, 1e-1, POS * h];
  const S = [0, 1, 2, 3].map(i => [0, 1, 2, 3].map(j => P[i][j] + (i === j ? r[i] * r[i] : 0)));
  const Si = invert(S);
  if (Si) {
    // K = P H' S^-1 (8 x 4); mean += K (z - H mean); P -= K H P
    const K = P.map(row => [0, 1, 2, 3].map(j => row[0] * Si[0][j] + row[1] * Si[1][j] + row[2] * Si[2][j] + row[3] * Si[3][j]));
    const y = [0, 1, 2, 3].map(i => z[i] - m[i]);
    for (let i = 0; i < 8; i++) m[i] += K[i][0] * y[0] + K[i][1] * y[1] + K[i][2] * y[2] + K[i][3] * y[3];
    tr.cov = P.map((row, i) => row.map((x, j) => x - (K[i][0] * P[0][j] + K[i][1] * P[1][j] + K[i][2] * P[2][j] + K[i][3] * P[3][j])));
  } else tr.mean = [...z, 0, 0, 0, 0];
  if (!(tr.mean[2] > 0 && tr.mean[3] > 0)) tr.mean = [...z, 0, 0, 0, 0];
  Object.assign(tr, { box: d.box, score: d.score ?? 1, label: d.label ?? tr.label, state: 'tracked', hits: tr.hits + 1, misses: 0, last: t, kfAt: t, aspect });
}
// A small matrix's inverse (Gauss-Jordan), or null when it has none.
function invert(A) {
  const n = A.length, M = A.map((row, i) => [...row, ...row.map((_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-18) return null;
    [M[c], M[p]] = [M[p], M[c]];
    const k = M[c][c];
    for (let j = 0; j < 2 * n; j++) M[c][j] /= k;
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c]; if (f) for (let j = 0; j < 2 * n; j++) M[r][j] -= f * M[c][j]; }
  }
  return M.map(row => row.slice(n));
}
