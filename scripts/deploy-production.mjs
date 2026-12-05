import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { parse, stringify } from 'smol-toml';

const settings = JSON.parse(process.env.PVUV_DEPLOY_CONFIG || '{}');
const dryRun = process.argv.includes('--dry-run');
const workers = ['consumer', 'ingest', 'api', 'console', 'cron'];
const hosts = { console: settings.consoleHost, ingest: settings.ingestHost, api: settings.apiHost };
for (const id of [settings.accountId, settings.blocklistId, settings.siteConfigId]) {
  if (!/^[0-9a-f]{32}$/i.test(id || '')) throw new Error('Invalid Cloudflare account or namespace ID');
}
if (!/^[0-9a-f-]{36}$/i.test(settings.d1Id || '')) throw new Error('Invalid D1 database ID');
if (!settings.adminEmail?.includes('@')) throw new Error('Configure an administrator email');
for (const host of Object.values(hosts)) {
  if (!host?.endsWith('.' + settings.domain) || !/^[a-z0-9-]+$/.test(host.slice(0, -(settings.domain.length + 1)))) {
    throw new Error('Each Worker hostname must be a subdomain of the deployment zone');
  }
}
if (new Set(Object.values(hosts)).size !== 3) throw new Error('Configure three distinct Worker hostnames');
if (!dryRun && !process.env.PVUV_HMAC_KEY) throw new Error('Set PVUV_HMAC_KEY from the deployment secret store');

const wrangler = resolve('node_modules/wrangler/bin/wrangler.js');
const workspace = mkdtempSync(resolve(tmpdir(), 'pvuv-production-'));

function node(args, { input, capture = false } = {}) {
  const processResult = spawnSync(process.execPath, args, {
    input, encoding: 'utf8',
    stdio: [input === undefined ? 'ignore' : 'pipe', capture ? 'pipe' : 'inherit', 'inherit'],
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  if (processResult.error) throw processResult.error;
  if (processResult.status !== 0) throw new Error('Failed: ' + args.slice(0, 3).join(' '));
  return processResult.stdout;
}

function configPath(worker) {
  const dir = worker ? 'workers/' + worker : '.';
  const config = parse(readFileSync(resolve(dir, 'wrangler.toml'), 'utf8'));
  config.account_id = settings.accountId;
  config.workers_dev = false;
  config.preview_urls = false;
  config.keep_vars = true;
  for (const db of config.d1_databases) {
    db.database_id = settings.d1Id;
    if (db.migrations_dir) db.migrations_dir = resolve(dir, db.migrations_dir);
  }
  if (config.main) config.main = resolve(dir, config.main);
  if (hosts[worker]) config.routes = [{ pattern: hosts[worker], custom_domain: true }];
  for (const ns of config.kv_namespaces || []) {
    ns.id = { BLOCKLIST: settings.blocklistId, SITE_CONFIG: settings.siteConfigId }[ns.binding];
    if (!ns.id) throw new Error('Unconfigured namespace: ' + ns.binding);
  }
  if (worker === 'console') {
    config.vars.ADMIN_EMAILS = settings.adminEmail;
    config.vars.INGEST_HOST = settings.ingestHost;
    delete config.vars.GOOGLE_CLIENT_ID;
    delete config.vars.GITHUB_CLIENT_ID;
    if (process.env.PVUV_GITHUB_CLIENT_ID) config.vars.GITHUB_CLIENT_ID = process.env.PVUV_GITHUB_CLIENT_ID;
    config.assets.directory = resolve(workspace, 'console-assets');
  }
  const filename = resolve(workspace, (worker || 'database') + '.toml');
  writeFileSync(filename, stringify(config));
  return filename;
}

function installNewSecrets(worker, filename) {
  if (!['ingest', 'api', 'console'].includes(worker)) return;
  const secrets = { HMAC_KEY: process.env.PVUV_HMAC_KEY };
  if (worker === 'console' && process.env.PVUV_GITHUB_CLIENT_SECRET) {
    secrets.GITHUB_CLIENT_SECRET = process.env.PVUV_GITHUB_CLIENT_SECRET;
  }
  const configured = JSON.parse(node([wrangler, 'secret', 'list', '-c', filename], { capture: true }));
  for (const [name, value] of Object.entries(secrets)) {
    if (configured.some((secret) => secret.name === name)) continue;
    node([wrangler, 'secret', 'put', name, '-c', filename], { input: value + '\n' });
  }
}

try {
  cpSync('workers/console/public', resolve(workspace, 'console-assets'), { recursive: true });
  node(['sdk/build.mjs', resolve(workspace, 'console-assets/f.js')]);
  if (!dryRun) {
    node([wrangler, 'd1', 'migrations', 'apply', 'pvuv-db', '--remote', '-c', configPath()]);
  }
  for (const worker of workers) {
    console.log('Deploying or validating ' + worker);
    const filename = configPath(worker);
    const args = [wrangler, 'deploy', '-c', filename];
    if (dryRun) args.push('--dry-run', '--outdir', resolve(workspace, worker));
    node(args);
    if (!dryRun) installNewSecrets(worker, filename);
  }
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
