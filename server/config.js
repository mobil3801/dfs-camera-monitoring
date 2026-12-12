// Paths and process-level settings. Everything a user can change at runtime lives in the DB settings instead.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
export const FRAMES_DIR = path.join(DATA_DIR, 'frames');
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const PORT = Number(process.env.PORT) || 8080;
export const HOST = process.env.HOST || '0.0.0.0';
export const APP_NAME = 'DFS Camera Monitoring';

// Severity order shared by the analyzer, notifier and API filters.
export const SEVERITIES = ['info', 'warning', 'critical'];
export const sevRank = s => Math.max(0, SEVERITIES.indexOf(s));
