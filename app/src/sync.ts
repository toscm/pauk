// Syncing the progress folder (config.yaml `progress`) through git.
//
// Nothing to configure: pauk syncs the folder when it is a git repository.
// It commits what it wrote, and when the branch has an upstream it also
// pulls (rebase) and pushes. pauk syncs at startup, before and after each
// session, every few minutes between sessions and when it stops; `pauk sync` syncs by hand.
//
// Conflicts are avoided rather than resolved: every device appends its log
// lines to its own log/<device>/ folder, the other append-only files merge
// by keeping both sides' lines (.gitattributes, written here), and for
// the rest (settings.yaml) this device's version wins.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const ATTRIBUTES = `# Written by pauk (src/sync.ts).
# pauk writes LF on every system; no CRLF conversion (core.autocrlf on Windows).
* text eol=lf
# Append-only files merge by keeping the lines of both sides.
*.jsonl merge=union
`;
const EVERY = 5 * 60 * 1000;

export interface SyncResult {
  committed: boolean;   // pauk committed new changes
  pulled: boolean;      // changes of other devices arrived
  pushed: boolean;
  remote: string | null;   // the upstream, e.g. origin/main; null: commit only
  error?: string;
}

export class Sync {
  dir: string;
  device: string;
  private queue: Promise<unknown> = Promise.resolve();
  private timer?: NodeJS.Timeout;

  constructor(dir: string, device: string) {
    this.dir = dir;
    this.device = device;
  }

  // the top of a git work tree (a progress folder inside another repository is not synced)
  get enabled(): boolean {
    return fs.existsSync(path.join(this.dir, '.git'));
  }

  // One sync at a time; a call while one runs waits for it.
  run(reason: string): Promise<SyncResult> {
    const next = this.queue.then(() => this.once(reason));
    this.queue = next.catch(() => {});
    return next;
  }

  // Sync every few minutes; `after` sees each result (e.g. to reload).
  // Not while `busy` says so: a running session syncs at its start and end,
  // and a commit every few minutes in between is only noise.
  every(after: (r: SyncResult) => void, busy: () => boolean = () => false, ms = EVERY): void {
    if (!this.enabled) return;
    this.timer = setInterval(() => { if (!busy()) this.run('periodic').then(after, () => {}); }, ms);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private async once(reason: string): Promise<SyncResult> {
    const r: SyncResult = { committed: false, pulled: false, pushed: false, remote: null };
    if (!this.enabled) return r;
    try {
      const attributes = path.join(this.dir, '.gitattributes');
      if (!fs.existsSync(attributes)) fs.writeFileSync(attributes, ATTRIBUTES);
      if ((await this.git('status', '--porcelain')).trim()) {
        await this.git('add', '--all');
        await this.git(...(await this.identity()), 'commit', '--quiet', '-m', `${reason} (${this.device})`);
        r.committed = true;
      }
      r.remote = await this.upstream();
      if (!r.remote) {
        // a fresh clone of an empty repository: the first push sets the upstream
        if (!r.committed || !(await this.git('remote')).split(/\s+/).includes('origin')) return r;
        await this.git('push', '--quiet', '--set-upstream', 'origin', 'HEAD');
        return { ...r, pushed: true, remote: await this.upstream() };
      }
      const before = await this.git('rev-parse', 'HEAD');
      try {
        // in a rebase "theirs" is the commit being replayed: this device's version wins
        await this.git('pull', '--quiet', '--rebase', '--autostash', '-X', 'theirs');
      } catch (err) {
        await this.git('rebase', '--abort').catch(() => {});
        throw err;
      }
      r.pulled = (await this.git('rev-parse', 'HEAD')) !== before;
      if (Number(await this.git('rev-list', '--count', '@{upstream}..HEAD')) > 0) {
        await this.git('push', '--quiet');
        r.pushed = true;
      }
    } catch (err) {
      r.error = err instanceof Error ? err.message.trim() : String(err);
    }
    return r;
  }

  private upstream(): Promise<string | null> {
    return this.git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}').then((u) => u || null, () => null);
  }

  // a fallback author for machines without git user.name / user.email
  private async identity(): Promise<string[]> {
    const email = await this.git('config', 'user.email').catch(() => '');
    return email.trim() ? [] : ['-c', 'user.name=pauk', '-c', `user.email=pauk@${this.device}`];
  }

  private git(...args: string[]): Promise<string> {
    return git(this.dir, ...args);
  }
}

function git(cwd: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd, timeout: 60_000, windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },   // fail instead of waiting for a password
    }, (err, stdout, stderr) => (err ? reject(new Error(`git ${args.join(' ')}: ${stderr || err.message}`)) : resolve(stdout.trim())));
  });
}

// A deck the app has edited (src/edit.ts) is committed at once, so that edits
// made in the browser do not pile up uncommitted, and pushed when its branch
// has an upstream. Only that file, and only when its source folder is the
// top of a git repository; whatever else is changed there is left alone, and
// nothing is pulled or rebased (a push that is refused is reported, the
// commit stays). Returns what happened, for the console; null: no repository.
let edits: Promise<unknown> = Promise.resolve();
export function commitFile(roots: string[], file: string, message: string, device: string): Promise<string | null> {
  const next = edits.then(async () => {
    const root = roots.find((r) => file.startsWith(path.resolve(r) + path.sep) && fs.existsSync(path.join(r, '.git')));
    if (!root) return null;
    const rel = path.relative(path.resolve(root), file);
    try {
      await git(root, 'add', '--', rel);
      if (!(await git(root, 'status', '--porcelain', '--', rel))) return null;
      const email = await git(root, 'config', 'user.email').catch(() => '');
      const who = email.trim() ? [] : ['-c', 'user.name=pauk', '-c', `user.email=pauk@${device}`];
      await git(root, ...who, 'commit', '--quiet', '--only', '-m', message, '--', rel);
      const upstream = await git(root, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}').catch(() => '');
      if (!upstream) return `committed ${rel} (${message})`;
      return git(root, 'push', '--quiet').then(() => `committed and pushed ${rel} (${message})`,
        (err) => `committed ${rel} (${message}), not pushed: ${(err as Error).message.split('\n')[0]}`);
    } catch (err) {
      return `could not commit ${rel}: ${(err as Error).message}`;
    }
  });
  edits = next.catch(() => {});
  return next;
}

// One line for the console.
export function describe(r: SyncResult, dir: string): string {
  if (r.error) return `progress sync failed (${dir}): ${r.error}`;
  if (!r.remote) return `progress committed locally in ${dir} (no upstream to push to)`;
  const did = [r.committed && 'committed', r.pulled && 'pulled', r.pushed && 'pushed'].filter(Boolean).join(', ');
  return `progress synced with ${r.remote}${did ? `: ${did}` : ': up to date'}`;
}
