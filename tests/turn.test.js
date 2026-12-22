import assert from 'node:assert/strict';
import test from 'node:test';

import {
  iceServers,
  validTurnUrl,
} from '../src/plugins/music-together/turn.ts';

test('TURN accepts DNS, LAN IP, IPv6 and transport options', () => {
  for (const url of [
    'turn:192.168.1.7:3478',
    'turn:relay.local',
    'turns:example.org:5349?transport=tcp',
    'turn:[::1]:3478?transport=udp',
  ])
    assert.ok(validTurnUrl(url), url);
});

test('reject invalid addresses and embedded credentials', () => {
  for (const url of [
    '',
    'turn:',
    'stun:relay',
    'turn://relay',
    'turn:user:pass@relay',
    'turn:relay:0',
    'turn:relay:65536',
    'turn:relay?transport=http',
    'turn:relay/path',
    'turn:[:::]',
  ])
    assert.equal(validTurnUrl(url), false, url);
});

test('custom TURN replaces only relays and leaves defaults intact', () => {
  const turn = { urls: 'turn:relay', username: 'test', credential: 'example' };
  const initial = structuredClone(iceServers());
  const stun = initial.filter(({ urls }) => String(urls).startsWith('stun:'));
  assert.equal(stun.length, 2);
  assert.deepEqual(iceServers(turn), [...stun, turn]);
  assert.deepEqual(iceServers(), initial);
});
