'use strict';
/*
 * Library Reader: a keyboard-first reader for a vault that is a library of PDFs.
 *
 *  - Library view (left sidebar): instant catalogue search, Folders, Pinned, Recent, Noted.
 *  - Source notes, in CORE's format: one Markdown note per book inside the vault, opened in
 *    Obsidian's own editor beside the PDF (Alt+N). Quotations come in from the PDF's right-click
 *    menu as '> text (p. N)'; Alt+G inserts '(p. N) '.
 *  - Text search view: find a phrase in this book, its author's folder (with subfolders) or the whole library, 20 words each side.
 *  - Reference desk (main tab, after AAAAARG as CORE draws it): newest books, projects, recently
 *    opened, recent annotations, requests and books needing fixes; Scripts, Ask, Tweak and backup.
 *  - Project desks: a folder per project with its desk page, key questions, key ideas and working files.
 *
 * Plain CommonJS so it needs no build step. Desktop only (uses Node's fs).
 */
const obsidian = require('obsidian');
const { Plugin, ItemView, Notice, PluginSettingTab, Setting, Menu, Modal, SuggestModal, FuzzySuggestModal,
  MarkdownView, MarkdownRenderer, TFile, TFolder, setIcon, normalizePath } = obsidian;
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const VIEW_LIBRARY = 'library-reader-list';
const VIEW_NOTES_OLD = 'library-reader-notes';   // the 0.2 notes panel; closed if a saved layout still holds it
const VIEW_SEARCH = 'library-reader-search';
const VIEW_DESK = 'library-reader-desk';
const VIEW_PROJECT = 'library-reader-project';
const OLD_NOTE_SUFFIX = '.notes.md';
const WORDMARK = 'LIBRARY';    // the ghost letters across the black bar
const LIMIT = 400;
const RECENT_MAX = 200;

const DEFAULT_SETTINGS = {
  // library
  notesFormat: 'core',        // 0.3: source notes inside the vault (0.2 kept '<book>.notes.md' outside it)
  notesFolder: '_Notes',      // old vault folder of source notes; new notes go beside their book
  legacyNotesFolder: '',      // the old '<book>.notes.md' folder outside the vault, for "Convert old notes"
  excludeFolders: '',         // vault folders that are not part of the library (one per line)
  listCap: 400,               // rows shown outside Folders view
  recentMax: 200,             // books kept in Recent
  recentOnEmpty: 50,          // recent books shown under an empty search box
  openPanelsOnStart: true,    // put Library in the left sidebar if it is missing
  // text search
  searchCap: 500,
  contextWords: 20,
  maxIndexMB: 400,
  indexing: false,            // the library-wide index build was running when Obsidian closed
  // reference desk
  deskOnStart: true,          // open the Reference desk tab if none is open
  requestsFile: 'New requests.md',   // running list of books to get (vault path)
  fixesFile: 'Library fixes.md',     // where "Export fixes" writes (vault path)
  largeMB: 100,               // books bigger than this are listed as "Too large"
  // projects, scripts, Claude
  projectsFolder: '_Projects',
  scriptsFolder: '_Code',     // desk scripts live in '<this>/Desk Scripts'
  claudeProjectId: '',        // the Reading Room's own Claude project, opened by Tweak
  // backup
  backupTarget: 'I:\\My Drive\\_ReadingRoom',
  backupLogFolder: '_Backups',
  backupLog: '',
  lastBackup: 0,
  // web reference (Alt+R): a web page kept in the right sidebar
  rogettaUrl: 'https://gmleuning.github.io/Rogetta/',
  // appearance of the side panels (empty = follow the Obsidian theme / built-in default); the desks are fixed white, as CORE's
  titleFont: 'Georgia, "Iowan Old Style", serif',
  uiFont: '',
  titleSize: 14.5,
  metaSize: 12,
  rowSpacing: 'normal',       // compact | normal | roomy
  accentColor: '',
  pinColor: '',
  hitColor: '',
};
const OLD_NOTE_SETTINGS = ['mono', 'autosaveMs', 'pageRef', 'notesFont', 'monoFont', 'notesSize', 'notesLineHeight', 'notesBackground'];
const STYLE_VARS = ['--lr-title-font', '--lr-ui-font', '--lr-title-size', '--lr-meta-size', '--lr-row-pad', '--lr-accent', '--lr-pin', '--lr-hit'];
const ROW_PAD = { compact: '2px 12px 3px', normal: '5px 12px 6px', roomy: '9px 12px 10px' };

// ================================================================ filename parsing (server.py)
const SKIP_NAME = /^(desktop\.ini|thumbs\.db|\.ds_store)$|\.(partial|gdoc|gsheet|gslides|crdownload|tmp|xcf)$/i;
const SKIP_ABBR = new Set(['vol', 'vols', 'no', 'nos', 'pp', 'ed', 'eds', 'trans', 'tr', 'st', 'dr', 'mr', 'mrs', 'jr', 'sr', 'vs', 'ch', 'cf']);
const DOC_EXT = new Set(['pdf', 'epub', 'djvu', 'mobi', 'doc', 'docx', 'rtf', 'odt', 'txt', 'md', 'lit', 'prc', 'azw3', 'pages', 'html', 'htm']);
const YEAR_LEAD = /^[eE]?(\d{4})(?:-\d{2,4})?(?:\)\s*|\s+)/;
const SURNAME_FIRST = /^([^,.]+, [A-Z][\p{L}\p{N}_\-]+) ((?:\d|[A-Z]{1,3}\d).*)$/u;

const rstripChars = (s, chars) => { let i = s.length; while (i > 0 && chars.includes(s[i - 1])) i--; return s.slice(0, i); };

/** 'Author, First. Title (Ed.)' -> [author, title, year]. Same rules as parse_name in server.py. */
function parseName(stem) {
  let author = null, title = null;
  const re = /\. /g;
  let m;
  while ((m = re.exec(stem))) {
    const head = stem.slice(0, m.index);
    const last = head ? head.split(/[\s,]+/).pop() : '';
    const words = head.split(/\s+/).filter(Boolean);
    // "West C. Title" is surname + initial; "J. D. Salinger" is not an author/title break
    const initialOk = last.length === 1 && words.length >= 2 && rstripChars(words[0], ',.').length > 1;
    if (head.length >= 3 && (last.length > 1 || initialOk) && !SKIP_ABBR.has(last.toLowerCase())) {
      author = head; title = stem.slice(m.index + 2);
      break;
    }
  }
  if (author === null && stem.includes(' - ')) {
    const i = stem.indexOf(' - ');
    author = stem.slice(0, i); title = stem.slice(i + 3);
  }
  if (author === null) {  // "Heidegger, Martin GA34 ..." / "Nietzsche, Friedrich 1883 ..."
    const s = SURNAME_FIRST.exec(stem);
    if (s) { author = s[1]; title = s[2]; }
  }
  if (author === null) { author = ''; title = stem; }
  let year = '';
  const y = YEAR_LEAD.exec(title);
  if (y) { year = y[1]; title = title.slice(y[0].length); }
  return [author.trim(), title.trim() || stem, year];
}

// ================================================================ small helpers
const norm = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmtSize = b => b >= 1073741824 ? (b / 1073741824).toFixed(2) + ' GB' : b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
const pad = n => String(n).padStart(2, '0');
const day = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const clock = (d = new Date()) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const plural = (n, one, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** From CORE: a safe file name. */
const cleanName = s => String(s).replace(/:/g, ' - ').replace(/[\\/*?"<>|]/g, '').replace(/\s+/g, ' ').trim();
/** From CORE: "3 days ago". */
const agoText = t => { if (!t) return ''; const m = Math.round((Date.now() - t) / 60000); if (m < 1) return 'just now'; if (m < 60) return `${m} min ago`; const h = Math.round(m / 60); if (h < 24) return `${h} h ago`; const d = Math.round(h / 24); return d === 1 ? 'yesterday' : `${d} days ago`; };
/** A vault folder setting as a clean relative path ('' for none). */
const vaultDir = s => { const t = String(s || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''); return t ? normalizePath(t) : ''; };
const inFolder = (p, dir) => !!dir && (p === dir || p.startsWith(dir + '/'));

/** From CORE: the mark vocabulary. A line that starts with one of these words and a colon is a mark. */
const MARK_RE = /^\s*(?:[-*]\s+)?(claim|move|situation|evidence|use|quarrel|dull):/i;
/** The books a source note's file: property may point at (CORE's pdfOf, widened from PDFs to any book). */
const BOOK_FILE = /\.(pdf|epub|djvu|mobi|docx?|rtf|odt|lit|prc|azw3|pages)$/i;

/** From CORE: text selected in a PDF, tidied: broken lines joined, hyphenated words mended, ligatures and stray spaces fixed. */
function cleanPdfText(s) {
  const han = '\\u3040-\\u30FF\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF';   // kana and Han are written without spaces
  let t = String(s || '').replace(/\r/g, '').replace(/[\u00AD\u200B\uFEFF]/g, '')
    .replace(/\uFB00/g, 'ff').replace(/\uFB01/g, 'fi').replace(/\uFB02/g, 'fl').replace(/\uFB03/g, 'ffi').replace(/\uFB04/g, 'ffl')
    .replace(/[\u00A0\u2000-\u200A\u202F]/g, ' ');
  t = t.replace(/(\p{L})[-\u2010][ \t]*\n\s*(\p{Ll})/gu, '$1$2');                                   // co-\noperation
  t = t.replace(/(\p{L}[-\u2010])[ \t]*\n\s*(?=\p{Lu})/gu, '$1');                                  // post-\nStructuralism keeps its hyphen
  t = t.replace(new RegExp('([' + han + '])[ \\t]*\\n[ \\t]*(?=[' + han + '])', 'g'), '$1');       // line break inside Chinese or Japanese
  t = t.replace(/\s*\n\s*/g, ' ');                                                                   // every other line break is a space
  t = t.replace(new RegExp('([' + han + '])[ \\t]+(?=[' + han + '])', 'g'), '$1');                 // spaces the text layer puts between Han or kana
  t = t.replace(/[ \t]{2,}/g, ' ');
  t = t.replace(/ +([,.;\)\]”’])/g, '$1').replace(/([\(\[“‘]) +/g, '$1');
  return t.trim();
}
/** From CORE: how a quotation from a PDF is written into a note. Change this one function to change the format. */
function pdfBlock(text, page) { return '> ' + text + (page ? ` (p. ${page})` : ''); }

/** What the desk needs from a source note: its marks, and its newest quoted, marked or written line. */
function readNote(text) {
  const body = String(text).replace(/\r\n?/g, '\n').replace(/^---\n[\s\S]*?\n---\n?/, '');
  let marks = 0, lastPlain = '';
  const quoted = [];
  for (const raw of body.split('\n')) {
    const l = raw.trim();
    if (!l) continue;
    if (MARK_RE.test(l)) { marks++; quoted.push(l.replace(/^[-*]\s+/, '')); }
    else if (/^>\s*\S/.test(l)) quoted.push(l.replace(/^>\s*/, ''));
    else if (!/^(!\[\[|#|---)/.test(l)) lastPlain = l;
  }
  return { marks, last: quoted.length ? quoted[quoted.length - 1] : lastPlain };
}

// ---------------------------------------------------------------- from CORE: '## Heading' sections of a page
function mdSection(lines, name) {
  const re = new RegExp('^##\\s+' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i');
  const from = lines.findIndex(l => re.test(l));
  if (from < 0) return null;
  let to = from + 1;
  while (to < lines.length && !/^#{1,2}\s/.test(lines[to])) to++;
  return { from, to };
}
function mdSectionBody(text, name) { const L = String(text).split('\n'); const s = mdSection(L, name); return s ? L.slice(s.from + 1, s.to).join('\n').trim() : ''; }
/** Replace a section's body, or add the section (before another section if named, else at the end). */
function mdSetSection(text, name, body, before) {
  const L = String(text).split('\n'), s = mdSection(L, name);
  const b = String(body || '').trim() ? String(body).trim().split('\n') : [];
  const block = b.length ? ['## ' + name, '', ...b, ''] : ['## ' + name, ''];
  if (s) { L.splice(s.from, s.to - s.from, ...block); return L.join('\n'); }
  const at = before ? mdSection(L, before) : null;
  if (at) { L.splice(at.from, 0, ...block); return L.join('\n'); }
  return L.join('\n').replace(/\s*$/, '\n\n') + block.join('\n');
}
/** Add a line at the end of a section (making the section if it is missing). */
function mdAppendLine(text, name, line) {
  const L = String(text).split('\n'), s = mdSection(L, name);
  if (!s) return mdSetSection(text, name, line, 'Notes');
  let at = s.to; while (at > s.from + 1 && !L[at - 1].trim()) at--;
  if (at === s.from + 1) { L.splice(at, 0, '', line); return L.join('\n'); }
  L.splice(at, 0, line);
  return L.join('\n');
}
/** Plain bullets in a section (not checkboxes), with their line indexes. */
function mdBullets(text, name) {
  const L = String(text).split('\n'), s = mdSection(L, name), out = [];
  if (!s) return out;
  for (let i = s.from + 1; i < s.to; i++) { const m = /^\s*(?:[-*]|\d+[.)])\s+(?!\[[ xX]\])(.*\S)/.exec(L[i]); if (m) out.push({ text: m[1], line: i, raw: L[i] }); }
  return out;
}
/** From CORE: "_WorkshopAnnotationsDesk.md" from "Workshop Annotations". */
const projectDeskFileName = title => '_' + (cleanName(title).replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean)
  .map(w => w[0].toUpperCase() + w.slice(1)).join('') || 'Project') + 'Desk.md';

function makeItem(file) {
  const p = file.path;
  const e = (file.extension || '').toLowerCase();
  const [a, t, y] = DOC_EXT.has(e) ? parseName(file.basename) : ['', file.basename, ''];
  const slash = p.lastIndexOf('/');
  const f = slash < 0 ? '' : p.slice(0, slash);
  return { p, a, t, y, e, s: file.stat.size, m: file.stat.mtime, c: file.stat.ctime || file.stat.mtime, f, file,
           an: norm(a), at: norm(a + ' ' + t), h: norm(a + ' ' + t + ' ' + p) };
}

function searchCatalog(catalog, q) {
  const toks = norm(q).split(/\s+/).filter(Boolean);
  const hits = [];
  for (const it of catalog) {
    let ok = true;
    for (const t of toks) if (!it.h.includes(t)) { ok = false; break; }
    if (!ok) continue;
    // rank: all words in author+title first; within that, more words in the author first
    let miss = 0, auth = 0;
    for (const t of toks) { if (!it.at.includes(t)) miss++; if (it.an.includes(t)) auth++; }
    hits.push([miss * 100 - auth, it]);
  }
  hits.sort((x, y) => x[0] - y[0]);  // stable: keeps author/title order within each tier
  return hits.map(h => h[1]);
}

function matcher(q) {
  const toks = norm(q).split(/\s+/).filter(Boolean);
  if (!toks.length) return null;
  return it => toks.every(t => it.h.includes(t));
}

// ================================================================ the 0.2 notes format (read only, for "Convert old notes")
function splitNote(text) {
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---\n', 3);
    if (end >= 0) return [text.slice(4, end).split('\n').filter(Boolean), text.slice(end + 5).replace(/^\n+/, '')];
  }
  return [[], text];
}
function fmGet(lines, key) {
  for (const ln of lines) {
    const i = ln.indexOf(':');
    if (i < 0 || ln.slice(0, i).trim() !== key) continue;
    const v = ln.slice(i + 1).trim();
    if (v.startsWith('"')) { try { return JSON.parse(v); } catch (_) { return v; } }
    return v;
  }
  return null;
}
/** Frontmatter lines grouped by key, a key's indented list lines kept with it. */
function fmBlocks(lines) {
  const out = [];
  for (const l of lines) {
    const m = /^([^\s:#-][^:]*):(.*)$/.exec(l);
    if (m) out.push({ key: m[1].trim(), value: m[2].trim(), lines: [l] });
    else if (out.length) out[out.length - 1].lines.push(l);
  }
  return out;
}
function readText(p) {  // universal newlines, BOM dropped, like Python's encoding='utf-8-sig'
  return fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}
function insidePath(base, full) {
  const b = path.resolve(base).toLowerCase(), r = path.resolve(full).toLowerCase();
  return r === b || r.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}
function cleanRel(rel) {
  const parts = String(rel || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '.' || p === '..')) return null;
  return parts;
}

// ================================================================ full-text search helpers
const fold = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const isAscii = s => /^[\x00-\x7f]*$/.test(s);
/** Folded text plus, for each folded index, the index in the original string. */
function foldMap(s) {
  const out = [], map = [];
  for (let i = 0; i < s.length;) {
    const cp = s.codePointAt(i), ch = String.fromCodePoint(cp);
    const d = ch.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    for (let k = 0; k < d.length; k++) map.push(i);
    out.push(d);
    i += ch.length;
  }
  map.push(s.length);
  return { f: out.join(''), map };
}
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&');

function buildMatcher(q, opts) {
  q = q.trim().replace(/\s+/g, ' ');
  if (!q) return null;
  let src = opts.regex ? q.normalize('NFD').replace(/\p{M}/gu, '') : escapeRe(fold(q));
  if (opts.word) src = '(?<![\\p{L}\\p{N}_])(?:' + src + ')(?![\\p{L}\\p{N}_])';
  return new RegExp(src, 'giu');
}

/** Exact hits on one page: [[start, end], ...] in the original text. */
function findInPage(text, re) {
  const scan = f => {
    const hits = [];
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(f))) {
      if (!m[0].length) { re.lastIndex++; continue; }
      hits.push([m.index, m.index + m[0].length]);
    }
    return hits;
  };
  if (isAscii(text)) return scan(text.toLowerCase());
  if (!scan(fold(text)).length) return [];   // cheap pre-check, then the exact mapped pass
  const { f, map } = foldMap(text);
  return scan(f).map(([s, e]) => [map[s], map[e]]);
}

/** 20 whitespace-separated words either side of [s, e), within the page. */
function windowAround(text, s, e, n = 20) {
  const lo = Math.max(0, s - 1500), hi = Math.min(text.length, e + 1500);
  const bt = text.slice(lo, s).split(' ');
  const partial = bt.pop();
  const bw = bt.filter(Boolean);
  if (lo > 0) bw.shift();
  const at = text.slice(e, hi).split(' ');
  const tail = at.shift();
  const aw = at.filter(Boolean);
  if (hi < text.length) aw.pop();
  const before = bw.slice(-n), after = aw.slice(0, n);
  return {
    pre: (bw.length > n || lo > 0 ? '…' : '') + (before.length ? before.join(' ') + ' ' : '') + partial,
    hit: text.slice(s, e),
    post: tail + (after.length ? ' ' + after.join(' ') : '') + (aw.length > n || hi < text.length ? '…' : ''),
  };
}

const SPACING_ACCENT = { '¨': '̈', 'ˆ': '̂', '˜': '̃', 'ˇ': '̌' };
/** pdf.js text items -> one line of words: lines joined, end-of-line hyphenation rejoined. */
function pageText(items) {
  let out = '', prev = null;
  for (const it of items) {
    if (typeof it.str !== 'string') continue;
    if (prev && it.transform && prev.transform) {
      const h = Math.abs(prev.transform[3]) || Math.abs(prev.transform[0]) || 10;
      const sameLine = Math.abs(it.transform[5] - prev.transform[5]) < h * 0.5;
      if (!sameLine) out += '\n';
      else {
        const gap = it.transform[4] - (prev.transform[4] + (prev.width || 0));
        if (gap > h * 0.15 && !/\s$/.test(out) && !/^\s/.test(it.str)) out += ' ';
      }
    }
    out += it.str;
    if (it.hasEOL) { out += '\n'; prev = null; } else if (it.str) prev = it;
  }
  return out
    .replace(/(\p{L})[-\u00AD\u2010]\s*\n\s*(\p{Ll})/gu, '$1$2')   // phenom-\nenology -> phenomenology
    // loose spacing accents from TeX-made PDFs: 'F\u00A8ursichsein' -> 'F\u00FCrsichsein'
    .replace(/([\u00A8\u02C6\u02DC\u02C7])\s?(\p{L})/gu, (_, a, l) => (l + SPACING_ACCENT[a]).normalize('NFC'))
    .replace(/\u00B4\s?([aeiouyAEIOUY])/g, (_, l) => (l + '\u0301').normalize('NFC'))
    .replace(/\u00AD/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const idbReq = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const idbDone = tx => new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = tx.onabort = () => rej(tx.error); });
async function gzip(s) {
  return new Response(new Blob([s]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
}
async function gunzip(buf) {
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
}
function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(what + ' timed out')), ms); })])
    .finally(() => clearTimeout(t));
}

/** Per-page text of every PDF, kept in IndexedDB keyed by path, checked against size + mtime. */
class TextIndex {
  constructor(plugin) {
    this.plugin = plugin;
    this.db = null;
    this.meta = null;          // Map path -> { size, mtime, pages, chars, noText, error }
    this.building = false;
    this.stopFlag = false;
    this.current = '';
    this.listeners = new Set();
    this.memo = new Map();     // small in-memory cache of decoded books
  }
  onChange(cb) { this.listeners.add(cb); return () => this.listeners.delete(cb); }
  emit() { for (const cb of this.listeners) { try { cb(); } catch (e) { console.error(e); } } }

  async open() {
    if (this.db) return this.db;
    const r = indexedDB.open('library-reader-text-' + this.plugin.app.appId, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('meta'); r.result.createObjectStore('text'); };
    this.db = await idbReq(r);
    return this.db;
  }
  async loadMeta() {
    if (this.meta) return this.meta;
    const db = await this.open();
    const tx = db.transaction('meta', 'readonly'), st = tx.objectStore('meta');
    const [keys, vals] = await Promise.all([idbReq(st.getAllKeys()), idbReq(st.getAll())]);
    this.meta = new Map(keys.map((k, i) => [k, vals[i]]));
    return this.meta;
  }
  fresh(it) {
    const m = this.meta && this.meta.get(it.p);
    return !!m && m.size === it.s && m.mtime === it.m;
  }
  stats() {
    const pdfs = this.plugin.catalog.filter(it => it.e === 'pdf');
    let done = 0, noText = 0, errors = 0;
    for (const it of pdfs) {
      if (!this.fresh(it)) continue;
      done++;
      const m = this.meta.get(it.p);
      if (m.error) errors++; else if (m.noText) noText++;
    }
    return { total: pdfs.length, done, noText, errors };
  }

