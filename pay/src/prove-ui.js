'use strict';
// Shared by the pages: the camera, and the "prove this payment" steps (read the checker's code, make the proof, show it).
const qrcode = require('qrcode-generator'), jsQR = require('jsqr');
const { codeFrom } = require('./proof'), { $, show, store } = require('./page'), { say, t } = require('./i18n');

let stream = null;
const canScan = () => !!navigator.mediaDevices;
/** Reads a QR code from the video: the browser's own reader where there is one, else jsQR (Chrome on Windows has none). */
async function reader() {
  if ('BarcodeDetector' in window && (await BarcodeDetector.getSupportedFormats().catch(() => [])).includes('qr_code')) { const d = new BarcodeDetector({ formats: ['qr_code'] }); return async (v) => { const [c] = await d.detect(v); return c ? c.rawValue : null; }; }
  const cv = document.createElement('canvas'), g = cv.getContext('2d', { willReadFrequently: true });
  return async (v) => { const w = v.videoWidth, h = v.videoHeight; if (!w) return null; const k = Math.min(1, 1280 / w); cv.width = Math.round(w * k); cv.height = Math.round(h * k); g.drawImage(v, 0, 0, cv.width, cv.height); const r = jsQR(g.getImageData(0, 0, cv.width, cv.height).data, cv.width, cv.height, { inversionAttempts: 'dontInvert' }); return r ? r.data : null; };
}
function stopCamera() { if (stream) stream.getTracks().forEach((x) => x.stop()); stream = null; document.querySelectorAll('.cam').forEach((x) => { x.hidden = true; }); }
const mobile = () => (navigator.userAgentData ? navigator.userAgentData.mobile : /Android|iPhone|iPad/i.test(navigator.userAgent));
// Windows can offer a linked phone or a program as a camera, and even put it first.
const notBuiltIn = (label) => /phone|galaxy|samsung|SM-|pixel|xiaomi|redmi|honor|huawei|virtual|link|OBS|droidcam|iriun|телефон|виртуальн/i.test(label);
const SIZE = { width: { ideal: 1920 }, height: { ideal: 1080 } };
/** A phone opens its back camera; a computer its own camera. The person can switch, and the choice is remembered. */
async function openCamera(id) {
  const get = (v) => navigator.mediaDevices.getUserMedia({ video: { ...v, ...SIZE } }), exact = (x) => ({ deviceId: { exact: x } });
  if (id) return get(exact(id));
  const s = await get(mobile() ? { facingMode: 'environment' } : {}), used = s.getVideoTracks()[0], saved = store.get('camera');   // the name: a browser may change the ids
  const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  const want = all.find((d) => d.label && d.label === saved) || (!mobile() && notBuiltIn(used.label) ? all.find((d) => !notBuiltIn(d.label)) : null);
  if (!want || want.label === used.label) return s;
  used.stop(); return get(exact(want.deviceId));
}
/** Opens the camera in `video` until onText returns true. */
async function camera(video, onText, onError, id) {
  stopCamera();
  try {
    const read = await reader(), mine = await openCamera(id), track = mine.getVideoTracks()[0];
    stream = mine; video.srcObject = mine; video.classList.toggle('mirror', !mobile() && !notBuiltIn(track.label)); await video.play();
    let bar = video.nextElementSibling; if (!bar || !bar.classList.contains('cam')) { bar = document.createElement('div'); bar.className = 'cam'; bar.append(document.createElement('span'), document.createElement('button')); bar.lastChild.className = 'second'; video.after(bar); }
    const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput'), now = all.findIndex((d) => d.deviceId === track.getSettings().deviceId);
    bar.hidden = false; bar.firstChild.textContent = track.label; bar.lastChild.hidden = all.length < 2; say(bar.lastChild, 'Other camera');
    bar.lastChild.onclick = () => { const next = all[(now + 1) % all.length]; store.set('camera', next.label); camera(video, onText, onError, next.deviceId); };
    while (stream === mine) {
      const text = await read(video).catch(() => null);
      if (text && stream === mine && onText(text)) return stopCamera();
      await new Promise((r) => setTimeout(r, 150));
    }
  } catch { stopCamera(); onError('The camera did not open. Paste the text instead.'); }
}
function drawQr(el, text, level) { const q = qrcode(0, level || 'M'); q.addData(text); q.make(); el.innerHTML = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true }); }
const page = (name) => new URL(name, location.href.replace(/[?#].*$/, '')).href;

/** make(code, progress) -> proof text. what: a line that names the payment. knownCode: a code that came with the link. */
function startProof({ what, make, back, knownCode }) {
  say($('v-what'), ...what); say($('v-err'), ''); $('v-code').value = knownCode || ''; $('v-camera').hidden = true; $('v-scan').hidden = !canScan();
  const go = async (text) => {
    const code = codeFrom(text); if (!code) { say($('v-err'), 'This is not a code of a person who checks payments.'); return; }
    stopCamera(); say($('v-err'), ''); $('v-make').disabled = true; say($('v-make'), 'Making the proof…');
    try {
      const proof = await make(code, (i, n) => { say($('v-make'), 'Making the proof… {0} of {1}', i, n); }), link = page('check.html') + '#proof=' + proof;
      const fits = link.length <= 700; $('x-qr').hidden = !fits; $('x-show').hidden = !fits; $('x-long').hidden = fits; if (fits) drawQr($('x-qr'), link, 'L');
      say($('x-what'), ...what); $('x-share').hidden = !navigator.share; $('x-share').onclick = () => navigator.share({ title: t('Proof of one payment'), url: link }).catch(() => {});
      say($('x-copy'), 'Copy the link'); $('x-copy').onclick = () => navigator.clipboard.writeText(link).then(() => { say($('x-copy'), 'Copied'); }, () => { say($('x-copy'), 'Could not copy'); });
      show('proof');
    } catch (e) { say($('v-err'), e.shortMessage || e.message); }
    $('v-make').disabled = false; say($('v-make'), 'Make the proof');
  };
  $('v-scan').onclick = () => { $('v-camera').hidden = false; $('v-scan').hidden = true; camera($('v-camera'), (t) => { if (!codeFrom(t)) { say($('v-err'), 'This is not a code of a person who checks payments.'); return false; } $('v-camera').hidden = true; go(t); return true; }, (m) => { say($('v-err'), m); $('v-camera').hidden = true; }); };
  $('v-make').onclick = () => go($('v-code').value); $('v-back').onclick = () => { stopCamera(); back(); }; $('x-done').onclick = back; show('prove');
}
/** A list of payments, each with a button. items: [{ title, detail, href, onProve }] built without innerHTML. */
function drawList(el, items, ...empty) {
  el.textContent = ''; if (!items.length) { const p = document.createElement('p'); p.className = 'soft'; el.append(p); say(p, ...empty); }
  for (const it of items) {
    const card = document.createElement('div'); card.className = 'card';
    const row = document.createElement('p'); row.className = 'row'; const a = document.createElement('b'), b = document.createElement('span'); a.textContent = it.title; b.className = 'soft small'; say(b, ...it.detail); row.append(a, b);
    const link = document.createElement('a'); link.href = it.href; link.target = '_blank'; link.rel = 'noopener'; link.className = 'small'; say(link, 'See the transaction');
    const btn = document.createElement('button'); btn.className = 'second'; say(btn, 'Prove this payment'); btn.onclick = it.onProve; card.append(row, link, btn); if (it.more) { const m = document.createElement('button'); m.className = 'second'; say(m, it.more[0]); m.onclick = it.more[1]; card.append(m); } el.append(card);
  }
}
module.exports = { canScan, camera, stopCamera, drawQr, page, startProof, drawList };
