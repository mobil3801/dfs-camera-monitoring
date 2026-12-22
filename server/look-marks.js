// The marks on the pictures a look gives the vision AI (settings.analysis.lookMarks, on by default; analyzer.js
// analyze): everything the server's own detectors found in the look's frame, drawn on the copy of the frame the model
// gets, each as a box with its name written at its top left corner (zones.js outlineZones), and on each moment of the motion strip
// (owner, 2026-12-21: "Draw all detections on the camera screen, so it will helps AI model to analyze", "the camera
// frame and video", "Use a name for the marked box like Human or Person, Employee, Merchandise, Cash, Coin, Scratch
// Cards, Lottery Tickets"). The model then sees who the measurements in its prompt are about (the person tracker's
// letters, the cash watch's hand numbers), that someone it might take for a customer is staff, that a zone it might
// call empty has a person in it, and that a hand it might see cash in was looked at and holds a phone.
// What is drawn, and its name:
//  - PERSON A / EMPLOYEE A: each person the person check's detector found in the frame, with the letter the person
//    tracker follows them under (people.js) and EMPLOYEE for one it knows as staff (a recognized face, or the camera's
//    staff area). Not one the AI already said is nobody (a poster, a mannequin: people.js doubtPeople).
//  - MERCHANDISE A: an item that person was seen taking from its place (a shelf, a rack, a cooler, a stack), as the item
//    tracker follows it in their hand (the goods detector's: goods.js, people.js followItems; never their own phone), where the detector saw it: not where the
//    tracker only thinks it is, and not one that went out of sight (the prompt says that).
//  - HAND 3, with what it holds when the server's picture model can name it (HAND 3 LOTTERY TICKET, SCRATCH CARD,
//    COINS, PHONE, RECEIPT, CARD, CIGARETTES, MERCHANDISE, PAPER: detector-worker.js heldOf) or how much it looks like
//    bank notes (HAND 3 4%), and HAND 3 CASH 90% around bank notes in a hand: the cash watch's (cash-watch.js), on a
//    camera a cash rule watches.
//  - CAR, TRUCK, BUS, MOTORCYCLE, BICYCLE, with the license plate the plate reader read on it; BAG.
//  - KNIFE?, BAT?: the detector's labels a rule asks for (rules-catalog.js objects): a guess, it also takes tools for them.
// Not drawn: goods on shelves and furniture (hundreds of boxes that say nothing), the AI's own earlier marks (its
// guesses would come back to it as facts), poses, and words about what someone does (lying, fast, hand to body): a
// box says where something is and what the detector takes it for, never what happens. The words in the prompt
// (legend) say so, that the detectors make mistakes and miss things, and how to read an item's red box from moment to
// moment of the strip.
// Everything here is geometry and words: nothing is read from a picture and nothing is called (test/look-marks.test.js).
// The names are the tiles' too (personName, ITEM_NAME, thingName: people.js peopleMarks and itemMarks, analyzer.js
// trackPeople), so the live view and the AI's picture call a thing the same.
import { overlap, handBox } from '../public/js/boxes.js';

// What a person, an item in a hand and a thing the detector found are called.
export const personName = staff => staff ? 'Employee' : 'Person';
export const ITEM_NAME = 'Merchandise';
const THING_NAMES = { 'baseball bat': 'bat', handbag: 'bag', backpack: 'bag', suitcase: 'bag' };
export const thingName = label => THING_NAMES[label] || label;

// The colors of the boxes ([r, g, b]), named in the legend. The rules' zones have their own (zones.js COLORS).
export const MARK_COLORS = { person: [255, 255, 255], staff: [190, 150, 255], item: [255, 80, 80], thing: [235, 190, 130], weapon: [255, 80, 80], hand: [80, 150, 255], cash: [60, 220, 110] };
const SAME = 0.3;        // a detector's person and a tracker's are the same person from this much overlap
const SURE = 0.4;        // a vehicle, a bag or a rule's object counts from this score of the detector's
const PLATE_SAME = 0.6;  // a plate read on a vehicle that stood where this one stands (analyzer.js readPlates)
const PEOPLE_MAX = 12, THINGS_MAX = 6, ITEMS_MAX = 6, TILE_MAX = 8;
const area = b => b[2] * b[3], largest = (a, b) => area(b.box) - area(a.box);
const up = s => String(s).toUpperCase().replace(/[^A-Z0-9%? -]/g, ' ').replace(/\s+/g, ' ').trim();

