#!/usr/bin/env node
'use strict';
/**
 * flowsi assistant CLI: pair with the flowsi app on a phone and read a ledger.
 *
 *   node flowsi.js pair   [--name <label>] [--no-open] [--timeout <seconds>]
 *   node flowsi.js status
 *   node flowsi.js fetch  [--ledger <name|id>] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--out <file>]
 *   node flowsi.js submit --file <batch.json> [--ledger <name|id>] [--wait [minutes]]
 *   node flowsi.js forget [--ledger <name|id>]
 *
 * Progress goes to stderr; the last line on stdout is one JSON object.
 * State lives in ~/.flowsi (override with FLOWSI_HOME) so any session can use
 * a pairing made by another.
 */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const lib = require('./lib');

const HOME = process.env.FLOWSI_HOME || path.join(os.homedir(), '.flowsi');
const STATE_FILE = path.join(HOME, 'agent.json');
const PAIR_TTL_MS = 5 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 4000;
const REPLY_TIMEOUT_MS = 30000;
const PROBE_TIMEOUT_MS = 500;
const PROBE_CONCURRENCY = 64;

const log = (...parts) => process.stderr.write(`${parts.join(' ')}\n`);
const finish = (result, code = 0) => { process.stdout.write(`${JSON.stringify(result)}\n`); process.exit(code); };
const fail = (error, message, extra = {}) => finish({ ok: false, error, message, ...extra }, 1);

// ── Arguments and state ────────────────────────────────────────────────────

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) options[key] = true;
    else { options[key] = next; i++; }
  }
  return options;
}

function ensureHome() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
}

function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return { links: Array.isArray(parsed.links) ? parsed.links : [] };
  } catch {
    return { links: [] };
  }
}

/** The file holds signing secrets: owner-only, written atomically. */
function writePrivate(file, text) {
  ensureHome();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function saveState(state) {
  writePrivate(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

function describeLink(link, now = Date.now()) {
  return {
    ledgerId: link.ledgerId,
    ledgerName: link.ledgerName,
    phone: link.deviceName,
    canSubmit: link.scope === 'write',
    expiresAt: new Date(link.expiresAt).toISOString(),
    expired: now > link.expiresAt,
  };
}

function pickLink(state, wanted) {
  const links = state.links;
  if (links.length === 0) fail('NOT_PAIRED', 'No phone is paired yet. Run `pair` first.');
  if (wanted) {
    const match = links.filter(link => link.ledgerId === wanted || link.ledgerName === wanted);
    if (match.length === 1) return match[0];
    fail('LEDGER_NOT_FOUND', `No paired ledger matches "${wanted}".`, { links: links.map(link => describeLink(link)) });
  }
  const live = links.filter(link => Date.now() <= link.expiresAt);
  if (live.length === 1) return live[0];
  if (links.length === 1) return links[0];
  fail('LEDGER_AMBIGUOUS', 'Several ledgers are paired. Pass --ledger <name|id>.', { links: links.map(link => describeLink(link)) });
}

// ── Network helpers ────────────────────────────────────────────────────────

function lanAddresses() {
  const found = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.')) found.push(entry.address);
    }
  }
  return [...new Set(found)];
}

const plainIp = address => (address || '').replace(/^::ffff:/i, '');

/** A request/response conversation over one socket. */
function openConversation(host, port, timeoutMs = CONNECT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const feed = lib.createLineReader();
    const queue = [];
    let waiter = null;
    let closed = null;
    const settle = error => {
      closed = error;
      if (waiter) { waiter.reject(error); waiter = null; }
    };
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('UNREACHABLE')); }, timeoutMs);
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve({
        send: message => socket.write(lib.encodeMessage(message)),
        next: (waitMs = REPLY_TIMEOUT_MS) => {
          if (queue.length) return Promise.resolve(queue.shift());
          if (closed) return Promise.reject(closed);
          return new Promise((res, rej) => {
            const t = setTimeout(() => { waiter = null; rej(new Error('TIMEOUT')); }, waitMs);
            waiter = {
              resolve: message => { clearTimeout(t); res(message); },
              reject: error => { clearTimeout(t); rej(error); },
            };
          });
        },
        close: () => socket.destroy(),
      });
    });
    socket.on('data', chunk => {
      let messages;
      try { messages = feed(chunk); } catch (error) { return settle(error); }
      for (const message of messages) {
        if (waiter) { const { resolve: deliver } = waiter; waiter = null; deliver(message); }
        else queue.push(message);
      }
    });
    socket.on('error', () => { clearTimeout(timer); reject(new Error('UNREACHABLE')); settle(new Error('UNREACHABLE')); });
    socket.on('close', () => settle(new Error('UNREACHABLE')));
  });
}