  async extract(it, onPage) {
    const full = this.plugin.libFile(it.p);
    if (it.s > this.plugin.settings.maxIndexMB * 1048576) throw new Error(`larger than ${this.plugin.settings.maxIndexMB} MB`);
    const pdfjs = await obsidian.loadPdfJs();
    const buf = await fsp.readFile(full);
    const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
    const task = pdfjs.getDocument({ data, disableFontFace: true, isEvalSupported: false, verbosity: 0, stopAtErrors: false });
    let doc;
    try {
      doc = await withTimeout(task.promise, 90000, 'Opening the PDF');
      const pages = [];
      for (let i = 1; i <= doc.numPages; i++) {
        let txt = '';
        try {
          const page = await doc.getPage(i);
          const tc = await withTimeout(page.getTextContent(), 30000, 'Page ' + i);
          txt = pageText(tc.items);
          page.cleanup();
        } catch (e) { txt = ''; }
        pages.push(txt);
        if (onPage) onPage(i, doc.numPages);
      }
      return pages;
    } finally {
      try { await task.destroy(); } catch (_) { /* ignore */ }
    }
  }
  async store(it, pages, error) {
    const db = await this.open();
    await this.loadMeta();
    const chars = pages ? pages.reduce((n, p) => n + p.replace(/\s/g, '').length, 0) : 0;
    const meta = { size: it.s, mtime: it.m, pages: pages ? pages.length : 0, chars,
                   noText: !error && (!pages || chars < Math.max(1, pages.length) * 15), error: error || null };
    const blob = pages ? await gzip(JSON.stringify(pages)) : null;
    const tx = db.transaction(['meta', 'text'], 'readwrite');
    tx.objectStore('meta').put(meta, it.p);
    if (blob) tx.objectStore('text').put(blob, it.p); else tx.objectStore('text').delete(it.p);
    await idbDone(tx);
    this.meta.set(it.p, meta);
    return meta;
  }
  /** Page texts of one book, reading the PDF if the index has nothing current for it. */
  async pages(it, onPage) {
    await this.loadMeta();
    const key = it.p + '|' + it.s + '|' + it.m;
    if (this.memo.has(key)) return this.memo.get(key);
    let pages = null;
    if (this.fresh(it)) {
      const m = this.meta.get(it.p);
      if (m.error) throw new Error(m.error);
      const db = await this.open();
      const buf = await idbReq(db.transaction('text', 'readonly').objectStore('text').get(it.p));
      pages = buf ? JSON.parse(await gunzip(buf)) : [];
    } else {
      try { pages = await this.extract(it, onPage); }
      catch (e) { await this.store(it, null, String(e.message || e)); this.emit(); throw e; }
      await this.store(it, pages);
      this.emit();
    }
    this.memo.set(key, pages);
    if (this.memo.size > 4) this.memo.delete(this.memo.keys().next().value);
    return pages;
  }

  /** Background build of the whole library; resumable because every book is stored as it is done. */
  async build() {
    if (this.building) return;
    this.building = true; this.stopFlag = false;
    this.plugin.settings.indexing = true; this.plugin.saveState();
    this.emit();
    try {
      await this.loadMeta();
      const pl = this.plugin;
      const first = new Set([...Object.keys(pl.pins), ...pl.recent.map(r => r[0]), ...pl.noted]);
      const todo = pl.catalog.filter(it => it.e === 'pdf' && !this.fresh(it));
      todo.sort((a, b) => (first.has(b.p) ? 1 : 0) - (first.has(a.p) ? 1 : 0));
      for (const it of todo) {
        if (this.stopFlag) break;
        if (!pl.byPath.has(it.p) || this.fresh(it)) continue;
        this.current = it.p; this.emit();
        try { await this.store(it, await this.extract(it)); }
        catch (e) { try { await this.store(it, null, String(e.message || e)); } catch (_) { /* ignore */ } }
        this.emit();
        await sleep(15);  // let the interface breathe between books
      }
    } catch (e) {
      console.error('Library Reader: index build failed', e);
      new Notice('Library index build stopped: ' + (e.message || e));
    } finally {
      this.building = false; this.current = '';
      if (!this.stopFlag) { this.plugin.settings.indexing = false; this.plugin.saveState(); }
      this.emit();
    }
  }
  stop(remember = true) {
    this.stopFlag = true;
    if (remember) { this.plugin.settings.indexing = false; this.plugin.saveState(); }
    this.emit();
  }
  async clear() {
    this.stop();
    const db = await this.open();
    const tx = db.transaction(['meta', 'text'], 'readwrite');
    tx.objectStore('meta').clear(); tx.objectStore('text').clear();
    await idbDone(tx);
    this.meta = new Map(); this.memo.clear();
    this.emit();
  }
}

// ================================================================ PDF viewer access (Obsidian internals, used defensively)
function pdfParts(leaf) {
  try {
    const child = leaf && leaf.view && leaf.view.viewer && leaf.view.viewer.child;
    const app = child && child.pdfViewer;               // Obsidian's wrapper around pdf.js
    const viewer = app && (app.pdfViewer || app);        // pdf.js PDFViewer
    const bus = (app && app.eventBus) || (viewer && viewer.eventBus);
    return { viewer, bus };
  } catch (_) { return {}; }
}
function leafPage(leaf) {
  const { viewer } = pdfParts(leaf);
  const n = viewer && viewer.currentPageNumber;
  return typeof n === 'number' && n > 0 ? n : null;
}

// ================================================================ modals (from CORE)
class PickModal extends SuggestModal {
  constructor(app, items, label, onPick, render) { super(app); this.items = items; this.onPick = onPick; this.rend = render; this.picked = false; this.setPlaceholder(label); }
  getSuggestions(q) { q = q.toLowerCase(); return this.items.filter(i => (typeof i === 'string' ? i : i.label).toLowerCase().includes(q)).slice(0, 300); }
  renderSuggestion(i, el) { if (this.rend) this.rend(i, el); else el.setText(typeof i === 'string' ? i : i.label); }
  selectSuggestion(v, e) { this.picked = true; super.selectSuggestion(v, e); }
  onChooseSuggestion(i) { this.picked = true; this.onPick(i); }
}
function pick(app, items, label, render) {
  return new Promise(res => {
    const m = new PickModal(app, items, label, v => res(v), render);
    const oc = m.onClose.bind(m);
    m.onClose = () => { oc(); setTimeout(() => { if (!m.picked) res(null); }, 50); };
    m.open();
  });
}
/** A one-line question in a modal. */
class AskModal extends Modal {
  constructor(app, title, label, value, onDone) { super(app); this.t = title; this.l = label; this.v = value; this.onDone = onDone; }
  onOpen() {
    this.titleEl.setText(this.t);
    this.contentEl.createDiv({ cls: 'lr-box-sub', text: this.l });
    const i = this.contentEl.createEl('input', { type: 'text', cls: 'lr-input' }); i.value = this.v || '';
    setTimeout(() => i.focus(), 30);
    i.onkeydown = e => { if (e.key === 'Enter' && i.value.trim()) { this.close(); this.onDone(i.value.trim()); } };
  }
  onClose() { this.contentEl.empty(); }
}
/** AskModal as a promise: the answer, or null if it was closed. */
function ask(app, title, label, value) {
  return new Promise(res => {
    let done = false;
    const m = new AskModal(app, title, label, value, v => { done = true; res(v); });
    const oc = m.onClose.bind(m);
    m.onClose = () => { oc(); setTimeout(() => { if (!done) res(null); }, 50); };
    m.open();
  });
}
/** Choose any file in the vault. */
class FileSuggest extends FuzzySuggestModal {
  constructor(app, onPick) { super(app); this.onPick = onPick; this.setPlaceholder('Which file is this for?'); }
  getItems() { return this.app.vault.getFiles().filter(f => !f.path.includes('/node_modules/')); }
  getItemText(f) { return f.path; }
  onChooseItem(f) { this.onPick(f); }
}

// ================================================================ desk builders (from CORE: yellow link row, side box, box item, the black bar)
function yellowLinks(el, links) {
  const p = el.createDiv({ cls: 'lr-yellow' });
  links.forEach(([t, fn], i) => { if (i) p.appendText(' | '); const a = p.createEl('a', { text: t }); a.onclick = fn; });
  return p;
}
function sideBox(el, title) {
  el.createDiv({ cls: 'lr-side-h', text: title });
  return el.createDiv({ cls: 'lr-box' });
}
function boxItem(box, title, sub, onclick) {
  const it = box.createDiv({ cls: 'lr-box-item' + (onclick ? ' lr-click' : '') });
  if (title) it.createDiv({ cls: 'lr-box-title', text: title });
  if (sub) it.createDiv({ cls: 'lr-box-sub', text: sub });
  if (onclick) it.onclick = onclick;
  return it;
}
/** The black bar across the top of every desk: ghost wordmark, the library's links, Scripts, Ask, Tweak, the catalogue search. */
function topBar(view, el, here) {
  const plugin = view.plugin;
  const bar = el.createDiv({ cls: 'lr-bar' });
  const ghost = bar.createDiv({ cls: 'lr-bar-ghost' });
  for (const ch of WORDMARK) ghost.createSpan({ text: ch });
  const left = bar.createDiv({ cls: 'lr-bar-nav' });
  left.createDiv({ cls: 'lr-bar-logo', text: '▤', attr: { title: 'Reference desk' } }).onclick = () => plugin.openDesk();
  const link = (id, t, fn) => { const a = left.createEl('a', { cls: 'lr-bar-link' + (id === here ? ' lr-on' : ''), text: t }); a.onclick = fn; return a; };
  link('desk', 'Desk', () => plugin.openDesk());
  link('library', 'Library', () => plugin.focusLibrary());
  link('search', 'Text search', () => plugin.openTextSearch());
  link('noted', 'Noted', () => plugin.focusLibrary('noted'));
  const sc = link('scripts', 'Scripts ▾', async () => {
    const menu = new Menu();
    const list = await plugin.deskScripts();
    if (!list.length) menu.addItem(i => i.setTitle(`No scripts in ${plugin.scriptsDir()}`).setDisabled(true));
    const proj = view instanceof ProjectDeskView ? view.file() : null;
    for (const s of list) menu.addItem(i => { i.setTitle(s.name).onClick(() => plugin.runScript(s.path, proj)); if (s.description && i.setTooltip) i.setTooltip(s.description); });
    const r = sc.getBoundingClientRect();
    menu.showAtPosition({ x: r.left, y: r.bottom + 4 });
  });
  link('ask', 'Ask', async () => { try { new Notice(await plugin.askClaude(view), 8000); } catch (e) { plugin.log('ask claude failed: ' + (e && e.stack || e)); new Notice('Ask Claude failed: ' + (e && e.message || e)); } });
  link('tweak', 'Tweak', async () => { try { new Notice(await plugin.tweak(), 8000); } catch (e) { plugin.log('tweak failed: ' + (e && e.stack || e)); new Notice('Tweak failed: ' + (e && e.message || e)); } });
  const right = bar.createDiv({ cls: 'lr-bar-right' });
  const form = right.createDiv({ cls: 'lr-bar-search' });
  const q = form.createEl('input', { type: 'search', attr: { placeholder: 'Search the catalogue', spellcheck: 'false' } });
  const go = form.createEl('button', { attr: { 'aria-label': 'Search' } });
  setIcon(go, 'search');
  const run = () => { const v = q.value.trim(); if (v) plugin.searchLibrary(v); };
  q.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
  go.addEventListener('click', run);
  view.count = right.createDiv({ cls: 'lr-bar-count' });
  return bar;
}

// ================================================================ Library view
class LibraryView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    const ui = plugin.ui || {};
    this.mode = ui.view || 'search';
    this.cwd = ui.cwd || '';
    this.items = []; this.sel = 0; this.qTimer = 0;
  }
  getViewType() { return VIEW_LIBRARY; }
  getDisplayText() { return 'Library'; }
  getIcon() { return 'library'; }

  async onOpen() {
    const root = this.contentEl;
    root.empty(); root.addClass('lr-library');
    const header = root.createDiv('lr-header');
    this.q = header.createEl('input', { type: 'search', cls: 'lr-q', attr: { placeholder: 'Search titles, authors, folders', spellcheck: 'false', autocomplete: 'off' } });
    const nav = header.createDiv('lr-nav');
    this.navButtons = {};
    [['search', 'Search'], ['folders', 'Folders'], ['pinned', 'Pinned'], ['recent', 'Recent'], ['noted', 'Noted']].forEach(([v, label], i) => {
      const b = nav.createEl('button', { text: label, attr: { title: `${label} (Alt+${i + 1})` } });
      b.addEventListener('click', () => this.setMode(v));
      this.navButtons[v] = b;
    });
    nav.createSpan('lr-sp');
    const rescan = nav.createEl('button', { cls: 'lr-icon', attr: { title: 'Rescan the library folder', 'aria-label': 'Rescan' } });
    setIcon(rescan, 'refresh-cw');
    rescan.addEventListener('click', () => { this.plugin.buildCatalog(); this.plugin.rebuildNotes(); });
    this.crumbs = root.createDiv('lr-crumbs');
    this.list = root.createDiv('lr-list');
    const footer = root.createDiv('lr-footer');
    this.status = footer.createSpan();
    footer.createSpan('lr-sp');
    footer.createSpan({ cls: 'lr-hint' }).innerHTML = '<kbd>/</kbd> search · <kbd>Alt</kbd>+<kbd>1–5</kbd> views · <kbd>Alt</kbd>+<kbd>N</kbd> notes';

    this.q.addEventListener('input', () => {
      clearTimeout(this.qTimer); this.sel = 0;
      this.qTimer = window.setTimeout(() => this.build(), this.plugin.catalog.length > 20000 ? 60 : 0);
    });
    this.list.addEventListener('click', e => {
      const r = e.target.closest('.lr-row'); if (!r) return;
      this.sel = +r.dataset.i; this.mark(false);
      this.activate(this.sel, e.shiftKey || e.ctrlKey || e.metaKey);
    });
    this.list.addEventListener('contextmenu', e => {
      const r = e.target.closest('.lr-row'); if (!r) return;
      const x = this.items[+r.dataset.i]; if (!x || x.k !== 'file') return;
      e.preventDefault();
      this.plugin.itemMenu(x.it).showAtMouseEvent(e);
    });
    this.crumbs.addEventListener('click', e => { const a = e.target.closest('a'); if (a) this.cd(a.dataset.c); });
    root.addEventListener('keydown', e => this.onKey(e));
    root.addEventListener('mouseup', () => { if (!window.getSelection().toString()) this.q.focus(); });

    this.setMode(this.mode, false);
    this.updateStatus();
  }

  focusSearch() { this.q.focus(); this.q.select(); }
  updateStatus() {
    if (!this.status) return;
    const p = this.plugin;
    if (!p.catalog.length && !p.scannedAt) { this.status.setText('Loading…'); return; }
    const when = p.scannedAt ? p.scannedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    this.status.setText(`${p.catalog.length.toLocaleString()} items · scanned ${when}`);
  }
  setMode(v, focus = true) {
    this.mode = v; this.sel = 0;
    for (const [k, b] of Object.entries(this.navButtons)) b.toggleClass('lr-on', k === v);
    this.q.value = '';
    this.q.placeholder = { search: 'Search titles, authors, folders', folders: 'Filter this folder', pinned: 'Filter pinned', recent: 'Filter recent', noted: 'Filter noted' }[v];
    this.build();
    this.plugin.saveUi({ view: this.mode, cwd: this.cwd });
    if (focus) this.q.focus();
  }
  cd(p) { this.cwd = p; this.sel = 0; this.q.value = ''; this.build(); this.plugin.saveUi({ view: this.mode, cwd: this.cwd }); }
  up() {
    if (this.mode !== 'folders' || !this.cwd) return;
    const name = this.cwd.split('/').pop();
    this.cd(this.cwd.includes('/') ? this.cwd.slice(0, this.cwd.lastIndexOf('/')) : '');
    const i = this.items.findIndex(x => x.k === 'dir' && x.name === name);
    if (i >= 0) { this.sel = i; this.mark(); }
  }

  build(keepScroll = false) {
    if (!this.list) return;
    const top = this.list.scrollTop;
    const p = this.plugin, q = this.q.value.trim(), m = matcher(q);
    this.crumbs.toggle(this.mode === 'folders');
    const files = arr => arr.map(x => p.byPath.get(x)).filter(Boolean).filter(it => !m || m(it)).map(it => ({ k: 'file', it }));
    let note = '';
    if (this.mode === 'search') {
      if (q) this.items = searchCatalog(p.catalog, q).map(it => ({ k: 'file', it }));
      else {
        this.items = files(p.recent.map(r => r[0])).slice(0, Math.max(0, p.settings.recentOnEmpty));
        note = this.items.length ? 'Recently opened' : '';
      }
    } else if (this.mode === 'pinned') {
      this.items = files(Object.entries(p.pins).sort((a, b) => b[1] - a[1]).map(x => x[0]));
      if (!this.items.length) note = q ? 'No pinned items match.' : 'Nothing pinned yet. Press Alt+P on a selected item.';
    } else if (this.mode === 'recent') {
      this.items = files(p.recent.map(r => r[0]));
      if (!this.items.length) note = 'Nothing opened yet.';
    } else if (this.mode === 'noted') {
      this.items = files(p.noted);
      if (!this.items.length) note = q ? 'No noted items match.' : 'No notes yet. Open a book and press Alt+N.';
    } else {
      let node = p.nodeAt(this.cwd);
      if (!node) { this.cwd = ''; node = p.tree(); }
      const dirs = [...node.dirs.keys()].sort(collator.compare)
        .filter(d => !q || norm(d).includes(norm(q)))
        .map(d => ({ k: 'dir', name: d, path: this.cwd ? this.cwd + '/' + d : d, n: node.dirs.get(d).n }));
      const fl = node.files.filter(it => !m || m(it)).sort((x, y) => collator.compare(x.p, y.p)).map(it => ({ k: 'file', it }));
      this.items = (this.cwd ? [{ k: 'up' }] : []).concat(dirs, fl);
      const parts = this.cwd ? this.cwd.split('/') : [];
      this.crumbs.innerHTML = '<a data-c="">Library</a>' + parts.map((x, i) =>
        ' / <a data-c="' + esc(parts.slice(0, i + 1).join('/')) + '">' + esc(x) + '</a>').join('');
    }
    this.sel = Math.min(this.sel, Math.max(this.items.length - 1, 0));
    this.render(note, q);
    if (keepScroll) this.list.scrollTop = top;
  }
  cap() { return Math.max(1, this.plugin.settings.listCap || LIMIT); }
  shown() { return this.mode === 'folders' ? this.items.length : Math.min(this.items.length, this.cap()); }
  rowHTML(x, i) {
    if (x.k === 'up') return `<div class="lr-row lr-dir lr-up" data-i="${i}"><div class="lr-t">..</div></div>`;
    if (x.k === 'dir') return `<div class="lr-row lr-dir" data-i="${i}"><div class="lr-t">${esc(x.name)}</div><div class="lr-m">${x.n.toLocaleString()} items</div></div>`;
    const it = x.it, p = this.plugin;
    const meta = [it.a, it.y].filter(Boolean).join(' · ');
    const nf = norm(it.f);
    const showDir = this.mode !== 'folders' && it.f && !(it.an && (it.an.includes(nf) || nf.includes(it.an)));
    const where = showDir ? (meta ? ' · ' : '') + esc(it.f) : '';
    const mk = p.marksOf(it.p);
    const cls = (p.pins[it.p] ? ' lr-pin' : '') + (p.notedSet.has(it.p) ? ' lr-noted' : '') + (p.currentBook === it.p ? ' lr-current' : '');
    return `<div class="lr-row${cls}" data-i="${i}" title="${esc(it.p)}"><div class="lr-t">${esc(it.t)}</div>` +
      `<div class="lr-m">${esc(meta)}${where} · ${fmtSize(it.s)}${mk ? ' · ' + plural(mk, 'mark') : ''}${it.e !== 'pdf' ? `<span class="lr-x">${esc(it.e)}</span>` : ''}</div></div>`;
  }
  render(note, q) {
    const n = this.shown();
    let h = note ? `<div class="lr-note">${esc(note)}</div>` : '';
    for (let i = 0; i < n; i++) h += this.rowHTML(this.items[i], i);
    if (n < this.items.length) h += `<div class="lr-note">${(this.items.length - n).toLocaleString()} more — keep typing to narrow it down</div>`;
    if (!this.items.length && this.mode === 'search' && q) h += '<div class="lr-note">No matches.</div>';
    this.list.innerHTML = h;
    this.mark(false);
  }
  mark(scroll = true) {
    for (const el of this.list.querySelectorAll('.lr-row.lr-sel')) el.removeClass('lr-sel');
    const el = this.list.querySelector(`.lr-row[data-i="${this.sel}"]`);
    if (el) { el.addClass('lr-sel'); if (scroll) el.scrollIntoView({ block: 'nearest' }); }
  }
  move(d) {
    const n = this.shown(); if (!n) return;
    this.sel = Math.max(0, Math.min(n - 1, this.sel + d));
    this.mark();
  }
  selectedFile() { const x = this.items[this.sel]; return x && x.k === 'file' ? x.it : null; }
  activate(i, newTab) {
    const x = this.items[i]; if (!x) return;
    if (x.k === 'up') return this.up();
    if (x.k === 'dir') return this.cd(x.path);
    this.plugin.openItem(x.it, newTab).then(() => { if (!newTab) this.q.focus(); });
  }
  onKey(e) {
    const q = this.q, inQ = e.target === q, empty = !q.value, k = e.key;
    const done = () => { e.preventDefault(); e.stopPropagation(); };
    if (e.altKey && /^[1-5]$/.test(k)) { done(); return this.setMode(['search', 'folders', 'pinned', 'recent', 'noted'][+k - 1]); }
    if (e.altKey && k.toLowerCase() === 'p') { done(); return this.plugin.togglePin(this.selectedFile() || this.plugin.currentItem()); }
    if (k === '/' && !inQ) { done(); return this.focusSearch(); }
    if (k === 'Escape') { done(); if (inQ && q.value) { q.value = ''; this.build(); } q.focus(); return; }
    if (k === 'ArrowDown') { done(); return this.move(1); }
    if (k === 'ArrowUp') { done(); return this.move(-1); }
    if (k === 'PageDown') { done(); return this.move(12); }
    if (k === 'PageUp') { done(); return this.move(-12); }
    if (k === 'Enter') { done(); return this.activate(this.sel, e.shiftKey); }
    if (this.mode === 'folders' && empty) {
      if (k === 'Backspace' || k === 'ArrowLeft') { done(); return this.up(); }
      if (k === 'ArrowRight') { const x = this.items[this.sel]; if (x && x.k === 'dir') { done(); this.cd(x.path); } }
    }
  }
}