// The vehicles, bags and rule's objects among the detector's objects of a picture, each with its name and, for a
// vehicle, the plate read on it: [{ kind: 'vehicle' | 'bag' | 'weapon', name, plate, box }].
// opts: { vehicles, bags: the detector's labels of each (Sets), wanted: the labels a rule asks for, plates: the
// vehicles read lately on the camera ([{ box, plate }]) }.
export function things(objects, { vehicles = new Set(), bags = new Set(), wanted = [], plates = [] } = {}) {
  const want = new Set(wanted), out = [];
  for (const o of objects || []) {
    if (!(o.score >= SURE) || !o.box) continue;
    const kind = vehicles.has(o.label) ? 'vehicle' : want.has(o.label) ? 'weapon' : bags.has(o.label) ? 'bag' : '';
    if (!kind) continue;
    const plate = kind === 'vehicle' ? plates.find(p => p.plate && overlap(p.box, o.box) > PLATE_SAME)?.plate || '' : '';
    out.push({ kind, name: thingName(o.label), plate, box: o.box });
  }
  return out.sort(largest).slice(0, THINGS_MAX);
}
// Those things as the live tiles draw them (analyzer.js trackPeople sends them with the people): 'Car · ABC1234', 'Bag'.
const cap = s => s[0].toUpperCase() + s.slice(1);
export const thingMarks = (objects, opts) => things(objects, opts).map(x => ({ label: `${cap(x.name)}${x.kind === 'weapon' ? '?' : ''}${x.plate ? ` · ${x.plate}` : ''}`, box: x.box }));

// The people of a picture, each with the tracker's letter and whether they are staff: the detector's people of that
// picture (objects; null when it gave none: not running, busy), each named as the tracker's person there (people:
// [{ id, box, staff }], the most overlapping one, SAME at least), without those on a place the AI found nobody at
// (doubted: boxes). Without the detector's, the tracker's people where it had them.
function peopleOf(objects, people, doubted) {
  if (!objects) return people.map(p => ({ box: p.box, id: p.id, staff: !!p.staff }));
  const used = new Set();
  return objects.filter(o => o.label === 'person' && o.box && !doubted.some(d => overlap(d, o.box) >= SAME)).map(o => {
    const [best] = people.filter(p => !used.has(p)).map(p => ({ p, v: overlap(p.box, o.box) })).sort((a, b) => b.v - a.v);
    const p = best?.v >= SAME ? best.p : null;
    if (p) used.add(p);
    return { box: o.box, id: p?.id || '', staff: !!p?.staff };
  });
}
// A hand of the cash watch (track.js watchAt: { id: 'h3' | 'c3', box, hand | cash, pct, holds, note }) as a mark: the
// cash in a hand, green, 'HAND 3 CASH 90%'; else the hand, blue, with what it holds by name or its bank note score.
function handMark(o, text = true) {
  const n = o.id.slice(1);
  if (o.cash) return { box: o.box, rgb: MARK_COLORS.cash, text: text ? up(`HAND ${n} CASH ${o.note || ''}`) : '' };
  return { box: handBox(o.box), rgb: MARK_COLORS.hand, text: text ? up(`HAND ${n} ${o.holds || (o.pct === undefined ? '' : `${o.pct}%`)}`) : '' };
}
// The watch's hands to draw: a hand that holds cash is drawn as its cash alone.
const handsOf = watch => { const cash = new Set(watch.filter(o => o.cash).map(o => o.id.slice(1))); return watch.filter(o => o.cash || !cash.has(o.id.slice(1))); };

