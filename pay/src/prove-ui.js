'use strict';
// Shared by the pages: the camera, and the "prove this payment" steps (read the checker's code, make the proof, show it).
const qrcode = require('qrcode-generator'), jsQR = require('jsqr');
const { codeFrom } = require('./proof'), { $, show } = require('./page');

let stream = null;
const canScan = () => !!navigator.mediaDevices;
/** Reads a QR code from the video: the browser's own reader where there is one, else jsQR (Chrome on Windows has none). */
async function reader() {
  if ('BarcodeDetector' in window && (await BarcodeDetector.getSupportedFormats().catch(() => [])).includes('qr_code')) { const d = new BarcodeDetector({ formats: ['qr_code'] }); return async (v) => { const [c] = await d.detect(v); return c ? c.rawValue : null; }; }
  const cv = document.createElement('canvas'), g = cv.getContext('2d', { willReadFrequently: true });
  return async (v) => { const w = v.videoWidth, h = v.videoHeight; if (!w) return null; const k = Math.min(1, 1280 / w); cv.width = Math.round(w * k); cv.height = Math.round(h * k); g.drawImage(v, 0, 0, cv.width, cv.height); const r = jsQR(g.getImageData(0, 0, cv.width, cv.height).data, cv.width, cv.height, { inversionAttempts: 'dontInvert' }); return r ? r.data : null; };
}
function stopCamera() { if (stream) stream.getTracks().forEach((t) => t.stop()); stream = null; }
/** Opens the camera in `video` until onText returns true. */
async function camera(video, onText, onError) {
  stopCamera();
  try {
    const read = await reader(), mine = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } } });
    stream = mine; video.srcObject = mine; await video.play();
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
  $('v-what').textContent = what; $('v-err').textContent = ''; $('v-code').value = knownCode || ''; $('v-camera').hidden = true; $('v-scan').hidden = !canScan();
  const go = async (text) => {
    const code = codeFrom(text); if (!code) { $('v-err').textContent = 'This is not a code of a person who checks payments.'; return; }
    stopCamera(); $('v-err').textContent = ''; $('v-make').disabled = true; $('v-make').textContent = 'Making the proof…';
    try {
      const proof = await make(code, (i, n) => { $('v-make').textContent = `Making the proof… ${i} of ${n}`; }), link = page('check.html') + '#proof=' + proof;
      const fits = link.length <= 700; $('x-qr').hidden = !fits; $('x-long').hidden = fits; if (fits) drawQr($('x-qr'), link, 'L');
      $('x-what').textContent = what; $('x-share').hidden = !navigator.share; $('x-share').onclick = () => navigator.share({ title: 'Proof of one payment', url: link }).catch(() => {});
      $('x-copy').textContent = 'Copy the link'; $('x-copy').onclick = () => navigator.clipboard.writeText(link).then(() => { $('x-copy').textContent = 'Copied'; }, () => { $('x-copy').textContent = 'Could not copy'; });
      show('proof');
    } catch (e) { $('v-err').textContent = e.shortMessage || e.message; }
    $('v-make').disabled = false; $('v-make').textContent = 'Make the proof';
  };
  $('v-scan').onclick = () => { $('v-camera').hidden = false; $('v-scan').hidden = true; camera($('v-camera'), (t) => { if (!codeFrom(t)) { $('v-err').textContent = 'This is not a code of a person who checks payments.'; return false; } $('v-camera').hidden = true; go(t); return true; }, (m) => { $('v-err').textContent = m; $('v-camera').hidden = true; }); };
  $('v-make').onclick = () => go($('v-code').value); $('v-back').onclick = () => { stopCamera(); back(); }; $('x-done').onclick = back; show('prove');
}
/** A list of payments, each with a button. items: [{ title, detail, href, onProve }] built without innerHTML. */
function drawList(el, items, empty) {
  el.textContent = ''; if (!items.length) { const p = document.createElement('p'); p.className = 'soft'; p.textContent = empty; el.append(p); }
  for (const it of items) {
    const card = document.createElement('div'); card.className = 'card';
    const row = document.createElement('p'); row.className = 'row'; const a = document.createElement('b'), b = document.createElement('span'); a.textContent = it.title; b.className = 'soft small'; b.textContent = it.detail; row.append(a, b);
    const link = document.createElement('a'); link.href = it.href; link.target = '_blank'; link.rel = 'noopener'; link.className = 'small'; link.textContent = 'See the transaction';
    const btn = document.createElement('button'); btn.className = 'second'; btn.textContent = 'Prove this payment'; btn.onclick = it.onProve; card.append(row, link, btn); el.append(card);
  }
}
module.exports = { canScan, camera, stopCamera, drawQr, page, startProof, drawList };
