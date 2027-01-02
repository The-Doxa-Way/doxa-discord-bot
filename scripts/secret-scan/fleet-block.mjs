// The two fleet gitleaks rules (security audit 2027-01-01): supabase-secret-key and
// telegram-bot-token-bare, byte-identical to EXTRA_RULES_TOML in doxa-cns
// scripts/check-secret-leaks.mjs (the daily backstop; its check-fleet-baseline.mjs files a gap when
// a repo's copy differs). This file is the same in every fleet repo that has the rules.
//
// The block sits at the END of .gitleaks.toml, so no later [rules.allowlist] table can bind to it,
// and its sha256 is pinned below. The normal scan runs it with gitleaks' default rules, whose
// allowlist mutes every rule on lockfiles, images, vendor trees, values holding "false" or ending
// "null" and `gitleaks:allow` lines, beside the repo's own allowlist (test files, agent memory in
// some repos). So `scan` runs the two rules alone, with no allowlist and --ignore-gitleaks-allow:
//   - over the .git folder for a commit range (or all history), so a key added and removed in the
//     same PR, or in a file a .gitattributes `-diff` line hides from a work-tree scan, is seen;
//   - over the checkout (`gitleaks dir`), for the final tree.
// Files with a NUL byte stay invisible to the git pass (the dir pass still reads them in the final
// tree); files gitleaks takes for an archive or a database (SQLite, zip, PDF) are read by neither.
//
//   node scripts/secret-scan/fleet-block.mjs scan <repo> [<range>]   exit 1 on any finding
//   node scripts/secret-scan/fleet-block.mjs config <out.toml>       the two rules alone
// Both exit 1 when the block is missing from the end of .gitleaks.toml or differs from the pin.
// In a repo that keeps a .gitleaksignore, old made-up values in history are pinned there by commit
// fingerprint (git pass); a value in the tree must be removed or split ('sb_' + 'secret_...').
// Write placeholders as `sb_secret_...` or `<bot id>:<token>`, which match neither rule.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FLEET_IDS = ['supabase-secret-key', 'telegram-bot-token-bare'];
// sha256 of doxa-cns EXTRA_RULES_TOML.trim(). A change to the fleet rules changes it here, in every
// fleet repo's copy of this file, in the same change as the rules.
export const FLEET_BLOCK_SHA256 = '1a76ec436b2d389cf1dc9dd5524d289f8b3b5c55f17b3de318afffedc48db275';
const START = /(?:^|\n)\[\[rules\]\]\nid = "supabase-secret-key"\n/;

/** The block from the supabase-secret-key rule (its header at a line start) to the end of the
 *  file, trailing blank and comment lines dropped; null when there is no such rule. */
export function fleetBlock(toml) {
  const m = START.exec(toml);
  if (!m) return null;
  const from = m.index + (m[0].startsWith('\n') ? 1 : 0);
  return toml.slice(from).replace(/(?:\n[ \t]*(?:#[^\n]*)?)+$/, '').trim();
}

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** The block only when it matches the pin, else null. */
export function pinnedBlock(toml) {
  const block = fleetBlock(toml);
  return block && sha256(block) === FLEET_BLOCK_SHA256 ? block : null;
}

/** The caller's environment without GIT_* (a hook or `git rebase -x` exports GIT_DIR). */
export const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
/** cleanEnv with no global or system git config either (color.ui=always or diff.noprefix there
 *  would change the `git log -p` output gitleaks reads). */
export const isolatedEnv = () => ({ ...cleanEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });

/** Runs the two rules alone over <repo>'s .git folder (the range, or all history) and its checkout.
 *  Returns [{ pass, rule, file, line, commit }], never a value. Throws when gitleaks fails. */
export function scanFleetOnly(repo, { range = '', toml = readFileSync(join(repo, '.gitleaks.toml'), 'utf8'), bin = 'gitleaks' } = {}) {
  const block = pinnedBlock(toml);
  if (!block) throw new Error('the fleet block is missing from the end of .gitleaks.toml or differs from the pin');
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-scan-'));
  try {
    const config = join(tmp, 'fleet.toml');
    const empty = join(tmp, 'no-ignores');
    writeFileSync(config, `${block}\n`);
    writeFileSync(empty, '');
    const env = isolatedEnv();
    const gitDir = execFileSync('git', ['-C', repo, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8', env }).trim();
    const ignore = existsSync(join(repo, '.gitleaksignore')) ? resolve(repo, '.gitleaksignore') : empty;
    const common = ['--config', config, '--ignore-gitleaks-allow', '--redact', '--no-banner', '--log-level', 'error', '--exit-code', '0', '--report-format', 'json'];
    const passes = [
      ['git', [gitDir, '--gitleaks-ignore-path', ignore, ...(range ? [`--log-opts=--no-merges ${range}`] : [])]],
      ['dir', [resolve(repo), '--gitleaks-ignore-path', empty]],
    ];
    const found = [];
    for (const [pass, args] of passes) {
      const report = join(tmp, `${pass}.json`);
      const r = spawnSync(bin, [pass, ...args, ...common, '--report-path', report], { cwd: tmp, env, encoding: 'utf8' });
      if (r.error || r.status !== 0 || String(r.stderr || '').trim()) throw new Error(`gitleaks ${pass} failed (exit ${r.status})`);
      for (const f of JSON.parse(readFileSync(report, 'utf8'))) {
        found.push({ pass, rule: f.RuleID, file: f.File, line: f.StartLine, commit: String(f.Commit || '').slice(0, 12) });
      }
    }
    return found;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const invokedAsCli = () => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
};

if (invokedAsCli()) {
  const [mode, arg, range = ''] = process.argv.slice(2);
  const fail = (why) => { console.error(`fleet-block: ${why}`); process.exit(1); };
  if (mode === 'config' && arg) {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const block = pinnedBlock(readFileSync(join(root, '.gitleaks.toml'), 'utf8'));
    if (!block) fail('the fleet block is missing from the end of .gitleaks.toml or differs from the pin');
    writeFileSync(arg, `${block}\n`);
  } else if (mode === 'scan' && arg) {
    let found;
    try {
      found = scanFleetOnly(arg, { range });
    } catch (e) {
      fail(e.message);
    }
    for (const f of found) console.log(`${f.rule} ${f.file}:${f.line}${f.commit ? ` commit ${f.commit}` : ''} (${f.pass} pass)`);
    console.log(`fleet-block: ${found.length} finding(s) for the two fleet rules on every path${range ? ` in ${range}` : ' in all history'} and the checkout`);
    if (found.length) process.exit(1);
  } else {
    fail('usage: fleet-block.mjs scan <repo> [<range>] | config <out.toml>');
  }
}