// ================================================================ Text search view
/** The folder searched as "Author": two levels deep (Sources/<Author>), so a book in a subfolder still searches the whole author. */
const authorDir = f => String(f || '').split('/').slice(0, 2).join('/');
const SCOPE_HINT = { author: "Press Enter to search this author's folder.", library: 'Press Enter to search the library.' };

class TextSearchView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.scope = 'book';
    this.run = 0;        // cancels older searches
    this.hits = [];      // flat list for keyboard navigation
    this.sel = -1;
    this.timer = 0;
  }
  getViewType() { return VIEW_SEARCH; }
  getDisplayText() { return 'Text search'; }
  getIcon() { return 'text-search'; }

  async onOpen() {
    const root = this.contentEl;
    root.empty(); root.addClass('lr-search');
    const head = root.createDiv('lr-shead');
    this.q = head.createEl('input', { type: 'search', cls: 'lr-q', attr: { placeholder: 'Find in this book', spellcheck: 'false' } });
    const opts = head.createDiv('lr-sopts');
    const seg = opts.createDiv('lr-seg');
    this.scopeBtns = {
      book: seg.createEl('button', { text: 'This book' }),
      author: seg.createEl('button', { text: 'Author', attr: { title: "Search every PDF in the open book's author folder, including subfolders" } }),
      library: seg.createEl('button', { text: 'Whole library' }),
    };
    for (const [k, b] of Object.entries(this.scopeBtns)) b.addEventListener('click', () => this.setScope(k));
    const chk = (label, title) => {
      const l = opts.createEl('label', { attr: { title } });
      const c = l.createEl('input', { type: 'checkbox' });
      l.appendText(' ' + label);
      c.addEventListener('change', () => this.schedule(true));
      return c;
    };
    this.word = chk('Whole word', 'Match whole words only');
    this.regex = chk('Regex', 'Regular expression (applied to accent-folded text, case-insensitive)');
    this.info = head.createDiv('lr-sinfo');
    this.indexLine = head.createDiv('lr-sindex');
    this.results = root.createDiv('lr-sresults');

    this.q.addEventListener('input', () => this.schedule(false));
    this.q.addEventListener('keydown', e => this.onKey(e));
    this.results.addEventListener('keydown', e => this.onKey(e));
    this.results.addEventListener('click', e => {
      const r = e.target.closest('.lr-hit'); if (!r) return;
      this.select(+r.dataset.i, false); this.openHit(this.hits[this.sel]);
    });
    this.unsub = this.plugin.textIndex.onChange(() => this.renderIndexLine());
    this.setScope('book', false);
  }
  async onClose() { this.run++; if (this.unsub) this.unsub(); }

  focusInput() { this.q.focus(); this.q.select(); }
  setScope(s, focus = true) {
    this.scope = s;
    for (const [k, b] of Object.entries(this.scopeBtns)) b.toggleClass('lr-on', k === s);
    this.q.placeholder = { book: 'Find in this book', author: "Find in this author's folder (Enter)", library: 'Find in the whole library (Enter)' }[s];
    this.renderIndexLine();
    this.run++; this.clearResults();
    if (this.q.value.trim() && s === 'book') this.search();
    else this.info.setText(s !== 'book' && this.q.value.trim() ? SCOPE_HINT[s] : '');
    if (focus) this.q.focus();
  }
  schedule(now) {
    clearTimeout(this.timer);
    if (this.scope !== 'book' && !now) { this.info.setText(this.q.value.trim() ? SCOPE_HINT[this.scope] : ''); return; }
    this.timer = window.setTimeout(() => this.search(), now ? 0 : 250);
  }
  clearResults() { this.results.empty(); this.hits = []; this.sel = -1; }

  async renderIndexLine() {
    const el = this.indexLine;
    if (!el) return;
    const ti = this.plugin.textIndex;
    el.empty();
    if (this.scope !== 'library') { el.hide(); return; }
    el.show();
    await ti.loadMeta();
    const s = ti.stats();
    const txt = el.createSpan();
    txt.setText(`Indexed ${s.done.toLocaleString()} of ${s.total.toLocaleString()} PDFs` +
      (s.noText ? ` · ${s.noText.toLocaleString()} without text` : '') + (s.errors ? ` · ${s.errors.toLocaleString()} unreadable` : '') +
      (ti.building && ti.current ? ` · reading ${ti.current.split('/').pop()}` : ''));
    const btn = el.createEl('button', { text: ti.building ? 'Pause' : (s.done < s.total ? (s.done ? 'Resume indexing' : 'Build index') : 'Up to date') });
    btn.disabled = !ti.building && s.done >= s.total;
    btn.addEventListener('click', () => { if (ti.building) ti.stop(); else ti.build(); });
  }

  key() { return [this.scope, this.q.value.trim(), this.word.checked, this.regex.checked, this.plugin.currentBook].join('\u0000'); }
  async search() {
    const token = ++this.run;
    this.searchedKey = this.key();
    this.clearResults();
    const q = this.q.value;
    if (!q.trim()) { this.info.setText(''); return; }
    let re;
    try { re = buildMatcher(q, { word: this.word.checked, regex: this.regex.checked }); }
    catch (e) { this.info.setText('Invalid regular expression: ' + e.message); return; }
    const cap = Math.max(1, this.plugin.settings.searchCap || 500);
    const ctx = { token, re, cap, shown: 0, total: 0, books: 0 };
    if (this.scope === 'book') {
      const it = this.plugin.currentItem();
      if (!it) { this.info.setText('Open a book first.'); return; }
      if (it.e !== 'pdf') { this.info.setText('Text search works on PDFs; this is a .' + it.e + ' file.'); return; }
      let pages;
      try {
        pages = await this.plugin.textIndex.pages(it, (i, n) => { if (token === this.run) this.info.setText(`Reading page ${i} of ${n}…`); });
      } catch (e) { if (token === this.run) this.info.setText('Could not read this PDF: ' + (e.message || e)); return; }
      if (token !== this.run) return;
      const m = this.plugin.textIndex.meta.get(it.p);
      if (m && m.noText) { this.noTextNote(this.results, it); this.info.setText('No text layer.'); return; }
      this.searchBook(it, pages, ctx, false);
      this.info.setText(ctx.total ? `${ctx.total.toLocaleString()} hit${ctx.total === 1 ? '' : 's'}` + (ctx.total > ctx.shown ? ` · showing ${ctx.shown}, ${(ctx.total - ctx.shown).toLocaleString()} more` : '') : 'No matches in this book.');
      if (this.hits.length) this.select(0, false);
      return;
    }
    // author folder or whole library: stream through books
    const ti = this.plugin.textIndex;
    await ti.loadMeta();
    if (token !== this.run) return;
    let books, notIndexed = 0, where = 'the indexed books';
    if (this.scope === 'author') {
      // every PDF in the folder and below; books not indexed yet are read now (and indexed)
      const cur = this.plugin.currentItem();
      if (!cur) { this.info.setText('Open a book first.'); return; }
      const dir = authorDir(cur.f);
      books = this.plugin.catalog.filter(it => it.e === 'pdf' && (it.f === dir || inFolder(it.f, dir)));
      books.sort((a, b) => (b.p === cur.p) - (a.p === cur.p));   // the open book first
      where = dir ? `“${dir.split('/').pop()}” and its subfolders` : 'the top folder';
    } else {
      books = this.plugin.catalog.filter(it => it.e === 'pdf' && ti.fresh(it));
      notIndexed = this.plugin.catalog.filter(it => it.e === 'pdf').length - books.length;
    }
    const stopBtn = createEl('button', { text: 'Stop' });
    stopBtn.addEventListener('click', () => { this.run++; stopBtn.remove(); this.info.firstChild && this.info.firstChild.appendText(' (stopped)'); });
    let searched = 0, last = 0;
    const progress = (final) => {
      this.info.empty();
      this.info.createSpan({ text: `${ctx.total.toLocaleString()} hit${ctx.total === 1 ? '' : 's'} in ${ctx.books.toLocaleString()} book${ctx.books === 1 ? '' : 's'} · searched ${searched.toLocaleString()} of ${books.length.toLocaleString()}` +
        (ctx.total > ctx.shown ? ` · ${(ctx.total - ctx.shown).toLocaleString()} more not shown` : '') +
        (notIndexed ? ` · ${notIndexed.toLocaleString()} not indexed yet` : '') + (final ? '' : '…') });
      if (!final) this.info.appendChild(stopBtn);
    };
    progress(false);
    for (const it of books) {
      if (token !== this.run) return;
      searched++;
      const m0 = ti.fresh(it) && ti.meta.get(it.p);
      if (m0 && (m0.error || m0.noText)) continue;
      let pages;
      try { pages = await ti.pages(it); } catch (_) { continue; }
      if (token !== this.run) return;
      const m = ti.meta.get(it.p);
      if (m && m.noText) continue;
      this.searchBook(it, pages, ctx, true);
      if (Date.now() - last > 150) { last = Date.now(); progress(false); await sleep(0); }
    }
    if (token !== this.run) return;
    progress(true);
    if (!ctx.total) this.results.createDiv({ cls: 'lr-note', text: `No matches in ${where}.` });
    if (this.hits.length && this.sel < 0) this.select(0, false);
  }
  searchBook(it, pages, ctx, grouped) {
    let group = null, count = 0, countEl = null;
    for (let i = 0; i < pages.length; i++) {
      const found = findInPage(pages[i], ctx.re);
      if (!found.length) continue;
      if (!count) {
        ctx.books++;
        if (grouped) {
          group = this.results.createDiv('lr-sgroup');
          const h = group.createDiv({ cls: 'lr-sbook', attr: { title: it.p } });
          h.createSpan({ cls: 'lr-sbook-t', text: [it.a, it.t].filter(Boolean).join(' — ') });
          countEl = h.createSpan('lr-sbook-n');
        }
      }
      for (const [s, e] of found) {
        count++; ctx.total++;
        if (ctx.shown >= ctx.cap) continue;
        ctx.shown++;
        const w = windowAround(pages[i], s, e, Math.max(1, this.plugin.settings.contextWords || 20));
        const row = (group || this.results).createDiv({ cls: 'lr-hit', attr: { 'data-i': String(this.hits.length), tabindex: '-1' } });
        row.createSpan({ cls: 'lr-hpage', text: 'p. ' + (i + 1) });
        const snip = row.createSpan('lr-hsnip');
        snip.appendText(w.pre); snip.createEl('mark', { text: w.hit }); snip.appendText(w.post);
        this.hits.push({ rel: it.p, page: i + 1, term: w.hit, el: row });
      }
    }
    if (countEl) countEl.setText(String(count));
  }
  noTextNote(parent, it) {
    parent.createDiv({ cls: 'lr-note lr-warn', text: `“${it.t}” has no text layer (a scan), so it cannot be searched. Run OCR on it to add a text layer.` });
  }
  select(i, scroll = true) {
    if (!this.hits.length) return;
    i = Math.max(0, Math.min(this.hits.length - 1, i));
    if (this.sel >= 0 && this.hits[this.sel]) this.hits[this.sel].el.removeClass('lr-sel');
    this.sel = i;
    const el = this.hits[i].el;
    el.addClass('lr-sel');
    if (scroll) el.scrollIntoView({ block: 'nearest' });
  }
  onKey(e) {
    const done = () => { e.preventDefault(); e.stopPropagation(); };
    if (e.key === 'ArrowDown') { done(); this.select(this.sel + 1); }
    else if (e.key === 'ArrowUp') { done(); this.select(this.sel - 1); }
    else if (e.key === 'Enter') {
      done();
      // in the box: Enter runs an author or library search, or opens the selected hit in this book
      if (e.target === this.q && (this.sel < 0 || this.searchedKey !== this.key())) {
        clearTimeout(this.timer);
        return this.search();
      }
      if (this.sel >= 0) this.openHit(this.hits[this.sel]);
    } else if (e.key === 'Escape') { done(); this.plugin.focusBook(); }
  }
  openHit(h) { if (h) this.plugin.openAt(h.rel, h.page, h.term, this.word.checked); }
}

// ================================================================ Reference desk (AAAAARG, in CORE's markup)
const DESK_ROWS = 12;
const SIDE_ROWS = 6;
const FIX_LABELS = {
  ocr: ['Needs OCR', 'PDFs with no text layer (scans): they cannot be searched or quoted.'],
  large: ['Too large', 'Files over the size limit set in settings.'],
  info: ['Missing author', 'No author could be read from the file name.'],
  broken: ["Won't open", 'PDFs the text reader could not open.'],
};

function dayLabel(ts) {
  const d = new Date(ts), today = new Date();
  const start = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(today) - start(d)) / 86400000);
  if (diff <= 0) return 'today';
  if (diff === 1) return 'yesterday';
  if (diff < 7) return d.toLocaleDateString(undefined, { weekday: 'long' }).toLowerCase();
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: today.getFullYear() === d.getFullYear() ? undefined : 'numeric' });
}

class ReferenceDeskView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.renderTimer = 0; this.seq = 0; }
  getViewType() { return VIEW_DESK; }
  getDisplayText() { return 'Reference desk'; }
  getIcon() { return 'book-open-text'; }

  async onOpen() {
    const c = this.contentEl;
    c.empty(); c.addClass('lr-desk'); c.addClass('lr-aaa');
    topBar(this, c, 'desk');
    const page = c.createDiv({ cls: 'lr-page' });
    const cols = page.createDiv({ cls: 'lr-cols' });
    this.main = cols.createDiv({ cls: 'lr-main' });
    this.side = cols.createDiv({ cls: 'lr-side' });
    this.unsub = this.plugin.textIndex.onChange(() => this.schedule(3000));
    this.render();
  }
  async onClose() { clearTimeout(this.renderTimer); if (this.unsub) this.unsub(); }

  schedule(ms = 300) {
    if (this.renderTimer) return;
    this.renderTimer = window.setTimeout(() => { this.renderTimer = 0; this.render(); }, ms);
  }

  /** A book in CORE's entry style: bold black title, grey byline, small description beneath. */
  entry(parent, it, when) {
    const p = this.plugin;
    const e = parent.createDiv({ cls: 'lr-entry' });
    const t = e.createDiv({ cls: 'lr-entry-t' });
    const a = t.createEl('a', { cls: 'lr-entry-title', text: it.t, attr: { title: it.p } });
    if (p.notedSet.has(it.p)) a.addClass('lr-noted');
    if (p.pins[it.p]) a.addClass('lr-pin');
    a.addEventListener('click', ev => p.openItem(it, ev.shiftKey || ev.ctrlKey || ev.metaKey));
    a.addEventListener('contextmenu', ev => { ev.preventDefault(); p.itemMenu(it).showAtMouseEvent(ev); });
    const by = [it.a, it.y].filter(Boolean).join(', ');
    if (by) t.createSpan({ cls: 'lr-entry-by', text: ' ' + by });
    const d = e.createDiv({ cls: 'lr-entry-d lr-entry-meta' });
    const mk = p.marksOf(it.p);
    const meta = [it.f, fmtSize(it.s), it.e !== 'pdf' ? it.e.toUpperCase() : '', mk ? plural(mk, 'mark') : '', when].filter(Boolean).join(' · ');
    d.setText(meta);
    p.describe(it).then(s => {
      if (!s || !d.isConnected) return;
      d.removeClass('lr-entry-meta'); d.setText(s); d.title = meta;
    });
  }

  async render() {
    if (!this.main) return;
    const p = this.plugin, seq = ++this.seq;
    const top = this.contentEl.scrollTop;
    if (this.count) this.count.setText(p.catalog.length ? `${p.catalog.length.toLocaleString()} items` : 'Loading…');

    // ---- left, wide: the newest books, grouped by day
    const main = createDiv();
    main.createDiv({ cls: 'lr-section-h', text: 'Newest' });
    const newest = p.catalog.filter(it => DOC_EXT.has(it.e)).sort((a, b) => b.c - a.c).slice(0, DESK_ROWS);
    if (!newest.length) main.createDiv({ cls: 'lr-note', text: p.catalog.length ? 'Nothing yet.' : 'Loading…' });
    let last = '';
    for (const it of newest) {
      const lab = dayLabel(it.c);
      if (lab !== last) { main.createDiv({ cls: 'lr-today', text: lab }); last = lab; }
      this.entry(main, it, '');
    }

    // ---- right, narrow, boxed
    const side = createDiv();
    const yl = yellowLinks(side, [['backup', () => p.backup()], ['+ new project', () => p.newProject()]]);
    yl.firstElementChild.title = p.settings.lastBackup ? 'Last backup ' + bkWhen(p.settings.lastBackup) : 'Not backed up yet';

    // projects: one box each
    const projs = p.projects().filter(x => x.status !== 'done').map(x => Object.assign(x, p.projectStats(x))).sort((a, b) => b.changed - a.changed);
    side.createDiv({ cls: 'lr-side-h', text: 'Projects' });
    if (!projs.length) boxItem(side.createDiv({ cls: 'lr-box' }), '', 'No projects yet. + new project starts one.');
    for (const pr of projs) {
      const box = side.createDiv({ cls: 'lr-box lr-project-box' });
      const it = boxItem(box, pr.title, pr.hasDesk ? `${plural(pr.books, 'book')} · changed ${agoText(pr.changed)}` : 'a lone page, no desk yet', () => p.openProject(pr.file));
      if (!pr.hasDesk) {
        const mk = it.createEl('a', { cls: 'lr-grey-link lr-make-desk', text: 'make desk' });
        mk.addEventListener('click', ev => { ev.stopPropagation(); ev.preventDefault(); p.makeProjectDesk(pr.file); }, true);
      }
    }

    // recently opened
    const rb = sideBox(side, 'Recently opened');
    const opened = p.recent.map(([rel, ts]) => [p.byPath.get(rel), ts]).filter(x => x[0]).slice(0, SIDE_ROWS);
    if (!opened.length) boxItem(rb, '', 'Nothing opened yet.');
    for (const [it, ts] of opened) {
      const b = boxItem(rb, it.t, [it.a, `opened ${dayLabel(ts)} ${clock(new Date(ts))}`].filter(Boolean).join(' · '), ev => p.openItem(it, ev.shiftKey || ev.ctrlKey || ev.metaKey));
      b.title = it.p;
      b.addEventListener('contextmenu', ev => { ev.preventDefault(); p.itemMenu(it).showAtMouseEvent(ev); });
    }

    // recent annotations: the newest quoted or marked line of the most recently written notes
    const ab = sideBox(side, 'Recent annotations');
    const anns = p.recentAnnotations(5);
    if (!anns.length) boxItem(ab, '', 'No notes yet. Open a book and press Alt+N.');
    for (const a of anns) {
      const it = p.byPath.get(a.rel);
      boxItem(ab, it ? it.t : a.note.basename, `${a.when}${a.text ? ' · ' + a.text : ''}`, () => p.annotate(a.note));
    }

    // new requests
    const reqs = await p.openRequests(true);
    if (seq !== this.seq) return;
    const qb = sideBox(side, reqs.length ? `New requests · ${reqs.length}` : 'New requests');
    for (const r of reqs.slice(0, 5)) boxItem(qb, r);
    if (reqs.length > 5) boxItem(qb, '', `${reqs.length - 5} more in the requests file`, () => p.openRequests());
    const add = qb.createDiv({ cls: 'lr-box-item lr-box-add' });
    const inp = add.createEl('input', { type: 'text', attr: { placeholder: 'Request a book: author, title… Enter' } });
    inp.addEventListener('keydown', async e => {
      if (e.key !== 'Enter' || !inp.value.trim()) return;
      e.preventDefault();
      const v = inp.value.trim(); inp.value = '';
      await p.addRequest(v);
    });
    qb.createDiv({ cls: 'lr-box-item lr-box-links' }).createEl('a', { text: 'open the list' }).onclick = () => p.openRequests();

    // needs fixing
    const fixes = await p.problems();
    if (seq !== this.seq) return;
    const fh = side.createDiv({ cls: 'lr-side-h lr-side-h-row' });
    fh.createSpan({ text: 'Needs fixing' });
    fh.createEl('a', { cls: 'lr-grey-link', text: 'export', attr: { title: 'Write every book needing a fix to one Markdown file' } }).onclick = () => p.exportFixes();
    const fb = side.createDiv({ cls: 'lr-box' });
    let any = false;
    for (const [key, [name]] of Object.entries(FIX_LABELS)) {
      const list = fixes.cats[key];
      if (!list.length) continue;
      any = true;
      const grp = boxItem(fb, `${name} (${list.length.toLocaleString()})`);
      for (const it of list.slice(0, 6)) {
        const l = grp.createDiv({ cls: 'lr-box-line lr-click', text: it.a ? `${it.t} — ${it.a}` : it.t, attr: { title: it.p + ' · ' + fmtSize(it.s) } });
        l.addEventListener('click', () => p.openItem(it, false));
        l.addEventListener('contextmenu', e => { e.preventDefault(); p.itemMenu(it).showAtMouseEvent(e); });
      }
      if (list.length > 6) grp.createDiv({ cls: 'lr-box-sub', text: `${(list.length - 6).toLocaleString()} more — export for the full list` });
    }
    if (!any) boxItem(fb, '', 'Nothing flagged.');
    if (fixes.unchecked) boxItem(fb, '', `${fixes.unchecked.toLocaleString()} PDFs not yet checked for a text layer. Build the text index (Text search → Whole library) to check them.`);

    if (seq !== this.seq) return;
    // keep a request being typed when the desk redraws underneath it
    const typing = this.reqInput && this.reqInput.isConnected && document.activeElement === this.reqInput ? this.reqInput.value : null;
    this.main.replaceChildren(...main.childNodes);
    this.side.replaceChildren(...side.childNodes);
    this.reqInput = inp;
    if (typing !== null) { inp.value = typing; inp.focus(); }
    this.contentEl.scrollTop = top;
  }
}