// The marks of a look's frame: { marks: [{ box, rgb, text }] (zones.js outlineZones draws them, the first under the
// later ones: people, then things, then what is in hands), kinds: what was drawn, for the legend }.
// found: { objects (the detector's, of the frame; null: none), people (the tracker's at that moment), doubted, items
// (the items in hands: [{ name, who, box }]), watch (the cash watch's hands and cash), and things' opts }.
export function lookMarks({ objects = null, people = [], doubted = [], items = [], watch = [], ...opts } = {}) {
  const marks = [], kinds = new Set();
  for (const p of peopleOf(objects, people, doubted).sort(largest).slice(0, PEOPLE_MAX)) {
    kinds.add(p.staff ? 'staff' : 'person'); if (p.id) kinds.add('letters');
    marks.push({ box: p.box, rgb: MARK_COLORS[p.staff ? 'staff' : 'person'], text: up(`${personName(p.staff)} ${p.id}`) });
  }
  const held = items.slice(0, ITEMS_MAX);
  for (const x of things(objects, opts)) {
    if (held.some(i => overlap(i.box, x.box) >= SAME)) continue; // followed in a hand: drawn as that
    kinds.add(x.kind); if (x.plate) kinds.add('plate');
    marks.push({ box: x.box, rgb: MARK_COLORS[x.kind === 'weapon' ? 'weapon' : 'thing'], text: up(`${x.name}${x.kind === 'weapon' ? '?' : ''} ${x.plate}`) });
  }
  for (const i of held) { kinds.add('item'); marks.push({ box: i.box, rgb: MARK_COLORS.item, text: up(`${i.name || ITEM_NAME} ${i.who || ''}`) }); }
  for (const o of handsOf(watch)) { kinds.add(o.cash ? 'cash' : 'hand'); if (o.holds) kinds.add('holds'); marks.push(handMark(o)); }
  return { marks, kinds };
}

// The AI's boxes, made as large as what they mark (owner, 2026-12-21: "Drawing boxes' size should match with the
// detected objects", "Some boxes are marked too big"): a vision model's box of a person, a vehicle or a bag is often
// loose (half again the person, or two people in one). Each such object of a look (objects: { label, box }; kindOf:
// what kind of thing its label names, 'person', 'vehicle', 'bag' or '') takes the box of the detector's object of that
// kind it overlaps most (found: the detector's objects of the same frame, each given to one object at most), from
// FIT of overlap; one the detector did not find keeps the model's box. The objects are changed in place.
// A loose box overlaps the detector's little by that measure though it is around the same thing: so one that covers
// COVERS of the detector's box fits from LOOSE of overlap.
const FIT = 0.3, LOOSE = 0.12, COVERS = 0.7;
export const covers = (a, b, v) => v * (area(a) + area(b)) / (1 + v) / area(b); // how much of box b is inside box a (v: their overlap)
export function fitBoxes(objects, found, kindOf, kinds) {
  const free = (found || []).filter(o => o.box && o.score >= SURE).map(o => ({ box: o.box, kind: kinds(o.label) })).filter(o => o.kind);
  const pairs = objects.flatMap(o => { const k = o.box && kindOf(o.label); return k ? free.filter(f => f.kind === k).map(f => ({ o, f, v: overlap(o.box, f.box) })) : []; })
    .filter(p => p.v >= FIT || (p.v >= LOOSE && covers(p.o.box, p.f.box, p.v) >= COVERS)).sort((a, b) => b.v - a.v);
  const done = new Set();
  for (const { o, f } of pairs) { if (done.has(o) || done.has(f)) continue; done.add(o); done.add(f); o.box = f.box.map(v => Math.round(v * 1000) / 1000); }
  return objects;
}

// A box of the frame ([x, y, w, h], fractions) as a box of the part of it a strip was cut from (region; null: the
// whole frame), cut to that part; null when (nearly) nothing of it is inside.
const MIN_SIDE = 0.02;
export function inRegion(b, r) {
  if (!r) return b;
  const x0 = Math.max(0, (b[0] - r[0]) / r[2]), y0 = Math.max(0, (b[1] - r[1]) / r[3]), x1 = Math.min(1, (b[0] + b[2] - r[0]) / r[2]), y1 = Math.min(1, (b[1] + b[3] - r[1]) / r[3]);
  return x1 - x0 >= MIN_SIDE && y1 - y0 >= MIN_SIDE ? [x0, y0, x1 - x0, y1 - y0].map(v => Math.round(v * 1000) / 1000) : null;
}
// The marks of a motion strip: for each of its moments (moments: [{ people, items, watch }] as lookMarks takes them,
// where the trackers had them then), the same boxes in the same colors on that moment's part of the strip (tile: its
// number), cut to the part the strip shows (region). A strip's pictures are small: a person has only their letter on
// the plate, and what is in a hand has no words (the first picture names them). A moment with a region of its own (a
// person's track sheet, whose cut moves with the person: analyzer.js trackSheet) is cut to that one.
export function stripMarks(moments, region = null) {
  const marks = [];
  moments.forEach((m, tile) => {
    const list = [
      ...(m.people || []).slice(0, PEOPLE_MAX).map(p => ({ box: p.box, rgb: MARK_COLORS[p.staff ? 'staff' : 'person'], text: up(p.id || '') })),
      ...(m.items || []).slice(0, ITEMS_MAX).map(i => ({ box: i.box, rgb: MARK_COLORS.item, text: '' })),
      ...handsOf(m.watch || []).map(o => handMark(o, false))
    ];
    for (const x of list.slice(0, TILE_MAX)) { const box = inRegion(x.box, m.region || region); if (box) marks.push({ ...x, box, tile }); }
  });
  return marks;
}

