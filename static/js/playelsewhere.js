// playelsewhere.js — the words of the two "play elsewhere" buttons (pure, node-tested).
//
// "Play on…" (#playerDevicesBtn / #fpDevicesBtn) is the one entry for everything: its
// popover lists the other MusicSeeker pages — phones, computers, controlled or sent the
// queue over SSE (remote.js) — and the DLNA speakers the server drives (cast.js). The
// Cast button beside it stays as the one-tap way to the speaker used every time
// (PLAYER-12); the speaker picker it may open points back at "Play on…".

export const DEVICES_TITLE = 'Play on… (another phone, computer or speaker)';

/** The "Play on…" button: its idle title, or who controls this device. */
export function devicesTitle(controllerNames = []) {
  return controllerNames.length ? `Controlled from ${controllerNames.join(', ')}` : DEVICES_TITLE;
}

/** The Cast button: what one press does. */
export function castTitle({ castingTo = null, lastSpeaker = '' } = {}) {
  if (castingTo !== null) return `Stop casting to ${castingTo || 'the speaker'}`;
  return lastSpeaker ? `Speakers: cast to ${lastSpeaker}` : 'Speakers: cast to a DLNA speaker or receiver';
}

/** Under the devices, while no speaker is known: the button searches for one. */
export const DEVICES_TO_SPEAKERS = 'No speaker or receiver (DLNA) found yet.';
export const DEVICES_TO_SPEAKERS_BTN = 'Cast to a speaker…';

/** The speakers row when there is no list to show: `{ hint, button }`. While a cast runs, a
 *  press on Cast ENDS it, so the row must not promise to start one. */
export function speakersRow(castingTo = null) {
  if (castingTo === null) return { hint: DEVICES_TO_SPEAKERS, button: DEVICES_TO_SPEAKERS_BTN };
  return { hint: `This device is casting to ${castingTo || 'a speaker'}.`, button: 'Stop casting' };
}

/** The Speakers section of the "Play on…" popover: the known speakers to pick from, or
 *  the one row above. `speakers` null = the list has not arrived yet. */
export function speakersSection(castingTo, speakers) {
  if (castingTo !== null) return { list: [], ...speakersRow(castingTo) };
  if (speakers === null) return { list: [], hint: 'Loading speakers…', button: '' };
  return speakers.length ? { list: speakers, hint: '', button: '' } : { list: [], ...speakersRow() };
}

/** In the speaker picker: where phones and computers are. */
export const SPEAKERS_TO_DEVICES = 'A phone or computer running MusicSeeker is under “Play on…”.';
export const SPEAKERS_TO_DEVICES_BTN = 'Play on…';

/** May the "Play on…" popover offer the speakers? Not on a device set to play
 *  only here (the Cast button is hidden there), and not while it controls another
 *  device (the music plays there, not here). */
export function offerSpeakers(outputMode, remoteTarget) {
  return outputMode !== 'local' && !remoteTarget;
}
