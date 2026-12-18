// Publish a work from the paired Creation Studio folder into the website.
//
//   node scripts/publish.mjs <studio-folder> [options]
//   node scripts/publish.mjs --sync            # re-copy every entry that has a "source"
//
// <studio-folder> is a folder name (or unique part of one) inside
//   ../../04_Hobby/05_Daily Creation   (override with env MODULECELL_STUDIO_DIR)
//
// Options:
//   --id <entry-id>          Website entry ID (default: derived from YYYY_MMDD prefix)
//   --images a.png,b.jpg     Plates to publish (1–6), file names or paths relative to the studio folder
//   --audio x.wav            Audio file (default: auto-detect a single top-level audio file)
//   --interactive index.html Interactive HTML (default: auto-detect top-level index.html)
//   --no-interactive         Do not attach an interactive page even if index.html exists
//   --dry-run                Show what would happen, change nothing
//   --no-build               Skip running build.mjs afterwards
//
// Existing entry.json text (title, caption, alt, focus…) is never overwritten; only
// "source" is recorded and newly listed files are appended with TODO placeholders.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CONTENT_DIR = path.join(ROOT, 'content');
const RAW_DIR = path.join(ROOT, '_raw');
const STUDIO_DIR =
  process.env.MODULECELL_STUDIO_DIR ||
  path.resolve(ROOT, '..', '..', '..', '04_Hobby', '05_Daily Creation');

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.tif', '.tiff', '.avif']);
const AUDIO_EXT = new Set(['.wav', '.mp3', '.m4a', '.ogg', '.flac', '.aiff']);
const MAX_PLATES = 6;
const TODO = 'TODO';

// ---------- args ----------
function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith('--')) {
      args._.push(t);
      continue;
    }
    const key = t.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) args[key] = argv[++i];
    else args[key] = true;
  }
  return args;
}

const list = (v) =>
  typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : [];

// ---------- helpers ----------
async function walk(dir, base = dir) {
  const out = [];
  for (const d of await fs.readdir(dir, { withFileTypes: true })) {
    if (d.name.startsWith('.') || d.name === 'node_modules') continue;
    const abs = path.join(dir, d.name);
    if (d.isDirectory()) out.push(...(await walk(abs, base)));
    else out.push({ abs, rel: path.relative(base, abs), name: d.name, top: dir === base });
  }
  return out;
}

