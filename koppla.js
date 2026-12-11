// Parkoppling av två enheter på samma wifi, utan server.
// Värden skapar ett WebRTC-erbjudande, den andra enheten skannar det som en QR-kod
// och visar ett svar som värden skannar tillbaka. Sedan pratar enheterna direkt med
// varandra över en datakanal. Bara den nödvändiga delen av SDP:n skickas, så att
// QR-koderna blir små och lätta att skanna.
// Kräver lib/qrcode.js (rita QR) och lib/jsQR.js (läsa QR från kameran).
const Koppla = (() => {
  const TAG = 'RV1';

  /* ---------- Kompakt kod <-> SDP ---------- */
  const hexToB64 = h => btoa(String.fromCharCode(...h.split(':').map(x => parseInt(x, 16)))).replace(/=+$/, '');
  const b64ToHex = b => Array.from(atob(b), c => c.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase()).join(':');

  function pack(sdp, kind){
    const line = k => (sdp.match(new RegExp('^a=' + k + '(.*)$', 'm')) || [])[1];
    const ufrag = line('ice-ufrag:'), pwd = line('ice-pwd:'), fp = (line('fingerprint:sha-256 ') || '').trim();
    const cands = [];
    for (const m of sdp.matchAll(/^a=candidate:\S+ (\d) (\S+) \d+ (\S+) (\d+) typ host/gm)){
      if (m[1] === '1' && m[2].toLowerCase() === 'udp' && !cands.includes(m[3] + ',' + m[4])) cands.push(m[3] + ',' + m[4]);
    }
    if (!ufrag || !pwd || !fp || !cands.length) throw new Error('Kunde inte läsa kopplingsdata');
    // Vanliga IPv4-adresser först, eftersom bara fyra får plats.
    const rank = c => /^\d+\.\d+\.\d+\.\d+,/.test(c) ? 0 : c.includes('.local,') ? 1 : 2;
    cands.sort((a, b) => rank(a) - rank(b));
    return [TAG + kind, ufrag, pwd, hexToB64(fp), cands.slice(0, 4).join(';')].join('|');
  }

  function unpack(code, kind){
    const [tag, ufrag, pwd, fp, cands] = String(code).trim().split('|');
    if (tag !== TAG + kind) throw new Error(kind === 'o' ? 'Det där är inte en värdkod' : 'Det där är inte en svarskod');
    const L = ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0', 'a=msid-semantic: WMS',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
      'a=ice-ufrag:' + ufrag, 'a=ice-pwd:' + pwd, 'a=ice-options:trickle',
      'a=fingerprint:sha-256 ' + b64ToHex(fp), 'a=setup:' + (kind === 'o' ? 'actpass' : 'active'),
      'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144'];
    cands.split(';').forEach((c, i) => { const [ip, port] = c.split(','); L.push(`a=candidate:${i+1} 1 udp ${2113937151 - i} ${ip} ${port} typ host generation 0`); });
    L.push('a=end-of-candidates');
    return { type: kind === 'o' ? 'offer' : 'answer', sdp: L.join('\r\n') + '\r\n' };
  }

  /* ---------- WebRTC ---------- */
  function gathered(pc){
    return new Promise(res => {
      if (pc.iceGatheringState === 'complete') return res();
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') res(); });
      setTimeout(res, 3000);
    });
  }

  // Värd: ger { pc, channel, code, accept(svarskod) }.
  async function host(){
    const pc = new RTCPeerConnection({ iceServers: [] });
    const channel = pc.createDataChannel('revir');
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    return { pc, channel, code: pack(pc.localDescription.sdp, 'o'),
      accept: answer => pc.setRemoteDescription(unpack(answer, 'a')) };
  }

  // Gäst: tar värdens kod, ger { pc, channel (Promise), code }.
  async function join(offer){
    const pc = new RTCPeerConnection({ iceServers: [] });
    const channel = new Promise(res => pc.addEventListener('datachannel', e => res(e.channel)));
    await pc.setRemoteDescription(unpack(offer, 'o'));
    await pc.setLocalDescription(await pc.createAnswer());
    await gathered(pc);
    return { pc, channel, code: pack(pc.localDescription.sdp, 'a') };
  }

  /* ---------- QR ---------- */
  function drawQR(canvas, text, size){
    const q = qrcode(0, 'M'); q.addData(text); q.make();
    const n = q.getModuleCount(), quiet = 4, cell = Math.max(2, Math.floor(size / (n + quiet*2)));
    const S = cell * (n + quiet*2);
    canvas.width = canvas.height = S;
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, S, S); g.fillStyle = '#000';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) g.fillRect((c + quiet)*cell, (r + quiet)*cell, cell, cell);
  }

  // Bakre kameran. Den ska vara igång medan kopplingsdatan skapas och tills enheterna
  // är anslutna: med kamerabehörighet visar iPhone och Chrome enhetens riktiga
  // adress på wifi i stället för ett påhittat ”.local”-namn, som den andra enheten
  // ofta inte kan slå upp.
  const openCamera = () => navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
  const closeCamera = stream => stream && stream.getTracks().forEach(t => t.stop());

  // Läser QR-koder från strömmen tills en kod som börjar med prefix hittas.
  // Ger en funktion som slutar läsa. Strömmen stängs med closeCamera().
  async function scan(video, stream, prefix, onCode){
    video.setAttribute('playsinline', ''); video.muted = true; video.srcObject = stream;
    await video.play();
    const cv = document.createElement('canvas'), g = cv.getContext('2d', { willReadFrequently: true });
    let done = false, last = 0;
    const stop = () => { done = true; video.srcObject = null; };
    const tick = t => {
      if (done) return;
      if (t - last > 120 && video.videoWidth){
        last = t;
        const k = Math.min(1, 640 / video.videoWidth), w = video.videoWidth*k | 0, h = video.videoHeight*k | 0;
        cv.width = w; cv.height = h; g.drawImage(video, 0, 0, w, h);
        const hit = jsQR(g.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
        if (hit && hit.data.startsWith(prefix)){ stop(); onCode(hit.data); return; }
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return stop;
  }

  // Adresserna i en kod, för felsökning.
  const candidatesIn = code => (String(code).split('|')[4] || '').split(';');

  return { host, join, drawQR, openCamera, closeCamera, scan, candidatesIn, TAG };
})();
