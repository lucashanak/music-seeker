// errorstate.js — what a page says when its data did not load (SHELL-9).
// A bare HTTP status ("Bad Gateway") said nothing a user can act on and offered no
// way on; start-up already had the good pattern ("Can't reach the server … Try
// again now"). `errorSentence` is pure (node-tested); `renderErrorState` draws the
// sentence and a Try again button into a container.

// `what` names the thing, e.g. "genres" → "Couldn't load genres — …".
export function errorSentence(err, what = 'this page') {
  const status = err && typeof err.status === 'number' ? err.status : 0;
  const head = `Couldn\u2019t load ${what}`;
  if (!status) return `${head} \u2014 the server did not answer. Check the connection and try again.`;
  if (status === 502 || status === 503 || status === 504) return `${head} \u2014 the server is not answering right now. Try again in a moment.`;
  if (status === 429) return `${head} \u2014 too many requests. Wait a minute and try again.`;
  if (status >= 500) return `${head} \u2014 the server ran into a problem.`;
  if (status === 403) return `${head} \u2014 your account is not allowed to see it.`;
  if (status === 404) return `${head} \u2014 it is not there any more.`;
  const msg = err && err.message ? String(err.message) : '';
  return msg ? `${head}: ${msg}` : `${head}.`;
}

// Fills `container` with an empty state: the sentence (as text, never HTML) and,
// when `retry` is given, a Try again button that calls it.
export function renderErrorState(container, { what, err, retry } = {}) {
  if (!container) return;
  container.textContent = '';
  const box = document.createElement('div');
  box.className = 'empty-state error-state';
  box.setAttribute('role', 'alert');
  const p = document.createElement('p');
  p.textContent = errorSentence(err, what);
  box.appendChild(p);
  if (typeof retry === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-check-new empty-state-cta';
    btn.textContent = 'Try again';
    btn.addEventListener('click', () => retry());
    box.appendChild(btn);
  }
  container.appendChild(box);
}