/** Ask whoever listens at host:port which flowsi device it is (unauthenticated `info`). */
async function probe(host, port, timeoutMs) {
  let conversation;
  try {
    conversation = await openConversation(host, port, timeoutMs);
    conversation.send({ t: 'info' });
    const reply = await conversation.next(timeoutMs * 2);
    return reply && reply.t === 'info_ok' ? reply.deviceId : null;
  } catch {
    return null;
  } finally {
    if (conversation) conversation.close();
  }
}

/** Find the paired phone: where it was last seen, then every address on our /24s. */
async function locatePhone(link, quiet = false) {
  if (link.host && (await probe(link.host, link.port, CONNECT_TIMEOUT_MS)) === link.deviceId) return link.host;
  if (!quiet) log('Phone is not at its last address; searching the local network…');
  const candidates = [];
  for (const own of lanAddresses()) {
    const prefix = own.split('.').slice(0, 3).join('.');
    for (let last = 1; last < 255; last++) {
      const host = `${prefix}.${last}`;
      if (host !== own && host !== link.host) candidates.push(host);
    }
  }
  let found = null;
  let cursor = 0;
  const worker = async () => {
    while (!found && cursor < candidates.length) {
      const host = candidates[cursor++];
      if ((await probe(host, link.port, PROBE_TIMEOUT_MS)) === link.deviceId) found = host;
    }
  };
  await Promise.all(Array.from({ length: PROBE_CONCURRENCY }, worker));
  return found;
}

// ── pair ───────────────────────────────────────────────────────────────────

function loadQrEncoder() {
  try {
    return require('qrcode');
  } catch {
    fail('QRCODE_MISSING',
      `The "qrcode" package is needed to show the pairing code. Run: npm install --prefix "${__dirname}"`);
  }
}

