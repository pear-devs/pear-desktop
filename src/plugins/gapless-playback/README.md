# Gapless Playback [Beta]

An opt-in, restart-required plugin for **natural** queue advances. It preloads a
short WebM/Opus prefix of the next queued song, plays it when the current media
ends, then hands off to the normal player after matching the actual waveforms.
It does not overlap songs, fade them, reorder playlists, or implement manual-skip
transitions. Unsupported transitions retain normal playback.

## Audio integration

The renderer emits `peard:audio-source-created` synchronously before connecting
its `MediaElementAudioSourceNode` to the default output. The plugin registers in
`start`, preserving the application's context and source identities. Only that
source's connection methods are forwarded through a delay/gain/bus, so the
prefix and native audio share downstream audio-plugin connections. Global
`AudioContext` prototypes are not replaced. No capture stream or second playback
context is created, and the application's context is never closed by cleanup.

Normal handoff requires 24 recent, unambiguous matches at advancing sample positions, an offset
below 1.5 ms, and at least five seconds of prefix playback. The evidence window
is 1.8 seconds at typical sample rates and grows with the analysis block interval
at lower rates. If a repetitive passage leaves too little time for 24 matches,
the last second of the prefix allows a tighter check. One option requires 12
consecutive blocks covering at least 480 ms to agree within 0.5 ms and advance
together. After a verified source has completed its alignment seek, repeated
audio can also contribute to a run of 12 blocks covering at least 480 ms if
both live signals agree at zero lag. At least six advancing matches covering
240 ms must establish the position again before the switch. These can span
one ambiguous block if both signals still agree, both positions advance by
two blocks across the gap, and the last two matches are consecutive.
Repetition alone cannot open the native gate.

For a repetitive ending, the controller can also prepare a handoff while
the cached audio is still playing. After the alignment seek it must locate
both signals using distinctive audio after any delay correction. It compares
the current media clock lead with the median of the first 15 observations.
Sustained drift, an incompatible level or phase, a seek or a stall prevents
the switch. During
the final 1.6 seconds it checks the two live paths at zero lag and monitors
the playback clocks without issuing a recovery seek. Normal handoff retains
priority until 220 ms remain. With 100–220 ms left, at least 800 ms of
continuous agreement over at least 12 blocks can schedule the same 75 ms
switch. The status includes `proactiveBlocks`, `verifiedMs` and `delayMs`.
Insufficient evidence leaves ordinary prefix recovery available.

