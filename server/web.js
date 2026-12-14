// The console's own files (public/), served so that no browser keeps running old code after an update.
//  - The page (/) is never cached, and it names its style sheet and script under /b/<BUILD>/ (config.js BUILD,
//    the fingerprint of the code this server started with).
//  - /b/<BUILD>/... are the files of public/. The scripts import each other by relative paths, so the whole module
//    graph lives under the build's address: a new build is a new address for every file and nothing cached from an
//    older build can be used by mistake. These answers may be kept for good (immutable).
//  - Another build's address (a page from before a restart that is about to reload itself) and the plain paths
//    (/js/app.js: a page cached from before files had build addresses) get the current files, checked with the
//    server on every use.
// A page knows its own build from the address its code came from and compares it with the server's
// (public/js/update.js); the server's answer is /api/version (api.js) and the event stream's hello (events.js).
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { PUBLIC_DIR, BUILD } from './config.js';

export const web = express.Router();
// Read at start, like BUILD: files pulled later belong to the next start.
const page = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8').replace(/\b(href|src)="\/(css|js)\//g, `$1="/b/${BUILD}/$2/`);
const files = cache => express.static(PUBLIC_DIR, { index: false, setHeaders: res => res.set('Cache-Control', cache) });
const forGood = files('public, max-age=31536000, immutable'), checked = files('no-cache');

web.get(['/', '/index.html'], (req, res) => res.set('Cache-Control', 'no-store').type('html').send(page));
web.use('/b/:build', (req, res, next) => (req.params.build === BUILD ? forGood : checked)(req, res, next));
web.use(checked);
