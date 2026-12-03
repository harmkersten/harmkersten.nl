// Animatie: de camera vliegt van punt naar punt (rechterkolom van de viewer).
// Elk punt heeft een plek, een camerahoogte, een vluchtduur (vanaf het vorige punt)
// en een tijd om stil te staan. Afspelen gaat met snelle beelden; renderen maakt
// beeld voor beeld scherpe beelden en zet ze met de VideoEncoder van de browser
// (WebCodecs, H.264) in een mp4 van 25 of 50 beelden per seconde.

import { maakMp4 } from './mp4.js';

const $ = (id) => document.getElementById(id);
const RAD = Math.PI / 180, DEG = 180 / Math.PI;

// ---- camerahoogte <-> straal van de bol op het beeld
// We rekenen alsof een camera met een kijkhoek van 40° (over de hoogte van het
// beeld) recht naar beneden kijkt. De bol blijft orthografisch getekend; alleen de
// grootte volgt uit de hoogte. De beginstand (straal 525) is dan ruim 26.000 km.
const AARDE = 6371, KIJKHOEK = 40 * RAD, TAN = Math.tan(KIJKHOEK / 2);
const R_MIN = 300, R_MAX = 8000;              // dezelfde grenzen als bij scrollen
export const straalVoorHoogte = (h, B) =>
  Math.min(R_MAX, Math.max(R_MIN, (B / 2) * Math.tan(Math.asin(AARDE / (AARDE + Math.max(1, h)))) / TAN));
export const hoogteVoorStraal = (R, B) => AARDE / Math.sin(Math.atan(R * TAN / (B / 2))) - AARDE;

// ---- easing: t loopt van 0 tot 1
const EASING = {
  sinus:   { naam: 'Zacht in en uit', f: (t) => 0.5 - 0.5 * Math.cos(Math.PI * t) },
  kubisch: { naam: 'Kubisch in en uit', f: (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2) },
  quint:   { naam: 'Sterk in en uit (quint)', f: (t) => (t < 0.5 ? 16 * t ** 5 : 1 - (-2 * t + 2) ** 5 / 2) },
  expo:    { naam: 'Exponentieel in en uit', f: (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t < 0.5 ? 2 ** (20 * t - 10) / 2 : (2 - 2 ** (-20 * t + 10)) / 2) },
  lineair: { naam: 'Lineair', f: (t) => t },
};

const naarVector = (lon, lat) => {
  const l = lon * RAD, f = lat * RAD;
  return [Math.cos(f) * Math.cos(l), Math.cos(f) * Math.sin(l), Math.sin(f)];
};
const naarLonLat = ([x, y, z]) => [Math.atan2(y, x) * DEG, Math.asin(Math.max(-1, Math.min(1, z))) * DEG];

// langs de grootcirkel van a naar b (bolvormig interpoleren)
function slerp(a, b, t) {
  const cos = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  const w = Math.acos(cos);
  if (w < 1e-6) return a;
  const s = Math.sin(w), fa = Math.sin((1 - t) * w) / s, fb = Math.sin(t * w) / s;
  return [a[0] * fa + b[0] * fb, a[1] * fa + b[1] * fb, a[2] * fa + b[2] * fb];
}

const OPSLAG = 'weerglobe-animatie';
const VOORBEELD = {
  easing: 'sinus', boog: 100, fps: 25,
  weer: { aan: false, begin: 0, snelheid: 3 },   // begin = tijdstap, snelheid = uur weer per seconde
  punten: [
    { naam: 'Europa', lat: 50, lon: 8, hoogte: 14000, duur: 0, stil: 1 },
    { naam: 'Nederland', lat: 52.2, lon: 5.3, hoogte: 2500, duur: 3, stil: 1.5 },
    { naam: 'Caribisch gebied', lat: 18, lon: -70, hoogte: 9000, duur: 5, stil: 2 },
  ],
};