If the prefix becomes ambiguous
during the pending switch, disagreement between the live signals cancels it.
After an alignment seek, the controller can recheck source identity alongside
those matches. Identity must be confirmed before either gate can switch.
Both gain gates are scheduled on the same audio clock. If native
playback buffers, the controller discards earlier alignment evidence and waits
for queued audio blocks to drain before comparing again. A pending switch is
cancelled so the available prefix stays audible before the gate opens. Once the
native gate opens, playback stays with the native player during a later stall
and keeps the aligned delay for that media resource. A seek or resource reload
releases the delay, including a same-track restart that emits only `emptied`.
An explicit pause mutes queued audio immediately and retires the delay. On the
same seekable resource, a corrective native seek preserves the last audible
position for resume. Playback-rate assignments and media activity are tracked
separately so delayed callbacks cannot erase intervening changes. Event timestamps
determine how much audio is still queued, including when a pause event arrives
after some of the delay has already played. The output is ready for native PCM
as soon as the corrective seek is underway, even if the completion callback
arrives later. A new pause while that seek is pending closes the gate again.
A poll that sees a pause before the queued media events arrive mutes first and
briefly waits for those events when the missed interval contains an unexplained
stall. The queued sound is measured at the time the output was muted.
A manual seek or an observed position discontinuity ends position correction.
If the player's pause has not reached the media element yet, output stays muted
across same-element resource reloads until the player resumes. An unavailable
seek falls back to native playback.
An explicit seek during pause saves the requested position across a same-track
reload. Playback that starts while the route is muted cannot consume that
position. The requested startup position is sampled at the beginning of the
load and compared within the new resource's bounds. Temporal URL fragments
use Chromium's last valid time range. A seek to the beginning counts as an
automatic restart only once the media element is playing. Once a native seek replaces the
startup request, later requests take precedence even at the original startup
position. A seek observed during
a temporary track ID gap is retained until the same track is confirmed. On
resume a held-position correction pins the native playback rate at zero and
keeps the gate closed until the seek settles. This lets old PCM drain without
losing the first samples at the new position. The gate opens before releasing
the native clock at the user's playback rate. A different track drops the saved point.
The previous track's delayed tail drains before changing the next track's
native delay. Post-seek analysis
waits for queued input to drain from the time the owned seek completes.
While a seek is pending, the media position must match the requested target.
The active bridge observes writes to its own media element so a newer seek
cancels it without rewriting the user's position. When the element leaves
`seeking`, the controller checks elapsed time and the player clock to allow
playback that has already advanced before `seeked` is handled.
During a bridge, a paused media element can still belong to a player that is
playing or buffering. The controller uses the optional player-state API to keep
the prefix audible through that loading interval. A player PAUSED state remains
authoritative. The controller checks it on media events or the next polling
tick, even when `video.paused` has not yet changed. Missing/unknown state still
cancels a paused media element.
Temporary sources, analysis nodes and network observers are
released after handoff. Fresh contradictory audio, including silence on the
native side when an advancing prefix block is audible, invalidates a scheduled
switch. Position ownership passes to the native player at the scheduled
audio-clock time. Contradictions after that time prevent success from being
recorded. The native delay-to-analysis input edge is removed independently before
releasing output, on both completion and cancellation. If the prefix runs out
before alignment, the controller remembers how much played and waits for the
incoming media and its seekable range. Media resource changes retire outstanding
seeks and waveform evidence. The controller requires matches across a short
span of the next-song prefix before it issues an automatic seek. A recovery seek
starts just before the heard position so that fresh native audio can confirm the
destination while the output stays muted. A failed or cancelled transition
can restore an owned seek on the same resource while the native gate remains
closed. Recent aligned audio can preserve the prefix position on pause. If a
tentative seek still lacks fresh alignment, the prefix stops immediately and
the heard position is verified on resume. Pausing during that verification
retains the same heard position for the next resume, including after the same
track reloads and while fresh verification is pending. A user seek supersedes
this position. A discontinuous native position
change takes precedence even before its seek event arrives. Wall time spent
stopped supplies no allowance for native playback progress. The controller
returns to ordinary playback if the playable source cannot be verified or the
position cannot be recovered within the bounded wait. The fallback may contain a
pause after the prefix ends, including its verification preroll.

If a naturally exhausted prefix ends in ambiguous audio, an identified source
that completed its alignment and recovery seeks can keep playing at the heard
boundary. Both playback clocks must agree on progress, with no intervening
pause, stall after the seek, resource change or contradictory recovery audio.
This counts as a fallback. The controller never counts it as a waveform handoff.
The fallback log records the position before restoration, any restore target,
comparison and mismatch counts, and the recovery check. Separate counts for
analyzed, silent and ambiguous recovery blocks distinguish a lack of samples
from a repeated or silent ending. A settled seek and a
waveform-verified recovery have distinct labels.
Disabling restores unity native gain and zero delay; the
transparent per-source routing remains until the requested restart.

## Supported transport and fallbacks

- The next item must be identifiable in the loaded queue by the playing video ID.
- Preloading starts with at most 42 seconds remaining. A track up to 42 seconds
  long can still start preparing its successor with more than two seconds left,
  so a 13-second interlude has time after the previous handoff. Longer tracks
  still require more than ten seconds. Only one transition runs at a time.
  If the prefix is not ready by the natural end, normal playback continues.
- A short song can fit entirely in the bounded preload. After a successful
  handoff, the controller keeps its last 1,024 samples per channel and checks
  the native audio before the delay at natural end. If the end matches and
  only zeros follow, the next song can start on the predicted audio frame,
  removing up to 50 ms of event latency. This preserves silence in the file.
  Partial downloads, insufficient delay, interrupted playback or uncertain
  matches use ordinary transition timing. No extra media is requested.
