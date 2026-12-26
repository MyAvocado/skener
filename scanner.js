const $ = (id) => document.getElementById(id);
const video = $('video');
const KEY = 'skener-test';
const VERSION = 3; // raise together with ?v= in index.html, so phones load the new files

let stream = null;
let workerPromise = null;
let session = 0; // changes whenever scanning stops, so an old loop ends itself
let current = null;
let log = [];
try { log = JSON.parse(localStorage.getItem(KEY)) || []; } catch { /* empty or blocked storage */ }

function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const w = await Tesseract.createWorker('eng');
      await w.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '0123456789.-/: ' });
      return w;
    })();
    workerPromise.catch(() => { workerPromise = null; }); // allow another try
  }
  return workerPromise;
}

// Safari has no canvas blur filter, so blurring is done by shrinking and enlarging.
function shrink(source, width) {
  let c = source;
  while (c.width > width) {
    const s = document.createElement('canvas');
    s.width = Math.max(width, Math.round(c.width / 2));
    s.height = Math.max(2, Math.round(source.height * s.width / source.width));
    s.getContext('2d').drawImage(c, 0, 0, s.width, s.height);
    c = s;
  }
  return c;
}

// Cuts out exactly what the white frame shows; the video is cropped by object-fit: cover.
// local evens out shine and shadows; thick widens strokes by that many pixels, which joins the
// dots of dot-matrix dates; soft smooths the result.
const MODES = [
  { local: true },
  { local: true, thick: 3, soft: true },
  { soft: true },
  { local: true, thick: 2, soft: true },
];

function grabFrame({ local, thick, soft }) {
  const box = video.getBoundingClientRect();
  const f = $('frame').getBoundingClientRect();
  const scale = Math.max(box.width / video.videoWidth, box.height / video.videoHeight);
  const offX = (video.videoWidth * scale - box.width) / 2;
  const offY = (video.videoHeight * scale - box.height) / 2;
  const sx = (f.left - box.left + offX) / scale;
  const sy = (f.top - box.top + offY) / scale;
  const sw = f.width / scale;
  const sh = f.height / scale;

  const c = document.createElement('canvas');
  c.width = 900;
  c.height = Math.round(900 * sh / sw);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(video, sx, sy, sw, sh, 0, 0, c.width, c.height);
  let light = null;
  if (local) {
    const b = document.createElement('canvas');
    b.width = c.width;
    b.height = c.height;
    const bg = b.getContext('2d', { willReadFrequently: true });
    bg.drawImage(shrink(c, 14), 0, 0, c.width, c.height);
    light = bg.getImageData(0, 0, c.width, c.height).data;
  }

  // Greyscale, stretch contrast, and turn light-on-dark text into dark-on-light.
  const img = g.getImageData(0, 0, c.width, c.height);
  const p = img.data;
  const hist = new Uint32Array(256);
  for (let i = 0; i < p.length; i += 4) {
    let v = (p[i] * 77 + p[i + 1] * 150 + p[i + 2] * 29) >> 8;
    if (light) v += 128 - ((light[i] * 77 + light[i + 1] * 150 + light[i + 2] * 29) >> 8);
    p[i] = Math.max(0, Math.min(255, v));
    hist[p[i]]++;
  }
  const total = p.length / 4;
  const at = (share) => { let n = 0; for (let v = 0; v < 256; v++) { n += hist[v]; if (n >= total * share) return v; } return 255; };
  const lo = at(0.002), hi = Math.max(at(0.998), lo + 1); // small print covers under 1% of the frame
  const invert = at(0.5) < (lo + hi) / 2;
  for (let i = 0; i < p.length; i += 4) {
    let v = (p[i] - lo) * 255 / (hi - lo);
    v = Math.max(0, Math.min(255, v));
    if (invert) v = 255 - v;
    p[i] = p[i + 1] = p[i + 2] = v;
  }
  g.putImageData(img, 0, 0);
  if (thick) {
    const copy = document.createElement('canvas');
    copy.width = c.width;
    copy.height = c.height;
    copy.getContext('2d').drawImage(c, 0, 0);
    g.globalCompositeOperation = 'darken';
    for (const [x, y] of [[thick, 0], [-thick, 0], [0, thick], [0, -thick]]) g.drawImage(copy, x, y);
    g.globalCompositeOperation = 'source-over';
  }
  if (soft) g.drawImage(shrink(c, 225), 0, 0, c.width, c.height);
  return c;
}

