import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PreloadCoordinator,
  shouldPreloadNext,
} from '../src/plugins/music-together/preload-sync.ts';

test('PreloadCoordinator waits for host and all peers before starting', () => {
  const coord = new PreloadCoordinator();
  let result = null;

  coord.start('vid-1', ['p1', 'p2'], 5000, (status) => {
    result = status;
  });

  coord.markHostReady('vid-1');
  assert.equal(result, null);
  assert.deepEqual(coord.getProgress(), {
    videoId: 'vid-1',
    readyCount: 1,
    totalCount: 3,
    timedOut: false,
  });

  // Ignore wrong videoId and unknown peers
  coord.markPeerReady('p1', 'other-vid');
  coord.markPeerReady('unknown', 'vid-1');
  assert.equal(result, null);

  coord.markPeerReady('p1', 'vid-1');
  assert.equal(result, null);

  coord.markPeerReady('p2', 'vid-1');
  assert.deepEqual(result, {
    videoId: 'vid-1',
    readyCount: 3,
    totalCount: 3,
    timedOut: false,
  });
});

test('PreloadCoordinator finishes immediately if disconnecting peer was the last pending', () => {
  const coord = new PreloadCoordinator();
  let result = null;

  coord.start('vid-2', ['p1', 'p2'], 5000, (status) => {
    result = status;
  });

  coord.markHostReady('vid-2');
  coord.markPeerReady('p1', 'vid-2');
  assert.equal(result, null);

  coord.removePeer('p2');
  assert.deepEqual(result, {
    videoId: 'vid-2',
    readyCount: 2,
    totalCount: 2,
    timedOut: false,
  });
});

test('PreloadCoordinator fires with timedOut=true when timeout expires', async () => {
  const coord = new PreloadCoordinator();
  let result = null;

  coord.start('vid-3', ['p1'], 40, (status) => {
    result = status;
  });

  coord.markHostReady('vid-3');
  await new Promise((r) => setTimeout(r, 80));

  assert.deepEqual(result, {
    videoId: 'vid-3',
    readyCount: 1,
    totalCount: 2,
    timedOut: true,
  });
});

test('shouldPreloadNext triggers only inside the lead window', () => {
  assert.equal(shouldPreloadNext(100, 180, 15), false);
  assert.equal(shouldPreloadNext(165, 180, 15), true);
  assert.equal(shouldPreloadNext(178, 180, 15), true);
  assert.equal(shouldPreloadNext(180, 180, 15), false);
  assert.equal(shouldPreloadNext(0, 0, 15), false);
  assert.equal(shouldPreloadNext(NaN, 180, 15), false);
});

test('PreloadCoordinator ignores stale prepareId replies for the same videoId', () => {
  const coord = new PreloadCoordinator();
  let result = null;

  const prepId = coord.start(
    'vid-same',
    ['p1'],
    5000,
    (status) => {
      result = status;
    },
    'prep-new',
  );

  assert.equal(prepId, 'prep-new');
  coord.markHostReady('vid-same', 'prep-old');
  coord.markPeerReady('p1', 'vid-same', 'prep-old');
  assert.equal(result, null);
  assert.equal(coord.isPendingFor('vid-same', 'prep-old'), false);
  assert.equal(coord.isPendingFor('vid-same', 'prep-new'), true);

  coord.markHostReady('vid-same', 'prep-new');
  assert.equal(result, null);
  coord.markPeerReady('p1', 'vid-same', 'prep-new');
  assert.deepEqual(result, {
    videoId: 'vid-same',
    readyCount: 2,
    totalCount: 2,
    timedOut: false,
  });
});
