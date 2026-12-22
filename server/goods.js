// Merchandise: what the server's detectors call the goods a hand can carry, in this one place, and the answer of the
// goods detector read into them (goodsOf). The goods detector is D-FINE-S (Peng et al., "D-FINE: Redefine Regression Task
// in DETRs as Fine-grained Distribution Refinement", ICLR 2025; Apache-2.0) trained on Objects365: 365 kinds of
// things, with cans, bags of chips, candy, cookies, boxes, cosmetics, cleaning products and cigarettes among them,
// where the person check's YOLOX-S knows the 80 kinds of COCO, a bottle and a cup but no can, bag of chips or box. It
// looks only at the hands of the people in view (detector-worker.js, the hands pass); while its file is not there yet
// YOLOX-S looks there instead, so both name goods, bags and baskets with the words below.
// What it is good at is where the thing in a hand is; what it calls it is often wrong on a small picture (a box of food
// is "Book" to it, a white bag "Cell Phone"). So the item tracker (people.js followItems) goes by the boxes whatever
// they are called, and names an item by the votes of all its pictures.
// Geometry and words alone: no picture, no model (test/detector.test.js).
import { overlap, handBox, centerIn } from '../public/js/boxes.js';
import { covers } from './look-marks.js';

// COCO's goods (the person check's detector): the ones of its 80 labels that a hand carries.
const COCO_GOODS = ['bottle', 'wine glass', 'cup', 'bowl', 'fork', 'knife', 'spoon', 'banana', 'apple', 'sandwich', 'orange', 'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'book', 'cell phone', 'remote', 'scissors', 'toothbrush', 'hair drier', 'teddy bear', 'sports ball', 'vase'];
// Objects365's, by the number of the class in the model's answer (its config.json id2label): the name each goes by
// here. Several classes share a name where a small picture cannot tell them apart (or the difference says nothing to an
// operator); 'package' is what a flat thing with print on it most likely is in a store (Book, Folder, Notepaper, Board
// Eraser, Pencil Case). A class that is not here is not something taken from a shelf and carried off in a hand:
// people, what they wear (a glove, a watch or a hat would be "in" every hand), furniture, vehicles, animals. Left out
// on purpose, for what it took for them on store video: headphones (a bare head), pens (the edge of a shelf), umbrellas
// (a wall of shelves).
const CLASSES = {
  bottle: [9, 291], can: [65], cup: [11], glass: [36], jug: [141], container: [16, 27, 31, 49, 96, 123, 210], box: [21, 160], package: [19, 206, 282, 298, 344],
  chips: [304, 231], candy: [188], cookies: [175], snack: [129, 267], 'ice cream': [228], bread: [63], cake: [98, 172, 330], donut: [151], sandwich: [201, 266], 'hot dog': [183, 235], pizza: [144],
  fruit: [83, 105, 113, 136, 156, 180, 199, 224, 237, 247, 251, 272, 275, 283, 289, 290, 299, 310, 318, 334, 360],
  food: [104, 108, 112, 118, 142, 153, 159, 182, 186, 196, 217, 218, 222, 234, 238, 260, 261, 262, 265, 279, 280, 281, 286, 292, 297, 305, 312, 314, 337, 338, 340, 341, 346, 348, 350, 351, 353, 354, 359, 361],
  cosmetics: [106, 245, 294, 356, 362], toothbrush: [227], brush: [198, 257, 352], tissues: [70, 103, 161, 226], 'cleaning product': [162], cigarettes: [197], lighter: [333],
  charger: [191, 203], tape: [243], CD: [285], candle: [72], toy: [71, 277], tool: [284, 287, 293, 300, 328], knife: [85], cutlery: [89, 94], scissors: [170],
  'cell phone': [62], wallet: [239], keys: [252], remote: [133], tablet: [244],
  handbag: [14], backpack: [39], suitcase: [121, 195],
  basket: [53], 'shopping cart': [125]
};
// A bag an item can go out of sight in; a store basket or cart, where it is simply being shopped; what a hand holds
// that is the person's own and never merchandise (owner, 2026-12-21: "Don't track Mobile Phone"; followed only so that it
// is not taken for something else: people.js); the goods.
export const BAGS = new Set(['handbag', 'backpack', 'suitcase']);
export const BASKETS = new Set(['basket', 'shopping cart']);
export const OWN = new Set(['cell phone', 'remote', 'wallet', 'keys', 'tablet']);
export const ITEMS = new Set([...COCO_GOODS, ...Object.keys(CLASSES)].filter(n => !BAGS.has(n) && !BASKETS.has(n)));
// Everything above: what the hands pass keeps of a picture, and the item tracker takes.
export const CARRIERS = new Set([...BAGS, ...BASKETS]);
export const isGoods = label => ITEMS.has(label) || CARRIERS.has(label);

const NAMES = Object.keys(CLASSES), KIND = new Map(NAMES.flatMap((n, i) => CLASSES[n].map(c => [c, i])));
const FEWER = 0.6; // a thing whose surest class is none of these (a head it takes for a helmet) counts from this share of that class's score
const SAME = 0.5, INSIDE = 0.8, PART = 0.35; // two boxes are one thing: this overlap; or one this much inside the other and at least this part of its size

// Of goods found more than once (by two of the model's answers, or by both detectors), the surest box of each. A bag or
// a basket is no rival of the item that lies in front of it.
const area = b => b[2] * b[3];
export function sameThing(a, b) {
  const v = overlap(a, b), [small, large] = area(a) < area(b) ? [a, b] : [b, a];
  return v >= SAME || (area(small) >= PART * area(large) && covers(large, small, v) >= INSIDE);
}
export function oneEach(goods) {
  const keep = [];
  for (const o of [...goods].sort((a, b) => b.score - a.score)) if (!keep.some(k => CARRIERS.has(k.label) === CARRIERS.has(o.label) && sameThing(k.box, o.box))) keep.push(o);
  return keep;
}

// The goods, bags and baskets in the goods detector's answer for a square cut of a picture: logits, a row of `classes`
// numbers (before a sigmoid) for each of the model's answers (it gives 300, most of them nothing), and boxes, each
// answer's middle and size as fractions of the cut. Those of at least minScore as { label, score, box: [x, y, w, h] }
// (fractions of the cut), one per thing (oneEach). min: the lowest score of a thing that only keeps a track the item
// tracker follows already (faint: true; ByteTrack's second round): from there up to minScore.
export function goodsOf(logits, boxes, classes, minScore, min = minScore) {
  const found = [], floor = -Math.log(1 / Math.min(min, minScore) - 1), clip = v => Math.max(0, Math.min(1, v)), r = v => Math.round(v * 1000) / 1000;
  for (let q = 0, o = 0; o + classes <= logits.length; q++, o += classes) {
    let top = -Infinity, best = -Infinity, kind = -1;
    for (let c = 1; c < classes; c++) { // 0: no class
      const z = logits[o + c]; if (z > top) top = z;
      if (z > best && z >= floor && KIND.has(c)) { best = z; kind = KIND.get(c); }
    }
    if (kind < 0) continue;
    const p = 1 / (1 + Math.exp(-best));
    if (p < FEWER / (1 + Math.exp(-top))) continue;
    const [cx, cy, w, h] = [0, 1, 2, 3].map(i => boxes[q * 4 + i]), x0 = clip(cx - w / 2), y0 = clip(cy - h / 2), x1 = clip(cx + w / 2), y1 = clip(cy + h / 2);
    if (x1 > x0 && y1 > y0) found.push({ label: NAMES[kind], score: Math.round(p * 100) / 100, box: [r(x0), r(y0), r(x1 - x0), r(y1 - y0)], ...(p < minScore && { faint: true }) });
  }
  return oneEach(found);
}

// The goods without those a hand holds that the cash watch (track.js watchNear: hands: [{ box, cash?, holds? }]) knows as
// something a register handles: bank notes, or what its picture model names one of MONEY. The goods detector knows no
// bank note, and takes a stack of them or a receipt for a package. Their middle in that hand's box, as it is drawn.
const MONEY = new Set(['coins', 'receipt', 'card', 'phone', 'lottery ticket', 'scratch card']);
export function notMoney(goods, hands = []) {
  const known = hands.filter(h => h.box && (h.cash || h.hot || MONEY.has(h.holds))).map(h => h.cash ? h.box : handBox(h.box));
  return known.length ? goods.filter(g => !ITEMS.has(g.label) || !known.some(b => centerIn(g.box, b))) : goods;
}
