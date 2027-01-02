// The two fleet gitleaks rules (security audit 2027-01-01) end .gitleaks.toml exactly as the
// doxa-cns daily backstop holds them (scripts/check-secret-leaks.mjs EXTRA_RULES_TOML; the pin is
// in fleet-block.mjs), and they fire: a Supabase sb_secret_ key, also right after an escape letter,
// and a bare Telegram bot token, also in the Bot API URL form (bot<id>:AA...), with no "telegram"
// word near either. fleet-block.mjs's fleet-only scan also flags them where the normal scan is
// muted: lockfiles, test files, agent memory, `gitleaks:allow` lines, a `-diff` file, and a key
// added and then removed. The secret-scan workflow runs this file with gitleaks installed and
// SECRET_SCAN_REQUIRE_GITLEAKS=1, so the end-to-end tests cannot skip there. Temp repos run with no
// GIT_* variable and no global or system git config, so a run inside a hook, `git rebase -x` or an
// alias never touches the real repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FLEET_BLOCK_SHA256, FLEET_IDS, cleanEnv, fleetBlock, isolatedEnv, pinnedBlock, scanFleetOnly, sha256 } from './fleet-block.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CONFIG = join(ROOT, '.gitleaks.toml');
const TOML = readFileSync(CONFIG, 'utf8');
const CLI = fileURLToPath(new URL('./fleet-block.mjs', import.meta.url));
const block = fleetBlock(TOML) || '';
const rules = Object.fromEntries(
  [...block.matchAll(/^id = "([^"]+)"\n[^\n]*\nregex = '''([^']+)'''/gm)].map(([, id, re]) => [id, re]),
);
const isolated = isolatedEnv;

// Fake values are made at run time from random pieces, so no scanner reads a whole one in this file.
const ABC = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const rnd = (n) => Array.from(randomBytes(n), (b) => ABC[b % ABC.length]).join('');
const sbKey = () => ['sb', 'secret', rnd(31)].join('_');
const botToken = (id = String(randomInt(10 ** 8, 10 ** 10))) => `${id}:${'A'.repeat(2)}${rnd(33)}`;
const REDACTED = '[REDACTED 2027-01-01: rotate, see security audit] (the key started sb_secret_)';

test('.gitleaks.toml ends with the pinned fleet block, and defines each fleet rule once', () => {
  assert.ok(block, 'the fleet block (supabase-secret-key, then telegram-bot-token-bare) is missing');
  // fleetBlock reads to the end of the file, so a table added after the block (a [rules.allowlist]
  // that would bind to the Telegram rule, another rule) changes the hash too.
  assert.equal(sha256(block), FLEET_BLOCK_SHA256, 'the block differs from the pinned fleet hash (doxa-cns EXTRA_RULES_TOML), or something follows it');
  assert.equal(pinnedBlock(TOML), block);
  // In any quoting: gitleaks keeps the last rule of a repeated id, so a second one would replace it.
  for (const id of FLEET_IDS) {
    const ids = TOML.match(new RegExp(`^[ \\t]*id[ \\t]*=[ \\t]*(["'])${id}\\1`, 'gm')) || [];
    assert.equal(ids.length, 1, `${id} is defined once`);
  }
  assert.match(TOML, /^\[extend\]\n(?:#[^\n]*\n)*useDefault = true$/m, "gitleaks' default rules stay on");
});

test('fleetBlock needs the rule header at a line start: a commented-out header is no block', () => {
  assert.equal(fleetBlock(`# [[rules]]\nid = "supabase-secret-key"\nregex = '''x'''\n`), null);
  assert.equal(pinnedBlock(`${block}\n\n[rules.allowlist]\npaths = ['''^x/''']\n`), null, 'a table after the block');
  assert.equal(pinnedBlock(`[extend]\nuseDefault = true\n\n${block}\n\n# a note\n`), block, 'trailing comments are fine');
});

test('the config command works through a symlinked path; an unknown command exits 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-cli-'));
  try {
    const link = join(dir, 'link.mjs');
    symlinkSync(CLI, link);
    const out = join(dir, 'fleet.toml');
    const r = spawnSync(process.execPath, [link, 'config', out], { encoding: 'utf8', env: cleanEnv() });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(out, 'utf8').trim(), block);
    const bad = spawnSync(process.execPath, [CLI, 'nonsense'], { encoding: 'utf8', env: cleanEnv() });
    assert.equal(bad.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanFleetOnly refuses a block that differs from the pin, and a gitleaks that fails', () => {
  assert.throws(() => scanFleetOnly(ROOT, { toml: `${TOML}\n[rules.allowlist]\npaths = ['''^x/''']\n` }), /differs from the pin/);
  assert.throws(() => scanFleetOnly(ROOT, { bin: 'false' }), /gitleaks git failed/);
});

