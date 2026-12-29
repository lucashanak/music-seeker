// playelsewhere.js — the words of the two "play elsewhere" buttons (pure, node-tested).
//
// The player has two: Devices (other MusicSeeker pages — phones, computers — controlled
// or sent the queue over SSE, remote.js) and Cast (a DLNA speaker the server drives,
// cast.js). They work differently and stay separate; what they must not be is two
// unrelated icons (PLAYER-12). So both titles start with the kind of target they
// reach, and each popover points at the other one.

export const DEVICES_TITLE = 'Devices: play on or control another phone or computer';

/** The Devices button: its idle title, or who controls this device. */
export function devicesTitle(controllerNames = []) {
  return controllerNames.length ? `Controlled from ${controllerNames.join(', ')}` : DEVICES_TITLE;
}

/** The Cast button: what one press does. */
export function castTitle({ castingTo = null, lastSpeaker = '' } = {}) {
  if (castingTo !== null) return `Stop casting to ${castingTo || 'the speaker'}`;
  return lastSpeaker ? `Speakers: cast to ${lastSpeaker}` : 'Speakers: cast to a DLNA speaker or receiver';
}

/** Under the Devices list: where speakers are. */
export const DEVICES_TO_SPEAKERS = 'A speaker or receiver (DLNA) is not listed here — it is under Cast.';
export const DEVICES_TO_SPEAKERS_BTN = 'Cast to a speaker…';

/** The speakers row under the Devices list: `{ hint, button }`. While a cast runs, a
 *  press on Cast ENDS it, so the row must not promise to start one. */
export function speakersRow(castingTo = null) {
  if (castingTo === null) return { hint: DEVICES_TO_SPEAKERS, button: DEVICES_TO_SPEAKERS_BTN };
  return { hint: `This device is casting to ${castingTo || 'a speaker'}.`, button: 'Stop casting' };
}

/** In the speaker picker: where phones and computers are. */
export const SPEAKERS_TO_DEVICES = 'A phone or computer running MusicSeeker is under Devices.';
export const SPEAKERS_TO_DEVICES_BTN = 'Devices…';

/** May the Devices popover offer the way to the speakers? Not on a device set to play
 *  only here (the Cast button is hidden there), and not while it controls another
 *  device (the music plays there, not here). */
export function offerSpeakers(outputMode, remoteTarget) {
  return outputMode !== 'local' && !remoteTarget;
}
