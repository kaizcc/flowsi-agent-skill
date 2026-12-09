'use strict';
/**
 * Wire format shared with the flowsi app (src/sync/protocol.ts). Every helper
 * here has a twin there; __tests__/agent-link.test.ts checks they agree.
 * Plain Node, no dependencies.
 */
const crypto = require('crypto');

const PROTOCOL_VERSION = 2;
const QR_VERSION = 1;
const MAX_SKEW_MS = 5 * 60 * 1000;

/** Same key order on both sides, so a signature never depends on it. */
function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

/** HMAC-SHA256, hex key and hex digest, as the app computes it. */
function hmacHex(secretHex, message) {
  return crypto.createHmac('sha256', Buffer.from(secretHex, 'hex')).update(message, 'utf8').digest('hex');
}

function randomHex(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

function sameHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// ── Pairing ────────────────────────────────────────────────────────────────

function pairProofInput({ agentId, deviceId, deviceName, ledgerId, port, expiresAt, scope }) {
  return stableJson({ v: 1, purpose: 'agent-pair', agentId, deviceId, deviceName, ledgerId, port, expiresAt, scope });
}

function pairOkProofInput(agentId, deviceId) {
  return stableJson({ v: 1, purpose: 'agent-pair-ok', agentId, deviceId });
}

function secretInput(agentId, deviceId, ledgerId) {
  return stableJson({ v: 1, purpose: 'agent-secret', agentId, deviceId, ledgerId });
}

function buildQrPayload({ agentId, name, ips, port, token, exp }) {
  return { app: 'flowsi-agent', v: QR_VERSION, agentId, name, ips, port, token, exp };
}

/**
 * Check the phone's `agent_pair` message against the token we showed.
 * Returns the reply to send and the link to store, or throws a wire error code.
 */
function acceptPairRequest(message, { agentId, agentName, token, exp, now = Date.now() }) {
  if (!message || message.t !== 'agent_pair' || message.agentId !== agentId) throw new Error('PAIRING_INVALID');
  if (now > exp) throw new Error('PAIRING_EXPIRED');
  const fields = {
    agentId,
    deviceId: message.deviceId,
    deviceName: message.deviceName,
    ledgerId: message.ledgerId,
    port: message.port,
    expiresAt: message.expiresAt,
    scope: message.scope,
  };
  if (typeof fields.deviceId !== 'string' || typeof fields.ledgerId !== 'string' ||
      !Number.isInteger(fields.port) || typeof fields.expiresAt !== 'number' ||
      (fields.scope !== 'read' && fields.scope !== 'write')) {
    throw new Error('PAIRING_INVALID');
  }
  if (!sameHex(message.proof, hmacHex(token, pairProofInput(fields)))) throw new Error('PAIRING_INVALID');
  return {
    reply: {
      t: 'agent_pair_ok',
      agentId,
      agentName,
      proof: hmacHex(token, pairOkProofInput(agentId, fields.deviceId)),
    },
    link: {
      agentId,
      deviceId: fields.deviceId,
      deviceName: fields.deviceName,
      ledgerId: fields.ledgerId,
      ledgerName: typeof message.ledgerName === 'string' ? message.ledgerName : fields.ledgerId,
      port: fields.port,
      expiresAt: fields.expiresAt,
      scope: fields.scope,
      secret: hmacHex(token, secretInput(agentId, fields.deviceId, fields.ledgerId)),
    },
  };
}

// ── Signed messages ────────────────────────────────────────────────────────

/** A request the phone will accept: every field except `mac` is signed. */
function signMessage(t, link, payload = {}, now = Date.now()) {
  const base = { deviceId: link.agentId, ledgerId: link.ledgerId, ts: now, nonce: crypto.randomUUID() };
  const mac = hmacHex(link.secret, stableJson({ t, ...payload, ...base }));
  return { t, ...payload, ...base, mac };
}

/** True when `message` was signed with the link's secret and is fresh. */
function verifyMessage(message, link, now = Date.now()) {
  if (!message || !message.mac || !message.nonce || !message.ts) return false;
  if (Math.abs(now - message.ts) > MAX_SKEW_MS) return false;
  const { mac, ...unsigned } = message;
  return sameHex(mac, hmacHex(link.secret, stableJson(unsigned)));
}

// ── Framing: one JSON object per line, non-ASCII escaped ───────────────────

function encodeMessage(message) {
  const json = JSON.stringify(message).replace(
    /[\u0080-￿]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return `${json}\n`;
}

/** Feed socket chunks, get whole parsed messages back. */
function createLineReader(maxBytes = 8 * 1024 * 1024) {
  let buffer = '';
  return function feed(chunk) {
    buffer += chunk;
    if (buffer.length > maxBytes) { buffer = ''; throw new Error('message exceeds size limit'); }
    const messages = [];
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) messages.push(JSON.parse(line));
      index = buffer.indexOf('\n');
    }
    return messages;
  };
}

module.exports = {
  PROTOCOL_VERSION,
  QR_VERSION,
  MAX_SKEW_MS,
  stableJson,
  hmacHex,
  randomHex,
  pairProofInput,
  pairOkProofInput,
  secretInput,
  buildQrPayload,
  acceptPairRequest,
  signMessage,
  verifyMessage,
  encodeMessage,
  createLineReader,
};
