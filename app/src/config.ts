// The two files in the pauk home (default ~/pauk, or $PAUK_HOME):
//
// - config.yaml: sources, teacher settings, where the progress lives.
//   It holds nothing secret, so it can be shown, shared, and kept in a
//   (dotfiles) repository and linked on every machine.
// - secrets.yaml: the API key of this machine.
//   Never shared; pauk creates it with a placeholder key.
//
// pauk has one user and no login: whoever reaches the address in `listen`
// is that user (src/server.ts refuses requests from other web pages).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

export interface Config {
  home: string;
  listen: string;     // host:port; 0.0.0.0:8642 to serve the LAN
  sources: string[];
  teacher: { model: string; effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max'; debug: boolean; budget?: number };   // budget: USD per calendar month, none means no limit
  prices: Record<string, [number, number, number, number]>;   // USD per MTok: input, output, cache read, cache write
  progress: string;   // holds the user's folder (learning log, settings, ...); synced when it is a git repo (src/sync.ts)
  user: string;       // the name of that folder
  device: string;     // this machine's name: its log lines go to log/<device>/
  apiKey: string | null;         // from secrets.yaml; null while it is the placeholder
}

export const HOME = process.env.PAUK_HOME ?? path.join(os.homedir(), 'pauk');
const BUILTIN = path.join(import.meta.dirname, '..', 'knowledge');
const EXAMPLES = path.join(import.meta.dirname, '..', '..', 'examples');   // small decks to try pauk with

const TEMPLATE = `# pauk configuration (docs/files.md). Edit freely; restart pauk afterwards.
# Nothing secret goes here (that is secrets.yaml), so this file can be shared between machines.
format: 1
listen: 127.0.0.1:8642        # 0.0.0.0:8642 serves every device in your LAN: there is no login, so only in a network you trust
sources:                      # knowledge folders, read in this order; replace the examples with your own
  - ${EXAMPLES}
teacher:
  model: claude-opus-5-5      # or claude-sonnet-5-5 (cheaper), claude-haiku-5-5 (cheapest)
  effort: medium              # low | medium | high | xhigh | max
  debug: true                 # write every API request and response to api/<name>/
  # budget: 20                # USD per calendar month; when it is used up, only practice without the teacher works
prices:                       # USD per million tokens: input, output, cache read, cache write (check anthropic.com/pricing)
  claude-opus-5-5: [4, 20, 0.2, 5]
  claude-sonnet-5-5: [2, 10, 0.2, 2.5]
  claude-haiku-5-5: [0.1, 0.5, 0.01, 0.125]
# progress: ~/repos/pauk-progress   # where your learning data lives (default: users/ here);
#                                   # a git repository is synced (docs/files.md)
# user: anna                        # the name of your folder in there (default: the only folder there, else your login name)
# device: laptop                    # this machine's name in the log (default: the host name)
`;

const PLACEHOLDER = 'sk-ant-REPLACE-ME';
const SECRETS = `# pauk's secrets on this machine (docs/files.md). Never commit, copy or share this file.
# Claude API key for the teacher, from https://platform.claude.com -> Settings -> API keys
# (ANTHROPIC_API_KEY set in the shell wins over this one).
anthropic_api_key: ${PLACEHOLDER}
`;

export function configPath(home = HOME): string {
  return path.join(home, 'config.yaml');
}

export function secretsPath(home = HOME): string {
  return path.join(home, 'secrets.yaml');
}

export function loadConfig(home = HOME): Config {
  const file = configPath(home);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(file, TEMPLATE);
  }
  if (!fs.existsSync(secretsPath(home))) fs.writeFileSync(secretsPath(home), SECRETS, { mode: 0o600 });
  migrateSecrets(home);
  const c = YAML.parse(fs.readFileSync(file, 'utf8')) ?? {};
  const secrets = YAML.parse(fs.readFileSync(secretsPath(home), 'utf8')) ?? {};
  const expand = (p: string) => path.resolve(home, p.replace(/^~(?=$|[\\/])/, os.homedir()));
  const key = String(secrets.anthropic_api_key ?? '').trim();
  const progress = c.progress ? expand(String(c.progress)) : path.join(home, 'users');
  return {
    home,
    listen: c.listen ?? '127.0.0.1:8642',
    sources: [BUILTIN, ...(c.sources ?? []).map(expand)],
    teacher: { model: 'claude-opus-5-5', effort: 'medium', debug: true, ...c.teacher },
    prices: c.prices ?? {},
    progress,
    user: userName(c.user, progress),
    device: deviceName(c.device),
    apiKey: key && !key.includes('REPLACE-ME') ? key : null,
  };
}