function fail(message) {
  $('error').textContent = message;
  $('error').hidden = false;
}

function stopCamera() {
  session++;
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  video.srcObject = null;
  $('scan').hidden = true;
}

async function openCamera() {
  $('error').hidden = true;
  if (!navigator.mediaDevices?.getUserMedia) {
    fail('Kamera v živo tu ni na voljo. Stran mora biti odprta prek HTTPS.');
    return;
  }
  $('open').disabled = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
  } catch (e) {
    const why = {
      NotAllowedError: 'Dostop do kamere ni dovoljen. Dovoli ga v nastavitvah brskalnika in poskusi znova.',
      NotFoundError: 'Na tej napravi ni kamere.',
      NotReadableError: 'Kamero že uporablja druga aplikacija.',
    };
    fail(why[e.name] || `Kamera se ni odprla (${e.name}).`);
    return;
  } finally {
    $('open').disabled = false;
  }
  $('start').hidden = true;
  $('result').hidden = true;
  $('scan').hidden = false;
  video.srcObject = stream;
  await video.play().catch(() => {});

  const track = stream.getVideoTracks()[0];
  const caps = track.getCapabilities?.() || {};
  $('torch').hidden = !caps.torch;
  let on = false;
  $('torch').onclick = () => { on = !on; track.applyConstraints({ advanced: [{ torch: on }] }).catch(() => {}); };
  // Phones cannot focus very close, so zoom lets the package stay further away.
  let zoom = Math.min(2, caps.zoom?.max || 1);
  const setZoom = () => {
    track.applyConstraints({ advanced: [{ zoom }] }).catch(() => {});
    $('zoom').textContent = `Povečava ${zoom}×`;
  };
  $('zoom').hidden = zoom < 2;
  if (zoom === 2) setZoom();
  $('zoom').onclick = () => { zoom = zoom === 2 ? 1 : 2; setZoom(); };
  if (caps.focusMode?.includes('continuous')) {
    track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
  }
  current = null;
  scan(++session);
}

// Shows up to two dates seen so far, so the right one can be tapped without waiting.
// A date keeps its button; it is replaced only by one that was read more often.
const picks = [...$('picks').children];
let slots = [];

function clearPicks() {
  slots = [];
  picks.forEach((b) => { b.hidden = true; });
}

function offer(hit, count, canvas) {
  let i = slots.findIndex((s) => s.hit.iso === hit.iso);
  if (i < 0 && slots.length < picks.length) i = slots.length;
  if (i < 0) {
    const weakest = slots[0].count <= slots[1].count ? 0 : 1;
    if (count <= slots[weakest].count) return;
    i = weakest;
  }
  slots[i] = { hit, count, canvas };
  picks[i].textContent = Dates.show(hit.iso, hit.monthOnly);
  picks[i].hidden = false;
}

picks.forEach((b, i) => {
  b.onclick = () => accept(slots[i].hit, (performance.now() - current.started) / 1000, slots[i].canvas);
});

async function scan(id) {
  clearPicks();
  $('status').textContent = 'Nalagam bralnik ...';
  let worker;
  try {
    worker = await getWorker();
  } catch {
    if (id !== session) return;
    stopCamera();
    $('start').hidden = false;
    fail('Bralnik se ni naložil. Preveri povezavo in poskusi znova.');
    return;
  }
  if (id !== session) return;

  const vote = Dates.createVote();
  const started = performance.now();
  current = { started, reads: 0 };
  $('status').textContent = 'Poravnaj datum v okvir';
  for (let n = 0; id === session; n++) {
    if (!video.videoWidth) { await new Promise((r) => setTimeout(r, 100)); continue; }
    const readStart = performance.now();
    const canvas = grabFrame(MODES[n % MODES.length]);
    let text = '';
    try {
      text = (await worker.recognize(canvas)).data.text;
    } catch { /* one bad frame is skipped */ }
    if (id !== session) return;
    current.reads++;
    current.canvas = canvas;
    current.text = text.trim();
    const hit = Dates.findDate(text);
    if (hit) {
      const v = vote.add(hit);
      offer(hit, v.count, canvas);
      $('status').textContent = 'Tapni datum, če je pravilen';
      if (v.accepted) {
        accept(hit, (performance.now() - started) / 1000, canvas);
        return;
      }
    }
    await new Promise((r) => setTimeout(r, Math.max(20, 200 - (performance.now() - readStart)))); // so the matching reads come from different pictures
  }
}