// ================================================================ project desk (CORE's ProjectDeskView, without tasks, deadlines or re-pacing)
class ProjectDeskView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.path = null; this.renderSeq = 0; }
  getViewType() { return VIEW_PROJECT; }
  getDisplayText() { const f = this.file(); return f ? `Project: ${this.plugin.projectTitle(f)}` : 'Project desk'; }
  getIcon() { return 'folder-open'; }
  getState() { return { path: this.path }; }
  async setState(s, r) { if (s && s.path) this.path = s.path; this.leaf.updateHeader && this.leaf.updateHeader(); await this.render(); return super.setState(s, r); }
  file() { const f = this.app.vault.getAbstractFileByPath(this.path || ''); return f instanceof TFile ? f : null; }
  async onOpen() {
    const c = this.contentEl; c.empty(); c.addClass('lr-desk'); c.addClass('lr-aaa'); c.addClass('lr-projdesk');
    topBar(this, c, '');
    const page = c.createDiv({ cls: 'lr-page' });
    const cols = page.createDiv({ cls: 'lr-cols' });
    this.mainEl = cols.createDiv({ cls: 'lr-main' });
    this.sideEl = cols.createDiv({ cls: 'lr-side' });
    this.render();
  }
  async render() {
    const seq = ++this.renderSeq;
    if (!this.mainEl || !this.path) return;
    try { await this.build(seq); }
    catch (e) { this.plugin.log('project desk failed: ' + (e && e.stack || e)); this.mainEl.empty(); this.mainEl.createDiv({ cls: 'lr-note', text: 'This desk hit an error: ' + (e && e.message || e) }); }
  }
  async edit(fn) {
    const f = this.file(); if (!f) return;
    await this.app.vault.process(f, t => fn(t.replace(/\r\n/g, '\n')));
    this.render();
    this.plugin.refreshDesk();
  }
  linkClicks(el, f) {
    el.addEventListener('click', e => { const l = e.target.closest && e.target.closest('a.internal-link'); if (!l) return; e.preventDefault(); this.app.workspace.openLinkText(l.getAttribute('data-href') || l.getAttribute('href'), f.path, 'tab'); });
  }
  listBox(side, text, name, placeholder) {
    const box = sideBox(side, name);
    const items = mdBullets(text, name);
    if (!items.length) box.createDiv({ cls: 'lr-box-item lr-box-sub', text: 'None yet.' });
    for (const it of items) {
      const b = box.createDiv({ cls: 'lr-box-item lr-remind' });
      const t = b.createDiv({ cls: 'lr-box-title' }); this.plugin.linkText(t, it.text);
      const x = b.createEl('a', { cls: 'lr-remind-x', text: '×', attr: { title: 'Remove from the page' } });
      x.onclick = () => this.edit(s => { const L = s.split('\n'); if (L[it.line] === it.raw) L.splice(it.line, 1); else new Notice('The page changed under the desk; try again.'); return L.join('\n'); });
    }
    const a = box.createDiv({ cls: 'lr-box-item lr-box-add' });
    const i = a.createEl('input', { type: 'text', attr: { placeholder } });
    i.onkeydown = e => { if (e.key !== 'Enter' || !i.value.trim()) return; const v = i.value.trim(); this.edit(s => mdAppendLine(s, name, '- ' + v)); };
  }
  async build(seq) {
    const plugin = this.plugin, v = this.app.vault, f = this.file();
    if (this.count) this.count.setText(plugin.catalog.length ? `${plugin.catalog.length.toLocaleString()} items` : '');
    if (!f) { this.mainEl.empty(); this.sideEl.empty(); this.mainEl.createDiv({ cls: 'lr-note', text: `This project's page is gone: ${this.path}` }); return; }
    const text = (await v.read(f)).replace(/\r\n/g, '\n');
    const fm = (this.app.metadataCache.getFileCache(f) || {}).frontmatter || {};
    const title = String(fm.title || f.basename), status = String(fm.status || 'active');
    const folder = plugin.projectFolder(f);
    const stats = plugin.projectStats({ file: f });

    const main = createDiv();
    const back = main.createEl('a', { cls: 'lr-grey-link', text: '← Reference desk' }); back.onclick = () => plugin.openDesk();
    const head = main.createDiv({ cls: 'lr-sub-head' });
    head.createSpan({ cls: 'lr-sub-title', text: title });
    head.createSpan({ cls: 'lr-entry-by', text: ' project' + (status !== 'active' ? ', ' + status : '') });
    main.createDiv({ cls: 'lr-entry-d', text: folder ? `${plural(stats.books, 'book')} · ${plural(stats.notes, 'source note')} · changed ${agoText(stats.changed)} · ${folder.path}` : 'A lone page in the projects folder: make desk gives it a folder of its own.' });
    yellowLinks(main, [['edit page', () => plugin.openFile(f, 'tab')], ...(folder ? [['folder', () => plugin.reveal(folder)]] : [['make desk', () => plugin.makeProjectDesk(f)]]),
      [status === 'done' ? 'reopen' : 'mark done', async () => { await this.app.fileManager.processFrontMatter(f, x => { x.status = status === 'done' ? 'active' : 'done'; }); setTimeout(() => { this.render(); plugin.refreshDesk(); }, 300); }]]);

    const aim = mdSectionBody(text, 'Aim');
    main.createDiv({ cls: 'lr-section-h', text: 'Aim' });
    if (aim) {
      const el = main.createDiv({ cls: 'lr-sub-page' });
      await MarkdownRenderer.render(this.app, aim, el, f.path, this); this.linkClicks(el, f);
    } else main.createDiv({ cls: 'lr-box-sub', text: 'No aim written yet: add it under "## Aim" on the page (edit page).' });

    // the rest of the page: notes and anything else written there
    const L = text.replace(/^---\n[\s\S]*?\n---\n?/, '').split('\n');
    for (const name of ['Aim', 'Key questions', 'Key ideas', 'Working files']) { const s = mdSection(L, name); if (s) L.splice(s.from, s.to - s.from); }
    const rest = L.filter(l => !/^#\s/.test(l) && !/^##\s+Notes\s*$/i.test(l)).join('\n').trim();
    if (rest) {
      main.createDiv({ cls: 'lr-section-h', text: 'Notes' });
      const el = main.createDiv({ cls: 'lr-sub-page' });
      await MarkdownRenderer.render(this.app, rest, el, f.path, this); this.linkClicks(el, f);
    }

    // ---- sidebar: key questions and ideas, then the working files
    const side = createDiv();
    this.listBox(side, text, 'Key questions', 'Add a question, Enter');
    this.listBox(side, text, 'Key ideas', 'Add an idea, Enter');
    const here = [];
    if (folder) obsidian.Vault.recurseChildren(folder, x => { if (x instanceof TFile && x !== f) here.push(x); });
    const linked = Object.keys((this.app.metadataCache.resolvedLinks || {})[f.path] || {}).map(p => v.getAbstractFileByPath(p)).filter(x => x instanceof TFile && x !== f && !here.includes(x));
    const pdfOfNote = new Map(here.filter(x => x.extension === 'md').map(x => [x, plugin.pdfOf(x)]).filter(([, p]) => p));
    const covered = new Set([...pdfOfNote.values()].map(p => p.path));
    const waiting = here.filter(x => x.extension.toLowerCase() === 'pdf' && !covered.has(x.path));
    const shown = here.filter(x => !covered.has(x.path));
    const wb = sideBox(side, `Working files · ${shown.length + linked.length}`);
    if (!shown.length && !linked.length) wb.createDiv({ cls: 'lr-box-item lr-box-sub', text: 'Nothing yet. Move books here from the library (right-click a book → Move to a project), start a note, or link a file from elsewhere in the vault.' });
    const openAny = x => { const it = plugin.byPath.get(x.path); return it ? plugin.openItem(it, false) : plugin.openFile(x, 'tab'); };
    for (const x of shown.sort((a, b) => (pdfOfNote.has(b) - pdfOfNote.has(a)) || a.basename.localeCompare(b.basename))) {
      const sub = x.parent !== folder ? x.parent.path.slice(folder.path.length + 1) + ' · ' : '';
      if (pdfOfNote.has(x)) {
        const mk = plugin.marksOf(pdfOfNote.get(x).path);
        boxItem(wb, x.basename, `${sub}source · opens beside its PDF${mk ? ' · ' + plural(mk, 'mark') : ''} · ${agoText(x.stat.mtime)}`, () => plugin.annotate(x));
      } else boxItem(wb, x.basename, `${sub}${x.extension}${waiting.includes(x) ? ' · no source note yet' : ''} · ${agoText(x.stat.mtime)}`, () => openAny(x));
    }
    for (const x of linked) boxItem(wb, x.basename, `linked · ${x.parent.path || '/'}`, () => plugin.pdfOf(x) ? plugin.annotate(x) : openAny(x));
    const lr = wb.createDiv({ cls: 'lr-box-item lr-box-links' });
    if (folder) lr.createEl('a', { cls: waiting.length ? 'lr-add-src' : '', text: `+ add sources${waiting.length ? ' (' + waiting.length + ' PDFs waiting)' : ''}` }).onclick = async () => {
      const n = await plugin.addProjectSources(f);
      new Notice(n ? `${n} source note${n === 1 ? '' : 's'} made, each beside its PDF.` : 'Every PDF in the project folder already has a source note.');
      setTimeout(() => this.render(), 600);
    };
    if (folder) lr.createEl('a', { text: '+ new note' }).onclick = async () => {
      const name = await ask(this.app, 'New note', `A note in ${folder.name}: its name?`, '');
      if (!name) return;
      const fp = plugin.uniquePath(folder.path, cleanName(name), '.md');
      const nf = await v.create(fp, `# ${name}\n\n`); plugin.openFile(nf, 'tab');
    };
    lr.createEl('a', { text: '+ link a file' }).onclick = () => new FileSuggest(this.app, x => this.edit(s => mdAppendLine(s, 'Working files', `- [[${this.app.metadataCache.fileToLinktext(x, f.path)}]]`))).open();

    if (seq !== this.renderSeq) return;
    this.mainEl.empty(); this.mainEl.appendChild(main);
    this.sideEl.empty(); this.sideEl.appendChild(side);
    this.leaf.updateHeader && this.leaf.updateHeader();
  }
}

// ================================================================ backup (from CORE)
/*
 * The backup link: the library -> its copy (Settings: Backup folder), kept in step without re-uploading.
 * The last backup's state is a manifest in this plugin's folder (backup-manifest.json): each file's path, size,
 * modified time and SHA-1. A backup scans the vault (hashing only files whose size or time changed since) and compares:
 *   a path that has gone whose content now sits at a new path, or that Obsidian saw renamed, is a move;
 *   a folder whose files all moved together is one folder move; the rest are new, changed or deleted files.
 * These are replayed in the copy, so Google Drive sees renames and moves rather than deletions and fresh uploads.
 * Files in the copy that no backup put there are never touched.
 * A folder that can't be read stops the backup: an unreadable folder is never taken for a deleted one.
 */
const bkSeg = p => p.split('/');
const bkBase = p => p.slice(p.lastIndexOf('/') + 1);
const bkParent = p => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
const bkUnder = (p, dir) => p === dir || p.startsWith(dir + '/');
const bkSwap = (p, from, to) => p === from ? to : p.startsWith(from + '/') ? to + p.slice(from.length) : p;
const bkAbs = (root, p) => path.join(root, ...bkSeg(p));
async function bkExists(x) { try { await fsp.lstat(x); return true; } catch (_) { return false; } }

/** Every file (path -> size, mtime) and folder under root; paths use "/". */
async function bkScan(root, onDir) {
  const files = new Map(), dirs = new Set();
  const walk = async rel => {
    let ents;
    try { ents = await fsp.readdir(rel ? bkAbs(root, rel) : root, { withFileTypes: true }); }
    catch (e) { throw new Error(`can't read the folder ${rel || root}: ${e.message}`); }
    for (const d of ents) {
      const r = rel ? rel + '/' + d.name : d.name;
      if (d.isDirectory()) { dirs.add(r); await walk(r); }
      else if (d.isFile()) {
        const st = await fsp.stat(bkAbs(root, r));
        files.set(r, { size: st.size, mtime: Math.round(st.mtimeMs) });
      }
    }
    if (onDir) onDir(files.size);
  };
  await walk('');
  return { files, dirs };
}

function bkHash(abs) {
  const crypto = require('crypto');
  return new Promise((res, rej) => {
    const h = crypto.createHash('sha1');
    fs.createReadStream(abs).on('error', rej).on('data', d => h.update(d)).on('end', () => res(h.digest('hex')));
  });
}
/** Hash what changed since the manifest; reuse the rest. A file that can't be read is marked, not hashed. */
async function bkHashAll(root, files, old, onProgress) {
  const todo = [];
  for (const [p, f] of files) { const o = old[p]; if (o && o.size === f.size && o.mtime === f.mtime && o.hash && o.hash.length === 40) f.hash = o.hash; else todo.push(p); }
  const total = todo.reduce((s, p) => s + files.get(p).size, 0);
  let i = 0, done = 0, bytes = 0, last = 0;
  const worker = async () => {
    while (i < todo.length) {
      const p = todo[i++], f = files.get(p);
      try { f.hash = await bkHash(bkAbs(root, p)); } catch (e) { f.unreadable = e.message; }
      bytes += f.size; done++;
      if (onProgress && Date.now() - last > 250) { last = Date.now(); onProgress(done, todo.length, bytes, total); }
    }
  };
  await Promise.all([0, 1, 2, 3].map(worker));
  return todo.length;
}

function bkEmptyPlan() { return { folderMoves: [], moves: [], adds: [], updates: [], deletes: [], mkdirs: [], rmdirs: [], skipped: [] }; }

/** First backup over a copy made by hand: compare by size only; copy what's missing or differs; move and delete nothing. */
async function bkBaseline(T, scan) {
  const plan = bkEmptyPlan();
  plan.baseline = true;
  for (const [p, f] of scan.files) {
    if (f.unreadable) { plan.skipped.push(p); continue; }
    let st = null; try { st = await fsp.stat(bkAbs(T, p)); } catch (_) { /* not there */ }
    if (!st) plan.adds.push(p); else if (st.size !== f.size) plan.updates.push(p);
  }
  for (const d of scan.dirs) if (!(await bkExists(bkAbs(T, d)))) plan.mkdirs.push(d);
  plan.mkdirs.sort();
  return plan;
}

/** Compare the manifest with the vault now; journal = renames Obsidian saw since the last backup, oldest first. */
function bkPlan(man, scan, journal) {
  const old = man.files, cur = scan.files, plan = bkEmptyPlan();
  const gone = new Set(Object.keys(old).filter(p => !cur.has(p)));
  const fresh = new Set();
  for (const [p, f] of cur) {
    if (f.unreadable) { if (!old[p]) plan.skipped.push(p); continue; }
    if (!old[p]) fresh.add(p); else if (old[p].hash !== f.hash) plan.updates.push(p);
  }
  let moves = [];
  const pair = (g, f, how) => { moves.push({ from: g, to: f, orig: g, changed: old[g].hash !== cur.get(f).hash, how }); gone.delete(g); fresh.delete(f); };
  // 1. renames Obsidian saw (these also catch a file renamed and then edited)
  for (const g of [...gone].sort()) {
    let d = g; for (const e of journal || []) d = bkSwap(d, e.from, e.to);
    if (d !== g && fresh.has(d)) pair(g, d, 'obsidian');
  }
  // 2. the same content at a new path (moves made in Explorer, scripts, anywhere)
  const byHash = new Map();
  for (const f of fresh) { const h = cur.get(f).hash; if (!byHash.has(h)) byHash.set(h, []); byHash.get(h).push(f); }
  for (const g of [...gone].sort()) {
    const c = (byHash.get(old[g].hash) || []).filter(f => fresh.has(f));
    if (c.length) pair(g, c.find(f => bkBase(f) === bkBase(g)) || c[0], 'content');
  }
  plan.adds = [...fresh].sort();
  let dels = [...gone].sort();
  // 3. whole folders that moved together become one folder move, outermost first
  const vfiles = new Set(Object.keys(old));
  let vdirs = new Set(man.dirs || []);
  for (;;) {
    const groups = new Map();
    for (const m of moves) {
      const a = bkSeg(m.from), b = bkSeg(m.to);
      let k = 0;
      while (k < a.length - 1 && k < b.length - 1 && a[a.length - 1 - k] === b[b.length - 1 - k]) k++;
      if (!k) continue;
      const from = a.slice(0, a.length - k).join('/'), to = b.slice(0, b.length - k).join('/');
      groups.set(from + '\n' + to, { from, to });
    }
    const delSet = new Set(dels), byFrom = new Map(moves.map(m => [m.from, m]));
    const ok = g => {
      if (bkUnder(g.to, g.from) || bkUnder(g.from, g.to) || !vdirs.has(g.from) || vdirs.has(g.to)) return false;
      for (const p of vfiles) {
        if (bkUnder(p, g.to)) return false;
        if (bkUnder(p, g.from) && !delSet.has(p) && !(byFrom.has(p) && bkUnder(byFrom.get(p).to, g.to))) return false;
      }
      return true;
    };
    const g = [...groups.values()].sort((x, y) => bkSeg(x.from).length - bkSeg(y.from).length || x.from.localeCompare(y.from)).find(ok);
    if (!g) break;
    g.files = [...vfiles].filter(p => bkUnder(p, g.from));
    plan.folderMoves.push(g);
    const sw = p => bkSwap(p, g.from, g.to);
    for (const p of g.files) { vfiles.delete(p); vfiles.add(sw(p)); }
    vdirs = new Set([...vdirs].map(sw));
    for (let d = bkParent(g.to); d; d = bkParent(d)) vdirs.add(d);
    dels = dels.map(sw);
    const rest = [];
    for (const m of moves) { m.from = sw(m.from); if (m.from !== m.to) rest.push(m); else if (m.changed) plan.updates.push(m.to); }
    moves = rest;
  }
  plan.moves = moves; plan.deletes = dels;
  plan.mkdirs = [...scan.dirs].filter(d => !vdirs.has(d)).sort();
  plan.rmdirs = [...vdirs].filter(d => !scan.dirs.has(d)).sort((a, b) => bkSeg(b).length - bkSeg(a).length || a.localeCompare(b));
  return plan;
}

async function bkCopy(S, T, p) {
  const a = bkAbs(S, p), b = bkAbs(T, p);
  await fsp.mkdir(path.dirname(b), { recursive: true });
  await fsp.copyFile(a, b);
  try { const st = await fsp.stat(a); await fsp.utimes(b, st.atime, st.mtime); } catch (_) { /* times are a nicety */ }
}
/** Rename a to b; a change of letter case alone goes through a temporary name (Windows ignores case). */
async function bkRename(a, b) {
  if (a !== b && a.toLowerCase() === b.toLowerCase()) { const tmp = b + '.lr-rename-' + Date.now(); await fsp.rename(a, tmp); await fsp.rename(tmp, b); }
  else await fsp.rename(a, b);
}
/** Move a folder to b in one rename; if b is already there, merge into it. */
async function bkMoveTree(a, b) {
  if (a.toLowerCase() === b.toLowerCase() || !(await bkExists(b))) { await fsp.mkdir(path.dirname(b), { recursive: true }); return bkRename(a, b); }
  if (!(await fsp.stat(a)).isDirectory()) return fsp.rename(a, b);
  for (const e of await fsp.readdir(a)) await bkMoveTree(path.join(a, e), path.join(b, e));
  await fsp.rmdir(a);
}

/** Carry out a plan in the copy T. Returns the new manifest's files and anything that went wrong;
 *  whatever failed is recorded so that the next backup tries it again. */
async function bkRun(S, T, plan, scan, old, tick) {
  const files = {}, problems = [];
  for (const [p, f] of scan.files) {
    if (f.unreadable) { if (old[p]) files[p] = old[p]; continue; }
    files[p] = { size: f.size, mtime: f.mtime, hash: f.hash };
  }
  const orphan = () => ({ size: -1, mtime: 0, hash: 'orphan' });     // left in the copy: the next backup deletes it
  const stale = p => { if (files[p]) files[p] = Object.assign({}, files[p], { hash: 'stale' }); else files[p] = orphan(); };
  const fail = (what, e) => problems.push(`${what}: ${e && e.message || e}`);
  const total = plan.folderMoves.length + plan.moves.length + plan.deletes.length + plan.updates.length + plan.adds.length;
  let done = 0; const step = () => { done++; if (tick) tick(done, total); };
  for (const g of plan.folderMoves) {
    try { await bkMoveTree(bkAbs(T, g.from), bkAbs(T, g.to)); }
    catch (e) { fail(`moving the folder ${g.from} → ${g.to}`, e); for (const p of g.files) if (await bkExists(bkAbs(T, p))) stale(p); }
    step();
  }
  for (const m of plan.moves) {
    try {
      if (await bkExists(bkAbs(T, m.from))) {
        await fsp.mkdir(path.dirname(bkAbs(T, m.to)), { recursive: true });
        await bkRename(bkAbs(T, m.from), bkAbs(T, m.to));
        if (m.changed) await bkCopy(S, T, m.to);
      } else { await bkCopy(S, T, m.to); m.copied = true; }
    } catch (e) { fail(`moving ${m.from} → ${m.to}`, e); delete files[m.to]; if (await bkExists(bkAbs(T, m.from))) files[m.from] = orphan(); }
    step();
  }
  for (const p of plan.deletes) {
    try { await fsp.unlink(bkAbs(T, p)); } catch (e) { if (e.code !== 'ENOENT') { fail(`deleting ${p}`, e); files[p] = orphan(); } }
    step();
  }
  for (const p of plan.updates) { try { await bkCopy(S, T, p); } catch (e) { fail(`copying ${p}`, e); stale(p); } step(); }
  for (const p of plan.adds) { try { await bkCopy(S, T, p); } catch (e) { fail(`copying ${p}`, e); delete files[p]; } step(); }
  for (const d of plan.mkdirs) { try { await fsp.mkdir(bkAbs(T, d), { recursive: true }); } catch (e) { fail(`making the folder ${d}`, e); } }
  for (const d of plan.rmdirs) { try { await fsp.rmdir(bkAbs(T, d)); } catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) fail(`removing the empty folder ${d}`, e); } }
  return { files, problems };
}

