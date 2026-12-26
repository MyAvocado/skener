const $ = (id) => document.getElementById(id);
const video = $('video');
const KEY = 'skener-test';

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

// Cuts out exactly what the white frame shows; the video is cropped by object-fit: cover.
function grabFrame(soft) {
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
  if (soft) g.filter = 'blur(3px)'; // joins the dots of dot-matrix dates
  g.drawImage(video, sx, sy, sw, sh, 0, 0, c.width, c.height);
  g.filter = 'none';

  // Greyscale, stretch contrast, and turn light-on-dark text into dark-on-light.
  const img = g.getImageData(0, 0, c.width, c.height);
  const p = img.data;
  const hist = new Uint32Array(256);
  for (let i = 0; i < p.length; i += 4) {
    p[i] = (p[i] * 77 + p[i + 1] * 150 + p[i + 2] * 29) >> 8;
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
  if (caps.focusMode?.includes('continuous')) {
    track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
  }
  scan(++session);
}

async function scan(id) {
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
  current = { started };
  $('status').textContent = 'Poravnaj datum v okvir';
  for (let n = 0; id === session; n++) {
    if (!video.videoWidth) { await new Promise((r) => setTimeout(r, 100)); continue; }
    const canvas = grabFrame(n % 2 === 1);
    let text = '';
    try {
      text = (await worker.recognize(canvas)).data.text;
    } catch { /* one bad frame is skipped */ }
    if (id !== session) return;
    const hit = Dates.findDate(text);
    if (hit) {
      const v = vote.add(hit);
      $('status').textContent = `${Dates.show(hit.iso)} (${Math.min(v.count, v.needed)}/${v.needed})`;
      if (v.accepted) {
        accept(hit, (performance.now() - started) / 1000, canvas);
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 200)); // so the matching reads come from different pictures
  }
}

function accept(hit, seconds, canvas) {
  stopCamera();
  navigator.vibrate?.(80);
  current = { iso: hit.iso, seconds: +seconds.toFixed(1) };
  $('date').textContent = Dates.show(hit.iso);
  $('detail').textContent = `Prebrano v ${current.seconds} s.` + (hit.monthOnly ? ' Na embalaži sta le mesec in leto, zato velja zadnji dan meseca.' : '');
  $('crop').src = canvas.toDataURL('image/jpeg', 0.8);
  $('product').value = '';
  $('result').hidden = false;
}

function record(outcome) {
  log.push({ product: $('product').value.trim(), iso: current.iso || null, seconds: current.seconds ?? null, outcome });
  saveLog();
  $('result').hidden = true;
  $('start').hidden = false;
}

function saveLog() {
  try { localStorage.setItem(KEY, JSON.stringify(log)); } catch { /* still shown on screen */ }
  drawLog();
}

const LABEL = { right: 'pravilno', wrong: 'napačno', unread: 'ni prebral' };
const line = (e) => `${e.iso ? Dates.show(e.iso) + ', ' : ''}${LABEL[e.outcome]}${e.seconds === null ? '' : `, ${e.seconds} s`}`;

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
  const seconds = current?.started ? +((performance.now() - current.started) / 1000).toFixed(1) : null;
  stopCamera();
  current = { seconds };
  $('product').value = '';
  record('unread');
};
$('right').onclick = () => record('right');
$('wrong').onclick = () => record('wrong');
$('copy').onclick = async () => {
  const text = [$('score').textContent, ...log.map((e, i) => `${e.product || `Izdelek ${i + 1}`}: ${line(e)}`)].join('\n');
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
if (window.Tesseract) getWorker().catch(() => {}); // load early so the first scan is faster
