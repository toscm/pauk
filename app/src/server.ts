// The HTTP server: the browser app, a small JSON API for it, and a
// server-sent event stream per session. Plain node:http, no framework.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import { stripTypeScriptTypes } from 'node:module';
import YAML from 'yaml';
import { apiDir, loadConfig, userDir, type Config } from './config.ts';
import { Learner, Session } from './session.ts';
import { Teacher, monthSpend } from './teacher.ts';
import { itemsIn, itemView, subjects, usage } from './profile.ts';
import { addFolder, addItem, itemSource, notEditable, updateItem } from './edit.ts';
import { commitFile, describe, Sync, type SyncResult } from './sync.ts';

const APP = path.join(import.meta.dirname, '..', 'public');
const MODULES = path.join(import.meta.dirname, '..', 'node_modules');
const VENDOR = ['marked', 'dompurify', 'katex'];
const TYPES: Record<string, string> = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/javascript',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
};

// `sync` (src/sync.ts) runs before and after each session and every few
// minutes; the caller runs it at startup and shutdown.
//
// There is no login: pauk has one user (config.user), and whoever reaches
// the server is that user. What it does check is that a request comes from
// its own page: other web pages open in the same browser must not be able
// to call the API (`trusted`).
export function serve(config: Config = loadConfig(), sync = new Sync(config.progress, config.device)): http.Server {
  const name = config.user;
  let me: Learner | null = null;
  let session: Session | null = null;
  let stale = false;

  // Knowledge files edited while pauk runs are re-read on the next request.
  for (const root of config.sources) {
    if (fs.existsSync(root)) fs.watch(root, { recursive: true }, () => (stale = true));
  }

  const learner = () => {
    if (stale) {
      me?.reload();
      stale = false;
    }
    return (me ??= new Learner(name, userDir(name, config.progress), config));
  };

  // After other devices' progress arrived, the learner is read again from
  // the files on the next request, unless a session is running.
  const synced = (r: SyncResult) => {
    if (r.error || r.pulled) console.log(describe(r, config.progress));
    if (r.pulled && session?.ended !== false) me = null;
  };
  sync.every(synced, () => session?.ended === false);

  const hasKey = () => !!process.env.ANTHROPIC_API_KEY || !!config.apiKey;

  const routes: Record<string, (body: any, req: http.IncomingMessage, res: http.ServerResponse) => unknown> = {
    'GET /api/me': () => {
      const l = learner();
      const k = l.knowledge;
      return { name, teacher: hasKey(), budget: config.teacher.budget ?? null, spent: monthSpend(apiDir(name, config.home)), settings: l.settings,
        session: session?.ended === false ? session.id : null,
        problems: { errors: k.errors.length, warnings: k.warnings.length } };
    },
    'GET /api/subjects': () => {
      const l = learner();
      return subjects(l.knowledge, l.log, l.settings.favorites, usage(path.join(l.dir, 'sessions')));
    },
    'GET /api/items': (b) => itemsIn(learner().knowledge, learner().log, String(b.subject ?? '')),
    'GET /api/item': (b) => {
      const l = learner();
      const item = l.knowledge.items.get(String(b.ref));
      if (!item) throw new HttpError(404, 'no such item');
      const { cards, history: _h, links: _l, ...view } = itemView(l.knowledge, l.log, item, true) as Record<string, any>;
      return { ...view, cards: cards.length };
    },
    // editing knowledge: src/edit.ts writes the deck files
    'GET /api/item/source': (b) => {
      const item = itemOf(b.ref);
      const locked = notEditable(config.sources, item);
      return { ref: item.ref, locked, fields: locked ? null : itemSource(item) };
    },
    'PUT /api/item': (b) => {
      const item = itemOf(b.ref);
      updateItem(config.sources, item, b.fields ?? {});
      stale = true;
      learner();   // read the change now, so that
      if (session?.ended === false) session.refresh(item.ref);   // a question on the screen shows it at once
      saved(item.ref, 'edit');
      return { ref: item.ref };
    },
    'POST /api/item': (b) => {
      const ref = addItem(config.sources, learner().knowledge, String(b.subject ?? ''), b.fields ?? {});
      stale = true;
      saved(ref, 'add');
      return { ref };
    },
    'POST /api/folder': (b) => {
      const out = addFolder(config.sources, learner().knowledge, String(b.parent ?? ''), String(b.name ?? ''), b.fields ?? {});
      stale = true;
      saved(out.ref, 'add');
      return out;
    },
    'PUT /api/favorites': (b) => {
      const l = learner();
      const p = String(b.path ?? '');
      l.settings.favorites = b.on ? [...new Set([...l.settings.favorites, p])] : l.settings.favorites.filter((f) => f !== p);
      fs.writeFileSync(path.join(l.dir, 'settings.yaml'), YAML.stringify(l.settings));
      return { favorites: l.settings.favorites };
    },
    'POST /api/session': async (b) => {
      session?.end();
      if (sync.enabled) synced(await sync.run(`session start: ${name}`));   // start from the newest progress
      const teacher = !!b.teacher && hasKey();
      const s = new Session(learner(), { subject: b.subject || undefined, teacher, minutes: b.minutes, all: !teacher && !!b.all });
      if (teacher) new Teacher(s, config);
      s.onClose = () => void sync.run(`session ${s.id}: ${name}`).then(synced);
      session = s;
      s.start();
      return { id: s.id, teacher };
    },
    'GET /api/session/events': (_b, req, res) => {
      const s = session;
      if (!s) throw new HttpError(404, 'no session');
      const after = Number(new URL(req.url!, 'http://x').searchParams.get('after') ?? 0);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      const send = (e: object) => res.write(`data: ${JSON.stringify(e)}\n\n`);
      s.events.filter((e) => e.seq > after).forEach(send);
      s.listeners.add(send);
      req.on('close', () => s.listeners.delete(send));
      return undefined;   // the stream stays open
    },
    'POST /api/session/message': (b) => current().message(String(b.text ?? '')),
    'POST /api/session/answer': (b) => current().answer(b.id, b.resp ?? {}),
    'POST /api/session/reveal': (b) => current().reveal(b.id),
    'POST /api/session/explain': (b) => current().askExplain(b.id),
    'POST /api/session/end': () => current().end(),
    'PUT /api/settings': (b) => {
      const l = learner();
      l.settings = { ...l.settings, ...pick(b, ['language', 'new_items', 'pauk_deck']) };
      fs.writeFileSync(path.join(l.dir, 'settings.yaml'), YAML.stringify(l.settings));
      stale = true;   // pauk_deck decides which sources are read
      return l.settings;
    },
  };

  // The app wrote a deck: commit that file in its source's repository (src/sync.ts).
  const saved = (ref: string, what: string) => {
    const file = learner().knowledge.items.get(ref)?.file;
    if (file) void commitFile(config.sources, file, `${what} ${ref} (${config.device})`, config.device).then((did) => did && console.log(did));
  };

  const itemOf = (ref: unknown) => {
    const item = learner().knowledge.items.get(String(ref));
    if (!item) throw new HttpError(404, 'no such item');
    return item;
  };

  const current = () => {
    if (!session || session.ended) throw new HttpError(409, 'no running session');
    return session;
  };

  return http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    try {
      if (!trusted(req)) throw new HttpError(403, 'pauk answers only its own page, opened by its address');
      if (!url.pathname.startsWith('/api/')) return sendFile(res, url.pathname, config);
      const body = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readJson(req);
      const route = routes[`${req.method} ${url.pathname}`];
      if (!route) throw new HttpError(404, 'no such endpoint');
      const out = await route(body, req, res);
      if (!res.headersSent) json(res, 200, out ?? { ok: true });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 400;
      if (!(err instanceof HttpError)) console.error(err);
      if (!res.headersSent) json(res, status, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}

// Without a login, the browser is the weak point: any web page could send
// requests to http://127.0.0.1:8642. Two checks keep other pages out:
// - the Host header must be an IP address, localhost or this machine's name,
//   never a foreign domain pointed at this machine (DNS rebinding);
// - a request that names its origin (browsers do, for everything but plain
//   navigation) must come from pauk's own page.
export function trusted(req: http.IncomingMessage): boolean {
  const host = String(req.headers.host ?? '').toLowerCase();
  const hostname = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  const own = os.hostname().toLowerCase();
  const local = hostname === 'localhost' || net.isIP(hostname) !== 0 || hostname === own || hostname === own.replace(/\..*$/, '') || hostname === `${own.replace(/\..*$/, '')}.local`;
  if (!local) return false;
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${host}`) return false;
  const site = req.headers['sec-fetch-site'];
  return site === undefined || site === 'same-origin' || site === 'none';
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// The app (TypeScript served as JavaScript), vendor modules, and media
// of the knowledge sources (/files/<n>/media/...).
function sendFile(res: http.ServerResponse, p: string, config: Config): void {
  let file: string | null = null;
  const m = /^\/files\/(\d+)\/(media\/.+)$/.exec(p);
  const v = /^\/vendor\/([a-z]+)\/(.+)$/.exec(p);
  if (p === '/') file = path.join(APP, 'index.html');
  else if (p.startsWith('/app/')) file = inside(APP, p.slice(5));
  else if (v && VENDOR.includes(v[1])) file = inside(path.join(MODULES, v[1]), v[2]);
  else if (m) {
    const roots = [...config.sources];   // same order as Knowledge.media; users' own folders have no media
    if (roots[Number(m[1])]) file = inside(roots[Number(m[1])], decodeURIComponent(m[2]));
  }
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return void json(res, 404, { error: 'not found' });
  const ext = path.extname(file);
  let data: string | Buffer = fs.readFileSync(file);
  if (ext === '.ts') data = stripTypeScriptTypes(data.toString('utf8'));
  res.writeHead(200, { 'content-type': TYPES[ext] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
  res.end(data);
}

// A path below root, or null if `rel` tries to leave it.
function inside(root: string, rel: string): string | null {
  const full = path.resolve(root, rel);
  return full.startsWith(path.resolve(root) + path.sep) ? full : null;
}

function json(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

function pick(o: Record<string, unknown>, keys: string[]) {
  return Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
}
