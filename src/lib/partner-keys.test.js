import { describe, it, expect } from 'vitest';
import {
  constantTimeEqualHex, generateKey, hashEndUser, hashKey, ipInCidrList, isValidCidr, newIdSalt,
  newPartnerId, newRequestId, opaqueRecordId, parseKey,
} from './partner-keys';

const HEX64 = 'ab'.repeat(32);

describe('key generation and parsing', () => {
  it('issues tokens in the documented shape, which parse back to their parts', () => {
    const { keyId, secret, token } = generateKey();
    expect(token).toMatch(/^lens_sk_live_[a-z2-7]{10}_[0-9a-f]{64}$/);
    expect(parseKey(token)).toEqual({ keyId, secret });
  });

  it('never issues the same key or id twice', () => {
    for (const make of [() => generateKey().token, newPartnerId, newRequestId, newIdSalt]) {
      expect(new Set(Array.from({ length: 200 }, make)).size).toBe(200);
    }
  });

  it('shapes ids as the contract says', () => {
    expect(newPartnerId()).toMatch(/^ptn_[a-z2-7]{12}$/);
    expect(newRequestId()).toMatch(/^req_[0-9a-f]{24}$/);
    expect(newIdSalt()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses anything that is not exactly a live key', () => {
    const good = `lens_sk_live_abcdefgh23_${HEX64}`;
    expect(parseKey(good)).not.toBeNull();
    for (const bad of [
      '', null, undefined, 42, {}, `${good}\n`, ` ${good}`, `${good}0`, good.slice(0, -1),
      good.toUpperCase(), good.replace('live', 'test'),
      `lens_sk_live_abcdefgh01_${HEX64}`,        // 0 and 1 are not base32
      `lens_sk_live_abcdefgh2_${HEX64}`,         // short id
      `lens_sk_live_abcdefgh23_${'AB'.repeat(32)}`,
      `lens_sk_live_abcdefgh23_${'zz'.repeat(32)}`,
    ]) expect(parseKey(bad)).toBeNull();
  });

  it('hashes the whole token with SHA-256', async () => {
    expect(await hashKey('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('constantTimeEqualHex', () => {
  it('matches equal digests only, wherever they differ', () => {
    expect(constantTimeEqualHex(HEX64, HEX64)).toBe(true);
    expect(constantTimeEqualHex(HEX64, `0${HEX64.slice(1)}`)).toBe(false);
    expect(constantTimeEqualHex(HEX64, `${HEX64.slice(0, -1)}0`)).toBe(false);
    expect(constantTimeEqualHex(HEX64, HEX64.slice(0, -1))).toBe(false);
  });

  it('never matches an empty or missing digest', () => {
    expect(constantTimeEqualHex('', '')).toBe(false);
    expect(constantTimeEqualHex(undefined, undefined)).toBe(false);
  });
});

describe('opaqueRecordId and hashEndUser', () => {
  it('is stable for one partner and different for another partner, kind or record', async () => {
    const id = await opaqueRecordId('salt-a', 'illuminance', 'key-1');
    expect(id).toMatch(/^rec_[A-Za-z0-9_-]{22}$/);
    expect(await opaqueRecordId('salt-a', 'illuminance', 'key-1')).toBe(id);
    expect(await opaqueRecordId('salt-b', 'illuminance', 'key-1')).not.toBe(id);
    expect(await opaqueRecordId('salt-a', 'passage', 'key-1')).not.toBe(id);
    expect(await opaqueRecordId('salt-a', 'illuminance', 'key-2')).not.toBe(id);
  });

  it('is HMAC-SHA256 of kind NUL key', async () => {
    const { createHmac } = await import('node:crypto');
    const expected = createHmac('sha256', 'salt-a').update('passage\0k').digest('base64url').slice(0, 22);
    expect(await opaqueRecordId('salt-a', 'passage', 'k')).toBe(`rec_${expected}`);
  });

  it('refuses to sign without a salt', async () => {
    await expect(opaqueRecordId('', 'passage', 'k')).rejects.toThrow();
  });

  it('hashes an end user per partner and leaves a blank one out', async () => {
    const hash = await hashEndUser('salt-a', ' user-42 ');
    expect(hash).toMatch(/^[0-9a-f]{32}$/);
    expect(hash).toBe(await hashEndUser('salt-a', 'user-42'));
    expect(hash).not.toBe(await hashEndUser('salt-b', 'user-42'));
    for (const blank of [null, undefined, '', '  ']) expect(await hashEndUser('salt-a', blank)).toBeNull();
  });
});

describe('ipInCidrList', () => {
  it('allows any address when there is no list', () => {
    expect(ipInCidrList('203.0.113.9', null)).toBe(true);
    expect(ipInCidrList('203.0.113.9', [])).toBe(true);
    expect(ipInCidrList(null, null)).toBe(true);
  });

  it.each([
    ['203.0.113.9', '203.0.113.9', true],
    ['203.0.113.9', '203.0.113.9/32', true],
    ['203.0.113.10', '203.0.113.9/32', false],
    ['203.0.113.10', '203.0.113.0/24', true],
    ['203.0.114.10', '203.0.113.0/24', false],
    ['10.255.0.1', '10.0.0.0/8', true],
    ['11.0.0.1', '10.0.0.0/8', false],
    ['192.168.1.129', '192.168.1.128/25', true],
    ['192.168.1.127', '192.168.1.128/25', false],
    ['192.168.1.130', '192.168.1.99/0', true],
    ['203.0.113.77', '203.0.113.5/24', true],   // host bits set in the entry
    ['2001:db8::1', '2001:db8::/32', true],
    ['2001:DB8:0:0:0:0:0:1', '2001:db8::1', true],
    ['2001:db9::1', '2001:db8::/32', false],
    ['2001:db8:0:7::1', '2001:db8::/61', true],
    ['2001:db8:0:8::1', '2001:db8::/61', false],
    ['::1', '::1/128', true],
    ['fe80::1', '::/0', true],
    ['::ffff:203.0.113.9', '203.0.113.0/24', true],
    ['203.0.113.9', '::ffff:203.0.113.0/120', true],
    ['::ffff:cb00:7109', '203.0.113.9', true],
  ])('%s against %s → %s', (ip, cidr, expected) => {
    expect(ipInCidrList(ip, [cidr])).toBe(expected);
  });

  it('keeps the address families apart', () => {
    expect(ipInCidrList('2001:db8::1', ['0.0.0.0/0'])).toBe(false);
    expect(ipInCidrList('203.0.113.9', ['::/0'])).toBe(false);
  });

  it('never matches a malformed entry, and still honours the good ones beside it', () => {
    const bad = [
      '', ' ', '/', '/0', '0', '10.0.0.0/', '10.0.0.0/33', '10.0.0.0/-1', '10.0.0.0/08', '10.0.0.0/8/8',
      '10.0.0/8', '10.0.0.0.0/8', '010.0.0.0/8', '256.0.0.0/8', '10.0.0.x', '::/129', ':::/0', '1::2::3/0',
      '2001:db8/32', '12345::/16', 'g::/16', '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7::8', '::1.2.3/96', 'fe80::1%eth0',
      '*', null, undefined, 7, {},
    ];
    for (const entry of bad) {
      expect(isValidCidr(entry)).toBe(false);
      expect(ipInCidrList('10.0.0.1', [entry])).toBe(false);
      expect(ipInCidrList('::1', [entry])).toBe(false);
    }
    expect(ipInCidrList('10.0.0.1', [...bad, '10.0.0.0/8'])).toBe(true);
  });

  it('refuses a missing or unreadable address when there is a list', () => {
    for (const ip of [null, undefined, '', 'unknown', '10.0.0.1, 10.0.0.2']) {
      expect(ipInCidrList(ip, ['0.0.0.0/0', '::/0'])).toBe(false);
    }
  });
});