async function findStudioFolder(query) {
  if (!existsSync(STUDIO_DIR)) throw new Error(`Creation Studio not found: ${STUDIO_DIR}`);
  const dirs = (await fs.readdir(STUDIO_DIR, { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  const exact = dirs.find((d) => d.toLowerCase() === query.toLowerCase());
  if (exact) return exact;
  const hits = dirs.filter((d) => d.toLowerCase().includes(query.toLowerCase()));
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) throw new Error(`No studio folder matches "${query}".\nAvailable:\n  ${dirs.join('\n  ')}`);
  throw new Error(`"${query}" matches several folders:\n  ${hits.join('\n  ')}`);
}

function parseFolderName(folder) {
  const m = folder.match(/^(\d{4})_(\d{2})(\d{2})_(.+)$/);
  if (!m) return null;
  const topic = m[4];
  return {
    date: `${m[1]}-${m[2]}-${m[3]}`,
    topic,
    slug: topic.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
    titleGuess: topic.replace(/_/g, ' '),
  };
}

async function readEntry(id) {
  const p = path.join(CONTENT_DIR, id, 'entry.json');
  if (!existsSync(p)) return null;
  return JSON.parse(await fs.readFile(p, 'utf8'));
}

async function chooseEntryId(folder, info, explicitId) {
  if (explicitId) return explicitId;
  if (!info) throw new Error(`Folder "${folder}" is not named YYYY_MMDD_<Topic>; pass --id YYYY-MM-DD.`);
  // Reuse any entry already linked to this folder.
  for (const d of await fs.readdir(CONTENT_DIR, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const e = await readEntry(d.name);
    if (e?.source === folder) return d.name;
  }
  const base = await readEntry(info.date);
  if (!base) return info.date;
  return `${info.date}-${info.slug}`; // date already taken by another work
}

function resolveFile(files, wanted) {
  const norm = wanted.replace(/[\\/]+/g, path.sep).toLowerCase();
  const byRel = files.find((f) => f.rel.toLowerCase() === norm);
  if (byRel) return byRel;
  const byName = files.filter((f) => f.name.toLowerCase() === path.basename(norm));
  if (byName.length === 1) return byName[0];
  if (byName.length > 1)
    throw new Error(`"${wanted}" is ambiguous, use a relative path:\n  ${byName.map((f) => f.rel).join('\n  ')}`);
  throw new Error(`File not found in studio folder: ${wanted}`);
}

function fmtSize(bytes) {
  return bytes > 1024 * 1024 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}

async function copyIfChanged(src, dest, dryRun) {
  const [s, d] = await Promise.all([fs.stat(src), fs.stat(dest).catch(() => null)]);
  if (d && d.size === s.size && d.mtimeMs >= s.mtimeMs) return 'unchanged';
  if (!dryRun) {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
    await fs.utimes(dest, s.atime, s.mtime); // keep mtime so build.mjs sees real changes
  }
  return d ? 'updated' : 'copied';
}

function localAssetRefs(html) {
  // Relative src/href/import paths (./lib/x.js, lib/x.js, img.png) that build.mjs would NOT copy.
  const refs = new Set();
  const re = /(?:src|href)\s*=\s*["']([^"'#?]+)["']|(?:import|from)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;
  for (const m of html.matchAll(re)) {
    const ref = m[1] || m[2];
    if (!ref || /^(?:[a-z]+:|\/\/|data:|#)/i.test(ref)) continue;
    refs.add(ref);
  }
  return [...refs];
}

// ---------- core ----------
async function publishOne(folderQuery, args) {
  const dryRun = Boolean(args['dry-run']);
  const folder = await findStudioFolder(folderQuery);
  const info = parseFolderName(folder);
  const studioPath = path.join(STUDIO_DIR, folder);
  const files = await walk(studioPath);
  const id = await chooseEntryId(folder, info, typeof args.id === 'string' ? args.id : '');
  const existing = await readEntry(id);
  const warnings = [];

  console.log(`\n${folder}  ->  content/${id}/${existing ? ' (existing entry)' : ' (new entry)'}`);

  // --- pick plates ---
  let plateFiles;
  const explicit = list(args.images);
  if (explicit.length) {
    plateFiles = explicit.map((w) => resolveFile(files, w));
  } else if (existing?.images?.length) {
    plateFiles = existing.images.map((img) => resolveFile(files, img.file));
  } else {
    const candidates = files.filter((f) => IMAGE_EXT.has(path.extname(f.name).toLowerCase()));
    const top = candidates.filter((f) => f.top);
    if (top.length === 1) {
      plateFiles = top;
    } else {
      console.log('\nPick the plate(s) to publish with --images (1–6). Candidates:');
      for (const f of candidates) console.log(`  ${f.rel}  (${fmtSize((await fs.stat(f.abs)).size)})`);
      const heic = files.filter((f) => /\.hei[cf]$/i.test(f.name));
      if (heic.length) console.log(`  (HEIC not supported, export to JPG first: ${heic.map((f) => f.rel).join(', ')})`);
      process.exitCode = 2;
      return;
    }
  }
  if (plateFiles.length === 0 || plateFiles.length > MAX_PLATES)
    throw new Error(`Need 1–${MAX_PLATES} plates, got ${plateFiles.length}.`);
  const names = plateFiles.map((f) => f.name);
  if (new Set(names).size !== names.length) throw new Error(`Two plates share a file name: ${names.join(', ')}`);

  // --- audio ---
  let audioFile = null;
  if (typeof args.audio === 'string') audioFile = resolveFile(files, args.audio);
  else if (existing?.audio?.file) audioFile = resolveFile(files, existing.audio.file);
  else if (!existing) {
    const top = files.filter((f) => f.top && AUDIO_EXT.has(path.extname(f.name).toLowerCase()));
    if (top.length === 1) audioFile = top[0];
    else if (top.length > 1) warnings.push(`Several audio files found, none attached (use --audio): ${top.map((f) => f.name).join(', ')}`);
  }

  // --- interactive ---
  let interactiveFile = null;
  if (!args['no-interactive']) {
    if (typeof args.interactive === 'string') interactiveFile = resolveFile(files, args.interactive);
    else if (existing?.interactive?.file) interactiveFile = resolveFile(files, existing.interactive.file);
    else if (!existing) interactiveFile = files.find((f) => f.top && f.name.toLowerCase() === 'index.html') || null;
  }
  if (interactiveFile) {
    const html = await fs.readFile(interactiveFile.abs, 'utf8');
    const refs = localAssetRefs(html);
    if (refs.length)
      warnings.push(
        `Interactive page references local files that build.mjs does not copy (only the single HTML is published): ${refs.join(', ')} — inline them or load from a CDN.`
      );
  }

  // --- copy into _raw/<id>/ ---
  const rawDir = path.join(RAW_DIR, id);
  const toCopy = [...plateFiles, audioFile, interactiveFile].filter(Boolean);
  for (const f of toCopy) {
    const status = await copyIfChanged(f.abs, path.join(rawDir, f.name), dryRun);
    console.log(`  ${status.padEnd(9)} ${f.rel}  ->  _raw/${id}/${f.name}`);
  }

  // --- entry.json (merge, never clobber text) ---
  const entry = existing ? structuredClone(existing) : {};
  if (!existing) {
    const date = info?.date || id.slice(0, 10);
    const newest = Math.max(...(await Promise.all(toCopy.map(async (f) => (await fs.stat(f.abs)).mtimeMs))));
    const nd = new Date(newest);
    const pad = (n) => String(n).padStart(2, '0');
    const sameDay = `${nd.getFullYear()}-${pad(nd.getMonth() + 1)}-${pad(nd.getDate())}` === date;
    Object.assign(entry, {
      date,
      createdAt: sameDay ? `${date}T${pad(nd.getHours())}:${pad(nd.getMinutes())}:${pad(nd.getSeconds())}` : `${date}T12:00:00`,
      title: { en: info?.titleGuess || TODO, zh: TODO },
      medium: { en: TODO, zh: TODO },
      caption: { en: TODO, zh: TODO },
    });
  }
  entry.source = folder;

  const oldImages = new Map((existing?.images || []).map((img) => [img.file, img]));
  entry.images = plateFiles.map(
    (f) => oldImages.get(f.name) || { file: f.name, focus: [50, 50], alt: { en: TODO, zh: TODO } }
  );
  if (audioFile) entry.audio = { ...(existing?.audio || {}), file: audioFile.name };
  if (interactiveFile)
    entry.interactive = { height: 'clamp(600px, 82vh, 880px)', ...(existing?.interactive || {}), file: interactiveFile.name };
  else if (args['no-interactive']) delete entry.interactive;

  // Keep a readable key order.
  const order = ['date', 'createdAt', 'source', 'title', 'medium', 'caption', 'audio', 'interactive', 'images'];
  const sorted = Object.fromEntries([
    ...order.filter((k) => k in entry).map((k) => [k, entry[k]]),
    ...Object.entries(entry).filter(([k]) => !order.includes(k)),
  ]);

  const json = JSON.stringify(sorted, null, 2) + '\n';
  const entryPath = path.join(CONTENT_DIR, id, 'entry.json');
  const changed = !existing || JSON.stringify(existing, null, 2) + '\n' !== json;
  if (changed && !dryRun) {
    await fs.mkdir(path.dirname(entryPath), { recursive: true });
    await fs.writeFile(entryPath, json, 'utf8');
  }
  console.log(`  ${changed ? (existing ? 'updated' : 'created') : 'unchanged'}   content/${id}/entry.json`);

  // --- report TODOs ---
  const todos = [];
  (function scan(obj, p) {
    for (const [k, v] of Object.entries(obj)) {
      if (v === TODO) todos.push(`${p}${k}`);
      else if (v && typeof v === 'object') scan(v, `${p}${k}.`);
    }
  })(sorted, '');
  if (todos.length) warnings.push(`Fill in before going live (content/${id}/entry.json): ${todos.join(', ')}`);

  for (const w of warnings) console.log(`  ! ${w}`);
  return { id, changed };
}

async function syncAll(args) {
  let n = 0;
  for (const d of await fs.readdir(CONTENT_DIR, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const e = await readEntry(d.name);
    if (!e?.source) continue;
    await publishOne(e.source, { ...args, id: d.name, images: undefined, audio: undefined, interactive: undefined });
    n++;
  }
  console.log(`\nSynced ${n} linked entr${n === 1 ? 'y' : 'ies'}.`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.sync) await syncAll(args);
  else if (args._[0]) await publishOne(args._[0], args);
  else {
    console.log('Usage: node scripts/publish.mjs <studio-folder> [--images a.png,b.png] [--id YYYY-MM-DD] [--dry-run]');
    console.log('       node scripts/publish.mjs --sync [--dry-run]');
    console.log(`Studio: ${STUDIO_DIR}`);
    process.exit(1);
  }

  if (process.exitCode || args['dry-run'] || args['no-build']) {
    if (args['dry-run']) console.log('\n(dry run — nothing was changed)');
    return;
  }
  console.log('\nBuilding site...');
  const { buildSite } = await import('./build.mjs');
  await buildSite();
  console.log('Preview: node scripts/serve.mjs  ->  http://127.0.0.1:4173');
}

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  process.exit(1);
});
