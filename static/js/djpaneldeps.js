// djpaneldeps.js — which DJ drawer controls mean anything right now (pure, node-tested).
//
// Tempo, the energy direction and Energy Intensity are inputs of Smart Queue's pick
// (djmix.rankSmartCandidates). In playlist order nothing reads them for the next track,
// yet the drawer showed them live and only a toast after a press said so (PLAYER-13).

/** The controls the next pick reads only while Smart Queue is on. (The DJ desk's track
 *  suggestions rank with the saved Tempo and Intensity either way: rankSmartCandidates.) */
export const SMART_DEPENDENT = ['#fpDjTempoPref', '#fpDjEnergyWeight', '#fpDjEnergyDir'];

/** Is Smart Queue on for a stored / reported mode? Anything but 'off' (and empty) is on. */
export function smartOn(mode) {
  return !!mode && mode !== 'off';
}

/** What the drawer shows for a Smart Queue mode: `{ dependentsOff, hint }`. Under remote
 *  control the mode is the target's (`remoteName` names it in the hint). */
export function smartQueueState(mode, remoteName = '') {
  if (smartOn(mode)) {
    return {
      dependentsOff: false,
      hint: 'Picks the next track by tempo (and key) from the tracks still unplayed, instead of '
        + 'playlist order. Tracks marked "no BPM" have no tempo data; after one of them the next '
        + 'track follows the queue.',
    };
  }
  return {
    dependentsOff: true,
    hint: remoteName
      ? `Off on ${remoteName}: tracks play in queue order, so Tempo and Energy do nothing there.`
      : 'Off: tracks play in queue order. Turn on Smart Queue to steer tempo and energy.',
  };
}
