// config.yaml holds nothing secret; the API key is in secrets.yaml, and
// older homes (with logins) are migrated into that layout.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { configPath, loadConfig, secretsPath } from '../src/config.ts';
import { trusted } from '../src/server.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pauk-'));

test('a new home: config.yaml without secrets, secrets.yaml with a placeholder key, one user', () => {
  const home = tmp();
  const config = loadConfig(home);
  assert.equal(config.listen, '127.0.0.1:8642');
  assert.equal(config.apiKey, null);   // the placeholder does not count
  assert.match(config.user, /^[a-z0-9_-]+$/);   // the login name of this machine
  assert.equal(config.teacher.budget, undefined);
  assert.doesNotMatch(fs.readFileSync(secretsPath(home), 'utf8'), /users/);
  assert.match(fs.readFileSync(secretsPath(home), 'utf8'), /^anthropic_api_key: sk-ant-REPLACE-ME$/m);
  fs.mkdirSync(path.join(home, 'users', 'anna'), { recursive: true });
  assert.equal(loadConfig(home).user, 'anna');   // data from before decides
  fs.writeFileSync(configPath(home), 'user: Bob\nteacher: {budget: 5}\n');
  assert.equal(loadConfig(home).user, 'bob');
  assert.equal(loadConfig(home).teacher.budget, 5);
});

test('an older home: the logins go, the key leaves .env for secrets.yaml', () => {
  const home = tmp();
  fs.writeFileSync(configPath(home), '# my comment\nlisten: 127.0.0.1:9000\nusers:\n  tobi: {password: "scrypt$x$y", admin: true, budget: 20}\nsources: []\n');
  fs.writeFileSync(path.join(home, '.env'), '# key\nANTHROPIC_API_KEY="sk-ant-real"\n');
  fs.writeFileSync(path.join(home, 'logins.json'), '{}');
  const config = loadConfig(home);
  assert.equal(config.apiKey, 'sk-ant-real');
  assert.equal(config.listen, '127.0.0.1:9000');
  const text = fs.readFileSync(configPath(home), 'utf8');
  assert.doesNotMatch(text, /users|scrypt/);
  assert.match(text, /# my comment/);
  assert.ok(!fs.existsSync(path.join(home, '.env')));
  assert.ok(!fs.existsSync(path.join(home, 'logins.json')));
  // the layout in between: logins in secrets.yaml
  fs.writeFileSync(secretsPath(home), 'anthropic_api_key: sk-ant-real\n# Logins, written by: pauk user add NAME\nusers:\n  tobi:\n    password: scrypt$x$y\n    budget: 20\n');
  assert.equal(loadConfig(home).apiKey, 'sk-ant-real');
  assert.deepEqual(YAML.parse(fs.readFileSync(secretsPath(home), 'utf8')), { anthropic_api_key: 'sk-ant-real' });
});

test('without a login, only pauk\'s own page may call the server', () => {
  const req = (headers: Record<string, string>) => trusted({ headers } as any);
  assert.ok(req({ host: '127.0.0.1:8642' }));                                          // curl, a typed address
  assert.ok(req({ host: 'localhost:8642', origin: 'http://localhost:8642', 'sec-fetch-site': 'same-origin' }));
  assert.ok(req({ host: '192.168.1.20:8642', 'sec-fetch-site': 'none' }));              // a phone in the LAN
  assert.ok(!req({ host: '127.0.0.1:8642', origin: 'https://evil.example' }));          // another page posting to pauk
  assert.ok(!req({ host: '127.0.0.1:8642', 'sec-fetch-site': 'cross-site' }));
  assert.ok(!req({ host: 'evil.example:8642' }));                                       // a foreign name pointed at this machine
});

test('a placeholder in .env does not overwrite a real key', () => {
  const home = tmp();
  fs.writeFileSync(configPath(home), 'format: 1\n');
  fs.writeFileSync(secretsPath(home), 'anthropic_api_key: sk-ant-mine\nusers: {}\n');
  fs.writeFileSync(path.join(home, '.env'), 'ANTHROPIC_API_KEY=sk-ant-REPLACE-ME\n');
  assert.equal(loadConfig(home).apiKey, 'sk-ant-mine');
  assert.ok(!fs.existsSync(path.join(home, '.env')));
});
