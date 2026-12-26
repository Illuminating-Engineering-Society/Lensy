/**
 * Partner API credentials and identifiers: everything that is pure computation
 * (no D1), so it can be tested without a database.
 *
 * A key is `lens_sk_live_<keyId>_<secret>`. The keyId is public — it is how the
 * row is found and what staff read out on the phone; the secret is 32 random
 * bytes. Only the SHA-256 of the whole token is stored. A plain hash is enough
 * (no salt, no slow KDF) because the secret is 256 bits of randomness, not a
 * password someone chose.
 */

import { sha256Hex } from './cache';
import type { DisclosureKind } from './partner-types';

export { sha256Hex };

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const KEY_PATTERN = /^lens_sk_live_([a-z2-7]{10})_([0-9a-f]{64})$/;

function toHex(bytes: Uint8Array): string {
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

function randomHex(bytes: number): string {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** 256 is a multiple of 32, so the mask introduces no bias. */
function randomBase32(length: number): string {
  return [...crypto.getRandomValues(new Uint8Array(length))].map(b => BASE32[b & 31]).join('');
}

export const newPartnerId = (): string => `ptn_${randomBase32(12)}`;
export const newRequestId = (): string => `req_${randomHex(12)}`;
export const newIdSalt = (): string => randomHex(32);

// ─── Keys ─────────────────────────────────────────────────────────────────────

export interface GeneratedKey {
  keyId: string;
  secret: string;
  /** The whole credential. Shown once, at issue; never stored or logged. */
  token: string;
}

export function generateKey(): GeneratedKey {
  const keyId = randomBase32(10);
  const secret = randomHex(32);
  return { keyId, secret, token: `lens_sk_live_${keyId}_${secret}` };
}

/** Strict on purpose: anything else is refused before it can cost a D1 read. */
export function parseKey(token: unknown): { keyId: string; secret: string } | null {
  if (typeof token !== 'string') return null;
  const match = KEY_PATTERN.exec(token);
  return match ? { keyId: match[1], secret: match[2] } : null;
}

/** What partner_keys.key_hash holds: SHA-256 hex of the whole token. */
export function hashKey(token: string): Promise<string> {
  return sha256Hex(token);
}

/**
 * Compare two hex digests without stopping at the first difference. Length is
 * not secret (both are SHA-256), and an empty value never matches: a row with a
 * blank hash must not be openable.
 */
export function constantTimeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length === 0 || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ─── Per-partner HMAC identifiers ─────────────────────────────────────────────

async function hmacSha256(key: string, message: string): Promise<Uint8Array> {
  // Partners' rows are created with a salt; without one every id would be
  // computable by anyone, so refuse rather than sign with an empty key.
  if (!key) throw new Error('partner id salt is missing');
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(message)));
}

/**
 * The record_id / passage_id a partner sees. Application codes are sequential
 * ("RP1020_0042") and would invite enumeration; this is stable for one partner
 * and meaningless to another.
 */
export async function opaqueRecordId(
  idSalt: string, kind: DisclosureKind, recordKey: string,
): Promise<string> {
  const mac = await hmacSha256(idSalt, `${kind}\0${recordKey}`);
  const base64url = btoa(String.fromCharCode(...mac)).replace(/\+/g, '-').replace(/\//g, '_');
  return `rec_${base64url.slice(0, 22)}`;
}

/**
 * X-End-User as stored: 32 hex characters, keyed per partner so the same person
 * at two partners cannot be matched. Blank → null.
 */
export async function hashEndUser(
  idSalt: string, value: string | null | undefined,
): Promise<string | null> {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return null;
  // The prefix keeps this apart from opaqueRecordId, which shares the salt.
  return toHex(await hmacSha256(idSalt, `end_user\0${trimmed}`)).slice(0, 32);
}

// ─── IP allowlists ────────────────────────────────────────────────────────────

function parseIPv4(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    // No leading zeros: "010" is 10 to some parsers and 8 to others.
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    bytes.push(n);
  }
  return bytes;
}

function parseIPv6(text: string): number[] | null {
  let source = text;
  // A dotted tail (::ffff:192.0.2.1) is the last two groups written as IPv4.
  if (source.includes('.')) {
    const cut = source.lastIndexOf(':');
    const v4 = cut === -1 ? null : parseIPv4(source.slice(cut + 1));
    if (!v4) return null;
    const group = (hi: number, lo: number) => ((hi << 8) | lo).toString(16);
    source = `${source.slice(0, cut + 1)}${group(v4[0], v4[1])}:${group(v4[2], v4[3])}`;
  }

  const halves = source.split('::');
  if (halves.length > 2) return null;
  const groups = (half: string): string[] => (half === '' ? [] : half.split(':'));
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;

  const bytes: number[] = [];
  for (const g of [...head, ...Array<string>(missing).fill('0'), ...tail]) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const n = Number.parseInt(g, 16);
    bytes.push(n >> 8, n & 0xff);
  }
  return bytes;
}

function parseIp(text: string): number[] | null {
  return text.includes(':') ? parseIPv6(text) : parseIPv4(text);
}

function isMappedV4(bytes: number[]): boolean {
  return bytes.length === 16
    && bytes.slice(0, 10).every(b => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
}

/** "10.0.0.0/8", "2001:db8::/32", or a bare address (= /32, /128). null when malformed. */
function parseCidr(entry: unknown): { bytes: number[]; prefix: number } | null {
  if (typeof entry !== 'string') return null;
  const [address, prefixText, ...rest] = entry.trim().split('/');
  if (rest.length > 0) return null;
  const bytes = parseIp(address);
  if (!bytes) return null;
  const bits = bytes.length * 8;
  if (prefixText === undefined) return normalizeMapped(bytes, bits);
  if (!/^(0|[1-9]\d{0,2})$/.test(prefixText)) return null;
  const prefix = Number(prefixText);
  return prefix > bits ? null : normalizeMapped(bytes, prefix);
}

/** An IPv4-mapped IPv6 range is an IPv4 range, however it was written. */
function normalizeMapped(bytes: number[], prefix: number): { bytes: number[]; prefix: number } {
  return isMappedV4(bytes) && prefix >= 96
    ? { bytes: bytes.slice(12), prefix: prefix - 96 }
    : { bytes, prefix };
}

/** For validating what staff type into the allowlist. */
export function isValidCidr(entry: unknown): boolean {
  return parseCidr(entry) !== null;
}

/**
 * May this address call? An empty or null list allows any address. With a list,
 * everything doubtful is a refusal: a missing or unreadable address, and a
 * malformed entry, which simply never matches — so a list of nothing but typos
 * blocks everyone instead of admitting everyone.
 */
export function ipInCidrList(
  ip: string | null | undefined, list: readonly string[] | null | undefined,
): boolean {
  if (!list || list.length === 0) return true;
  const parsed = parseIp(String(ip ?? '').trim());
  if (!parsed) return false;
  const address = normalizeMapped(parsed, parsed.length * 8).bytes;

  return list.some(entry => {
    const range = parseCidr(entry);
    if (!range || range.bytes.length !== address.length) return false;
    for (let bit = 0; bit < range.prefix; bit += 8) {
      const i = bit / 8;
      const kept = Math.min(8, range.prefix - bit);
      const mask = (0xff << (8 - kept)) & 0xff;
      if ((address[i] & mask) !== (range.bytes[i] & mask)) return false;
    }
    return true;
  });
}