// Runs without gitleaks: the two regexes are plain RE2 that JS reads the same way.
test('the rule regexes catch each leaked shape and its variants, not a redaction marker or a placeholder', () => {
  assert.deepEqual(Object.keys(rules).sort(), [...FLEET_IDS].sort());
  const sb = new RegExp(rules['supabase-secret-key']);
  const tg = new RegExp(rules['telegram-bot-token-bare']);
  for (const s of [`- \`${sbKey()}\` (service_role)`, `{"t":"keys:\\n${sbKey()}"}`, `X_${sbKey()}`]) assert.ok(sb.test(s), 'sb_secret_ form');
  assert.ok(!sb.test(REDACTED) && !sb.test(`'${['sb', 'secret', 'x'].join('_')}'`) && !sb.test(`${['sb', 'secret', ''].join('_')}...`));
  for (const id of ['8123456789', '10123456789', '1234567']) {
    assert.ok(tg.test(`{ "botToken": "${botToken(id)}" }`), `bare id of ${id.length} digits`);
    assert.ok(tg.test(`https://api.example.org/bot${botToken(id)}/sendMessage`), `URL form, ${id.length} digits`);
  }
  assert.ok(!tg.test('rotate the bot token with BotFather /revoke') && !tg.test('<bot id>:<token>'));
});

const hasGitleaks = spawnSync('gitleaks', ['version'], { env: cleanEnv() }).status === 0;
const skip = !hasGitleaks && process.env.SECRET_SCAN_REQUIRE_GITLEAKS !== '1' && 'gitleaks not installed';

/** A new repo in a private temp dir with one commit per entry of `commits` (path -> text, or null
 *  to delete). Returns { root, repo, base } (base: the empty first commit). */
function makeRepo(commits) {
  const root = mkdtempSync(join(tmpdir(), 'fleet-rules-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe', env: isolated() });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '--no-verify', '-m', 'base');
  const base = String(git('rev-parse', 'HEAD')).trim();
  for (const files of commits) {
    for (const [name, text] of Object.entries(files)) {
      const p = join(repo, name);
      if (text === null) rmSync(p);
      else {
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, text);
      }
    }
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'fake values');
  }
  return { root, repo, base };
}

/** Rule ids gitleaks finds per file with `config`, as the PR scan runs it (`gitleaks git <repo>`). */
function scanWithConfig(repo, root, config) {
  const report = join(root, 'report.json');
  const empty = join(root, 'no-ignores');
  writeFileSync(empty, '');
  execFileSync('gitleaks', ['git', repo, '--config', config, '--gitleaks-ignore-path', empty, '--redact', '--no-banner', '--log-level', 'error',
    '--exit-code', '0', '--report-format', 'json', '--report-path', report], { stdio: 'pipe', cwd: root, env: isolated() });
  const found = {};
  for (const f of JSON.parse(readFileSync(report, 'utf8'))) (found[f.File] ||= new Set()).add(f.RuleID);
  return found;
}