function openFile(file) {
  const command = process.platform === 'darwin' ? ['open', [file]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', file]]
    : ['xdg-open', [file]];
  try {
    spawn(command[0], command[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch { /* the path is printed as well */ }
}

async function pair(options) {
  const qrcode = loadQrEncoder();
  const ips = lanAddresses();
  if (ips.length === 0) fail('NO_NETWORK', 'This computer has no local network address. Connect it to the same Wi-Fi as the phone.');

  const timeoutMs = Math.min(PAIR_TTL_MS, Math.max(30, Number(options.timeout) || PAIR_TTL_MS / 1000) * 1000);
  const session = {
    agentId: crypto.randomUUID(),
    agentName: String(options.name || os.hostname().replace(/\.local$/i, '') || 'Computer').slice(0, 60),
    token: lib.randomHex(32),
    exp: Date.now() + timeoutMs,
  };

  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', resolve);
  });
  const port = server.address().port;

  const text = JSON.stringify(lib.buildQrPayload({
    agentId: session.agentId, name: session.agentName, ips, port, token: session.token, exp: session.exp,
  }));
  const svg = await qrcode.toString(text, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 });
  const page = path.join(HOME, 'pair.html');
  // The page carries the one-time token: private, and removed when pairing ends.
  writePrivate(page, `<!doctype html><meta charset="utf-8"><title>flowsi</title>
<body style="font:16px -apple-system,system-ui,sans-serif;text-align:center;padding:32px;color:#222;background:#fff">
<h2>flowsi · 连接 AI 助手</h2>
<div style="width:340px;margin:0 auto">${svg}</div>
<p>在手机上打开 flowsi：我的 › AI › AI 助手 › 扫码连接</p>
<p style="color:#888">二维码 ${Math.round(timeoutMs / 60000)} 分钟内有效，只能使用一次。手机和这台电脑需要在同一 Wi‑Fi。</p>
</body>`);
  const cleanup = () => { try { fs.unlinkSync(page); } catch { /* already gone */ } };

  log(`Pairing code: ${page}`);
  if (!options['no-open']) openFile(page);
  try { log(await qrcode.toString(text, { type: 'terminal', small: true, errorCorrectionLevel: 'M' })); } catch { /* the page is enough */ }
  log('Waiting for the phone to scan it (flowsi › 我的 › AI › AI 助手 › 扫码连接)…');

  const timer = setTimeout(() => {
    cleanup();
    fail('PAIRING_TIMEOUT', 'Nobody scanned the code in time. Run `pair` again.');
  }, session.exp - Date.now());

  server.on('connection', socket => {
    socket.setEncoding('utf8');
    const feed = lib.createLineReader(64 * 1024);
    socket.on('error', () => {});
    socket.on('data', chunk => {
      let messages;
      try { messages = feed(chunk); } catch { return socket.destroy(); }
      for (const message of messages) {
        let accepted;
        try {
          accepted = lib.acceptPairRequest(message, session);
        } catch (error) {
          // Someone else on the network, or a stale scan: refuse and keep waiting.
          socket.end(lib.encodeMessage({ t: 'err', code: error.message === 'PAIRING_EXPIRED' ? 'PAIRING_EXPIRED' : 'PAIRING_INVALID' }));
          continue;
        }
        const link = { ...accepted.link, host: plainIp(socket.remoteAddress), pairedAt: Date.now() };
        const state = loadState();
        // One grant per (phone, ledger): a new pairing replaces the old one.
        state.links = state.links.filter(item => !(item.deviceId === link.deviceId && item.ledgerId === link.ledgerId));
        state.links.push(link);
        saveState(state);
        clearTimeout(timer);
        cleanup();
        socket.end(lib.encodeMessage(accepted.reply), () => {
          server.close();
          finish({ ok: true, paired: describeLink(link), stateFile: STATE_FILE });
        });
        return;
      }
    });
  });
}

// ── fetch ──────────────────────────────────────────────────────────────────

const RENEW_HINT = '我的 › AI › AI 助手';
const WIRE_ERRORS = {
  AUTH_FAILED: 'The phone refused the request. Access was revoked on the phone, or the two clocks differ by more than 5 minutes. Pair again if the clocks are right.',
  AGENT_EXPIRED: `Access has ended. Ask the user to renew it on the phone (${RENEW_HINT}) and try again, or run \`pair\` again.`,
  AGENT_READ_ONLY: `This assistant may only read. Ask the user to turn on 允许提交账目 on the phone (${RENEW_HINT}), then run \`submit\` again.`,
  LEDGER_CHANGED: 'The user pointed this assistant at another ledger on the phone, so a batch prepared from the previous ledger is refused. Run `fetch` again, then rebuild the batch from the new data (its "ledgerId" must be the new overview.ledger.id).',
  FORBIDDEN: 'This ledger can no longer be used (it was deleted or is no longer owned by this phone).',
};

/** One signed request and its signed answer. */
async function exchange(conversation, link, type, payload, answerType) {
  conversation.send(lib.signMessage(type, link, payload));
  const reply = await conversation.next();
  if (reply.t === 'err') {
    const error = new Error(reply.code);
    error.wire = true;
    error.detail = typeof reply.message === 'string' ? reply.message : null;
    throw error;
  }
  if (reply.t !== answerType) throw new Error('PROTOCOL');
  if (!lib.verifyMessage(reply, link)) throw new Error('BAD_SIGNATURE');
  // The phone is the authority on when access ends and what it covers: both can change there.
  if (Number.isFinite(reply.grantEndsAt)) link.expiresAt = reply.grantEndsAt;
  if (reply.scope === 'read' || reply.scope === 'write') link.scope = reply.scope;
  return reply;
}

/**
 * One page of a read. A read follows the phone: the user may have pointed this
 * assistant at another ledger there, and the answer says which ledger it is
 * about. The first page of a read (the overview) adopts that ledger; a change
 * in the middle of a read would mix two ledgers, so it aborts.
 */
async function request(conversation, link, payload) {
  const reply = await exchange(conversation, link, 'agent_export', payload, 'agent_data');
  if (reply.part !== payload.part) throw new Error('PROTOCOL');
  if (typeof reply.ledgerId === 'string' && reply.ledgerId !== link.ledgerId) {
    if (payload.part !== 'overview') throw new Error('LEDGER_SWITCHED_MIDWAY');
    link.ledgerId = reply.ledgerId;
  }
  if (typeof reply.ledgerName === 'string' && reply.ledgerName) link.ledgerName = reply.ledgerName;
  return reply;
}

/** Turn a failed conversation into the CLI's error output. Never returns. */
function failFromConversation(error, retryCommand) {
  if (error.wire) {
    const known = WIRE_ERRORS[error.message] || `The phone answered ${error.message}.`;
    fail(error.message, error.detail ? `${known} (${error.detail})` : known);
  }
  if (error.message === 'LEDGER_SWITCHED_MIDWAY') {
    fail('LEDGER_CHANGED', `The ledger was switched on the phone in the middle of the read, so nothing was saved. Run \`${retryCommand}\` again.`);
  }
  if (error.message === 'UNREACHABLE' || error.message === 'TIMEOUT') {
    fail('PHONE_UNREACHABLE', `The connection to the phone dropped. Keep flowsi open on screen until it finishes, then run \`${retryCommand}\` again.`);
  }
  fail('PROTOCOL', `Unexpected answer from the phone (${error.message}). The app may be older than this skill.`);
}

async function readPaged(conversation, link, part, filter, onProgress) {
  const rows = [];
  let offset = 0;
  for (;;) {
    const reply = await request(conversation, link, { part, offset, ...filter });
    if (!Array.isArray(reply.data)) throw new Error('PROTOCOL');
    rows.push(...reply.data);
    onProgress(rows.length);
    if (reply.nextOffset === null || reply.nextOffset === undefined) return rows;
    if (!(reply.nextOffset > offset)) throw new Error('PROTOCOL');
    offset = reply.nextOffset;
  }
}

async function fetchLedger(options) {
  const state = loadState();
  const link = pickLink(state, typeof options.ledger === 'string' ? options.ledger : null);
  // No local expiry check: the user may have renewed on the phone, and only the phone knows.

  const filter = {};
  for (const key of ['from', 'to']) {
    if (options[key] === undefined) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(options[key]))) fail('BAD_ARGUMENT', `--${key} must be YYYY-MM-DD.`);
    filter[key] = options[key];
  }

  const host = await locatePhone(link);
  if (!host) {
    fail('PHONE_UNREACHABLE',
      'Could not find the phone. Open flowsi on it, keep it on screen, and make sure it is on the same Wi-Fi as this computer with 局域网同步 turned on (我的 › 同步账本).');
  }
  if (host !== link.host) { link.host = host; saveState(state); }

  let conversation;
  try {
    conversation = await openConversation(host, link.port);
    const before = { id: link.ledgerId, name: link.ledgerName };
    const overview = (await request(conversation, link, { part: 'overview' })).data;
    // Adopted by `request` when the phone answered about another ledger.
    const ledgerChanged = link.ledgerId !== before.id
      ? { from: before, to: { id: link.ledgerId, name: link.ledgerName } }
      : null;
    if (ledgerChanged) log(`The phone now gives this assistant "${link.ledgerName}" instead of "${before.name}".`);
    log(`Reading "${overview.ledger.name}" (${overview.transactions.count} entries)…`);
    const transactions = await readPaged(conversation, link, 'transactions', filter, n => log(`  entries ${n}`));
    const links = await readPaged(conversation, link, 'links', {}, () => {});
    saveState(state);

    const out = typeof options.out === 'string'
      ? path.resolve(options.out)
      : path.join(HOME, 'data', `${link.ledgerId}.json`);
    writePrivate(out, `${JSON.stringify({ fetchedAt: new Date().toISOString(), filter, overview, transactions, links })}\n`);
    finish({
      ok: true,
      file: out,
      ledger: overview.ledger,
      counts: {
        transactions: transactions.length,
        accounts: overview.accounts.length,
        assets: overview.assets.length,
        liabilities: overview.liabilities.length,
        categories: overview.categories.length,
        links: links.length,
      },
      dateRange: transactions.length
        ? { from: transactions[0].date, to: transactions[transactions.length - 1].date }
        : null,
      accessEnds: new Date(link.expiresAt).toISOString(),
      ...(ledgerChanged ? {
        ledgerChanged,
        note: `The user switched this assistant from "${ledgerChanged.from.name}" to "${ledgerChanged.to.name}" on the phone. Everything read before is about the previous ledger: do not use it for this one, and rebuild any batch that was prepared from it.`,
      } : {}),
    });
  } catch (error) {
    failFromConversation(error, 'fetch');
  } finally {
    if (conversation) conversation.close();
  }
}