// Earlier versions kept logins (`users:`) in config.yaml and later in
// secrets.yaml, and the API key in .env. The logins are gone (pauk has one
// user and no password); the key moves into secrets.yaml.
function migrateSecrets(home: string): void {
  const configDoc = YAML.parseDocument(fs.readFileSync(configPath(home), 'utf8'));
  if (configDoc.has('users')) {
    configDoc.delete('users');
    fs.writeFileSync(configPath(home), configDoc.toString());
  }
  const secrets = YAML.parseDocument(fs.readFileSync(secretsPath(home), 'utf8'));
  const envFile = path.join(home, '.env');
  if (!secrets.has('users') && !fs.existsSync(envFile)) return;
  const budgets = Object.values((secrets.toJSON()?.users ?? {}) as Record<string, { budget?: number }>).map((u) => u?.budget).filter((b) => b != null);
  if (budgets.length && !configDoc.hasIn(['teacher', 'budget']))
    console.log(`pauk has no logins any more. To keep the teacher's monthly limit, set teacher.budget: ${Math.max(...(budgets as number[]))} in ${configPath(home)}.`);
  secrets.delete('users');
  if (fs.existsSync(envFile)) {
    const m = /^\s*ANTHROPIC_API_KEY\s*=\s*["']?([^"'\s#]+)/m.exec(fs.readFileSync(envFile, 'utf8'));
    const current = String(secrets.get('anthropic_api_key') ?? '');
    if (m && !m[1].includes('REPLACE-ME') && (!current || current.includes('REPLACE-ME'))) secrets.set('anthropic_api_key', m[1]);
    fs.rmSync(envFile);
  }
  fs.writeFileSync(secretsPath(home), secrets.toString().replace(/^# Logins, written by: pauk user add.*\n/m, ''), { mode: 0o600 });
  fs.rmSync(path.join(home, 'logins.json'), { force: true });
}

// The user's folder name: `user` in config.yaml, else the only folder in the
// progress folder (data from before), else the login name of this machine.
function userName(configured: unknown, progress: string): string {
  const safe = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (configured) return safe(String(configured)) || 'me';
  const dirs = fs.existsSync(progress) ? fs.readdirSync(progress, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name) : [];
  if (dirs.length === 1) return dirs[0];
  return safe(os.userInfo().username) || 'me';
}

// A folder-safe device name: "Tobis-MacBook-Pro.local" -> "tobis-macbook-pro".
export function deviceName(name: unknown = os.hostname()): string {
  // without the network's suffix, which changes with the network (mac.local, mac.fritz.box)
  const s = String(name ?? os.hostname()).toLowerCase().replace(/\..*$/, '');
  return s.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'device';
}

// The user's learning data, in the progress folder.
export function userDir(name: string, progress = path.join(HOME, 'users')): string {
  const dir = path.join(progress, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// The user's API call log. It stays in the pauk home, outside the progress
// folder: it is large (full requests with teacher.debug) and per machine.
export function apiDir(name: string, home = HOME): string {
  return path.join(home, 'api', name);
}

export interface Settings { language: 'en' | 'de'; new_items: number; favorites: string[]; pauk_deck: boolean }   // pauk_deck: show the deck about pauk itself

export function loadSettings(dir: string): Settings {
  const file = path.join(dir, 'settings.yaml');
  const s = fs.existsSync(file) ? YAML.parse(fs.readFileSync(file, 'utf8')) ?? {} : {};
  return { language: 'en', new_items: 8, favorites: [], pauk_deck: true, ...s };
}
