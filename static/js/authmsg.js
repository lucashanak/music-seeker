// authmsg.js — what a failed sign-in or a failed start means (pure, node-tested)

/** The line under the login form. `res` is the response, or null when the request itself
 *  failed; `data` is its parsed body ({} when it was not JSON — a proxy's 502 page is HTML). */
export function loginErrorText(res, data) {
  if (!res) return "Can't reach the server. Check your connection.";
  if (res.status >= 500) return 'The server is not responding, try again in a moment.';
  const d = data && data.detail;
  return typeof d === 'string' && d ? d : 'Login failed';
}

/** Did the server refuse the session, as opposed to not answering properly? apiFetch throws
 *  "Session expired" for a 401 and has already sent `auth:logout`. Everything else — a 502
 *  during a deploy, no network, a timeout — says nothing about the token, so it is kept. */
export function sessionRefused(err, token) {
  return !token || !!(err && err.message === 'Session expired');
}