// ── submit ─────────────────────────────────────────────────────────────────

const BATCH_FORMAT = 'flowsi-record-batch';
const BATCH_MAX_ENTRIES = 500;
const WAIT_POLL_MS = 15000;
const DEFAULT_WAIT_MINUTES = 12 * 60;

/** Catch what the phone would refuse anyway, before waiting hours to be told. */
function readBatch(file) {
  let batch;
  try {
    batch = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  } catch (error) {
    fail('BAD_BATCH', `Could not read ${file} as JSON: ${error.message}`);
  }
  if (!batch || typeof batch !== 'object' || Array.isArray(batch)) fail('BAD_BATCH', 'The batch must be a JSON object.');
  if (batch.format !== BATCH_FORMAT) fail('BAD_BATCH', `"format" must be "${BATCH_FORMAT}".`);
  if (typeof batch.batchId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(batch.batchId)) {
    fail('BAD_BATCH', '"batchId" is required: 1-64 characters of letters, digits, ".", "_" or "-". Keep it the same when retrying the same input.');
  }
  // Ties the batch to the ledger its account and category names came from.
  if (typeof batch.ledgerId !== 'string' || !batch.ledgerId) {
    fail('BAD_BATCH', '"ledgerId" is required: copy overview.ledger.id from the data file the batch was prepared from.');
  }
  if (!Array.isArray(batch.entries) || batch.entries.length === 0) fail('BAD_BATCH', '"entries" must be a non-empty array.');
  if (batch.entries.length > BATCH_MAX_ENTRIES) fail('BAD_BATCH', `At most ${BATCH_MAX_ENTRIES} entries per batch; split it into several files with different batchIds.`);
  const tempIds = batch.entries.map((entry, index) => (entry && typeof entry.tempId === 'string' && entry.tempId.trim() ? entry.tempId.trim() : String(index + 1)));
  if (new Set(tempIds).size !== tempIds.length) fail('BAD_BATCH', 'Every entry needs a "tempId" that is unique within the batch.');
  const notTransactions = batch.entries.filter(entry => !entry || entry.type !== 'transaction').length;
  if (notTransactions > 0) fail('BAD_BATCH', `${notTransactions} entries are not transactions. Only "type": "transaction" can be submitted.`);
  return batch;
}