function accept(hit, seconds, canvas) {
  stopCamera();
  navigator.vibrate?.(80);
  current = { ...hit, seconds: +seconds.toFixed(1), reads: current.reads };
  $('date').textContent = Dates.show(hit.iso, hit.monthOnly);
  $('detail').textContent = `Prebrano v ${current.seconds} s.` + (hit.monthOnly ? ` Velja do konca meseca (${Dates.show(hit.iso)}).` : '');
  $('crop').src = canvas.toDataURL('image/jpeg', 0.8);
  showResult();
}

function showResult() {
  const read = !!current.iso;
  $('right').hidden = !read;
  $('wrong').textContent = read ? 'Napačno' : 'Shrani';
  $('product').value = '';
  $('result').hidden = false;
}

function record(outcome) {
  log.push({ product: $('product').value.trim(), iso: current.iso || null, monthOnly: !!current.monthOnly, seconds: current.seconds ?? null, reads: current.reads ?? null, outcome });
  saveLog();
  $('result').hidden = true;
  $('start').hidden = false;
}

function saveLog() {
  try { localStorage.setItem(KEY, JSON.stringify(log)); } catch { /* still shown on screen */ }
  drawLog();
}

const LABEL = { right: 'pravilno', wrong: 'napačno', unread: 'ni prebral' };
const line = (e) => `${e.iso ? Dates.show(e.iso, e.monthOnly) + ', ' : ''}${LABEL[e.outcome]}${e.seconds === null ? '' : `, ${e.seconds} s`}${e.reads ? `, ${e.reads} branj` : ''}`;

function drawLog() {
  $('log').hidden = !log.length;
  $('score').textContent = `Pravilno ${log.filter((e) => e.outcome === 'right').length} od ${log.length}`;
  $('list').replaceChildren(...log.map((e, i) => {
    const li = document.createElement('li');
    for (const t of [e.product || `Izdelek ${i + 1}`, line(e)]) {
      const s = document.createElement('span');
      s.textContent = t;
      li.append(s);
    }
    return li;
  }).reverse());
}

$('open').onclick = openCamera;
$('stop').onclick = () => { stopCamera(); $('start').hidden = false; };
$('skip').onclick = () => {
  const last = current;
  stopCamera();
  if (!last?.canvas) { $('start').hidden = false; return; } // the reader had not started yet
  current = { seconds: +((performance.now() - last.started) / 1000).toFixed(1), reads: last.reads };
  $('date').textContent = 'Ni prebrano';
  $('detail').textContent = last.text ? `Skener je videl: ${last.text}` : 'Skener ni videl številk.';
  $('crop').src = last.canvas.toDataURL('image/jpeg', 0.8);
  showResult();
};
$('right').onclick = () => record('right');
$('wrong').onclick = () => record(current.iso ? 'wrong' : 'unread');
$('copy').onclick = async () => {
  const text = [`${$('score').textContent} (različica ${VERSION})`, ...log.map((e, i) => `${e.product || `Izdelek ${i + 1}`}: ${line(e)}`)].join('\n');
  try {
    await navigator.clipboard.writeText(text);
    $('copy').textContent = 'Kopirano';
  } catch {
    $('copy').textContent = 'Kopiranje ni uspelo';
  }
  setTimeout(() => { $('copy').textContent = 'Kopiraj rezultate'; }, 2000);
};
$('clear').onclick = () => {
  if ($('clear').textContent !== 'Izbriši?') {
    $('clear').textContent = 'Izbriši?';
    setTimeout(() => { $('clear').textContent = 'Izbriši'; }, 3000);
    return;
  }
  $('clear').textContent = 'Izbriši';
  log = [];
  saveLog();
};
// A phone may freeze the camera when the page goes to the background.
document.addEventListener('visibilitychange', () => {
  if (document.hidden && stream && !window.keepCameraWhenHidden) { stopCamera(); $('start').hidden = false; }
});

drawLog();
$('version').textContent = `Različica ${VERSION}`;
if (window.Tesseract) getWorker().catch(() => {}); // load early so the first scan is faster
