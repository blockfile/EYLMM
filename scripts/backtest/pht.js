'use strict';
// Philippine time (PHT: Asia/Manila, UTC+8, no daylight saving) on a 12-hour clock, for everything the
// backtest prints. Intl in Node 20 and later puts a narrow no-break space (U+202F) before AM and PM; it
// is printed as a plain space, so a CSV or a terminal shows it as one. Pure.
const ZONE = 'Asia/Manila';
const fmt = (opts) => new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hour12: true, ...opts });
const TIME = fmt({ hour: 'numeric', minute: '2-digit', second: '2-digit' });
const DATE = fmt({ weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const DATE_TIME = fmt({ month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
const HOUR_OF = fmt({ month: 'short', day: 'numeric', hour: 'numeric' });
const OFFSET_SEC = 8 * 3600;

const plain = (s) => s.replace(/[\u202f\u00a0]/g, ' ');
const at = (sec) => new Date(sec * 1000);

const phtTime = (sec) => plain(TIME.format(at(sec))); // 3:04:05 PM
const phtDate = (sec) => plain(DATE.format(at(sec))); // Thursday, December 10, 2026
const phtDateTime = (sec) => plain(DATE_TIME.format(at(sec))); // Dec 10, 2026, 3:04:05 PM
const phtHour = (sec) => plain(HOUR_OF.format(at(sec))); // Dec 10, 3 PM
const utcIso = (sec) => at(Math.floor(sec)).toISOString().replace('.000Z', 'Z'); // 2026-12-10T07:04:05Z

// A folder-safe stamp of a PHT time, to the minute: 20261210-1504PHT.
function phtStamp(sec) {
  const d = at(Math.floor(sec) + OFFSET_SEC);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}PHT`;
}

module.exports = { phtTime, phtDate, phtDateTime, phtHour, phtStamp, utcIso };