// What the look's prompt says about the marks (kinds: lookMarks'; strip: the motion strip has them too): only the
// kinds that were drawn, then what a box is and is not. '' when nothing was drawn.
// items: the strip has an item's box on one of its moments (the first picture may have none).
// video: the strip went as the look's video (analyzer.js lookStrips), and is called that.
export function legend(kinds, strip = false, items = false, video = false) {
  if (!kinds?.size) return '';
  const name = video ? 'video' : 'motion strip';
  const has = k => kinds.has(k), parts = [];
  if (has('person') || has('staff')) parts.push(`${[has('person') && 'a white box named PERSON around each person', has('staff') && 'a violet box named EMPLOYEE around each person the system knows as staff (by a recognized face, or by standing in the staff area the operator marked on this camera)'].filter(Boolean).join(', ')}${has('letters') ? ', followed by the letter the person tracker follows them under (the same letters as in the measurements above; a person with no letter is not followed yet)' : ''}`);
  if (has('item')) parts.push('a red box named MERCHANDISE with the letter of the person whose hand holds it, around a store item the item tracker saw that person take from its place (a shelf, a rack, a cooler, a stack) and follows in that hand');
  if (has('hand')) parts.push(`a blue box named HAND with the hand's number around each hand the hand detector found, followed${has('holds') ? ' by what the server\'s picture model takes the thing in that hand for when it can name it (such as LOTTERY TICKET, SCRATCH CARD, COINS, PHONE, RECEIPT, CARD, CIGARETTES, MERCHANDISE, PAPER: its best guess from a small cut, the picture decides), or' : ', once it has scored what that hand holds,'} by how much that looks like bank notes (a low percentage: no bank notes, whatever else the hand holds: a phone, a receipt, a card, nothing)`);
  if (has('cash')) parts.push('a green box named HAND, the number, CASH and a percentage around a hand that holds bank notes');
  if (has('vehicle') || has('bag')) parts.push(`a tan box around ${[has('vehicle') && `each vehicle, named by its kind (CAR, TRUCK, BUS, MOTORCYCLE, BICYCLE)${has('plate') ? ' and followed by its license plate when the server\'s plate reader read it' : ''}`, has('bag') && 'each bag (BAG)'].filter(Boolean).join(' and ')}`);
  if (has('weapon')) parts.push('a red box whose name ends in a question mark (KNIFE?, BAT?) around what the object detector takes for one: a guess, it also takes tools, utensils and other long things for them');
  return `On the first picture the server has drawn what its own detectors found in it at that moment, each as a box with its name written at the box's top left corner: ${parts.join('; ')}.${strip ? ` The ${name} has the same boxes in the same colors on each of its moments, where the server\'s trackers had them then (a person with only their letter, a hand or an item with no words; they can be a fraction of a second off).` : ''}${strip && (items || has('item')) ? ` On the ${video ? name : 'strip'} a red box is an item in a hand: follow it from moment to moment to see where that item went. A moment without it means only that the detector did not see the item there: the picture itself shows whether it is still in the hand, in a bag, a pocket or clothing, in a store basket, or back on the shelf.` : ''} The boxes and names are measurements drawn on the picture, not part of the scene: never describe them or list them as objects, and give your own boxes as if they were not there. A box says where something is and what a detector takes it for, never what it does: it is no evidence for a rule by itself, and neither is a name. The detectors make mistakes: a box can sit on a poster, a mannequin or a reflection, a name can be wrong (what the picture shows decides), and a person, hand or thing without a box was not found by them: nothing is known about it from here, and it counts just the same when you see it.`;
}
