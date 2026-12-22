import assert from 'node:assert/strict';
import test from 'node:test';

import { getDefaultProfile } from '../src/plugins/music-together/types.ts';

test('guest identities are distinct and avatars require no network request', () => {
  const host = getDefaultProfile('host');
  const guest = getDefaultProfile('guest');
  assert.equal(host.id, 'host');
  assert.equal(guest.id, 'guest');
  assert.notEqual(host.handleId, guest.handleId);
  assert.match(guest.thumbnail, /^data:image\/svg\+xml,/);
});