test('end to end: gitleaks with this .gitleaks.toml flags each shape in a commit', { skip }, () => {
  const { root, repo } = makeRepo([{
    'memory.md': `- service key: \`${sbKey()}\`\n`,
    'notes.json': `{"t":"keys:\\n${sbKey()}"}\n`,
    'bot.json': `{ "botToken": "${botToken()}" }\n`,
    'deploy.sh': `curl -s https://api.example.org/bot${botToken()}/sendMessage\n`,
    'redacted.md': `${REDACTED}\n`,
  }]);
  try {
    const found = scanWithConfig(repo, root, CONFIG);
    const has = (file, rule) => found[file]?.has(rule) || false;
    assert.ok(has('memory.md', 'supabase-secret-key'), 'sb_secret_ key');
    assert.ok(has('notes.json', 'supabase-secret-key'), 'sb_secret_ key after an escape letter');
    assert.ok(has('bot.json', 'telegram-bot-token-bare'), 'bare bot token');
    assert.ok(has('deploy.sh', 'telegram-bot-token-bare'), 'bot token in the Bot API URL form');
    assert.equal(found['redacted.md'], undefined, 'a redaction marker is not a finding');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('end to end: the fleet-only scan flags keys wherever the normal scan is muted', { skip }, () => {
  const { root, repo, base } = makeRepo([
    {
      '.gitleaks.toml': `[extend]\nuseDefault = true\n\n${block}\n`,
      '.gitattributes': 'notes/** -diff\n',
      'package-lock.json': `{ "resolved": "${sbKey()}" }\n`,
      '.knowledge-graph/pending/Note-abc.json': `{"o":"key ${sbKey()}"}\n`,
      'src/__tests__/bot.test.ts': `const T = '${botToken()}';\n`,
      'allowed.md': `token ${botToken()} # gitleaks:allow\n`,
      'notes/keys.md': `${sbKey()}\n`,
      'nul.bin': `x\u0000y\n${sbKey()}\n`,
    },
    { 'notes/keys.md': null },
  ]);
  try {
    const found = scanFleetOnly(repo, { range: `${base}..HEAD` });
    const by = (pass, file, rule) => found.some((f) => f.pass === pass && f.file.endsWith(file) && f.rule === rule);
    for (const pass of ['git', 'dir']) {
      assert.ok(by(pass, 'package-lock.json', 'supabase-secret-key'), `${pass}: a lockfile`);
      assert.ok(by(pass, '.knowledge-graph/pending/Note-abc.json', 'supabase-secret-key'), `${pass}: agent memory`);
      assert.ok(by(pass, 'src/__tests__/bot.test.ts', 'telegram-bot-token-bare'), `${pass}: a test file`);
      assert.ok(by(pass, 'allowed.md', 'telegram-bot-token-bare'), `${pass}: a gitleaks:allow line`);
    }
    assert.ok(by('git', 'notes/keys.md', 'supabase-secret-key'), 'git: a -diff file, added and then removed');
    assert.ok(by('dir', 'nul.bin', 'supabase-secret-key'), 'dir: a file with a NUL byte');
    // With no range the git pass reads every ref (the weekly run): a key on a branch HEAD does not
    // contain, and the -diff key added then removed, are both found.
    const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe', env: isolated() });
    const head = String(git('rev-parse', '--abbrev-ref', 'HEAD')).trim();
    git('checkout', '-q', '-b', 'side');
    writeFileSync(join(repo, 'side.md'), `${botToken()}\n`);
    git('add', 'side.md');
    git('commit', '-q', '--no-verify', '-m', 'side');
    git('checkout', '-q', head);
    const all = scanFleetOnly(repo);
    const inAll = (file, rule) => all.some((f) => f.pass === 'git' && f.file.endsWith(file) && f.rule === rule);
    assert.ok(inAll('side.md', 'telegram-bot-token-bare'), 'git, all refs: a key on a branch HEAD does not contain');
    assert.ok(inAll('notes/keys.md', 'supabase-secret-key'), 'git, all refs: the -diff key added then removed');
    // The CLI the workflow runs: exit 1 on a finding, and never a value in its output.
    const cli = spawnSync(process.execPath, [CLI, 'scan', repo, `${base}..HEAD`], { encoding: 'utf8', env: cleanEnv() });
    assert.equal(cli.status, 1, cli.stderr);
    assert.match(cli.stdout, /supabase-secret-key .*package-lock\.json/);
    assert.ok(!/sb_secret_[A-Za-z0-9_-]{20,}|[0-9]{5,16}:AA[A-Za-z0-9_-]{30,}/.test(cli.stdout + cli.stderr), 'no value in the output');
    assert.ok(!found.some((f) => f.file.endsWith('.gitleaks.toml')), 'the config itself is no finding');
    const clean = makeRepo([{ 'a.md': `${REDACTED}\n`, '.gitleaks.toml': `[extend]\nuseDefault = true\n\n${block}\n` }]);
    try {
      assert.deepEqual(scanFleetOnly(clean.repo, { range: `${clean.base}..HEAD` }), []);
      const ok = spawnSync(process.execPath, [CLI, 'scan', clean.repo], { encoding: 'utf8', env: cleanEnv() });
      assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    } finally {
      rmSync(clean.root, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a caller GIT_DIR (a hook, git rebase -x) never reaches the real repo', { skip }, () => {
  const decoy = mkdtempSync(join(tmpdir(), 'fleet-decoy-'));
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  let made = null;
  try {
    execFileSync('git', ['init', '-q', decoy], { stdio: 'pipe', env: isolated() });
    process.env.GIT_DIR = join(decoy, '.git');
    process.env.GIT_WORK_TREE = decoy;
    made = makeRepo([{ 'bot.json': `{ "botToken": "${botToken()}" }\n` }]);
    const found = scanWithConfig(made.repo, made.root, CONFIG);
    assert.ok(found['bot.json']?.has('telegram-bot-token-bare'), 'the scan read the temp repo, not the decoy');
    assert.notEqual(spawnSync('git', ['-C', decoy, 'rev-parse', '--verify', '-q', 'HEAD'], { env: isolated() }).status, 0, 'the decoy repo got a commit');
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(decoy, { recursive: true, force: true });
    if (made) rmSync(made.root, { recursive: true, force: true });
    assert.ok(!existsSync(decoy));
  }
});