- The active player's `preloadVideoByPlayerVars` and its matching UMP WebM/Opus
  response (itags 249/250/251) must be available. These are undocumented APIs.
- For SABR preloads without a URL byte range, the plugin reads consecutive
  UMP ranges for the expected track and format directly from the player's
  responses. It checks each cumulative segment boundary even when several
  arrive together. It does not replay SABR requests or copy their bodies.
- Range-based preloads use the same authorized request context for a bounded
  continuation. The separate Range and SABR prefixes each have a 360,000-byte
  budget plus a framing allowance. A second consecutive SABR media segment
  after the WebM header can extend that prefix to 512,000 bytes in total.
  The first decoded clip remains available if the second segment is absent,
  too large or fails to decode. The longest usable decoded clip wins.
  A shorter Cluster retry cannot replace it. Owned continuation
  bodies are read directly and cancelled on completion/budget exhaustion; the
  player's initial response is only observed through a clone. The UMP parser
  handles fragmented frames incrementally, skips unknown payloads without
  retaining them, and invalidates a whole range if any media part overflows.
  No independent stream extraction or new credentials are
  introduced. URLs, request bodies and media bytes are not logged or persisted.
- Ads, missing/unsupported data, a changed next item, manual seek/skip, playback
  rate changes, a replaced media element, or failed alignment return to the
  normal player. Crossfade being enabled prevents this plugin from taking over.
- If YouTube Music advances without a media `ended` event (including native
  gapless playback), its existing transition is left alone. A replaced video
  needs a new core audio-source event before it can be used again.

The analyzer currently uses `ScriptProcessorNode`, which is deprecated but
supported. Long-running sessions, background throttling, output-device changes,
other audio-plugin combinations and additional live transport formats need more
coverage. This is not a universal/sample-perfect gapless guarantee.

## Tests

With dependencies and Electron installed, using Node 24:

```sh
pnpm exec playwright test tests/gapless.unit.test.ts tests/gapless.electron.test.ts tests/gapless.regression.test.ts --workers=1
```

These tests use an isolated, hidden, muted Electron fixture, generated WAV and
Opus audio, and fabricated responses. They cover UMP fragmentation and bounds,
track/header isolation, waveform matching and silence rejection, real Web Audio
routing, cancellation/restoration, and two consecutive natural handoffs. They do
not contact YouTube, log into an account, or read the installed app's profile.
Live-account and long-term listening validation of this source port is still
required; successful tests of an earlier local prototype do not establish that.

The regression suite also uses a controlled audio clock to cover live queue
reorders, early pause, the scheduled-switch cancellation window, and fallback
seek completion/timeouts, external seeks superseding alignment/recovery, and
ordinary media-time rounding without bypassing post-seek settling.
Waveform tests cover off-grid and competing peaks;
stream tests cover ownership, read budgets and the player's untouched response.
Real AudioNode cleanup cases also verify that the analysis input was connected,
is absent after pause/rate cancellation and completion, and that native output
has signal after rate cancellation and a completed handoff.
The synthetic native signal starts at a fixed offset from the bridge; completion
is also checked after an additional 1.2-second preparation delay.
The real media-source handoff fixture targets a 1.2-second native startup delay.
It waits for audible bridge output while native playback is still paused before
allowing startup. The explicit-pause case changes player intent during that
loading period, even when the media element emits no additional pause event.
The handoff case checks the recorded bridge PCM from one analyser window after
source replacement until native startup. It then waits for audible native output.
AudioWorklet measurements check the first audible PCM after held-position seeks,
including a 225 ms delay in delivering `seeked` and a newer user seek during the
correction. Separate reload cases cover native seek ordering, temporary track
ID gaps, startup clamping and temporal URL fragments.
Test modules are transpiled with the existing Vite transformer, without requiring
Node's version-specific `stripTypeScriptTypes` API.
