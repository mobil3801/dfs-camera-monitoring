// Makes the lines of words the server's picture model (server/detector-worker.js: CLIP ViT-B/16, the picture half only
// on the server) compares a cut of a camera picture against, each with its vector:
//  - server/cash-words.json, for the cash watch (cashOf): each line of CASH is something a hand at a store counter may
//    hold or a register zone may show; the ones with true are bank notes, and a line can carry the name of what the
//    hand holds (heldOf: a lottery ticket, a scratch card, coins, a phone...).
//  - server/scene-words.json, for the scene cues (sceneOf; analyzer.js watchScene): per alert rule that has one
//    (rules-catalog.js `scene`), what the rule is about (true) and what looks like it or is simply there (the lines
//    without, and COMMON, which every scene gets), and how the picture is cut for it: 'tiles' (the whole picture
//    and its four quarters) or 'people' (around each person the tracker follows).
// This script runs the model's text half once, here, and stores each line's vector, so the server needs neither the
// text model (62 MB) nor its tokenizer. Run it again after changing the words, then run the tests:
//   npm i --no-save @huggingface/transformers
//   node scripts/clip-words.mjs            (both files; "cash" or "scene" as the first argument for one of them)
// (or give the installed package's main file as the second argument when it lives elsewhere).
// The cash words are measured, not guessed (README.md, "The cash watch"). The scene words are not yet measured on a
// site's own pictures: a scene cue only asks the AI for a look, it never alerts (README.md, "Looks on cues").
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const MODEL = 'Xenova/clip-vit-base-patch16';
// Each line: [text, bank notes?, the name of what a hand holds when its cut looks most like this line (heldOf: the
// word on the hand's box, for the AI's picture and the live tiles), only a name?]. The lines that are only a name
// (extra) do not count in the bank note score (cashOf): that score stays as it was measured.
const CASH = [
  ['paper money', true, 'cash'], ['dollar bills in a hand', true, 'cash'], ['a stack of banknotes', true, 'cash'],
  ['an empty hand'], ['a phone', false, 'phone'], ['a paper receipt', false, 'receipt'], ['a credit card', false, 'card'], ['a touchscreen'], ['a glove'], ['a counter'],
  ['a keyboard'], ['bottles and cans', false, 'merchandise'], ['the floor'], ['a cash register'], ['a sheet of paper', false, 'paper'], ['a lottery ticket', false, 'lottery ticket'],
  ['a pack of cigarettes', false, 'cigarettes'],
  ['coins in a hand', false, 'coins', true], ['a scratch-off lottery card', false, 'scratch card', true],
];
const COMMON = ['an empty store aisle', 'shelves full of products', 'a store counter', 'a clean floor', 'people walking in a store', 'a parking lot with cars', 'a gas station', 'a ceiling with lights', 'a wall and a door', 'a dark empty room at night'];
const SCENES = {
  fire: { cuts: 'tiles', words: [
    ['flames and fire', true], ['something burning with open flames', true], ['thick smoke filling a room', true], ['black smoke rising', true],
    ['bright lights and reflections'], ['a red or orange sign'], ['steam from a coffee machine'], ['car headlights at night'], ['sunlight through a window'], ['a glowing screen'],
  ] },
  spill: { cuts: 'tiles', words: [
    ['a puddle of liquid spilled on the floor', true], ['a wet spill on a store floor', true], ['broken glass on the floor', true],
    ['a shiny polished floor'], ['light reflected on the floor'], ['a floor mat'], ['boxes standing on the floor'], ['a wet floor sign'], ['a shadow on the floor'],
  ] },
  exit: { cuts: 'tiles', words: [
    ['a doorway blocked by boxes', true], ['boxes stacked in front of a door', true], ['a cart blocking an exit door', true],
    ['a closed door'], ['an open door with a clear path'], ['a person walking through a door'], ['boxes stacked beside a wall'], ['a glass entrance door'],
  ] },
  pumps: { cuts: 'tiles', words: [
    ['a person smoking a cigarette at a gas pump', true], ['fuel spilled on the ground at a gas pump', true], ['fire at a gas pump', true],
    ['a car parked at a gas pump'], ['a person fueling a car'], ['a wet road after rain'], ['a person holding a phone at a gas pump'], ['an empty gas pump'],
  ] },
  weapon: { cuts: 'people', words: [
    ['a person pointing a gun', true], ['a person holding a handgun', true], ['a person holding a knife', true], ['a person holding a rifle', true],
    ['a person holding a phone'], ['a person holding a bottle'], ['a person holding a wallet'], ['a person standing with empty hands'], ['a person carrying a bag'], ['a cashier at a register'], ['a person walking'],
  ] },
  grazing: { cuts: 'people', words: [
    ['a person eating food in a store aisle', true], ['a person drinking from a bottle in a store', true], ['a person opening a food package', true],
    ['a person holding a product'], ['a person reading a label'], ['a person walking with a basket'], ['a person talking on the phone'], ['a person standing'], ['a cashier at a register'],
  ] },
};

const which = ['cash', 'scene'].includes(process.argv[2]) ? process.argv[2] : '', from = process.argv[which ? 3 : 2];
const { AutoTokenizer, CLIPTextModelWithProjection } = await import(from ? pathToFileURL(from).href : '@huggingface/transformers');
const tokenizer = await AutoTokenizer.from_pretrained(MODEL), model = await CLIPTextModelWithProjection.from_pretrained(MODEL, { dtype: 'q8' });
// Each line's unit vector, four decimals.
async function vectors(texts) {
  const { text_embeds: e } = await model(tokenizer(texts, { padding: true, truncation: true }));
  const size = e.dims[1];
  return { size, list: texts.map((_, i) => { const v = Array.from(e.data.slice(i * size, (i + 1) * size)), n = Math.hypot(...v); return v.map(x => Math.round(x / n * 1e4) / 1e4); }) };
}
const write = (name, data) => fs.writeFileSync(new URL(`../server/${name}`, import.meta.url), JSON.stringify(data).replace(/\{"text"/g, '\n{"text"') + '\n');

if (which !== 'scene') {
  const { size, list } = await vectors(CASH.map(w => w[0]));
  write('cash-words.json', { model: MODEL, size, words: CASH.map(([text, cash, name, extra], i) => ({ text, ...(cash && { cash: true }), ...(name && { name }), ...(extra && { extra: true }), e: list[i] })) });
  console.log(`${CASH.length} lines of ${size} numbers -> server/cash-words.json`);
}
if (which !== 'cash') {
  const scenes = {}; let size = 0, lines = 0;
  for (const [name, s] of Object.entries(SCENES)) {
    const all = [...s.words, ...COMMON.map(text => [text])], v = await vectors(all.map(w => w[0]));
    size = v.size; lines += all.length;
    scenes[name] = { cuts: s.cuts, words: all.map(([text, hit], i) => ({ text, ...(hit && { hit: true }), e: v.list[i] })) };
  }
  write('scene-words.json', { model: MODEL, size, scenes });
  console.log(`${Object.keys(scenes).length} scenes, ${lines} lines of ${size} numbers -> server/scene-words.json`);
}
