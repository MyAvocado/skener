// Finds expiry dates in OCR text. Dates are kept as ISO (2027-04-29) and only shown as 29.04.2027.
(function (root) {
  const pad = (n) => String(n).padStart(2, '0');

  function toIso(y, m, d, thisYear) {
    if (y < 100) y += 2000;
    if (y < thisYear - 2 || y > thisYear + 12 || m < 1 || m > 12) return null;
    const lastDay = new Date(y, m, 0).getDate();
    if (d === null) d = lastDay; // only month and year printed: valid to the end of the month
    if (d < 1 || d > lastDay) return null;
    return `${y}-${pad(m)}-${pad(d)}`;
  }

  // Returns { iso, monthOnly } or null. With several dates (packed on / best before) the latest wins.
  function findDate(text, thisYear = new Date().getFullYear()) {
    const found = [];
    const add = (y, m, d) => {
      const iso = toIso(+y, +m, d === null ? null : +d, thisYear);
      if (iso) found.push({ iso, monthOnly: d === null });
      return !!iso;
    };
    const S = '(?:\\s?[.\\-/,:]\\s?|\\s)'; // separator between the parts
    // A lone digit just before means the day was split, so 2 9.04.2027 is not read as 9.04.2027.
    const START = '(?<!\\d)(?<!(?:^|\\D)\\d[.\\-/,:\\s]{1,2})';
    // Before a month and year, any digit means the day was there but misread.
    const NO_DAY = '(?<!\\d[.\\-/,:\\s]{0,2})';

    for (const line of text.split('\n')) {
      let rest = line;
      const take = (source, fn) => {
        rest = rest.replace(new RegExp(source, 'g'), (...a) => (fn(a) ? ' # ' : a[0]));
      };
      take(`${START}(?<!\\d{4}[.\\-/])(\\d{1,2})${S}(\\d{1,2})${S}(20\\d\\d)(?!\\d)`, (a) => add(a[3], a[2], a[1]));
      // Faint dots between the numbers are often lost: 3009.2027 or 30092027.
      take(`(?<!\\d)(?<!\\d{4}[.\\-/])(\\d\\d)${S}?(\\d\\d)${S}?(20\\d\\d)(?!\\d)`, (a) => add(a[3], a[2], a[1]));
      take(`${START}(20\\d\\d)${S}(\\d\\d)${S}(\\d\\d)(?!\\d)`, (a) => add(a[1], a[2], a[3]));
      take(`${START}(\\d\\d)${S}(\\d\\d)${S}(\\d\\d)(?!\\d)`, (a) => add(a[3], a[2], a[1]));
      take(`${NO_DAY}(\\d\\d)\\s?[.\\-/]\\s?(20\\d\\d)(?!\\d)`, (a) => add(a[2], a[1], null));
    }
    const full = found.filter((f) => !f.monthOnly);
    const pool = full.length ? full : found;
    return pool.sort((a, b) => (a.iso < b.iso ? 1 : -1))[0] || null;
  }

  // Accepts a date only after several matching reads that clearly beat any other reading.
  function createVote() {
    const counts = new Map();
    return {
      add(hit) {
        const n = (counts.get(hit.iso) || 0) + 1;
        counts.set(hit.iso, n);
        const rival = Math.max(0, ...[...counts].filter(([iso]) => iso !== hit.iso).map(([, c]) => c));
        const needed = hit.monthOnly ? 4 : 3;
        return { count: n, needed, accepted: n >= needed && n - rival >= 2 };
      },
    };
  }

  // monthOnly shows 11.2027, as printed on the package.
  const show = (iso, monthOnly) => iso.split('-').reverse().slice(monthOnly ? 1 : 0).join('.');

  const api = { findDate, createVote, show };
  if (typeof module !== 'undefined') module.exports = api;
  else root.Dates = api;
})(this);
