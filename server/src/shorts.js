// YouTube caps Shorts at 3 minutes, and real history splits cleanly there: almost nothing falls
// between 3 and 10 minutes. So anything 3 minutes or under, a /shorts/ link, or a #shorts tag is a Short.
export const SHORT_MAX_SEC = 180;

export function isShort({ durationSec, title, url } = {}) {
  if (url && /\/shorts\//.test(url)) return true;
  if (title && /#shorts?\b/i.test(title)) return true;
  return Number.isFinite(durationSec) && durationSec > 0 && durationSec <= SHORT_MAX_SEC;
}