async function submit(options) {
  if (typeof options.file !== 'string') fail('USAGE', 'Usage: flowsi.js submit --file <batch.json> [--ledger <name|id>] [--wait [minutes]]');
  const batch = readBatch(options.file);
  const state = loadState();
  // The batch names its ledger; that picks the pairing unless --ledger insists.
  const link = typeof options.ledger === 'string'
    ? pickLink(state, options.ledger)
    : state.links.find(item => item.ledgerId === batch.ledgerId) || pickLink(state, null);
  if (link.ledgerId !== batch.ledgerId) {
    fail('LEDGER_CHANGED',
      `This batch was prepared for another ledger than the one this assistant reads now ("${link.ledgerName}"). Run \`fetch\` again and rebuild the batch from that data; its "ledgerId" must be the new overview.ledger.id.`);
  }

  // --wait: the phone is locked or away; deliver when flowsi is opened again.
  const waitMinutes = options.wait === undefined ? 0
    : options.wait === true ? DEFAULT_WAIT_MINUTES
    : Math.max(1, Number(options.wait) || DEFAULT_WAIT_MINUTES);
  const deadline = Date.now() + waitMinutes * 60000;
  let host = await locatePhone(link);
  if (!host && waitMinutes > 0) log(`Phone not reachable. Waiting up to ${waitMinutes} minutes for flowsi to be opened…`);
  while (!host && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, WAIT_POLL_MS));
    host = await locatePhone(link, true);
  }
  if (!host) {
    fail('PHONE_UNREACHABLE', waitMinutes > 0
      ? 'The phone did not come online in time. Nothing was submitted; run `submit` again when flowsi is open.'
      : 'Could not find the phone. Open flowsi on it and keep it on screen, or run `submit` with --wait to deliver when it is next opened.');
  }
  if (host !== link.host) link.host = host;

  let conversation;
  try {
    conversation = await openConversation(host, link.port);
    const reply = await exchange(conversation, link, 'agent_drafts', { batch }, 'agent_drafts_ok');
    saveState(state);
    finish({
      ok: true,
      ledgerName: link.ledgerName,
      batchId: reply.batchId,
      added: reply.added,
      duplicate: reply.duplicate,
      skipped: reply.skipped,
      needsReview: reply.needsReview,
      possibleDuplicates: reply.possibleDuplicates,
      warnings: reply.warnings,
      next: reply.duplicate
        ? 'This batch was already delivered; nothing was added.'
        : 'The entries are in 待提交 on the phone. Nothing is booked until the user confirms them there.',
    });
  } catch (error) {
    saveState(state);
    failFromConversation(error, 'submit');
  } finally {
    if (conversation) conversation.close();
  }
}

// ── status / forget ────────────────────────────────────────────────────────

function status() {
  const state = loadState();
  finish({ ok: true, stateFile: STATE_FILE, links: state.links.map(link => describeLink(link)) });
}

function forget(options) {
  const state = loadState();
  const wanted = typeof options.ledger === 'string' ? options.ledger : null;
  const keep = wanted ? state.links.filter(link => link.ledgerId !== wanted && link.ledgerName !== wanted) : [];
  const removed = state.links.length - keep.length;
  saveState({ links: keep });
  finish({ ok: true, removed, note: 'This only forgets the pairing on this computer. Revoke it on the phone too: 我的 › AI › AI 助手.' });
}

// ── main ───────────────────────────────────────────────────────────────────

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const options = parseArgs(rest);
  switch (command) {
    case 'pair': return pair(options);
    case 'fetch': return fetchLedger(options);
    case 'submit': return submit(options);
    case 'status': return status();
    case 'forget': return forget(options);
    default:
      fail('USAGE', 'Usage: flowsi.js <pair|status|fetch|submit|forget> [options]');
  }
}

if (require.main === module) {
  main().catch(error => fail('INTERNAL', error && error.message ? error.message : String(error)));
}