export function koppelAnimatie(api) {
  const { B } = api;
  let stand = laad();
  let speelt = false, renderen = false, afbreken = false;
  let schuifWacht = 0;

  function laad() {
    try {
      const s = JSON.parse(localStorage.getItem(OPSLAG));
      if (s && Array.isArray(s.punten)) return { ...VOORBEELD, ...s, weer: { ...VOORBEELD.weer, ...(s.weer || {}) } };
    } catch { /* geen opslag beschikbaar */ }
    return structuredClone(VOORBEELD);
  }
  function bewaar() {
    try { localStorage.setItem(OPSLAG, JSON.stringify(stand)); } catch { /* geen opslag */ }
  }

  // ---- tijdlijn: stilstaan bij punt 1, vliegen naar punt 2, stilstaan, …
  function tijdlijn() {
    const delen = [];
    let t = 0;
    stand.punten.forEach((p, i) => {
      if (i > 0 && p.duur > 0) {
        delen.push({ soort: 'vlucht', van: t, tot: t + p.duur, a: stand.punten[i - 1], b: p });
        t += p.duur;
      }
      if (p.stil > 0 || i === stand.punten.length - 1) {
        delen.push({ soort: 'stil', van: t, tot: t + Math.max(0, p.stil), p });
        t += Math.max(0, p.stil);
      }
    });
    return { delen, totaal: t };
  }

  // camera op tijd t (seconden): { lon, lat, R }
  function cameraOp(t, lijn = tijdlijn()) {
    const deel = lijn.delen.find((d) => t < d.tot) || lijn.delen[lijn.delen.length - 1];
    if (!deel) return api.huidig();
    if (deel.soort === 'stil') return { lon: deel.p.lon, lat: deel.p.lat, R: straalVoorHoogte(deel.p.hoogte, B) };
    const u = Math.min(1, Math.max(0, (t - deel.van) / (deel.tot - deel.van)));
    const e = (EASING[stand.easing] || EASING.sinus).f(u);
    const va = naarVector(deel.a.lon, deel.a.lat), vb = naarVector(deel.b.lon, deel.b.lat);
    const [lon, lat] = naarLonLat(slerp(va, vb, e));
    // hoogte: gelijkmatig in de afstand tot het middelpunt (logaritmisch), zodat in- en
    // uitzoomen even snel aanvoelen; bij lange sprongen in het midden hoger (boog)
    const hoek = Math.acos(Math.max(-1, Math.min(1, va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2])));
    const la = Math.log(AARDE + deel.a.hoogte), lb = Math.log(AARDE + deel.b.hoogte);
    const extra = (stand.boog / 100) * 0.9 * Math.sin(Math.PI * e) * (hoek / (Math.PI / 2));
    const h = Math.exp(la + (lb - la) * e + extra) - AARDE;
    return { lon, lat, R: straalVoorHoogte(h, B) };
  }

  // ---- weertijd: plek in de reeks tijdstappen (tijd.pos) op animatietijd t
  function uurPerStap() {
    const st = api.tijdstappen();
    return st.length > 1 ? (Date.parse(st[1]) - Date.parse(st[0])) / 36e5 : 3;
  }
  const weerMee = () => stand.weer.aan && api.tijdstappen().length > 1;
  const weerOp = (t) => stand.weer.begin + t * stand.weer.snelheid / uurPerStap();

  // ---- bediening
  const lijst = $('punten');
  const getal = (w, d = 1) => Number(w).toLocaleString('nl-NL', { maximumFractionDigits: d });
  const km = (h) => `${getal(Math.round(h), 0)} km`;

  function tekenLijst() {
    lijst.innerHTML = '';
    stand.punten.forEach((p, i) => {
      const rij = document.createElement('div');
      rij.className = 'punt';
      rij.innerHTML = `
        <div class="punt-kop">
          <span class="nr">${i + 1}</span>
          <input class="punt-naam" data-veld="naam" value="">
          <button class="mini" data-doe="bekijk" title="Bekijk dit punt op de globe">Bekijk</button>
          <button class="mini" data-doe="neem" title="Plek en hoogte van de globe zoals hij nu staat">Neem over</button>
          <button class="mini" data-doe="weg" title="Punt verwijderen">×</button>
        </div>
        <div class="punt-velden">
          <label><span>Breedte</span><input type="number" step="0.1" data-veld="lat"></label>
          <label><span>Lengte</span><input type="number" step="0.1" data-veld="lon"></label>
          <label><span>Hoogte (km)</span><input type="number" step="100" min="300" data-veld="hoogte"></label>
          <label ${i === 0 ? 'class="leeg"' : ''}><span>Vlucht (s)</span><input type="number" step="0.5" min="0" data-veld="duur"></label>
          <label><span>Stilstaan (s)</span><input type="number" step="0.5" min="0" data-veld="stil"></label>
        </div>`;
      for (const invoer of rij.querySelectorAll('input[data-veld]')) {
        const veld = invoer.dataset.veld;
        invoer.value = veld === 'naam' ? p.naam : veld === 'hoogte' ? Math.round(p.hoogte) : Math.round(p[veld] * 100) / 100;
        invoer.addEventListener('change', () => {
          if (veld === 'naam') p.naam = invoer.value;
          else {
            const w = Number(invoer.value);
            if (!Number.isFinite(w)) { invoer.value = p[veld]; return; }
            p[veld] = veld === 'lat' ? Math.max(-90, Math.min(90, w)) : veld === 'duur' || veld === 'stil' ? Math.max(0, w) : veld === 'hoogte' ? Math.max(300, w) : w;
            if (veld !== 'duur' && veld !== 'stil') toonPunt(p);
          }
          bewaar(); werkTijdBij();
        });
      }
      rij.querySelector('[data-doe=bekijk]').addEventListener('click', () => toonPunt(p));
      rij.querySelector('[data-doe=neem]').addEventListener('click', () => {
        const c = api.huidig();
        Object.assign(p, { lat: rond(c.lat), lon: rond(normLon(c.lon)), hoogte: Math.round(hoogteVoorStraal(c.R, B)) });
        bewaar(); tekenLijst();
      });
      rij.querySelector('[data-doe=weg]').addEventListener('click', () => {
        stand.punten.splice(i, 1);
        bewaar(); tekenLijst();
      });
      lijst.append(rij);
    });
    werkTijdBij();
  }

  const rond = (w) => Math.round(w * 100) / 100;
  const normLon = (l) => ((l + 540) % 360) - 180;

  function toonPunt(p) {
    if (speelt || renderen) return;
    api.zetCamera(p.lon, p.lat, straalVoorHoogte(p.hoogte, B));
    api.ververs();
  }

  function nieuwPunt(naam, lat, lon, hoogte) {
    stand.punten.push({ naam, lat: rond(lat), lon: rond(normLon(lon)), hoogte: Math.round(hoogte), duur: stand.punten.length ? 4 : 0, stil: 1 });
    bewaar(); tekenLijst();
  }

  $('punt-erbij').addEventListener('click', () => {
    const c = api.huidig();
    nieuwPunt(`Punt ${stand.punten.length + 1}`, c.lat, c.lon, hoogteVoorStraal(c.R, B));
  });
  $('punt-stad').addEventListener('change', (ev) => {
    const s = api.steden().find((st) => st.naam === ev.target.value);
    ev.target.value = '';
    if (!s) return;
    nieuwPunt(s.naam, s.lat, s.lon, hoogteVoorStraal(api.huidig().R, B));
  });
  $('punten-voorbeeld').addEventListener('click', () => {
    stand.punten = structuredClone(VOORBEELD.punten);
    bewaar(); tekenLijst();
  });

  // camerahoogte van de globe zoals hij nu staat (logaritmische schuif)
  const H_MIN = hoogteVoorStraal(R_MAX, B), H_MAX = hoogteVoorStraal(R_MIN, B);
  const schuifNaarH = (v) => H_MIN * (H_MAX / H_MIN) ** (v / 1000);
  const hNaarSchuif = (h) => Math.round(1000 * Math.log(h / H_MIN) / Math.log(H_MAX / H_MIN));
  $('hoogte').addEventListener('input', (ev) => {
    if (speelt || renderen) return;
    const c = api.huidig();
    api.zetCamera(c.lon, c.lat, straalVoorHoogte(schuifNaarH(Number(ev.target.value)), B));
    api.ververs();
  });
  function zichtVeranderd() {
    const h = hoogteVoorStraal(api.huidig().R, B);
    $('hoogte-waarde').textContent = km(h);
    if (document.activeElement !== $('hoogte')) $('hoogte').value = hNaarSchuif(h);
  }

  const easingKeuze = $('easing');
  for (const [id, { naam }] of Object.entries(EASING)) easingKeuze.add(new Option(naam, id));
  easingKeuze.value = stand.easing;
  easingKeuze.addEventListener('change', () => { stand.easing = easingKeuze.value; bewaar(); });
  $('boog').value = stand.boog;
  $('boog-waarde').textContent = `${stand.boog}%`;
  $('boog').addEventListener('input', (ev) => {
    stand.boog = Number(ev.target.value);
    $('boog-waarde').textContent = `${stand.boog}%`;
    bewaar();
  });
  $('fps').value = String(stand.fps);
  $('fps').addEventListener('change', (ev) => { stand.fps = Number(ev.target.value); bewaar(); werkTijdBij(); });

  // ---- tijdschuif van de animatie
  const tijdTekst = (t) => `${getal(t, 1)} s`;
  function werkTijdBij() {
    const { totaal } = tijdlijn();
    $('anim-schuif').max = Math.max(0.1, totaal);
    $('anim-totaal').textContent = `${tijdTekst(totaal)} · ${Math.round(totaal * stand.fps)} beelden`;
    const klaar = stand.punten.length >= 1 && totaal > 0;
    $('anim-speel').disabled = !klaar;
    $('render').disabled = !klaar || !('VideoEncoder' in window);
    werkWeerBij();
  }
  $('anim-schuif').addEventListener('input', (ev) => {
    if (speelt || renderen) return;
    const t = Number(ev.target.value);
    $('anim-tijd').textContent = tijdTekst(t);
    const c = cameraOp(t);
    api.zetCamera(c.lon, c.lat, c.R);
    if (weerMee()) api.zetWeer(weerOp(t), true);
    api.ververs();
  });

  // ---- afspelen (snelle beelden, in gewone tijd)
  $('anim-speel').addEventListener('click', () => (speelt ? stop() : speel()));
  let weerVoorAf = null;          // weertijd van vóór de animatie, om terug te zetten
  async function speel() {
    const lijn = tijdlijn();
    if (!lijn.totaal || renderen) return;
    speelt = true;
    $('anim-speel').textContent = '■ Stop';
    const metWeer = weerMee() && await api.bereidWeerVoor();
    if (!speelt) return;
    weerVoorAf = metWeer ? api.weerPos() : null;
    api.beginOpname();
    const start = performance.now();
    let vorige = start;
    const stap = (nu) => {
      if (!speelt) return;
      const t = (nu - start) / 1000;
      const c = cameraOp(Math.min(t, lijn.totaal), lijn);
      api.zetCamera(c.lon, c.lat, c.R);
      if (metWeer) api.zetWeer(weerOp(Math.min(t, lijn.totaal)), true);
      api.beeldje(true, nu, Math.min(100, nu - vorige) / (1000 / 60));
      vorige = nu;
      $('anim-schuif').value = Math.min(t, lijn.totaal);
      $('anim-tijd').textContent = tijdTekst(Math.min(t, lijn.totaal));
      if (t >= lijn.totaal) { stop(); return; }
      requestAnimationFrame(stap);
    };
    requestAnimationFrame(stap);
  }
  function stop() {
    speelt = false;
    $('anim-speel').textContent = '▶ Afspelen';
    api.eindOpname();
    if (weerVoorAf !== null) { api.herstelWeer(weerVoorAf); weerVoorAf = null; }
  }

  // ---- renderen naar mp4
  const CODECS = ['avc1.640033', 'avc1.4d0033', 'avc1.420033', 'avc1.640034'];
  async function kiesCodec(fps) {
    for (const codec of CODECS) {
      const config = {
        codec, width: B, height: B, framerate: fps,
        bitrate: fps >= 50 ? 32e6 : 22e6, bitrateMode: 'variable',
        latencyMode: 'quality', avc: { format: 'avc' },
      };
      try {
        const steun = await VideoEncoder.isConfigSupported(config);
        if (steun.supported) return steun.config;
      } catch { /* deze codec niet */ }
    }
    return null;
  }

  $('render').addEventListener('click', () => (renderen ? (afbreken = true) : render()));
  async function render() {
    if (speelt) stop();
    const fps = stand.fps;
    const lijn = tijdlijn();
    const aantal = Math.max(1, Math.round(lijn.totaal * fps));
    const info = $('render-info'), balk = $('render-voortgang');
    const config = await kiesCodec(fps);
    if (!config) { info.textContent = 'Deze browser kan geen H.264-video maken (WebCodecs). Probeer Chrome, Edge of Safari.'; return; }

    renderen = true; afbreken = false;
    $('render').textContent = 'Stoppen';
    const metWeer = weerMee() && await api.bereidWeerVoor();
    const weerVoor = metWeer ? api.weerPos() : null;
    $('animatiepaneel').classList.add('bezig');
    balk.hidden = false; balk.max = aantal; balk.value = 0;
    const beelden = [];
    let avcC = null, fout = null;
    const encoder = new VideoEncoder({
      output: (brok, meta) => {
        if (meta && meta.decoderConfig && meta.decoderConfig.description && !avcC) {
          avcC = new Uint8Array(meta.decoderConfig.description);
        }
        const data = new Uint8Array(brok.byteLength);
        brok.copyTo(data);
        beelden.push({ data, sleutel: brok.type === 'key', tijd: brok.timestamp });
      },
      error: (e) => { fout = e; },
    });
    encoder.configure(config);

    const uit = document.createElement('canvas');
    uit.width = uit.height = B;
    const uctx = uit.getContext('2d');
    const begin = performance.now();
    api.beginOpname();
    try {
      // windlijnen alvast een stukje laten lopen, zodat ze vanaf het eerste beeld een staart hebben
      const c0 = cameraOp(0, lijn);
      api.zetCamera(c0.lon, c0.lat, c0.R);
      if (metWeer) api.zetWeer(weerOp(0), false);
      api.voorloop(Math.round(fps * 0.8), 60 / fps);
      for (let f = 0; f < aantal && !afbreken && !fout; f++) {
        const t = f / fps;
        const c = cameraOp(t, lijn);
        api.zetCamera(c.lon, c.lat, c.R);
        if (metWeer) api.zetWeer(weerOp(t), false);
        api.beeldje(false, t * 1000, 60 / fps);
        if (f === 0) api.stedenMeteen();
        uctx.drawImage(api.lagen[0], 0, 0);
        for (let i = 1; i < api.lagen.length; i++) uctx.drawImage(api.lagen[i], 0, 0);
        const beeld = new VideoFrame(uit, { timestamp: Math.round(f * 1e6 / fps), duration: Math.round(1e6 / fps) });
        encoder.encode(beeld, { keyFrame: f % fps === 0 });
        beeld.close();
        // de encoder niet te ver laten achterlopen, en de pagina laten ademen
        while (encoder.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 5));
        if (f % 3 === 0) {
          balk.value = f + 1;
          const verstreken = (performance.now() - begin) / 1000;
          const nog = verstreken / (f + 1) * (aantal - f - 1);
          info.textContent = `Beeld ${f + 1} van ${aantal} · nog ongeveer ${Math.ceil(nog)} s`;
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      if (!afbreken && !fout) await encoder.flush();
    } catch (e) {
      fout = e;
    } finally {
      try { encoder.close(); } catch { /* al dicht */ }
      api.eindOpname();
      if (weerVoor !== null) api.herstelWeer(weerVoor);
      renderen = false;
      $('render').textContent = 'Render naar MP4';
      $('animatiepaneel').classList.remove('bezig');
      balk.hidden = true;
    }
    if (fout) { info.textContent = `Renderen mislukt: ${fout.message || fout}`; return; }
    if (afbreken) { info.textContent = 'Renderen gestopt.'; return; }
    if (!avcC) { info.textContent = 'Renderen mislukt: de encoder gaf geen H.264-instellingen terug.'; return; }

    const blob = maakMp4({ beelden, avcC, breed: B, hoog: B, fps });
    const duur = ((performance.now() - begin) / 1000).toFixed(0);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `weerglobe-animatie-${fps}fps.mp4`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    info.textContent = `Klaar: ${aantal} beelden, ${getal(blob.size / 1e6, 1)} MB, in ${duur} s gerenderd.`;
    api.klaar?.(blob);
  }

  if (!('VideoEncoder' in window)) {
    $('render-info').textContent = 'Renderen naar MP4 werkt in deze browser niet (WebCodecs ontbreekt). Probeer Chrome, Edge of Safari.';
  }

  // ---- weertijd laten meelopen
  const tijdNaam = (iso) => new Date(iso).toLocaleString('nl-NL',
    { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  function werkWeerBij() {
    const st = api.tijdstappen();
    $('weer-mee').checked = stand.weer.aan;
    $('weer-opties').hidden = !stand.weer.aan;
    $('weer-mee').disabled = st.length < 2;
    if (st.length < 2) return;
    const { totaal } = tijdlijn();
    const uren = totaal * stand.weer.snelheid;
    const eindPos = weerOp(totaal), laatste = st.length - 1;
    const tijdOp = (pos) => {
      const p = Math.min(laatste, pos), i = Math.min(laatste - 1, Math.floor(p));
      const a = Date.parse(st[i]), b = Date.parse(st[i + 1]);
      return new Date(a + (b - a) * (p - i)).toISOString();
    };
    let tekst = `Van ${tijdNaam(st[stand.weer.begin])} tot ${tijdNaam(tijdOp(eindPos))}: ${getal(uren, 1)} uur weer in ${getal(totaal, 1)} s.`;
    if (eindPos > laatste) tekst += ` De verwachting stopt bij ${tijdNaam(st[laatste])}; daarna staat het weer stil.`;
    if (stand.weer.begin === 0) tekst += ' Wolken (één satellietopname) vervagen in de eerste anderhalf uur.';
    else tekst += ' Wolken (één satellietopname) zijn er alleen bij het eerste tijdstip.';
    $('weer-uitleg').textContent = tekst;
  }
  function vulTijden() {
    const keuze = $('weer-begin'), st = api.tijdstappen();
    keuze.length = 0;
    st.forEach((iso, i) => keuze.add(new Option(tijdNaam(iso), String(i))));
    stand.weer.begin = Math.min(stand.weer.begin, Math.max(0, st.length - 1));
    keuze.value = String(stand.weer.begin);
    werkWeerBij();
  }
  $('weer-mee').addEventListener('change', (ev) => { stand.weer.aan = ev.target.checked; bewaar(); werkWeerBij(); });
  $('weer-begin').addEventListener('change', (ev) => { stand.weer.begin = Number(ev.target.value); bewaar(); werkWeerBij(); });
  $('weer-snelheid').value = stand.weer.snelheid;
  $('weer-snelheid').addEventListener('change', (ev) => {
    const w = Number(ev.target.value);
    stand.weer.snelheid = Number.isFinite(w) && w >= 0 ? w : 3;
    ev.target.value = stand.weer.snelheid;
    bewaar(); werkWeerBij();
  });

  // steden in de keuzelijst zodra ze geladen zijn
  function vulSteden() {
    const keuze = $('punt-stad');
    keuze.length = 1;
    for (const s of [...api.steden()].sort((a, b) => a.naam.localeCompare(b.naam, 'nl'))) keuze.add(new Option(s.naam, s.naam));
  }

  tekenLijst();
  zichtVeranderd();
  return { zichtVeranderd, vulSteden, vulTijden, bezig: () => speelt || renderen, cameraOp, tijdlijn };
}