const bkPad = n => String(n).padStart(2, '0');
const bkWhen = t => { const d = new Date(t); return `${d.getFullYear()}-${bkPad(d.getMonth() + 1)}-${bkPad(d.getDate())} ${bkPad(d.getHours())}:${bkPad(d.getMinutes())}`; };
const bkStamp = t => bkWhen(t).replace(':', '');
function bkVerb(e) {
  const v = bkParent(e.from) === bkParent(e.to) ? 'renamed' : bkBase(e.from) === bkBase(e.to) ? 'moved' : 'moved and renamed';
  return v + (e.folder ? ' folder' : '');
}
function bkSummary(plan) {
  const c = [[plan.folderMoves.length, 'folder moved', 'folders moved'], [plan.moves.length, 'file moved or renamed', 'files moved or renamed'],
    [plan.adds.length, 'new file', 'new files'], [plan.updates.length, 'changed file', 'changed files'], [plan.deletes.length, 'deleted file', 'deleted files']];
  const s = c.filter(x => x[0]).map(x => `${x[0]} ${x[0] === 1 ? x[1] : x[2]}`);
  return s.length ? s.join(', ') : 'nothing had changed';
}
/** The section a backup adds to the running backup log. */
function bkReport(plan, res, T, t0, t1) {
  const secs = Math.round((t1 - t0) / 1000), L = [`\n## Backup ${bkWhen(t0)}\n`];
  if (plan.baseline) L.push(`First backup to \`${T}\` (${secs} s). The copy was compared with the library by file size: files missing from it or of a different size were copied; nothing in it was moved or deleted. From now on, renames and moves are carried over as renames and moves.\n`);
  else L.push(`To \`${T}\` in ${secs} s: ${bkSummary(plan)}.\n`);
  const list = (title, rows) => {
    if (!rows.length) return;
    L.push(`**${title}** (${rows.length})`);
    rows.slice(0, 300).forEach(r => L.push('- ' + r));
    if (rows.length > 300) L.push(`- …and ${rows.length - 300} more`);
    L.push('');
  };
  const q = p => '`' + p + '`';
  list('Folders moved or renamed', plan.folderMoves.map(g => `${q(g.from)} → ${q(g.to)}`));
  list('Files moved or renamed', plan.moves.map(m => `${q(m.orig)} → ${q(m.to)}${m.how === 'obsidian' ? ' (renamed in Obsidian)' : ''}${m.changed ? ', edited too' : ''}${m.copied ? ', copied fresh because the old copy was not where expected' : ''}`));
  list(plan.baseline ? 'Copied' : 'New', plan.adds.map(q));
  list(plan.baseline ? 'Copied over a different-sized copy' : 'Changed', plan.updates.map(q));
  list('Deleted from the copy', plan.deletes.map(q));
  list('Emptied folders removed from the copy', plan.rmdirs.map(q));
  list('Skipped because they could not be read (tried again next time)', plan.skipped.map(q));
  list('Problems (tried again next time)', res.problems);
  return L.join('\n') + '\n';
}
/** Ask before a backup that would delete an unusual number of files from the copy. */
function bkConfirm(app, title, paths) {
  return new Promise(res => {
    const m = new Modal(app); let answered = false;
    m.titleEl.setText(title);
    m.contentEl.createEl('p', { text: 'That is more than usual. These files were in the library at the last backup and are not in it now, and their contents are nowhere else in it. If the library looks right to you, go ahead.' });
    const ul = m.contentEl.createEl('ul');
    paths.slice(0, 30).forEach(p => ul.createEl('li', { text: p }));
    if (paths.length > 30) ul.createEl('li', { text: `…and ${paths.length - 30} more` });
    const row = m.contentEl.createDiv({ cls: 'modal-button-container' });
    row.createEl('button', { text: 'Back up and delete them', cls: 'mod-warning' }).onclick = () => { answered = true; m.close(); res(true); };
    row.createEl('button', { text: 'Cancel' }).onclick = () => m.close();
    m.onClose = () => { if (!answered) res(false); };
    m.open();
  });
}

// ================================================================ settings
class LibrarySettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  /** A number box that saves only valid values in [min, max]. */
  num(el, name, desc, key, min, max, after) {
    const p = this.plugin;
    return new Setting(el).setName(name).setDesc(desc).addText(t => {
      t.inputEl.type = 'number'; t.inputEl.addClass('lr-num');
      t.setPlaceholder(String(DEFAULT_SETTINGS[key])).setValue(String(p.settings[key])).onChange(async v => {
        const n = parseFloat(v);
        if (!Number.isFinite(n) || n < min || n > max) return;
        p.settings[key] = n; await p.saveState(); if (after) after();
      });
    });
  }
  /** A text box with a reset button back to the default. */
  text(el, name, desc, key, after) {
    const p = this.plugin;
    let input;
    return new Setting(el).setName(name).setDesc(desc)
      .addText(t => { input = t; t.setPlaceholder(DEFAULT_SETTINGS[key] || 'Theme default').setValue(p.settings[key]).onChange(async v => {
        p.settings[key] = v; await p.saveState(); if (after) after();
      }); })
      .addExtraButton(b => b.setIcon('rotate-ccw').setTooltip('Reset').onClick(async () => {
        p.settings[key] = DEFAULT_SETTINGS[key]; input.setValue(p.settings[key]); await p.saveState(); if (after) after();
      }));
  }
  /** A colour picker; reset means "follow the Obsidian theme". */
  color(el, name, desc, key) {
    const p = this.plugin;
    const s = new Setting(el).setName(name).setDesc(desc + (p.settings[key] ? '' : ' Now following the theme.'));
    s.addColorPicker(c => c.setValue(p.settings[key] || p.themeColor(key)).onChange(async v => {
      p.settings[key] = v; await p.saveState(); p.applyStyle();
    }));
    s.addExtraButton(b => b.setIcon('rotate-ccw').setTooltip('Follow the theme').onClick(async () => {
      p.settings[key] = ''; await p.saveState(); p.applyStyle(); this.display();
    }));
    return s;
  }
  display() {
    const { containerEl } = this, p = this.plugin;
    const style = () => p.applyStyle();
    const lists = () => p.refreshLists();
    const folders = obsidian.debounce(() => { p.buildCatalog(); p.rebuildNotes(); }, 800, true);
    containerEl.empty();

    containerEl.createEl('h3', { text: 'Library and notes' });
    this.text(containerEl, 'Notes folder', 'Old vault folder of source notes. New notes are made beside their book, as in CORE; notes already here still work. It is left out of the catalogue.', 'notesFolder', folders);
    new Setting(containerEl).setName('Folders left out of the library')
      .setDesc('Vault folders that are not books, one per line. The notes, scripts and backup-log folders are left out on their own; keep the projects folder out of this list, so books moved into a project stay in the catalogue.')
      .addTextArea(t => t.setValue(p.settings.excludeFolders).onChange(async v => {
        p.settings.excludeFolders = v; await p.saveState(); p.buildCatalog();
      }));
    this.num(containerEl, 'Rows shown', 'Search, Pinned, Recent and Noted show at most this many (Folders shows everything).', 'listCap', 10, 100000, lists);
    this.num(containerEl, 'Books kept in Recent', 'Older ones drop off the list.', 'recentMax', 10, 5000);
    this.num(containerEl, 'Recent books under an empty search', '0 shows nothing until you type.', 'recentOnEmpty', 0, 1000, lists);
    new Setting(containerEl).setName('Open the Library panel on start')
      .setDesc('Put Library in the left sidebar if it was closed.')
      .addToggle(t => t.setValue(p.settings.openPanelsOnStart).onChange(async v => { p.settings.openPanelsOnStart = v; await p.saveState(); }));
    const legacy = new Setting(containerEl).setName('Old notes folder')
      .setDesc('Where version 0.2 kept \'<book>.notes.md\' files, outside the vault. "Convert" makes a source note in the vault for each one whose book is in the library and has no source note yet; the old files are only read, never changed or deleted.');
    legacy.addText(t => t.setPlaceholder('D:\\Books\\Notes').setValue(p.settings.legacyNotesFolder).onChange(async v => { p.settings.legacyNotesFolder = v.trim(); await p.saveState(); }));
    legacy.addButton(b => b.setButtonText('Convert').onClick(() => p.convertOldNotes()));

    containerEl.createEl('h3', { text: 'Projects, scripts and Claude' });
    this.text(containerEl, 'Projects folder', 'Vault folder of projects: each project is a folder here with its desk page, _<Title>Desk.md.', 'projectsFolder', folders);
    this.text(containerEl, 'Scripts folder', 'Desk scripts are the .js files in "<this folder>/Desk Scripts" (the Scripts ▾ menu). It is left out of the catalogue.', 'scriptsFolder', folders);
    this.text(containerEl, 'Claude project id', 'The Reading Room\'s own project in Claude, opened by Tweak: its id or its claude.ai/project/… address.', 'claudeProjectId');

    containerEl.createEl('h3', { text: 'Text search' });
    this.num(containerEl, 'Result cap', 'Hits listed; the rest are counted as "N more".', 'searchCap', 1, 100000);
    this.num(containerEl, 'Words of context', 'Words shown on each side of a hit.', 'contextWords', 1, 200);
    this.num(containerEl, 'Largest PDF to index (MB)', 'Bigger files are skipped by the text index (they are usually scans).', 'maxIndexMB', 1, 100000);
    const stat = new Setting(containerEl).setName('Library text index');
    p.textIndex.loadMeta().then(() => {
      const s = p.textIndex.stats();
      stat.setDesc(`${s.done.toLocaleString()} of ${s.total.toLocaleString()} PDFs indexed, ${s.noText} without text, ${s.errors} unreadable.`);
    });
    stat.addButton(b => b.setButtonText(p.textIndex.building ? 'Pause' : 'Build / resume').onClick(() => {
      if (p.textIndex.building) p.textIndex.stop(); else p.textIndex.build();
      this.display();
    }));
    stat.addButton(b => b.setButtonText('Clear index').setWarning().onClick(async () => {
      await p.textIndex.clear(); this.display();
    }));

    containerEl.createEl('h3', { text: 'Reference desk' });
    new Setting(containerEl).setName('Open the reference desk on start')
      .setDesc('Opens the desk as a tab when Obsidian starts, if none is open. Alt+D opens it any time.')
      .addToggle(t => t.setValue(p.settings.deskOnStart).onChange(async v => { p.settings.deskOnStart = v; await p.saveState(); }));
    this.text(containerEl, 'Requests file', 'Vault path of the running list of books to get. It is left out of the catalogue.', 'requestsFile', () => { p.buildCatalog(); });
    this.text(containerEl, 'Fixes file', 'Vault path that "Export fixes" writes (replaced on each export). It is left out of the catalogue.', 'fixesFile', () => { p.buildCatalog(); });
    this.num(containerEl, 'Too large above (MB)', 'Books bigger than this are listed as needing a fix.', 'largeMB', 1, 100000, () => p.refreshDesk());

    containerEl.createEl('h3', { text: 'Backup' });
    this.text(containerEl, 'Backup folder', 'The backup link keeps a copy of the whole library here, carrying renames and moves over as renames and moves. It must be outside the vault.', 'backupTarget');
    this.text(containerEl, 'Backup log folder', 'Vault folder for the running log of renames and moves; each backup adds what it did and starts a new log. It is left out of the catalogue.', 'backupLogFolder', folders);
    new Setting(containerEl).setName('Back up now')
      .setDesc(p.settings.lastBackup ? `Last backup ${bkWhen(p.settings.lastBackup)}.` : 'Not backed up yet. The first backup reads every file in the vault, so it is long.')
      .addButton(b => b.setButtonText('Back up').onClick(() => p.backup()));

    containerEl.createEl('h3', { text: 'Web reference' });
    this.text(containerEl, 'Web reference address', 'A web page the "Open Rogetta" command (Alt+R) shows in the right sidebar. Rogetta by default; any dictionary, thesaurus or translation page works. An open web tab at this address is reused.', 'rogettaUrl');

    containerEl.createEl('h3', { text: 'Appearance of the side panels' });
    containerEl.createEl('p', { cls: 'setting-item-description', text: 'The Library and Text search panels. The desks keep CORE\'s fixed white look in every theme. Fonts take any CSS font list, e.g. "Gowun Dodum", Georgia, serif. Reset (↺) returns a setting to its default; colours reset to follow the Obsidian theme.' });
    this.text(containerEl, 'Book title font', 'Titles in the library list and search groups.', 'titleFont', style);
    this.text(containerEl, 'Interface font', 'Authors, folders, buttons and counts. Empty = Obsidian\'s interface font.', 'uiFont', style);
    this.num(containerEl, 'Book title size (px)', '', 'titleSize', 8, 40, style);
    this.num(containerEl, 'Details size (px)', 'Author, year, folder and size under each title.', 'metaSize', 8, 30, style);
    new Setting(containerEl).setName('Row spacing')
      .addDropdown(d => d.addOptions({ compact: 'Compact', normal: 'Normal', roomy: 'Roomy' }).setValue(p.settings.rowSpacing).onChange(async v => {
        p.settings.rowSpacing = v; await p.saveState(); style();
      }));
    this.color(containerEl, 'Accent colour', 'Selected row, active tab, ✎ marks, page numbers.', 'accentColor');
    this.color(containerEl, 'Pin colour', 'The ★ on pinned books.', 'pinColor');
    this.color(containerEl, 'Search highlight', 'Behind the matched words in text search.', 'hitColor');
    new Setting(containerEl).setName('Reset all appearance settings')
      .addButton(b => b.setButtonText('Reset').onClick(async () => {
        for (const k of ['titleFont', 'uiFont', 'titleSize', 'metaSize', 'rowSpacing', 'accentColor', 'pinColor', 'hitColor'])
          p.settings[k] = DEFAULT_SETTINGS[k];
        await p.saveState(); style(); this.display();
      }));
  }
}

