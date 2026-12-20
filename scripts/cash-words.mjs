// Makes server/cash-words.json: what the cash watch's picture model (server/detector-worker.js cashOf: CLIP ViT-B/16,
// the picture half only on the server) compares a cut of a camera picture against. Each line of WORDS is something a
// hand at a store counter may hold or a register zone may show; the ones with cash: true are bank notes. This script
// runs the model's text half once, here, and stores each line's vector, so the server needs neither the text model
// (62 MB) nor its tokenizer. Run it again after changing WORDS (the words are measured, not guessed: README.md, "The
// cash watch"), then run the tests:
//   npm i --no-save @huggingface/transformers
//   node scripts/cash-words.mjs
// (or give the installed package's main file as the first argument when it lives elsewhere).
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const MODEL = 'Xenova/clip-vit-base-patch16';
const WORDS = [
  ['paper money', true], ['dollar bills in a hand', true], ['a stack of banknotes', true],
  ['an empty hand'], ['a phone'], ['a paper receipt'], ['a credit card'], ['a touchscreen'], ['a glove'], ['a counter'],
  ['a keyboard'], ['bottles and cans'], ['the floor'], ['a cash register'], ['a sheet of paper'], ['a lottery ticket'],
  ['a pack of cigarettes'],
];

const from = process.argv[2];
const { AutoTokenizer, CLIPTextModelWithProjection } = await import(from ? pathToFileURL(from).href : '@huggingface/transformers');
const tokenizer = await AutoTokenizer.from_pretrained(MODEL), model = await CLIPTextModelWithProjection.from_pretrained(MODEL, { dtype: 'q8' });
const { text_embeds: e } = await model(tokenizer(WORDS.map(w => w[0]), { padding: true, truncation: true }));
const size = e.dims[1];
const words = WORDS.map(([text, cash], i) => {
  const v = Array.from(e.data.slice(i * size, (i + 1) * size)), n = Math.hypot(...v);
  return { text, ...(cash && { cash: true }), e: v.map(x => Math.round(x / n * 1e4) / 1e4) };
});
const out = new URL('../server/cash-words.json', import.meta.url);
fs.writeFileSync(out, JSON.stringify({ model: MODEL, size, words }).replace(/\{"text"/g, '\n{"text"') + '\n');
console.log(`${words.length} lines of ${size} numbers -> server/cash-words.json`);