// ================================================================ plugin
module.exports = class LibraryReader extends Plugin {
  async onload() {
    const data = (await this.loadData()) || {};
    const raw = data.settings || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, raw);
    if (raw.notesFormat !== 'core') {   // from 0.2: notes were '<book>.notes.md' outside the vault
      this.settings.legacyNotesFolder = raw.legacyNotesFolder || raw.notesFolder || process.env.LIBRARY_NOTES || path.join(path.dirname(this.libRoot()), 'Notes');
      this.settings.notesFolder = DEFAULT_SETTINGS.notesFolder;
      this.settings.notesFormat = 'core';
      for (const k of OLD_NOTE_SETTINGS) delete this.settings[k];
    }
    this.pins = data.pins || {};             // path -> added (ms)
    this.recent = data.recent || [];         // [[path, opened ms], ...] newest first
    this.ui = data.ui || {};
    this.currentBook = data.currentBook || null;
    this.descCache = data.descCache || {};   // path -> { s, m, d } descriptions read from PDF metadata
    this.catalog = []; this.byPath = new Map(); this._tree = null; this.scannedAt = null;
    this.noteIndex = new Map();              // book path -> its source note (TFile)
    this.noteInfo = new Map();               // note path -> { mtime, marks, last }
    this.noted = []; this.notedSet = new Set();
    this.scanSeq = 0;
    this.readerLeaf = null;
    this.annotPair = null;                   // { pdfLeaf, noteLeaf, note }: the book and its note side by side
    if (raw.notesFormat !== 'core') this.saveState();

    this.textIndex = new TextIndex(this);
    this.applyStyle();

    this.registerView(VIEW_LIBRARY, leaf => new LibraryView(leaf, this));
    this.registerView(VIEW_SEARCH, leaf => new TextSearchView(leaf, this));
    this.registerView(VIEW_DESK, leaf => new ReferenceDeskView(leaf, this));
    this.registerView(VIEW_PROJECT, leaf => new ProjectDeskView(leaf, this));
    this.addSettingTab(new LibrarySettingTab(this.app, this));
    this.addRibbonIcon('library', 'Library', () => this.focusLibrary());
    this.addRibbonIcon('book-open-text', 'Reference desk', () => this.openDesk());
    this.addCommand({ id: 'open-desk', name: 'Open the reference desk', hotkeys: [{ modifiers: ['Alt'], key: 'd' }], callback: () => this.openDesk() });
    this.addCommand({ id: 'export-fixes', name: 'Export the list of books needing fixes', callback: () => this.exportFixes() });
    this.addCommand({ id: 'open-requests', name: 'Open the book requests list', callback: () => this.openRequests() });

    this.addCommand({ id: 'focus-library', name: 'Focus the library search', hotkeys: [{ modifiers: ['Alt'], key: 'l' }], callback: () => this.focusLibrary() });
    this.addCommand({ id: 'toggle-notes', name: 'Open the book\'s note beside it, or go back to the book', hotkeys: [{ modifiers: ['Alt'], key: 'n' }], callback: () => this.toggleNotes() });
    this.addCommand({ id: 'annotate-side-by-side', name: 'Annotate side by side (PDF left, note right)', checkCallback: chk => { const f = this.app.workspace.getActiveFile(); if (!f || !this.pdfOf(f)) return false; if (!chk) this.annotate(f); return true; } });
    this.addCommand({ id: 'insert-pdf-page', name: 'Insert the PDF\'s current page', hotkeys: [{ modifiers: ['Alt'], key: 'g' }],
      editorCallback: (ed, view) => { const p = this.pageFor(view && view.file); if (!p) return new Notice('No PDF open beside this note.'); ed.replaceSelection(`(p. ${p}) `); } });
    this.addCommand({ id: 'text-search', name: "Text search in this book, its author's folder, or the library", hotkeys: [{ modifiers: ['Alt'], key: 'f' }], callback: () => this.openTextSearch() });
    this.addCommand({ id: 'open-rogetta', name: 'Open Rogetta (web reference)', hotkeys: [{ modifiers: ['Alt'], key: 'r' }], callback: () => this.toggleRogetta() });
    this.addCommand({ id: 'toggle-pin', name: 'Pin or unpin the current book', callback: () => this.togglePin(this.currentItem()) });
    this.addCommand({ id: 'open-external', name: 'Open the current book in the default program', callback: () => this.currentBook && this.openExternal(this.currentBook) });
    this.addCommand({ id: 'rescan', name: 'Rescan the library', callback: () => { this.buildCatalog(); this.rebuildNotes(); } });
    this.addCommand({ id: 'build-index', name: 'Build or resume the library text index', callback: () => this.textIndex.build() });
    this.addCommand({ id: 'pause-index', name: 'Pause the library text index build', callback: () => this.textIndex.stop() });
    this.addCommand({ id: 'new-project', name: 'Start a new project', callback: () => this.newProject() });
    this.addCommand({ id: 'move-to-project', name: 'Move the current book into a project', callback: () => { const it = this.currentItem(); if (it) this.moveToProject(it); else new Notice('Open a book first.'); } });
    this.addCommand({ id: 'backup', name: 'Back up the library', callback: () => this.backup() });
    this.addCommand({ id: 'ask-claude', name: 'Ask Claude from the desk', callback: async () => {
      const v = this.app.workspace.getActiveViewOfType(ProjectDeskView);
      try { new Notice(await this.askClaude(v), 8000); } catch (e) { new Notice('Ask Claude failed: ' + (e && e.message || e)); }
    } });
    this.addCommand({ id: 'convert-old-notes', name: 'Convert old notes (0.2 .notes.md files) to source notes', callback: () => this.convertOldNotes() });

    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      const it = file && this.byPath.get(file.path);
      if (!it) return;
      menu.addItem(i => i.setTitle(this.pins[it.p] ? 'Unpin from library' : 'Pin in library').setIcon('star').onClick(() => this.togglePin(it)));
      menu.addItem(i => i.setTitle('Annotate side by side').setIcon('columns-2').onClick(() => this.annotateBook(it)));
      menu.addItem(i => i.setTitle('Move to a project…').setIcon('folder-input').onClick(() => this.moveToProject(it)));
    }));
    this.registerEvent(this.app.workspace.on('file-open', file => {
      if (file && this.byPath.has(file.path)) this.bookOpened(file.path);
      this.app.workspace.iterateAllLeaves(l => this.annotButton(l));
    }));
    this.registerEvent(this.app.workspace.on('layout-change', () => this.app.workspace.iterateAllLeaves(l => this.annotButton(l))));
    this.registerEvent(this.app.workspace.on('active-leaf-change', leaf => {
      const f = leaf && leaf.view && leaf.view.file;
      if (f && this.byPath.has(f.path) && leaf.getRoot() === this.app.workspace.rootSplit) { this.readerLeaf = leaf; this.setCurrentBook(f.path); }
    }));
    this.registerDomEvent(window, 'focus', () => this.refreshDesk());
    this.setupPdfMenu();
    this.backupLogSoon = obsidian.debounce(() => this.backupLogFlush().catch(e => this.log('backup log: ' + e)), 5000, true);
    this.notesSoon = obsidian.debounce(() => this.rebuildNotes(), 700, true);

    this.app.workspace.onLayoutReady(async () => {
      this.app.workspace.detachLeavesOfType(VIEW_NOTES_OLD);
      this.buildCatalog();
      this.rebuildNotes();
      const rebuild = obsidian.debounce(() => this.buildCatalog(), 1500, true);
      this.registerEvent(this.app.vault.on('create', f => { rebuild(); if (f instanceof TFile && f.extension === 'md') this.notesSoon(); }));
      this.registerEvent(this.app.vault.on('delete', () => { rebuild(); this.notesSoon(); }));
      this.registerEvent(this.app.vault.on('rename', (file, oldPath) => { this.followRename(file, oldPath); this.noteBackupRename(file, oldPath); rebuild(); this.notesSoon(); }));
      this.registerEvent(this.app.vault.on('modify', file => { if (file.path === this.requestsPath()) this.refreshDesk(); }));
      this.registerEvent(this.app.metadataCache.on('changed', file => { if (file.extension === 'md') this.notesSoon(); }));
      this.registerEvent(this.app.metadataCache.on('resolved', () => this.notesSoon()));
      if (this.settings.deskOnStart && !this.app.workspace.getLeavesOfType(VIEW_DESK).length)
        await this.app.workspace.getLeaf('tab').setViewState({ type: VIEW_DESK, active: false });
      if (this.settings.openPanelsOnStart && !this.app.workspace.getLeavesOfType(VIEW_LIBRARY).length) {
        const leaf = this.app.workspace.getLeftLeaf(false);
        if (leaf) await leaf.setViewState({ type: VIEW_LIBRARY, active: true });
      }
      if (this.settings.indexing) this.textIndex.build();
    });
  }

  onunload() {
    this.teardownPdfMenu();
    this.textIndex.stop(false);
    for (const k of STYLE_VARS) document.body.style.removeProperty(k);
    this.app.workspace.iterateAllLeaves(l => {
      const v = l.view;
      if (v && v.__lrAnnot) { try { v.__lrAnnot.remove(); } catch (_) { /* gone */ } v.__lrAnnot = null; }
      if (v && v.containerEl) v.containerEl.removeClass('lr-annotating');
    });
  }

  /** For diagnosis: the developer console. */
  log(msg) { console.log('Library Reader: ' + msg); }

  // ------------------------------------------------------------ appearance
  /** Settings -> CSS variables on <body>; styles.css falls back to theme values when one is unset. */
  applyStyle() {
    const s = this.settings, b = document.body.style;
    const set = (k, v) => (v === '' || v == null ? b.removeProperty(k) : b.setProperty(k, String(v)));
    set('--lr-title-font', s.titleFont);
    set('--lr-ui-font', s.uiFont);
    set('--lr-title-size', s.titleSize ? s.titleSize + 'px' : '');
    set('--lr-meta-size', s.metaSize ? s.metaSize + 'px' : '');
    set('--lr-row-pad', ROW_PAD[s.rowSpacing] || ROW_PAD.normal);
    set('--lr-accent', s.accentColor);
    set('--lr-pin', s.pinColor);
    set('--lr-hit', s.hitColor);
  }
  /** The theme's current value for a colour setting, as #rrggbb for the colour picker. */
  themeColor(key) {
    const v = { accentColor: 'var(--color-accent)', pinColor: 'var(--color-orange)', hitColor: 'var(--text-highlight-bg)' }[key];
    const el = document.body.createDiv();
    el.style.color = v;
    const rgb = getComputedStyle(el).color.match(/[\d.]+/g) || ['0', '0', '0'];
    el.remove();
    return '#' + rgb.slice(0, 3).map(n => Math.round(+n).toString(16).padStart(2, '0')).join('');
  }

  // ------------------------------------------------------------ web reference
  /** Alt+R: show the web reference tab (reusing an open one); pressed again there, back to the book. */
  async toggleRogetta() {
    const url = (this.settings.rogettaUrl || '').trim();
    if (!url) { new Notice('Set the web reference address in Settings → Library Reader first.'); return; }
    const ws = this.app.workspace;
    const key = u => String(u || '').replace(/[#?].*$/, '').replace(/\/+$/, '').toLowerCase();
    const leaf = ws.getLeavesOfType('webviewer').find(l => {
      const st = l.getViewState().state || {};
      return key(st.url).startsWith(key(url)) || key(l.view && l.view.url).startsWith(key(url));
    });
    if (leaf && ws.activeLeaf === leaf) { if (!this.focusBook()) this.focusLibrary(); return; }
    let target = leaf;
    if (!target) {
      target = ws.getRightLeaf(false);
      try { await target.setViewState({ type: 'webviewer', active: true, state: { url, navigate: true } }); }
      catch (e) { new Notice('Could not open the web reference: is the Web viewer core plugin on?'); return; }
    }
    await ws.revealLeaf(target);
    ws.setActiveLeaf(target, { focus: true });
  }

  // ------------------------------------------------------------ folders and files
  libRoot() { return this.app.vault.adapter.getBasePath(); }
  /** Catalogue path -> its file on disk, refusing anything outside the vault. */
  libFile(rel) {
    const parts = cleanRel(rel);
    if (!parts) return null;
    const full = path.join(this.libRoot(), ...parts);
    return insidePath(this.libRoot(), full) ? full : null;
  }
  notesRoot() { return vaultDir(this.settings.notesFolder); }
  projectsRoot() { return vaultDir(this.settings.projectsFolder); }
  scriptsDir() { return normalizePath((vaultDir(this.settings.scriptsFolder) || '') + '/Desk Scripts').replace(/^\/+/, ''); }
  async ensureFolder(dir) {
    dir = vaultDir(dir);
    if (!dir) return;
    let cur = '';
    for (const part of dir.split('/')) {
      cur = cur ? cur + '/' + part : part;
      if (!this.app.vault.getAbstractFileByPath(cur)) { try { await this.app.vault.createFolder(cur); } catch (_) { /* made meanwhile, or differs only in case */ } }
    }
  }
  /** A free vault path '<dir>/<base><ext>', adding ' 2', ' 3'… if taken. */
  uniquePath(dir, base, ext) {
    const at = i => normalizePath(`${dir ? dir + '/' : ''}${base}${i > 1 ? ' ' + i : ''}${ext}`);
    let i = 1;
    while (this.app.vault.getAbstractFileByPath(at(i))) i++;
    return at(i);
  }
  async openFile(f, mode = 'tab') { const leaf = this.app.workspace.getLeaf(mode); await leaf.openFile(f); return leaf; }
  /** Show a folder in the file explorer. */
  reveal(folder) {
    const fe = this.app.internalPlugins && this.app.internalPlugins.getPluginById('file-explorer');
    if (fe && fe.instance && fe.instance.revealInFolder) fe.instance.revealInFolder(folder);
  }
  /** Text with [[links]] made clickable. */
  linkText(el, text) {
    for (const p of String(text).split(/(\[\[[^\]]+\]\])/)) {
      const m = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/.exec(p);
      if (!m) { el.appendText(p); continue; }
      const a = el.createEl('a', { text: m[2] || m[1].split('/').pop(), cls: 'internal-link' });
      a.onclick = e => { e.stopPropagation(); this.app.workspace.openLinkText(m[1], '', 'tab'); };
    }
  }

  // ------------------------------------------------------------ reference desk
  requestsPath() { return normalizePath(this.settings.requestsFile || DEFAULT_SETTINGS.requestsFile); }
  fixesPath() { return normalizePath(this.settings.fixesFile || DEFAULT_SETTINGS.fixesFile); }
  deskViews() { return this.app.workspace.getLeavesOfType(VIEW_DESK).map(l => l.view).filter(v => v instanceof ReferenceDeskView); }
  projectViews() { return this.app.workspace.getLeavesOfType(VIEW_PROJECT).map(l => l.view).filter(v => v instanceof ProjectDeskView); }
  refreshDesk() { for (const v of this.deskViews()) v.schedule(); }
  async openDesk() {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(VIEW_DESK)[0];
    if (!leaf) { leaf = ws.getLeaf('tab'); await leaf.setViewState({ type: VIEW_DESK, active: true }); }
    await ws.revealLeaf(leaf);
    ws.setActiveLeaf(leaf, { focus: true });
    if (leaf.view instanceof ReferenceDeskView) leaf.view.render();
  }
  async searchLibrary(q) {
    await this.focusLibrary();
    const v = this.libraryViews()[0];
    if (!v) return;
    if (v.mode !== 'search') v.setMode('search', false);
    v.q.value = q; v.sel = 0; v.build(); v.q.focus();
  }

  /** A short description: 'description' in the book's source note, else the PDF's Subject. */
  async describe(it) {
    const note = this.noteFor(it.p);
    if (note) {
      const fm = (this.app.metadataCache.getFileCache(note) || {}).frontmatter || {};
      if (fm.description && String(fm.description).trim()) return String(fm.description).trim();
    }
    if (it.e !== 'pdf') return null;
    const c = this.descCache[it.p];
    if (c && c.s === it.s && c.m === it.m) return c.d;
    let d = null;
    try {
      const md = await this.pdfMetadata(it);
      const good = s => typeof s === 'string' && s.replace(/\s+/g, ' ').trim().length >= 20 && norm(s).trim() !== norm(it.t).trim() && !/^(untitled|unknown|scan|microsoft word)/i.test(s.trim());
      const info = (md && md.info) || {};
      let xmp = null;
      try { xmp = md && md.metadata && md.metadata.get('dc:description'); } catch (_) { /* no XMP */ }
      d = [info.Subject, xmp].find(good) || null;
      if (d) { d = d.replace(/\s+/g, ' ').trim(); if (d.length > 420) d = d.slice(0, 417).replace(/\s+\S*$/, '') + '…'; }
    } catch (_) { d = null; }
    this.descCache[it.p] = { s: it.s, m: it.m, d };
    clearTimeout(this.descSave); this.descSave = setTimeout(() => this.saveState(), 2000);
    return d;
  }
  /** PDF metadata read with ranged reads, so even a 500 MB scan costs a few small reads. */
  async pdfMetadata(it) {
    const pdfjs = await obsidian.loadPdfJs();
    const full = this.libFile(it.p);
    const fh = await fsp.open(full, 'r');
    let task = null;
    try {
      const len = (await fh.stat()).size;
      const first = Buffer.alloc(Math.min(len, 65536));
      await fh.read(first, 0, first.length, 0);
      const tr = new pdfjs.PDFDataRangeTransport(len, new Uint8Array(first));
      tr.requestDataRange = (begin, end) => {
        const buf = Buffer.alloc(end - begin);
        fh.read(buf, 0, buf.length, begin).then(() => tr.onDataRange(begin, new Uint8Array(buf))).catch(() => { /* closed */ });
      };
      task = pdfjs.getDocument({ range: tr, length: len, disableAutoFetch: true, disableStream: true, rangeChunkSize: 65536, verbosity: 0, isEvalSupported: false });
      const doc = await withTimeout(task.promise, 20000, 'Opening the PDF');
      return await withTimeout(doc.getMetadata(), 10000, 'Reading metadata');
    } finally {
      if (task) { try { await task.destroy(); } catch (_) { /* ignore */ } }
      await fh.close();
    }
  }

  /** The newest quoted, marked or written line of each of the most recently written notes: [{ rel, note, when, ts, text }]. */
  recentAnnotations(n) {
    const out = [];
    for (const rel of this.noted.slice(0, n)) {
      const note = this.noteIndex.get(rel), info = note && this.noteInfo.get(note.path);
      if (!note) continue;
      let text = info ? info.last : '';
      if (text.length > 220) text = text.slice(0, 217).replace(/\s+\S*$/, '') + '…';
      const ts = note.stat.mtime;
      out.push({ rel, note, ts, when: `${dayLabel(ts)} ${clock(new Date(ts))}`, text });
    }
    return out;
  }

  /** Books needing a fix, by kind. OCR and "won't open" come from the text index. */
  async problems() {
    const ti = this.textIndex;
    try { await ti.loadMeta(); } catch (_) { ti.meta = ti.meta || new Map(); }
    const large = Math.max(1, this.settings.largeMB || 100) * 1048576;
    const cats = { ocr: [], large: [], info: [], broken: [] };
    let unchecked = 0;
    for (const it of this.catalog) {
      if (!DOC_EXT.has(it.e)) continue;
      if (!it.a) cats.info.push(it);
      if (it.s > large) cats.large.push(it);
      if (it.e === 'pdf') {
        const m = ti.fresh(it) ? ti.meta.get(it.p) : null;
        if (!m || (m.error && /^larger than/.test(m.error))) unchecked++;
        else if (m.noText) cats.ocr.push(it);
        else if (m.error) cats.broken.push(it);
      }
    }
    cats.large.sort((a, b) => b.s - a.s);
    for (const k of ['ocr', 'info', 'broken']) cats[k].sort((a, b) => collator.compare(a.p, b.p));
    return { cats, unchecked };
  }
  async exportFixes() {
    const { cats, unchecked } = await this.problems();
    const root = this.libRoot();
    const total = new Set(Object.values(cats).flat().map(it => it.p)).size;
    let md = `# Library fixes\n\nGenerated ${day()} ${clock()} · ${total.toLocaleString()} books need attention.\n`;
    if (unchecked) md += `\n${unchecked.toLocaleString()} PDFs have not been checked for a text layer yet (build the text index to check them).\n`;
    for (const [key, [name, desc]] of Object.entries(FIX_LABELS)) {
      const list = cats[key];
      md += `\n## ${name} (${list.length.toLocaleString()})\n\n${desc}\n\n`;
      if (!list.length) { md += 'None.\n'; continue; }
      for (const it of list) md += `- [ ] ${it.a ? it.a + ' — ' : ''}${it.t}${it.y ? ' (' + it.y + ')' : ''} · \`${it.p}\` · ${fmtSize(it.s)}\n`;
      md += '\nFull paths, one per line:\n\n```text\n' + list.map(it => path.join(root, ...it.p.split('/'))).join('\n') + '\n```\n';
    }
    const fp = this.fixesPath();
    await this.writeVaultFile(fp, md);
    await this.showVaultFile(fp);
    new Notice(`Library: ${total.toLocaleString()} books needing fixes written to ${fp}`);
  }
  /** Show a vault file in its existing tab if it has one, else in a new tab. */
  async showVaultFile(fp) {
    const f = this.app.vault.getAbstractFileByPath(fp);
    if (!f) return;
    let leaf = null;
    this.app.workspace.iterateRootLeaves(l => { if (!leaf && l.view && l.view.file === f) leaf = l; });
    if (!leaf) { leaf = this.app.workspace.getLeaf('tab'); await leaf.openFile(f); }
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
  }
  async writeVaultFile(fp, text) {
    const vault = this.app.vault;
    const f = vault.getAbstractFileByPath(fp);
    if (f) { await vault.modify(f, text); return; }
    const dir = fp.includes('/') ? fp.slice(0, fp.lastIndexOf('/')) : '';
    if (dir) await this.ensureFolder(dir);
    await vault.create(fp, text);
  }
  /** Open the requests file, or with listOnly return its unticked items. */
  async openRequests(listOnly = false) {
    const fp = this.requestsPath();
    const f = this.app.vault.getAbstractFileByPath(fp);
    if (listOnly) {
      if (!f) return [];
      const txt = await this.app.vault.cachedRead(f);
      return txt.split('\n').map(l => /^\s*[-*] \[ \]\s+(.+)$/.exec(l)).filter(Boolean).map(m => m[1].trim());
    }
    if (!f) await this.writeVaultFile(fp, '# New requests\n\nBooks to get. Tick them off when they are in the library.\n\n');
    await this.showVaultFile(fp);
    return [];
  }
  async addRequest(text) {
    const fp = this.requestsPath();
    const line = `- [ ] ${text.replace(/\s+/g, ' ')} (added ${day()})\n`;
    const f = this.app.vault.getAbstractFileByPath(fp);
    if (f) await this.app.vault.process(f, d => (d && !d.endsWith('\n') ? d + '\n' : d) + line);
    else await this.writeVaultFile(fp, '# New requests\n\nBooks to get. Tick them off when they are in the library.\n\n' + line);
    new Notice('Added to requests.');
    this.refreshDesk();
  }

  // ------------------------------------------------------------ source notes (CORE's format)
  /** The book a note is about: its file: property, or the first PDF it embeds (CORE's pdfOf). */
  pdfOf(f) {
    if (!(f instanceof TFile) || f.extension !== 'md') return null;
    const mc = this.app.metadataCache, c = mc.getFileCache(f) || {};
    const cands = [];
    const fp = c.frontmatter && c.frontmatter.file;
    for (const v of Array.isArray(fp) ? fp : fp ? [fp] : []) { const m = /\[\[([^\]|#]+)/.exec(String(v)); cands.push(m ? m[1] : String(v)); }
    for (const e of c.embeds || []) if (/\.pdf$/i.test(e.link)) cands.push(e.link);
    for (const l of cands) { if (!BOOK_FILE.test(l)) continue; const t = mc.getFirstLinkpathDest(l, f.path); if (t) return t; }
    return null;
  }
  noteFor(rel) { const f = this.noteIndex.get(rel); return f && this.app.vault.getAbstractFileByPath(f.path) === f ? f : null; }
  marksOf(rel) { const f = this.noteIndex.get(rel), i = f && this.noteInfo.get(f.path); return i ? i.marks : 0; }
  /** Which books have notes: every note in the vault whose file: property (or PDF embed) points at a book. */
  rebuildNotes() {
    const idx = new Map();
    for (const f of this.app.vault.getMarkdownFiles()) {
      const book = this.pdfOf(f);
      if (!book) continue;
      const cur = idx.get(book.path);
      if (!cur || f.stat.mtime > cur.stat.mtime) idx.set(book.path, f);
    }
    this.noteIndex = idx;
    // a source note the catalogue took for a book (the link cache was not ready when it was built): build it again
    if ([...idx.values()].some(f => this.byPath.has(f.path))) this.buildCatalog();
    this.noted = [...idx.entries()].sort((a, b) => b[1].stat.mtime - a[1].stat.mtime).map(x => x[0]);
    this.notedSet = new Set(this.noted);
    this.refreshLists();
    this.refreshDesk();
    for (const v of this.projectViews()) v.render();
    this.scanNotes();
  }
  /** Marks and the newest annotation line of every note, reading only notes changed since the last look. */
  async scanNotes() {
    const seq = ++this.scanSeq, keep = new Map();
    let changed = false;
    for (const f of this.noteIndex.values()) {
      const old = this.noteInfo.get(f.path);
      if (old && old.mtime === f.stat.mtime) { keep.set(f.path, old); continue; }
      let text;
      try { text = await this.app.vault.cachedRead(f); } catch (_) { continue; }
      if (seq !== this.scanSeq) return;
      keep.set(f.path, Object.assign({ mtime: f.stat.mtime }, readNote(text)));
      changed = true;
    }
    if (seq !== this.scanSeq) return;
    if (keep.size !== this.noteInfo.size) changed = true;
    this.noteInfo = keep;
    if (changed) { this.refreshLists(); this.refreshDesk(); }
  }
  /** A source note's text, CORE's frontmatter template (Snippet 8). fm: old frontmatter blocks to keep. */
  sourceNoteText(book, notePath, o = {}) {
    const link = this.app.metadataCache.fileToLinktext(book, notePath, false);
    const keepable = new Set(['Article', 'project', 'Topics', 'tags', 'bibliography', 'created', 'description']);
    const old = new Map((o.fm || []).map(b => [b.key, b]));
    const keep = (key, lines) => (keepable.has(key) && old.has(key) && (old.get(key).value || old.get(key).lines.length > 1) ? old.get(key).lines : lines);
    const L = ['---',
      `title: ${JSON.stringify(o.title || book.basename)}`,
      'author:', ...(o.author ? [`  - ${JSON.stringify(o.author)}`] : []),
      'type: Paper',
      `file: ${JSON.stringify('[[' + link + ']]')}`,
      ...keep('Article', ['Article:']),
      ...keep('project', [o.project ? `project: ${JSON.stringify('[[' + o.project + ']]')}` : 'project:']),
      ...keep('Topics', ['Topics:']),
      ...keep('tags', ['tags:']),
      ...keep('bibliography', ['bibliography:']),
      ...keep('created', [`created: ${o.created || day()}`])];
    const known = new Set(['title', 'author', 'type', 'file', 'Article', 'project', 'Topics', 'tags', 'bibliography', 'created', 'pdf', 'size', 'hash']);
    for (const b of o.fm || []) if (!known.has(b.key)) L.push(...b.lines);
    L.push('---', '', `![[${link}]]`, '', '');
    return L.join('\n') + (o.body ? String(o.body).trim() + '\n' : '');
  }
  /** The book's source note, made if it has none: '<Book>.md' beside the book, as CORE does (addProjectSources). */
  async makeBookNote(it, o = {}) {
    const have = this.noteFor(it.p);
    if (have) return have;
    const proj = this.projectsRoot();
    const inProject = proj && inFolder(it.p, proj);
    const dir = it.f;
    const fp = this.uniquePath(dir, cleanName(it.file.basename), '.md');
    const projectFile = inProject ? this.projects().find(x => x.hasDesk && inFolder(it.p, this.projectFolder(x.file).path)) : null;
    const text = this.sourceNoteText(it.file, fp, Object.assign({ title: it.t, author: it.a, project: projectFile ? projectFile.file.basename : '' }, o));
    const f = await this.app.vault.create(fp, text);
    this.noteIndex.set(it.p, f);
    this.noted = [it.p, ...this.noted.filter(x => x !== it.p)];
    this.notedSet.add(it.p);
    this.refreshLists();
    this.app.workspace.iterateAllLeaves(l => this.annotButton(l));
    return f;
  }
  /** The book on the left, its note on the right ready to type in, the book's embed hidden in the note (CORE's annotate). */
  async annotate(f) {
    const book = this.pdfOf(f);
    if (!book) return new Notice('This note has no PDF in its file property or embeds.');
    const ws = this.app.workspace;
    if (!this.canOpenInside((book.extension || '').toLowerCase())) {   // EPUB and the like: the book outside, the note here
      this.openExternal(book.path);
      const leaf = await this.openFile(f, 'tab');
      ws.setActiveLeaf(leaf, { focus: true });
      return;
    }
    const pair = this.annotPair;
    let left = this.bookLeaf(book.path);
    if (!left && pair && this.leafAlive(pair.pdfLeaf)) { left = pair.pdfLeaf; await left.openFile(book); }
    if (!left) { left = ws.getLeaf('tab'); await left.openFile(book); }
    let right = pair && pair.pdfLeaf === left && this.leafAlive(pair.noteLeaf) ? pair.noteLeaf : null;
    if (!right) right = ws.createLeafBySplit(left, 'vertical');
    await right.openFile(f, { state: { mode: 'source' }, active: true });
    this.annotPair = { pdfLeaf: left, noteLeaf: right, note: f.path };
    this.readerLeaf = left;
    if (this.byPath.has(book.path)) this.setCurrentBook(book.path);
    ws.iterateAllLeaves(l => this.annotButton(l));
    ws.setActiveLeaf(right, { focus: true });
    const ed = right.view && right.view.editor;
    if (ed) { const last = ed.lastLine(); ed.setCursor({ line: last, ch: ed.getLine(last).length }); ed.scrollIntoView({ from: { line: last, ch: 0 }, to: { line: last, ch: 0 } }, true); }
  }
  async annotateBook(it) {
    if (!it) return;
    let note = this.noteFor(it.p);
    try { if (!note) note = await this.makeBookNote(it); }
    catch (e) { this.log('making a note failed: ' + (e && e.stack || e)); return new Notice('Could not make the note: ' + (e && e.message || e)); }
    if (note) await this.annotate(note);
  }
  /** Alt+N: from the book (or anywhere) to its note beside it, made if needed; from the note back to the book. */
  async toggleNotes() {
    const ws = this.app.workspace;
    const v = ws.getActiveViewOfType(MarkdownView);
    const book = v && v.file ? this.pdfOf(v.file) : null;
    if (book) {
      const l = this.bookLeaf(book.path);
      if (l) { ws.setActiveLeaf(l, { focus: true }); return; }
      return this.annotate(v.file);
    }
    const it = this.currentItem();
    if (!it) { new Notice('Open a book first, then Alt+N for its notes.'); return; }
    return this.annotateBook(it);
  }
  /** Mark side-by-side notes when a note with a book is open: a button in its header (CORE's annotButton). */
  annotButton(leaf) {
    const v = leaf && leaf.view;
    if (v && v.getViewType && v.getViewType() === 'pdf') return this.noteButton(v);
    if (!(v instanceof MarkdownView)) return;
    const has = !!(v.file && this.pdfOf(v.file));
    if (has && !v.__lrAnnot) v.__lrAnnot = v.addAction('columns-2', 'Annotate side by side', () => this.annotate(v.file));
    else if (!has && v.__lrAnnot) { v.__lrAnnot.remove(); v.__lrAnnot = null; }
    if (v.containerEl) v.containerEl.toggleClass('lr-annotating', !!(this.annotPair && this.annotPair.noteLeaf === leaf && v.file && v.file.path === this.annotPair.note));
  }
  /** Make-note button in a library PDF's header: makes '<Book>.md' beside it if there is none, then opens the two side by side. */
  noteButton(v) {
    const it = v.file && this.byPath.get(v.file.path);
    if (!it) { if (v.__lrNote) { v.__lrNote.remove(); v.__lrNote = null; } return; }
    if (!v.__lrNote) v.__lrNote = v.addAction('pencil', 'Make note', () => this.annotateBook(v.file && this.byPath.get(v.file.path)));
    const label = this.noteFor(it.p) ? 'Open note' : 'Make note';
    v.__lrNote.setAttribute('aria-label', label);
  }
  leafAlive(l) { let ok = false; if (l) this.app.workspace.iterateAllLeaves(x => { if (x === l) ok = true; }); return ok; }
  /** The page the PDF beside a note is showing: its own book's viewer first, then CORE's fallbacks. */
  pageFor(note) {
    const book = note && this.pdfOf(note);
    const own = book ? leafPage(this.bookLeaf(book.path)) : null;
    if (own) return own;
    const leaves = [this.annotPair && this.annotPair.pdfLeaf, ...this.app.workspace.getLeavesOfType('pdf')].filter(Boolean);
    for (const l of leaves) { const n = leafPage(l); if (n) return n; }
    return null;
  }

  // ------------------------------------------------------------ converting 0.2 notes
  /** Make a source note in the vault for every old '<book>.notes.md'. The old files are only read. */
  async convertOldNotes() {
    const root = (this.settings.legacyNotesFolder || '').trim();
    if (!root || !fs.existsSync(root)) return new Notice(`No old notes folder at ${root || '(not set)'}. Set it in Settings → Library Reader → Old notes folder.`);
    if (!this.catalog.length) this.buildCatalog();
    const found = [];
    const walk = (dir, relDir) => {
      let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const e of ents) {
        if (e.name.startsWith('.')) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full, relDir ? relDir + '/' + e.name : e.name);
        else if (e.name.endsWith(OLD_NOTE_SUFFIX)) { const book = e.name.slice(0, -OLD_NOTE_SUFFIX.length); found.push([relDir ? relDir + '/' + book : book, full]); }
      }
    };
    walk(root, '');
    if (!found.length) return new Notice(`No .notes.md files in ${root}.`);
    const n = new Notice(`Converting ${found.length} old notes…`, 0);
    const made = [], had = [], missing = [], failed = [];
    for (const [rel0, full] of found) {
      let lines, body;
      try { [lines, body] = splitNote(readText(full)); } catch (e) { failed.push(`${rel0}: ${e.message}`); continue; }
      const pdf = fmGet(lines, 'pdf');
      const rel = this.byPath.has(rel0) ? rel0 : (pdf && this.byPath.has(pdf) ? pdf : null);   // the folder layout, else the pdf: key
      if (!rel) { missing.push(rel0); continue; }
      if (this.noteFor(rel)) { had.push(rel); continue; }
      try {
        let created = fmGet(lines, 'created');
        if (!created) { try { created = day(fs.statSync(full).mtime); } catch (_) { created = day(); } }
        const f = await this.makeBookNote(this.byPath.get(rel), { fm: fmBlocks(lines), created, body });
        made.push(f.path);
      } catch (e) { failed.push(`${rel}: ${e.message}`); }
      if ((made.length + had.length) % 20 === 0) n.setMessage && n.setMessage(`Converting old notes… ${made.length + had.length + missing.length + failed.length} of ${found.length}`);
    }
    n.hide();
    const L = [`# Notes conversion ${day()} ${clock()}`, '', `From \`${root}\` (left as it was) to a note beside each book.`, '',
      `- ${made.length} converted`, `- ${had.length} skipped: the book already had a source note`, `- ${missing.length} skipped: the book is not in the library`, `- ${failed.length} failed`, ''];
    const sect = (t, rows) => { if (rows.length) L.push(`## ${t}`, '', ...rows.map(r => '- `' + r + '`'), ''); };
    sect('Book not in the library (renamed or moved outside Obsidian? convert by hand)', missing);
    sect('Failed', failed);
    sect('Already had a source note', had);
    const rp = normalizePath(`${this.notesRoot() ? this.notesRoot() + '/' : ''}_Conversion report ${day()}.md`);
    await this.writeVaultFile(rp, L.join('\n'));
    await this.showVaultFile(rp);
    this.notesSoon();
    new Notice(`Notes converted: ${made.length}. Skipped ${had.length + missing.length}, failed ${failed.length}. The report is in ${rp}.`, 10000);
  }

  // ------------------------------------------------------------ right-click in the PDF viewer (from CORE)
  // With text selected in a PDF, the right-click menu gains: Copy text to note, and Search dictat / Search kodex
  // when those plugins are enabled in this vault. The items are added to Obsidian's own menu by wrapping
  // Menu.showAtMouseEvent / showAtPosition for the moment after a right-click on selected PDF text; if Obsidian's
  // menu never passes through those, a small menu of our own is shown instead.
  cleanPdfText(s) { return cleanPdfText(s); }
  pdfBlock(text, page) { return pdfBlock(text, page); }
  setupPdfMenu() {
    const plugin = this, proto = Menu && Menu.prototype;
    this.pdfMenuOn = true; this.pdfCtx = null; this.pdfPatched = [];
    const hook = doc => this.registerDomEvent(doc, 'contextmenu', ev => this.onPdfContext(ev), true);
    hook(document);
    this.registerEvent(this.app.workspace.on('window-open', (_w, win) => hook(win.document)));
    if (!proto) return this.log('pdf menu: obsidian.Menu not found');
    for (const name of ['showAtMouseEvent', 'showAtPosition']) {
      const orig = proto[name];
      if (typeof orig !== 'function') continue;
      const wrapped = function (...args) {
        if (plugin.pdfMenuOn) { try { plugin.addPdfItems(this); } catch (e) { plugin.log('pdf menu: ' + (e && e.stack || e)); } }
        return orig.apply(this, args);
      };
      proto[name] = wrapped;
      this.pdfPatched.push({ name, orig, wrapped });
    }
  }
  teardownPdfMenu() {
    this.pdfMenuOn = false;
    const proto = Menu && Menu.prototype;
    for (const p of this.pdfPatched || []) if (proto && proto[p.name] === p.wrapped) proto[p.name] = p.orig;
  }
  /** Right-click (capture phase, before Obsidian's own handler): remember the selection if it is in a PDF viewer. */
  onPdfContext(ev) {
    this.pdfCtx = null;
    const t = ev.target;
    if (!t || !t.closest || !t.closest('.pdf-container, .pdfViewer, .textLayer')) return;
    const win = (t.ownerDocument && t.ownerDocument.defaultView) || window;
    const raw = String(win.getSelection ? win.getSelection().toString() : '');
    const text = this.cleanPdfText(raw);
    if (!text) return;
    const pageEl = t.closest('.page'), n = pageEl ? parseInt(pageEl.getAttribute('data-page-number'), 10) : 0;
    let leaf = null;
    this.app.workspace.iterateAllLeaves(l => { if (!leaf && l.view && l.view.containerEl && l.view.containerEl.contains(t)) leaf = l; });
    const f = leaf && leaf.view && leaf.view.file;
    const ctx = { raw, text, page: n || leafPage(leaf) || this.pageFor(null), leaf, file: f && f.extension === 'pdf' ? f : null, ev, done: false, at: Date.now() };
    this.pdfCtx = ctx;
    setTimeout(() => {
      if (ctx.done || this.pdfCtx !== ctx || !this.pdfMenuOn) return;
      ctx.done = true; this.pdfCtx = null;
      this.log('pdf menu: Obsidian\'s menu did not pass through the hooked methods; showing our own menu');
      const menu = new Menu();
      menu.addItem(i => i.setTitle('Copy').setIcon('copy').onClick(() => navigator.clipboard.writeText(raw)));
      menu.addSeparator();
      this.pdfItems(menu, ctx);
      menu.showAtMouseEvent(ev);
    }, 150);
  }
  /** Called by the wrapped menu methods: adds the items once, to the menu that opens right after a PDF right-click. */
  addPdfItems(menu) {
    const c = this.pdfCtx;
    if (!c || c.done || Date.now() - c.at > 400) return;
    c.done = true; this.pdfCtx = null;
    menu.addSeparator();
    this.pdfItems(menu, c);
  }
  pdfItems(menu, c) {
    menu.addItem(i => i.setTitle('Copy text to note').setIcon('clipboard-paste').onClick(() => this.pdfTextToNote(c)));
    if (this.lookupPlugin('dictat')) menu.addItem(i => i.setTitle('Search dictat').setIcon('book-a').onClick(() => this.pdfLookup('dictat', c)));
    if (this.lookupPlugin('kodex-o')) menu.addItem(i => i.setTitle('Search kodex').setIcon('languages').onClick(() => this.pdfLookup('kodex-o', c)));
  }
  lookupPlugin(id) { const p = this.app.plugins && this.app.plugins.plugins && this.app.plugins.plugins[id]; return p && typeof p.lookup === 'function' ? p : null; }
  pdfLookup(id, c) {
    const p = this.lookupPlugin(id);
    if (!p) return new Notice(`${id} is not enabled.`);
    const w = c.text.replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '');
    if (!w) return;
    if (w.length > 100) return new Notice('That selection is too long for a dictionary lookup (100 characters at most).');
    p.lookup(w);
  }
  /** The note a PDF quotation goes to: the side-by-side note, else an open note about this PDF, else the book's
   *  source note (made if the book has none), else ask. */
  async pdfTextToNote(c) {
    const ws = this.app.workspace, block = this.pdfBlock(c.text, c.page);
    const mdLeaves = ws.getLeavesOfType('markdown').filter(l => l.view instanceof MarkdownView && l.view.file);
    const pair = this.annotPair;
    let leaf = null, file = null;
    if (pair && c.leaf && pair.pdfLeaf === c.leaf && mdLeaves.includes(pair.noteLeaf)) leaf = pair.noteLeaf;
    if (!leaf && c.file) leaf = mdLeaves.find(l => { const p = this.pdfOf(l.view.file); return p && p.path === c.file.path; }) || null;
    if (leaf) file = leaf.view.file;
    else if (c.file && this.byPath.has(c.file.path)) {
      try { file = this.noteFor(c.file.path) || await this.makeBookNote(this.byPath.get(c.file.path)); }
      catch (e) { this.log('copy to note: ' + (e && e.stack || e)); }
    }
    if (!file) {
      file = await this.askPdfNote(c, mdLeaves);
      if (!file) return;
      leaf = mdLeaves.find(l => l.view.file.path === file.path) || null;
    }
    const ed = leaf && leaf.view.editor;
    if (ed) {
      let pos = ed.getCursor(), pre = '';
      const line = ed.getLine(pos.line);
      if (line.trim()) { pos = { line: pos.line, ch: line.length }; pre = '\n\n'; }
      else if (pos.line > 0 && ed.getLine(pos.line - 1).trim()) pre = '\n';
      const s = pre + block + '\n\n';
      ed.replaceRange(s, pos);
      ed.setCursor(ed.offsetToPos(ed.posToOffset(pos) + s.length));
    } else {
      await this.app.vault.process(file, d => (d.trim() ? d.replace(/\s+$/, '') + '\n\n' : '') + block + '\n');
    }
    new Notice(`Added to ${file.basename}`, 2500);
  }
  async askPdfNote(c, mdLeaves) {
    const open = new Set(mdLeaves.map(l => l.view.file.path)), rank = new Map();
    const files = this.app.vault.getMarkdownFiles().filter(f => !f.path.includes('/node_modules/'));
    for (const f of files) rank.set(f, c.file && (this.pdfOf(f) || {}).path === c.file.path ? 0 : open.has(f.path) ? 1 : 2);
    files.sort((a, b) => rank.get(a) - rank.get(b) || b.stat.mtime - a.stat.mtime);
    const r = await pick(this.app, files.map(f => ({ label: f.path, f })), 'Add the text to which note?');
    return r ? r.f : null;
  }

  // ------------------------------------------------------------ projects (CORE's, without tasks, deadlines or the Massline)
  projects() {
    const root = this.projectsRoot();
    if (!root) return [];
    const dir = root + '/', out = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (!f.path.startsWith(dir)) continue;
      const fm = (this.app.metadataCache.getFileCache(f) || {}).frontmatter || {};
      if (fm.type && fm.type !== 'project') continue;
      if (!fm.type && f.parent && f.parent.path + '/' !== dir) continue;   // a plain note inside a project's folder
      out.push({ file: f, title: String(fm.title || f.basename), status: String(fm.status || 'active'), hasDesk: !!this.projectFolder(f) });
    }
    return out;
  }
  projectTitle(f) { const fm = (this.app.metadataCache.getFileCache(f) || {}).frontmatter || {}; return String(fm.title || f.basename); }
  /** A project's own folder when it has a desk; null for a lone file in the projects folder. */
  projectFolder(f) {
    const root = this.projectsRoot();
    return root && f && f.parent && f.path.startsWith(root + '/') && f.parent.path !== root ? f.parent : null;
  }
  /** Books and source notes in a project's folder, and when anything in it last changed. */
  projectStats(pr) {
    const folder = this.projectFolder(pr.file);
    const out = { books: 0, notes: 0, changed: pr.file.stat.mtime };
    if (!folder) return out;
    obsidian.Vault.recurseChildren(folder, x => {
      if (!(x instanceof TFile)) return;
      out.changed = Math.max(out.changed, x.stat.mtime);
      const e = x.extension.toLowerCase();
      if (e === 'md') { if (x !== pr.file && this.pdfOf(x)) out.notes++; }
      else if (DOC_EXT.has(e)) out.books++;
    });
    return out;
  }
  /** Open a project: its desk if it has one, else its file. */
  async openProject(f) {
    if (f && f.file) f = f.file;
    if (!(f instanceof TFile)) return;
    if (!this.projectFolder(f)) return this.openFile(f, 'tab');
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(VIEW_PROJECT).find(l => l.view && l.view.path === f.path);
    if (!leaf) { leaf = ws.getLeaf('tab'); await leaf.setViewState({ type: VIEW_PROJECT, active: true, state: { path: f.path } }); }
    ws.revealLeaf(leaf); ws.setActiveLeaf(leaf, { focus: true });
    return leaf;
  }
  /** + new project: a name, then the folder and desk page with its sections, opened. */
  async newProject() {
    const root = this.projectsRoot();
    if (!root) return new Notice('Set a projects folder in Settings → Library Reader first.');
    const name = await ask(this.app, 'New project', 'What is the project? (a short name)', '');
    if (!name) return;
    try {
      let dir = normalizePath(`${root}/${cleanName(name)}`);
      for (let i = 2; this.app.vault.getAbstractFileByPath(dir); i++) dir = normalizePath(`${root}/${cleanName(name)} ${i}`);
      await this.ensureFolder(dir);
      const text = ['---', 'type: project', `title: ${JSON.stringify(name)}`, 'status: active', `created: ${day()}`, '---', '',
        `# ${name}`, '', '## Aim', '', '## Key questions', '', '## Key ideas', '', '## Working files', '', '## Notes', '', ''].join('\n');
      const f = await this.app.vault.create(normalizePath(`${dir}/${projectDeskFileName(name)}`), text);
      this.refreshDesk();
      new Notice(`Project made: ${dir}`);
      await this.openProject(f);
    } catch (e) { this.log('new project failed: ' + (e && e.stack || e)); new Notice('New project failed: ' + (e && e.message || e), 15000); }
  }
  /** Give a lone project file its own folder and desk page: <projects>/<Title>/_<Title>Desk.md. */
  async makeProjectDesk(f) {
    try {
      if (!(f instanceof TFile)) return;
      if (this.projectFolder(f)) return this.openProject(f);
      const root = this.projectsRoot();
      const fm = (this.app.metadataCache.getFileCache(f) || {}).frontmatter || {};
      const title = String(fm.title || f.basename);
      let dir = normalizePath(`${root}/${cleanName(title)}`);
      for (let i = 2; this.app.vault.getAbstractFileByPath(dir); i++) dir = normalizePath(`${root}/${cleanName(title)} ${i}`);
      await this.ensureFolder(dir);
      await this.app.vault.process(f, t => {
        t = t.replace(/\r\n/g, '\n');
        for (const n of ['Aim', 'Key questions', 'Key ideas', 'Working files']) if (!mdSection(t.split('\n'), n)) t = mdSetSection(t, n, '', 'Notes');
        return t;
      });
      if (!fm.type) await this.app.fileManager.processFrontMatter(f, x => { x.type = 'project'; });
      await this.app.fileManager.renameFile(f, normalizePath(`${dir}/${projectDeskFileName(title)}`));
      this.refreshDesk();
      new Notice(`Project desk made: ${dir}`);
      return this.openProject(f);
    } catch (e) { this.log('make desk failed: ' + (e && e.stack || e)); new Notice('Make desk failed: ' + (e && e.message || e), 15000); }
  }
  /** A source note beside every PDF in a project's folder that has none (file: points to the PDF, so it opens side by side). */
  async addProjectSources(deskFile) {
    const folder = this.projectFolder(deskFile);
    if (!folder) return 0;
    const pdfs = [], notes = [];
    obsidian.Vault.recurseChildren(folder, x => { if (!(x instanceof TFile)) return; if (x.extension.toLowerCase() === 'pdf') pdfs.push(x); else if (x.extension === 'md' && x !== deskFile) notes.push(x); });
    const have = new Set(notes.map(n => this.pdfOf(n)).filter(Boolean).map(p => p.path));
    let made = 0;
    for (const pdf of pdfs.filter(p => !have.has(p.path))) {
      const fp = this.uniquePath(pdf.parent.path, cleanName(pdf.basename), '.md');
      const it = this.byPath.get(pdf.path);
      const [a, t] = it ? [it.a, it.t] : parseName(pdf.basename);
      await this.app.vault.create(fp, this.sourceNoteText(pdf, fp, { title: t, author: a, project: deskFile.basename }));
      made++;
    }
    if (made) this.notesSoon();
    return made;
  }
  /** Move a book (and its source note) into a project's folder; Obsidian updates the note's links. */
  async moveToProject(it) {
    const list = this.projects().filter(x => x.hasDesk && x.status !== 'done');
    if (!list.length) return new Notice('No project desks yet: start one with + new project on the reference desk.');
    const r = await pick(this.app, list.map(x => ({ label: x.title, x })), `Move "${it.t}" into which project's folder?`);
    if (!r) return;
    const folder = this.projectFolder(r.x.file);
    if (inFolder(it.p, folder.path)) return new Notice('It is already in that project.');
    try {
      const note = this.noteFor(it.p);
      await this.app.fileManager.renameFile(it.file, this.uniquePath(folder.path, it.file.basename, '.' + it.file.extension));
      if (note && !inFolder(note.path, folder.path)) {
        await this.app.fileManager.renameFile(note, this.uniquePath(folder.path, note.basename, '.md'));
        await this.app.fileManager.processFrontMatter(note, fm => { fm.project = '[[' + r.x.file.basename + ']]'; });
      }
      new Notice(`Moved into ${folder.path}${note ? ', with its note' : ''}.`);
    } catch (e) { this.log('move to project failed: ' + (e && e.stack || e)); new Notice('Move failed: ' + (e && e.message || e), 10000); }
  }

  // ------------------------------------------------------------ Ask and Tweak (from CORE)
  /** Open a prompt in a new Claude chat, filled in but not sent; it is also copied. Too long for a link: copied only. */
  async toClaude(prompt) {
    let copied = false;
    try { await navigator.clipboard.writeText(prompt); copied = true; } catch (_) { /* no clipboard */ }
    const url = 'claude://claude.ai/new?q=' + encodeURIComponent(prompt);
    if (prompt.length > 13500 || url.length > 30000)
      return copied ? `Too long to open in Claude directly (${prompt.length} characters), so it was copied: paste it into a new chat.` : 'Too long to open in Claude directly, and copying failed.';
    if (await this.openInSidebar('https://claude.ai/new?q=' + encodeURIComponent(prompt))) {
      this.log(`toClaude: ${prompt.length} chars, opened in right sidebar`);
      return 'Opened in the Claude tab in the right sidebar, filled in but not sent.';
    }
    let opened = false;
    try { const el = require('electron'); if (el && el.shell && el.shell.openExternal) { await el.shell.openExternal(url); opened = true; } } catch (_) { /* no electron */ }
    if (!opened) { try { window.open(url); opened = true; } catch (_) { /* blocked */ } }
    this.log(`toClaude: ${prompt.length} chars, opened=${opened}`);
    return opened ? 'Opened in Claude, filled in but not sent.' : (copied ? 'Could not open Claude; the prompt was copied instead.' : 'Could not open Claude or copy the prompt.');
  }
  /** Load a page into the core Web viewer in the right sidebar, reusing the tab already there. False if the viewer is unavailable. */
  async openInSidebar(url) {
    try {
      const ws = this.app.workspace, reg = this.app.viewRegistry;
      if (!reg || !reg.viewByType || !reg.viewByType['webviewer']) return false;
      const leaf = ws.getLeavesOfType('webviewer').find(l => l.getRoot() === ws.rightSplit) || ws.getRightLeaf(false);
      if (!leaf) return false;
      await leaf.setViewState({ type: 'webviewer', state: { url, navigate: true }, active: false });
      if (leaf.view.getViewType() !== 'webviewer') return false;
      ws.revealLeaf(leaf);
      return true;
    } catch (e) { this.log('openInSidebar failed: ' + (e && e.stack || e)); return false; }
  }
  /** Open the Reading Room's own Claude project, ready for a new chat about a small tweak. */
  async tweak() {
    const raw = String(this.settings.claudeProjectId || '').trim();
    const id = (/project\/([\w-]+)/.exec(raw) || [])[1] || raw;
    if (!/^[\w-]{8,}$/.test(id)) return 'Tweak needs the Reading Room\'s own Claude project: put its id in Settings → Library Reader → Claude project id.';
    let opened = false;
    try { const el = require('electron'); if (el && el.shell && el.shell.openExternal) { await el.shell.openExternal('claude://claude.ai/project/' + id); opened = true; } } catch (_) { /* no electron */ }
    if (!opened) { try { window.open('https://claude.ai/project/' + id); opened = true; } catch (_) { /* blocked */ } }
    this.log('tweak: opened=' + opened);
    return opened ? 'Opened the Reading Room project in Claude.' : 'Could not open the project.';
  }
  /** Ask Claude from a desk: the desk's background, then "My question:" for you to finish. */
  async askClaude(view) { return this.toClaude(await this.askPrompt(view)); }
  async askPrompt(view) {
    const L = [];
    const bookLine = it => `- ${it.a ? it.a + '. ' : ''}${it.t}${it.y ? ` (${it.y})` : ''}`;
    if (view instanceof ProjectDeskView && view.file()) {
      const f = view.file();
      L.push(`I'm at the desk for my reading project "${this.projectTitle(f)}".`);
      const folder = this.projectFolder(f);
      if (folder) {
        const books = [];
        obsidian.Vault.recurseChildren(folder, x => { if (x instanceof TFile && this.byPath.has(x.path)) books.push(this.byPath.get(x.path)); });
        if (books.length) L.push('', 'The books in its folder:', ...books.map(bookLine));
      }
      L.push('', 'The project page:', '', (await this.app.vault.read(f)).replace(/\r\n/g, '\n').trim());
    } else {
      L.push("I'm at the reference desk of my library: the books I read and annotate.");
      const ps = this.projects().filter(p => p.status !== 'done');
      L.push('', 'My open reading projects:', ...(ps.length ? ps.map(p => `- ${p.title}`) : ['- (none)']));
      const newest = this.catalog.filter(it => DOC_EXT.has(it.e)).sort((a, b) => b.c - a.c).slice(0, DESK_ROWS);
      L.push('', 'The newest books in the library:', ...(newest.length ? newest.map(bookLine) : ['- (none)']));
    }
    const now = new Date();
    return [
      'Background for a question I am about to ask, from the reading room (my library) I keep in Obsidian. Use it to answer the question at the end; don\'t summarise it back to me.',
      '', `Today is ${now.toLocaleDateString('en-GB', { weekday: 'long' })} ${day(now)}, ${clock(now)}.`,
      '', ...L,
      '', 'My question:', '',
    ].join('\n');
  }

  // ------------------------------------------------------------ desk scripts (from CORE)
  /** The desk scripts: .js files whose first lines carry "// name:" and "// description:". */
  async deskScripts() {
    const a = this.app.vault.adapter, dir = this.scriptsDir();
    if (!(await a.exists(dir))) return [];
    const out = [];
    for (const p of (await a.list(dir)).files.filter(p => p.toLowerCase().endsWith('.js')).sort()) {
      const head = (await a.read(p)).slice(0, 1500);
      const name = (/^\/\/\s*name:\s*(.+)$/m.exec(head) || [])[1] || p.split('/').pop().replace(/\.js$/i, '');
      const description = (/^\/\/\s*description:\s*(.+)$/m.exec(head) || [])[1] || '';
      out.push({ path: p, name: name.trim(), description: description.trim() });
    }
    return out;
  }
  /** Run a desk script: it is a CommonJS module exporting run(ctx). */
  async runScript(fp, project) {
    try {
      const code = await this.app.vault.adapter.read(fp);
      const module = { exports: {} };
      new Function('module', 'exports', 'require', code)(module, module.exports, require);
      const run = module.exports.run || module.exports;
      if (typeof run !== 'function') return new Notice(`${fp} has no run() to call.`);
      this.log('script start: ' + fp + (project ? ' for ' + project.path : ''));
      await run(this.scriptContext(project));
    } catch (e) { this.log('script failed: ' + fp + ': ' + (e && e.stack || e)); new Notice('Script failed: ' + (e && e.message || e), 10000); }
  }
  async runScriptNamed(key, project) {
    const s = (await this.deskScripts()).find(x => (x.name + ' ' + x.path).toLowerCase().includes(key));
    if (!s) return new Notice(`No desk script matching "${key}" in ${this.scriptsDir()}`);
    return this.runScript(s.path, project);
  }
  /** What a script gets: CORE's context, trimmed to what the Reading Room has (no pieces, Massline or calendar). */
  scriptContext(project) {
    return { app: this.app, plugin: this, obsidian, project: project || null, piece: null, settings: this.settings,
      h: { day, clock, parseName, cleanName, agoText, cleanPdfText, pdfBlock, MARK_RE, readNote,
        mdSection, mdSectionBody, mdSetSection, mdAppendLine, mdBullets,
        pick: items => pick(this.app, items, 'Choose'), pickLabel: (items, label) => pick(this.app, items, label), ask: (t, p, v) => ask(this.app, t, p, v),
        catalog: () => this.catalog, book: rel => this.byPath.get(rel) || null, noteFor: rel => this.noteFor(rel), makeBookNote: it => this.makeBookNote(it),
        annotate: f => this.annotate(f), projects: () => this.projects(), openProject: f => this.openProject(f) } };
  }

  // ------------------------------------------------------------ backup (from CORE)
  backupManifestPath() { return path.join(this.libRoot(), this.manifest.dir || `${this.app.vault.configDir}/plugins/library-reader`, 'backup-manifest.json'); }
  /** Obsidian saw a rename or move: keep it for the next backup and write it in the running backup log. */
  noteBackupRename(f, old) {
    const j = this.settings.backupJournal || (this.settings.backupJournal = []);
    const t = Date.now(), folder = !(f instanceof TFile);
    if (folder) {   // a folder's move covers the moves of everything in it
      for (let i = j.length - 1; i >= 0; i--) { const e = j[i]; if (!e.logged && t - e.t < 10000 && e.from !== old && bkUnder(e.from, old) && e.to === bkSwap(e.from, old, f.path)) j.splice(i, 1); }
    } else if (j.some(e => e.folder && t - e.t < 10000 && bkUnder(old, e.from) && f.path === bkSwap(old, e.from, e.to))) return;
    j.push({ from: old, to: f.path, folder, t });
    this.saveState();
    this.backupLogSoon();
  }
  async backupLogFlush() {
    const j = (this.settings.backupJournal || []).filter(e => !e.logged);
    if (!j.length) return;
    const p = await this.backupLogPath();
    await this.app.vault.adapter.append(p, j.map(e => `- ${bkWhen(e.t)} ${bkVerb(e)} \`${e.from}\` → \`${e.to}\``).join('\n') + '\n');
    j.forEach(e => { e.logged = true; });
    await this.saveState();
  }
  async backupLogPath() {
    const p = this.settings.backupLog;
    if (p && await this.app.vault.adapter.exists(p)) return p;
    return this.newBackupLog(this.settings.lastBackup || 0);
  }
  /** Start a new running log: renames and moves since the backup of `since`. */
  async newBackupLog(since) {
    const a = this.app.vault.adapter, dir = vaultDir(this.settings.backupLogFolder) || '_Backups';
    if (!(await a.exists(dir))) await this.ensureFolder(dir);
    let p = normalizePath(`${dir}/Backup log ${bkStamp(Date.now())}.md`);
    for (let i = 2; await a.exists(p); i++) p = normalizePath(`${dir}/Backup log ${bkStamp(Date.now())} (${i}).md`);
    const head = since ? `# Changes since the backup of ${bkWhen(since)}` : '# Changes before the first backup';
    await a.write(p, `${head}\n\nRenames and moves made in Obsidian are listed here as they happen. Moves made anywhere else (Explorer, scripts) are found by their contents at the next backup. Each backup adds a section listing everything it carried over to the copy, then starts a new log.\n\n`);
    this.settings.backupLog = p;
    await this.saveState();
    return p;
  }
  /** The backup link: bring the copy in step with the library (see "backup" above the settings). */
  async backup() {
    if (this.backingUp) return new Notice('A backup is already running.');
    this.backingUp = true;
    let n = new Notice('Backup: reading the library…', 0);
    const say = t => { try { n.setMessage(t); } catch (_) { n.noticeEl.setText(t); } };
    const mb = b => (b / 1e6).toFixed(0);
    const started = Date.now();
    try {
      const S = this.libRoot(), T = String(this.settings.backupTarget || '').trim();
      if (!T) throw new Error('no backup folder is set (Settings → Library Reader → Backup folder)');
      if (insidePath(S, T) || insidePath(T, S)) throw new Error(`the backup folder ${T} and the library ${S} must not be inside one another`);
      await this.backupLogFlush();
      if (!(await bkExists(T))) {
        if (!(await bkExists(path.dirname(T)))) throw new Error(`${path.dirname(T)} isn't there. Is Google Drive running?`);
        await fsp.mkdir(T);
      }
      const mp = this.backupManifestPath();
      let man = null;
      try { man = JSON.parse(await fsp.readFile(mp, 'utf8')); } catch (_) { /* first backup */ }
      if (man && man.target !== T) man = null;
      const scan = await bkScan(S, k => say(`Backup: reading the library… ${k} files`));
      if (!scan.files.size) throw new Error('the library looks empty, so nothing was done.');
      await bkHashAll(S, scan.files, man ? man.files : {}, (d, t, b, tb) => say(`Backup: checking contents… ${d} of ${t} files, ${mb(b)} of ${mb(tb)} MB`));
      const journal = (this.settings.backupJournal || []).filter(e => e.t <= started);
      const plan = man ? bkPlan(man, scan, journal) : await bkBaseline(T, scan);
      if (man && plan.deletes.length > Math.max(25, scan.files.size * 0.05)) {
        n.hide();
        if (!(await bkConfirm(this.app, `This backup would delete ${plan.deletes.length} files from the copy`, plan.deletes))) { n = new Notice('Backup cancelled; nothing was changed.'); return; }
        n = new Notice('Backup: copying…', 0);
      }
      const res = await bkRun(S, T, plan, scan, man ? man.files : {}, (d, t) => say(`Backup: bringing the copy in step… ${d} of ${t}`));
      await fsp.writeFile(mp, JSON.stringify({ at: started, target: T, files: res.files, dirs: [...scan.dirs] }));
      this.settings.backupJournal = (this.settings.backupJournal || []).filter(e => e.t > started);
      const logPath = await this.backupLogPath();
      this.settings.lastBackup = started;
      await this.app.vault.adapter.append(logPath, bkReport(plan, res, T, started, Date.now()));
      try { await bkCopy(S, T, logPath); } catch (_) { /* the next backup copies it */ }
      await this.newBackupLog(started);
      this.log(`backup: ${plan.baseline ? 'first, ' : ''}${bkSummary(plan)}; ${res.problems.length} problems`);
      say(`${plan.baseline ? `First backup done: ${plan.adds.length + plan.updates.length} files copied, the rest already matched` : `Backup done: ${bkSummary(plan)}`}${res.problems.length ? `. ${res.problems.length} problems, listed in ${logPath}` : ''}.`);
      setTimeout(() => n.hide(), 12000);
      this.refreshDesk();
    } catch (e) {
      this.log('backup failed: ' + (e && e.stack || e));
      say('Backup failed: ' + (e && e.message || e) + '. Nothing after that point was done; the next backup picks up from the last one that finished.');
      setTimeout(() => n.hide(), 20000);
    } finally { this.backingUp = false; }
  }

  // ------------------------------------------------------------ state
  saveState() {
    return this.saveData({ settings: this.settings, pins: this.pins, recent: this.recent, ui: this.ui, currentBook: this.currentBook, descCache: this.descCache });
  }
  saveUi(ui) { this.ui = ui; this.saveState(); }

  // ------------------------------------------------------------ catalogue
  buildCatalog() {
    const t0 = Date.now();
    const excl = this.settings.excludeFolders.split(/\r?\n/).map(s => vaultDir(s)).filter(Boolean);
    // the reading room's own folders are not books
    excl.push(...[this.notesRoot(), vaultDir(this.settings.scriptsFolder), vaultDir(this.settings.backupLogFolder)].filter(Boolean));
    const proj = this.projectsRoot();
    const own = new Set([this.requestsPath(), this.fixesPath()]);   // the desk's own files are not books
    const out = [];
    for (const f of this.app.vault.getFiles()) {
      if (SKIP_NAME.test(f.name) || f.name.startsWith('~$') || own.has(f.path)) continue;
      if (f.path.split('/').some(part => part.startsWith('.'))) continue;
      if (excl.some(x => inFolder(f.path, x))) continue;
      if (f.extension === 'md' && ((proj && inFolder(f.path, proj)) || this.pdfOf(f))) continue;   // project pages and source notes
      out.push(makeItem(f));
    }
    out.sort((x, y) => collator.compare(x.a || '\uffff', y.a || '\uffff') || collator.compare(x.t, y.t) || collator.compare(x.p, y.p));
    this.catalog = out;
    this.byPath = new Map(out.map(it => [it.p, it]));
    this._tree = null;
    this.scannedAt = new Date();
    console.log(`Library Reader: ${out.length} items in ${Date.now() - t0} ms`);
    for (const v of this.libraryViews()) { v.updateStatus(); v.build(true); }
    this.refreshDesk();
  }
  tree() {
    if (this._tree) return this._tree;
    const root = { dirs: new Map(), files: [], n: 0 };
    for (const it of this.catalog) {
      let node = root; node.n++;
      if (it.f) for (const part of it.f.split('/')) {
        if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [], n: 0 });
        node = node.dirs.get(part); node.n++;
      }
      node.files.push(it);
    }
    return (this._tree = root);
  }
  nodeAt(p) {
    let node = this.tree();
    if (p) for (const part of p.split('/')) { node = node.dirs.get(part); if (!node) return null; }
    return node;
  }
  refreshLists() { for (const v of this.libraryViews()) v.build(true); }

  // ------------------------------------------------------------ views
  libraryViews() { return this.app.workspace.getLeavesOfType(VIEW_LIBRARY).map(l => l.view).filter(v => v instanceof LibraryView); }
  async ensureLeaf(type, side) {
    let leaf = this.app.workspace.getLeavesOfType(type)[0];
    if (!leaf) {
      leaf = side === 'left' ? this.app.workspace.getLeftLeaf(false) : this.app.workspace.getRightLeaf(false);
      await leaf.setViewState({ type, active: true });
    }
    await this.app.workspace.revealLeaf(leaf);
    return leaf;
  }
  async focusLibrary(mode) {
    const leaf = await this.ensureLeaf(VIEW_LIBRARY, 'left');
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    if (leaf.view instanceof LibraryView) { if (mode) leaf.view.setMode(mode); leaf.view.focusSearch(); }
  }
  async openTextSearch() {
    const sel = window.getSelection().toString().trim();
    const leaf = await this.ensureLeaf(VIEW_SEARCH, 'right');
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    const v = leaf.view;
    if (v instanceof TextSearchView) {
      if (sel && sel.length < 200) { v.q.value = sel; v.schedule(true); }
      v.focusInput();
    }
  }
  bookLeaf(rel = this.currentBook) {
    const alive = l => l && l.view && l.view.file && l.view.file.path === rel && l.getRoot() === this.app.workspace.rootSplit;
    if (alive(this.readerLeaf)) return this.readerLeaf;
    let found = null;
    this.app.workspace.iterateRootLeaves(l => { if (!found && alive(l)) found = l; });
    return found;
  }
  focusBook() {
    const leaf = this.bookLeaf();
    if (!leaf) return false;
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    return true;
  }
  currentItem() { return this.currentBook ? this.byPath.get(this.currentBook) || null : null; }

  // ------------------------------------------------------------ books
  setCurrentBook(rel) {
    if (this.currentBook === rel) return;
    this.currentBook = rel;
    this.saveState();
    this.refreshLists();
  }
  bookOpened(rel) {
    this.recent = [[rel, Date.now()], ...this.recent.filter(r => r[0] !== rel)].slice(0, this.settings.recentMax || RECENT_MAX);
    this.setCurrentBook(rel);
    this.saveState();
    this.refreshDesk();
  }
  canOpenInside(ext) {
    try { return !!this.app.viewRegistry.getTypeByExtension(ext); }
    catch (_) { return ['pdf', 'md', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'mp3', 'm4a', 'wav', 'ogg', 'flac', 'mp4', 'webm'].includes(ext); }
  }
  /** Enter: the book in the reading pane. Shift+Enter ("open to annotate"): the book with its note beside it. */
  async openItem(it, annotate) {
    if (annotate && DOC_EXT.has(it.e) && it.e !== 'md') return this.annotateBook(it);
    if (!this.canOpenInside(it.e)) { this.openExternal(it.p); this.bookOpened(it.p); return; }
    const ws = this.app.workspace;
    let leaf;
    if (annotate) leaf = ws.getLeaf('tab');
    else {
      const r = this.readerLeaf;
      leaf = r && r.view && r.getRoot && r.getRoot() === ws.rootSplit && this.leafAlive(r) ? r : ws.getLeaf(false);
      if (leaf.view && [VIEW_DESK, VIEW_PROJECT].includes(leaf.view.getViewType())) leaf = ws.getLeaf('tab');
      if (this.annotPair && leaf === this.annotPair.noteLeaf) leaf = this.leafAlive(this.annotPair.pdfLeaf) ? this.annotPair.pdfLeaf : ws.getLeaf('tab');
    }
    await leaf.openFile(it.file, { active: !!annotate });
    this.readerLeaf = leaf;
    this.bookOpened(it.p);
  }
  async openAt(rel, page, term, entireWord) {
    const it = this.byPath.get(rel);
    if (!it) return;
    const ws = this.app.workspace;
    let leaf = this.bookLeaf(rel);
    if (!leaf) { const r = this.readerLeaf; leaf = r && r.getRoot && r.getRoot() === ws.rootSplit && this.leafAlive(r) ? r : ws.getLeaf(false); }
    if (leaf.view && [VIEW_DESK, VIEW_PROJECT].includes(leaf.view.getViewType())) leaf = ws.getLeaf('tab');
    await leaf.openFile(it.file, { active: false, eState: { subpath: '#page=' + page } });
    this.readerLeaf = leaf;
    if (this.currentBook !== rel) this.bookOpened(rel);
    // mark the term with pdf.js's own find bar machinery, once the viewer is ready
    for (let i = 0; i < 20; i++) {
      await sleep(150);
      const { viewer, bus } = pdfParts(leaf);
      if (!viewer || !bus || !viewer.pagesCount) continue;
      if (viewer.currentPageNumber !== page) { try { viewer.currentPageNumber = page; } catch (_) { /* ignore */ } }
      try {
        bus.dispatch('find', { source: this, type: '', query: term, caseSensitive: false, entireWord: !!entireWord,
                               highlightAll: true, findPrevious: false, phraseSearch: true, matchDiacritics: false });
      } catch (_) { /* viewer internals differ: the page jump alone still works */ }
      break;
    }
  }
  openExternal(rel) {
    try { this.app.openWithDefaultApp(rel); }
    catch (_) { require('electron').shell.openPath(this.libFile(rel)); }
  }
  togglePin(it) {
    if (!it) return;
    if (this.pins[it.p]) delete this.pins[it.p]; else this.pins[it.p] = Date.now();
    this.saveState();
    this.refreshLists();
    this.refreshDesk();
  }
  itemMenu(it) {
    const m = new Menu();
    m.addItem(i => i.setTitle('Open').setIcon('book-open').onClick(() => this.openItem(it, false)));
    m.addItem(i => i.setTitle('Annotate side by side').setIcon('columns-2').onClick(() => this.annotateBook(it)));
    m.addItem(i => i.setTitle('Open in default program').setIcon('external-link').onClick(() => this.openExternal(it.p)));
    m.addItem(i => i.setTitle(this.pins[it.p] ? 'Unpin' : 'Pin').setIcon('star').onClick(() => this.togglePin(it)));
    m.addItem(i => i.setTitle('Move to a project…').setIcon('folder-input').onClick(() => this.moveToProject(it)));
    return m;
  }
  /** A file or folder renamed inside Obsidian: pins, Recent, the current book and open project desks follow it.
   *  (The note's file: link and embed are updated by Obsidian itself.) */
  followRename(file, oldPath) {
    try {
      const swap = p => bkSwap(p, oldPath, file.path);
      let changed = false;
      const pins = {};
      for (const [k, v] of Object.entries(this.pins)) { const n = swap(k); if (n !== k) changed = true; pins[n] = v; }
      this.pins = pins;
      this.recent = this.recent.map(([p, t]) => { const n = swap(p); if (n !== p) changed = true; return [n, t]; });
      if (this.currentBook && swap(this.currentBook) !== this.currentBook) { this.currentBook = swap(this.currentBook); changed = true; }
      for (const k of Object.keys(this.descCache)) { const n = swap(k); if (n !== k) { this.descCache[n] = this.descCache[k]; delete this.descCache[k]; changed = true; } }
      if (this.annotPair) this.annotPair.note = swap(this.annotPair.note);
      for (const v of this.projectViews()) if (v.path) { const n = swap(v.path); if (n !== v.path) { v.path = n; v.render(); } }
      if (changed) this.saveState();
    } catch (e) { console.error('Library Reader: could not follow a rename', e); }
  }
};

// exposed for the headless tests in the plugin's test script
module.exports.__test = { parseName, searchCatalog, splitNote, fmGet, fmBlocks, buildMatcher, findInPage, windowAround, pageText, fold, foldMap, norm,
  cleanName, cleanPdfText, pdfBlock, readNote, MARK_RE, mdSection, mdSectionBody, mdSetSection, mdAppendLine, mdBullets, projectDeskFileName, vaultDir, inFolder, bkPlan, bkSwap };
