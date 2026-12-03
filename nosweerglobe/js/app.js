// NOS Weerglobe — tekent een draaibare aardbol in NOS-stijl met een kleurlaag
// (temperatuur, neerslag, …) en bewegende windlijnen.
//
// Opbouw van het beeld, van onder naar boven:
//   canvas #kaart     achtergrond, zee + dieptes, land, kleurlaag, grenzen
//   canvas #deeltjes  de windlijnen (worden elk beeldje een stukje verder getekend)
//   canvas #etiketten labels van de isobaren (H, L en drukwaarden)
//   canvas #plaatsen  steden met bewegend weericoon, temperaturen en naam
// Beide zijn intern 1920 × 1920; de browser schaalt ze naar het scherm.

import { LAGEN, STIJL } from './lagen.js';
import { leesBestanden } from './eigen.js';
import { koppelAnimatie } from './animatie.js';
import { maakGpu } from './gpu.js';

const B = 1920;                 // breedte en hoogte van het beeld
const MIDDEN = B / 2;
const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;
const BEGIN = { lon: 9, lat: 47.65, R: 525 };   // beginstand, zoals in de basis-SVG
const AANTAL_DEELTJES = 1800;   // minder lijnen: rustiger beeld
const MAX_LEEFTIJD = 150;       // beeldjes dat een windlijn leeft (langer, want ze gaan trager)

const $ = (id) => document.getElementById(id);
const kaart = $('kaart');
const ctx = kaart.getContext('2d');
const dctx = $('deeltjes').getContext('2d');
const stage = $('stage');

const VERSCHUIVING = { dx: 0, dy: 250 };       // vaste plek van de bol: 250 pixels onder het midden
const zicht = { ...BEGIN, ...VERSCHUIVING };     // middelpunt van de bol (graden) en straal (pixels)
let as = {};                    // de drie assen van het beeld, zie rekenAssen()
const projectie = d3.geoOrthographic().translate([MIDDEN, MIDDEN]).clipAngle(90).precision(0.4);
// middelpunt van de bol op het beeld: het midden plus de verschuiving (zicht.dx, zicht.dy)
let midX = MIDDEN, midY = MIDDEN;
const pad = d3.geoPath(projectie, ctx);

const geo = { land: null, landGrof: null, grenzen: null, grenzenGrof: null, dieptes: null, dieptesGrof: null, meren: null };

// ---- kaartvormen vereenvoudigen naar wat er op deze zoomstand te zien is
// De fijne kaart (Natural Earth 50m, zeedieptes) heeft veel meer punten dan er pixels
// zijn: bij de beginstand is een pixel ruim 0,1°. Elke keer al die punten projecteren
// kostte ruim 150 ms per scherp beeld. Daarom per zoomniveau een vereenvoudigde
// versie (Douglas-Peucker, tot ruim een halve pixel), eenmalig uitgerekend en bewaard.
const VORM_NIVEAUS = [0.1, 0.05, 0.025, 0.0125];   // toegestane afwijking in graden

function vereenvoudigLijn(punten, tol, dicht) {
  const n = punten.length;
  if (n <= (dicht ? 4 : 2)) return punten;
  const houd = new Uint8Array(n);
  houd[0] = houd[n - 1] = 1;
  const stapel = [0, n - 1], t2 = tol * tol;
  while (stapel.length) {
    const eind = stapel.pop(), begin = stapel.pop();
    const [ax, ay] = punten[begin], [bx, by] = punten[eind];
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    let verst = -1, max = t2;
    for (let i = begin + 1; i < eind; i++) {
      const [px, py] = punten[i];
      let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = px - ax - t * dx, ey = py - ay - t * dy, d2 = ex * ex + ey * ey;
      if (d2 > max) { max = d2; verst = i; }
    }
    if (verst > 0) { houd[verst] = 1; stapel.push(begin, verst, verst, eind); }
  }
  const uit = [];
  for (let i = 0; i < n; i++) if (houd[i]) uit.push(punten[i]);
  return uit;
}

// Oppervlak van een ring in lengte/breedte, met teken: het teken geeft de draairichting.
function ringOppervlak(r) {
  let s = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) s += r[j][0] * r[i][1] - r[i][0] * r[j][1];
  return s / 2;
}

function vereenvoudig(g, tol) {
  if (!g) return g;
  // Een klein vlak kan bij vereenvoudigen tot een driehoekje met de andere draairichting
  // worden. d3 leest dat als 'de hele wereld behalve dit vlak' en kleurt (aan de rand
  // van de bol) alles: zo verdween tijdens slepen soms al het land onder één meertje.
  // Draait de ring om of wordt hij bijna plat, dan houden we het origineel.
  const ring = (r) => {
    const v = vereenvoudigLijn(r, tol, true);
    if (v === r) return r;
    const a = ringOppervlak(r), b = ringOppervlak(v);
    return Math.sign(a) !== Math.sign(b) || Math.abs(b) < Math.abs(a) * 0.5 ? r : v;
  };
  const vlak = (rings) => rings.map(ring).filter((r, i) => i > 0 ? r.length >= 4 : true);
  switch (g.type) {
    case 'Polygon': return { type: 'Polygon', coordinates: vlak(g.coordinates) };
    case 'MultiPolygon': return { type: 'MultiPolygon', coordinates: g.coordinates.map(vlak).filter((v) => v[0].length >= 4) };
    case 'LineString': return { type: 'LineString', coordinates: vereenvoudigLijn(g.coordinates, tol, false) };
    case 'MultiLineString': return { type: 'MultiLineString', coordinates: g.coordinates.map((l) => vereenvoudigLijn(l, tol, false)) };
    case 'Feature': return { ...g, geometry: vereenvoudig(g.geometry, tol) };
    case 'FeatureCollection': return { ...g, features: g.features.map((f) => vereenvoudig(f, tol)) };
    case 'GeometryCollection': return { ...g, geometries: g.geometries.map((x) => vereenvoudig(x, tol)) };
    default: return g;
  }
}

// ---- snel tekenen van kaartvlakken en -lijnen
// d3.geoPath knipt elke vorm netjes af op de rand van de bol, maar rekent daarvoor
// elk punt door, ook alles wat achter de bol ligt (±0,5 µs per punt; de zeedieptes
// alleen al hebben 160.000 punten). Daarom per vlak vooraf: de punten als eenheids-
// vectoren en een kapje (middelpunt + straal) dat het hele vlak omvat. Bij het tekenen:
// - ligt het kapje achter de bol of buiten beeld: overslaan;
// - ligt het helemaal aan de voorkant: zelf projecteren (een paar vermenigvuldigingen
//   per punt) en punten die minder dan een halve pixel opschuiven overslaan;
// - alleen wat over de rand van de bol loopt gaat nog via d3.
const voorbereid = new WeakMap();

function delenVan(g, soort, uit = []) {
  if (!g) return uit;
  if (g.type === 'Feature') return delenVan(g.geometry, soort, uit);
  if (g.type === 'FeatureCollection') { for (const f of g.features) delenVan(f, soort, uit); return uit; }
  if (g.type === 'GeometryCollection') { for (const x of g.geometries) delenVan(x, soort, uit); return uit; }
  if (soort === 'vlak' && g.type === 'Polygon') uit.push(g.coordinates);
  if (soort === 'vlak' && g.type === 'MultiPolygon') uit.push(...g.coordinates);
  if (soort === 'lijn' && g.type === 'LineString') uit.push([g.coordinates]);
  if (soort === 'lijn' && g.type === 'MultiLineString') for (const l of g.coordinates) uit.push([l]);
  return uit;
}

function bereidVoor(g, soort) {
  let lijst = voorbereid.get(g);
  if (lijst) return lijst;
  lijst = delenVan(g, soort).map((ringen) => {
    let mx = 0, my = 0, mz = 0, n = 0;
    const xyz = ringen.map((ring) => {
      const a = new Float32Array(ring.length * 3);
      ring.forEach(([lon, lat], i) => {
        const l = lon * RAD, f = lat * RAD, cf = Math.cos(f);
        a[i * 3] = cf * Math.cos(l); a[i * 3 + 1] = cf * Math.sin(l); a[i * 3 + 2] = Math.sin(f);
        mx += a[i * 3]; my += a[i * 3 + 1]; mz += a[i * 3 + 2]; n++;
      });
      return a;
    });
    const lengte = Math.hypot(mx, my, mz) || 1;
    mx /= lengte; my /= lengte; mz /= lengte;
    let minCos = 1;                       // de verste hoek tot het middelpunt
    for (const a of xyz) for (let i = 0; i < a.length; i += 3) {
      const c = a[i] * mx + a[i + 1] * my + a[i + 2] * mz;
      if (c < minCos) minCos = c;
    }
    const straal = Math.min(Math.PI, Math.acos(Math.max(-1, minCos)) + 0.02);   // marge voor gebogen randen
    return { ringen, xyz, mx, my, mz, sinR: Math.sin(Math.min(straal, Math.PI / 2)), groot: straal >= Math.PI / 2 };
  });
  voorbereid.set(g, lijst);
  return lijst;
}

// Voegt de vlakken van g toe aan het pad van c (zelf beginPath en fill/stroke doen).
function vlakkenPad(c, g, soort = 'vlak') {
  if (!g) return;
  const R = zicht.R, { cx, cy, cz, ex, ey, nx, ny, nz } = as;
  const vorigeContext = pad.context();
  for (const d of bereidVoor(g, soort)) {
    const kijk = d.mx * cx + d.my * cy + d.mz * cz;            // cosinus van de hoek met de kijkrichting
    if (!d.groot && kijk < -d.sinR) continue;                   // helemaal achter de bol
    if (!d.groot && kijk > 0) {                                 // buiten beeld (ingezoomd)?
      const px = midX + R * (d.mx * ex + d.my * ey), py = midY - R * (d.mx * nx + d.my * ny + d.mz * nz);
      const r = R * d.sinR + 2;
      if (px + r < 0 || px - r > B || py + r < 0 || py - r > B) continue;
    }
    if (!d.groot && kijk > d.sinR) {                            // helemaal aan de voorkant: zelf
      for (const a of d.xyz) {
        let lx = 1e9, ly = 1e9;
        const laatste = a.length - 3;
        for (let i = 0; i <= laatste; i += 3) {
          const X = a[i], Y = a[i + 1], Z = a[i + 2];
          const x = midX + R * (X * ex + Y * ey), y = midY - R * (X * nx + Y * ny + Z * nz);
          if (i === 0) c.moveTo(x, y);
          else if (i === laatste || Math.abs(x - lx) + Math.abs(y - ly) > 0.6) c.lineTo(x, y);
          else continue;
          lx = x; ly = y;
        }
        if (soort === 'vlak') c.closePath();
      }
      continue;
    }
    if (soort === 'lijn') {                                     // lijn over de rand: onderbreken
      for (const a of d.xyz) {
        let bezig = false;
        for (let i = 0; i < a.length; i += 3) {
          const X = a[i], Y = a[i + 1], Z = a[i + 2];
          if (X * cx + Y * cy + Z * cz <= 0) { bezig = false; continue; }
          const x = midX + R * (X * ex + Y * ey), y = midY - R * (X * nx + Y * ny + Z * nz);
          if (bezig) c.lineTo(x, y); else { c.moveTo(x, y); bezig = true; }
        }
      }
      continue;
    }
    pad.context(c);                                             // vlak over de rand: netjes via d3
    pad({ type: 'Polygon', coordinates: d.ringen });
  }
  pad.context(vorigeContext);
}

// tijdens slepen: de meren op de grofste stand (die kaart heeft geen grove versie)
let merenGrof = null;
function vereenvoudigdGrof(vorm) {
  return merenGrof || (merenGrof = vereenvoudig(vorm, 0.2));
}

const vormOpslag = new WeakMap();   // vorm -> [versie per niveau]
function opZoom(vorm) {
  if (!vorm) return vorm;
  const tol = 0.6 * DEG / zicht.R;              // ruim een halve pixel, in graden
  let niveau = VORM_NIVEAUS.findIndex((t) => t <= tol);
  if (niveau < 0) return vorm;                  // ver ingezoomd: de volle kaart
  let versies = vormOpslag.get(vorm);
  if (!versies) vormOpslag.set(vorm, versies = []);
  return versies[niveau] || (versies[niveau] = vereenvoudig(vorm, VORM_NIVEAUS[niveau]));
}
let index = null;               // inhoud van data/index.json
const rasters = new Map();      // bestandsnaam -> geladen raster
let laag = null;                // { meta, raster, lut } van de gekozen kleurlaag
let wind = null;                // { meta, u, v, snelheid }
let sleept = false;

// ---------------------------------------------------------------- projectie

// Orthografisch: we kijken van oneindig ver recht op de bol. Elk punt op de bol
// is een vector (X, Y, Z); het beeld heeft een as naar rechts (e), omhoog (n)
// en naar de kijker toe (c).
function rekenAssen() {
  const l = zicht.lon * RAD, f = zicht.lat * RAD;
  const sl = Math.sin(l), cl = Math.cos(l), sf = Math.sin(f), cf = Math.cos(f);
  as = { ex: -sl, ey: cl, nx: -sf * cl, ny: -sf * sl, nz: cf, cx: cf * cl, cy: cf * sl, cz: sf };
  midX = MIDDEN + zicht.dx;
  midY = MIDDEN + zicht.dy;
  projectie.rotate([-zicht.lon, -zicht.lat]).scale(zicht.R).translate([midX, midY]);
}

// beeldpunt -> [lengte, breedte], of null buiten de bol
function naarLonLat(x, y) {
  const px = (x - midX) / zicht.R, py = (midY - y) / zicht.R;
  const d = px * px + py * py;
  if (d > 1) return null;
  const pz = Math.sqrt(1 - d);
  const X = px * as.ex + py * as.nx + pz * as.cx;
  const Y = px * as.ey + py * as.ny + pz * as.cy;
  const Z = py * as.nz + pz * as.cz;
  return [Math.atan2(Y, X) * DEG, Math.asin(Z) * DEG];
}

// [lengte, breedte] -> beeldpunt in sx, sy; geeft false aan de achterkant van de bol
let sx = 0, sy = 0;
function naarBeeld(lon, lat) {
  const l = lon * RAD, f = lat * RAD, cf = Math.cos(f);
  const X = cf * Math.cos(l), Y = cf * Math.sin(l), Z = Math.sin(f);
  if (X * as.cx + Y * as.cy + Z * as.cz <= 0) return false;
  sx = midX + zicht.R * (X * as.ex + Y * as.ey);
  sy = midY - zicht.R * (X * as.nx + Y * as.ny + Z * as.nz);
  return true;
}

// ---------------------------------------------------------------- rasters

// Waarde op een willekeurige plek, vloeiend tussen de vier omliggende rasterpunten.
function monster(r, d, lon, lat) {
  let gx = (lon - r.lon0) / r.dx;
  let gy = (lat - r.lat0) / r.dy;
  if (r.regionaal) {                             // raster van een deel van de wereld
    if (gx < 0) gx += 360 / r.dx;                // lengte -180…180 of 0…360: beide goed
    if (gx > r.nx - 1 || gy < 0 || gy > r.ny - 1) return NaN;   // erbuiten: geen waarde
  }
  gx -= Math.floor(gx / r.nx) * r.nx;            // rondom de aarde doorlopen
  if (gy < 0) gy = 0; else if (gy > r.ny - 1) gy = r.ny - 1;
  const x0 = gx | 0, y0 = gy | 0;
  const x1 = (x0 + 1) % r.nx, y1 = y0 + 1 < r.ny ? y0 + 1 : y0;
  const fx = gx - x0, fy = gy - y0;
  const boven = d[y0 * r.nx + x0] * (1 - fx) + d[y0 * r.nx + x1] * fx;
  const onder = d[y1 * r.nx + x0] * (1 - fx) + d[y1 * r.nx + x1] * fx;
  return boven * (1 - fy) + onder * fy;
}

// Strijkt een raster glad: elk punt wordt het gemiddelde van zichzelf en zijn
// acht buren, 'keer' maal achter elkaar. Het resultaat komt terug in d.
function strijkGlad(d, nx, ny, keer) {
  let a = d, b = new Float32Array(d.length);
  for (let n = 0; n < keer; n++) {
    for (let y = 0; y < ny; y++) {
      const y0 = (y > 0 ? y - 1 : y) * nx, y1 = y * nx, y2 = (y < ny - 1 ? y + 1 : y) * nx;
      for (let x = 0; x < nx; x++) {
        const l = (x + nx - 1) % nx, r = (x + 1) % nx;
        b[y1 + x] = (a[y0 + l] + a[y0 + x] + a[y0 + r] + a[y1 + l] + a[y1 + x] + a[y1 + r]
          + a[y2 + l] + a[y2 + x] + a[y2 + r]) / 9;
      }
    }
    [a, b] = [b, a];
  }
  if (a !== d) d.set(a);
  if (gpu) gpu.gewijzigd(d);
}

const naarGetallen = (lijst) => Float32Array.from(lijst, (w) => (w == null ? NaN : w));

async function laadRaster(meta, bestand = meta.bestand) {
  if (!rasters.has(bestand)) {
    const j = await (await fetch('data/' + bestand, { cache: 'no-cache' })).json();
    const r = { nx: j.nx, ny: j.ny, lon0: j.lon0, lat0: j.lat0, dx: j.dx, dy: j.dy, regionaal: !!j.regionaal };
    if (j.soort === 'vector') {
      r.u = naarGetallen(j.u);
      r.v = naarGetallen(j.v);
      r.snelheid = r.u.map((u, i) => Math.hypot(u, r.v[i]));
    } else {
      r.waarden = naarGetallen(j.waarden);
      if (j.sneeuw) r.sneeuw = Float32Array.from(j.sneeuw);   // deel dat als sneeuw valt, 0–1
    }
    rasters.set(bestand, r);
  }
  return rasters.get(bestand);
}

// ---------------------------------------------------------------- kleuren

// Maakt van een kleurschaal een opzoektabel van LUT_N kleuren tussen min en max.
// Fijn genoeg voor schalen met kleine stappen onderin (neerslag: 0,3 tot 30 mm/u).
const LUT_N = 8192, LUT_EIND = LUT_N - 1;
function maakLut(schaal, gelijk = false) {
  const stops = schaal.map(([w, hex, a = 1]) => {
    const n = parseInt(hex.slice(1), 16);
    return [w, n >> 16, (n >> 8) & 255, n & 255, a * 255];
  });
  const min = stops[0][0], max = stops[stops.length - 1][0];
  const tabel = new Uint32Array(LUT_N);
  let s = 0;
  for (let i = 0; i < LUT_N; i++) {
    const w = min + (max - min) * i / LUT_EIND;
    while (s < stops.length - 2 && w > stops[s + 1][0]) s++;
    const a = stops[s], b = stops[s + 1];
    const t = Math.min(1, Math.max(0, (w - a[0]) / (b[0] - a[0])));
    const k = (n) => Math.round(a[n] + (b[n] - a[n]) * t);
    tabel[i] = ((k(4) << 24) | (k(3) << 16) | (k(2) << 8) | k(1)) >>> 0;   // volgorde ABGR
  }
  // plek in de legenda (0–1): naar waarde, of bij 'gelijk' elke stap even breed
  const waarden = stops.map((st) => st[0]);
  const plek = !gelijk ? (w) => (w - min) / (max - min) : (w) => {
    let i = 0;
    while (i < waarden.length - 2 && w > waarden[i + 1]) i++;
    const t = Math.min(1, Math.max(0, (w - waarden[i]) / (waarden[i + 1] - waarden[i])));
    return (i + t) / (waarden.length - 1);
  };
  // omgekeerd: van plek in de legenda naar waarde
  const waardeOp = !gelijk ? (f) => min + (max - min) * f : (f) => {
    const x = f * (waarden.length - 1), i = Math.min(waarden.length - 2, Math.floor(x));
    return waarden[i] + (waarden[i + 1] - waarden[i]) * (x - i);
  };
  return { min, max, tabel, plek, waardeOp, gelijk };
}

// ---------------------------------------------------------------- tekenen

const lapje = document.createElement('canvas');   // de kleurlaag op lagere resolutie

// Lagen per pixel op de grafische kaart (js/gpu.js). Lukt WebGL2 niet, of staat
// ?cpu in het adres, dan rekent de CPU zoals vroeger (de code hieronder).
const gpu = new URLSearchParams(location.search).has('cpu') ? null : maakGpu();
const gpuWerkt = () => gpu && gpu.werkt();
// op de GPU kost resolutie bijna niets: scherp op volle maat, tijdens slepen de helft
const gpuStand = (maat) => ({ B, maat: maat <= 384 ? B / 2 : B, midX, midY, R: zicht.R, as });
function opDeBol(beeld, dekking = 1) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(midX, midY, zicht.R, 0, 2 * Math.PI);
  ctx.clip();
  ctx.globalAlpha = dekking;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(beeld, 0, 0, B, B);
  ctx.restore();
}

// Welke pixels op de bol liggen en welk punt op aarde daar hoort. Bij afspelen staat
// het beeld stil en verandert alleen de data: dan hoeft deze rekensom (wortel, atan2,
// asin per pixel) niet elk beeldje opnieuw. rand = ook de pixels net buiten de bol,
// doorgetrokken vanaf de rand (voor de nachtschaduw).
const bolOpslag = new Map();
function bolPunten(maat, rand) {
  const sleutel = [maat, rand, zicht.lon, zicht.lat, zicht.R, midX, midY].join('|');
  const oud = bolOpslag.get(sleutel);
  if (oud) return oud;
  const stap = B / maat, R = zicht.R, extra = rand ? 1 : 0;
  const vanX = Math.max(0, Math.floor((midX - R) / stap) - extra), totX = Math.min(maat, Math.ceil((midX + R) / stap) + extra);
  const vanY = Math.max(0, Math.floor((midY - R) / stap) - extra), totY = Math.min(maat, Math.ceil((midY + R) / stap) + extra);
  const ruimte = Math.max(0, (totX - vanX) * (totY - vanY));
  const idx = new Int32Array(ruimte), X = new Float32Array(ruimte), Y = new Float32Array(ruimte), Z = new Float32Array(ruimte);
  let n = 0;
  for (let j = vanY; j < totY; j++) {
    const py0 = (midY - (j + 0.5) * stap) / R;
    for (let i = vanX; i < totX; i++) {
      let pxx = ((i + 0.5) * stap - midX) / R, py = py0;
      let afstand = pxx * pxx + py * py;
      if (afstand > 1) {
        if (!rand) continue;
        const k = 1 / Math.sqrt(afstand);
        pxx *= k; py *= k; afstand = 1;
      }
      const pz = Math.sqrt(1 - afstand);
      idx[n] = j * maat + i;
      X[n] = pxx * as.ex + py * as.nx + pz * as.cx;
      Y[n] = pxx * as.ey + py * as.ny + pz * as.cy;
      Z[n] = py * as.nz + pz * as.cz;
      n++;
    }
  }
  const p = { n, idx, X, Y, Z, lon: null, lat: null };
  if (bolOpslag.size > 4) bolOpslag.clear();
  bolOpslag.set(sleutel, p);
  return p;
}

// Twee kleuren (ABGR) mengen: f = 0 geeft a, f = 1 geeft b.
function mengPixel(a, b, f) {
  const g = 1 - f;
  return (((((a >>> 24) * g + (b >>> 24) * f) | 0) << 24) | ((((a >> 16) & 255) * g + ((b >> 16) & 255) * f) << 16)
    | ((((a >> 8) & 255) * g + ((b >> 8) & 255) * f) << 8) | (((a & 255) * g + (b & 255) * f) | 0)) >>> 0;
}

// lengte en breedte bij de punten van bolPunten, één keer per beeldstand en maat
function lonLatVan(p) {
  if (!p.lon) {
    p.lon = new Float32Array(p.n); p.lat = new Float32Array(p.n);
    for (let k = 0; k < p.n; k++) { p.lon[k] = Math.atan2(p.Y[k], p.X[k]) * DEG; p.lat[k] = Math.asin(p.Z[k]) * DEG; }
  }
  return p;
}

// Zee-ijs als vinkje: wit, dekking naar bedekking (%), over elke kleurlaag heen.
let zeeijs = null;   // { meta, raster, lut }
function tekenZeeijs(snel) {
  if (!zeeijs || !$('zeeijs').checked) return;
  const maat = snel ? 384 : 960;
  if (gpuWerkt()) {
    const beeld = gpu.raster(gpuStand(maat), { r: zeeijs.raster, waarden: zeeijs.raster.waarden, lut: zeeijs.lut, ijs: true });
    if (beeld) { opDeBol(beeld); return; }
  }
  lapje.width = lapje.height = maat;
  const lctx = lapje.getContext('2d');
  const beeld = lctx.createImageData(maat, maat);
  const px = new Uint32Array(beeld.data.buffer);
  const { raster, lut } = zeeijs, d = raster.waarden;
  const factor = LUT_EIND / (lut.max - lut.min);
  const p = bolPunten(maat, false);
  const { lon, lat } = lonLatVan(p);
  for (let k = 0; k < p.n; k++) {
    if (lat[k] > -50 && lat[k] < 35) continue;      // zee-ijs ligt alleen ver naar de polen
    const w = monster(raster, d, lon[k], lat[k]);
    if (!(w > 0)) continue;                        // geen ijs of geen waarde (land)
    const n = w >= lut.max ? LUT_EIND : ((w - lut.min) * factor) | 0;
    px[p.idx[k]] = lut.tabel[n];
  }
  lctx.putImageData(beeld, 0, 0);
  ctx.save();
  ctx.beginPath();
  ctx.arc(midX, midY, zicht.R, 0, 2 * Math.PI);
  ctx.clip();
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(lapje, 0, 0, B, B);
  ctx.restore();
}

function tekenKleurlaag(maat) {
  if (gpuWerkt()) {
    const sneeuw = laag.sneeuw && $('sneeuw').checked ? laag.sneeuw : null;
    const beeld = gpu.raster(gpuStand(maat), { r: laag.raster, waarden: laag.waarden, lut: laag.lut,
      sneeuw, sneeuwLut: sneeuw && laag.sneeuwLut });
    if (beeld) { opDeBol(beeld, $('dekking').value / 100); return; }
  }
  lapje.width = lapje.height = maat;
  const lctx = lapje.getContext('2d');
  const beeld = lctx.createImageData(maat, maat);
  const px = new Uint32Array(beeld.data.buffer);
  const { raster, lut } = laag;
  const d = laag.waarden;
  const factor = LUT_EIND / (lut.max - lut.min);
  const sneeuw = laag.sneeuw && $('sneeuw').checked ? laag.sneeuw : null;
  const sTabel = sneeuw && laag.sneeuwLut.tabel;
  const p = bolPunten(maat, false);
  const { lon, lat } = lonLatVan(p);
  const { idx } = p;
  for (let k = 0; k < p.n; k++) {
    const w = monster(raster, d, lon[k], lat[k]);
    if (w !== w) continue;                         // geen waarde (NaN)
    let n = (w - lut.min) * factor;
    n = n < 0 ? 0 : n > LUT_EIND ? LUT_EIND : n | 0;
    if (sneeuw) {                                  // regen, sneeuw of iets ertussen
      const f = monster(raster, sneeuw, lon[k], lat[k]);
      if (f >= 0.98) { px[idx[k]] = sTabel[n]; continue; }
      if (f > 0.02) { px[idx[k]] = mengPixel(lut.tabel[n], sTabel[n], f); continue; }
    }
    px[idx[k]] = lut.tabel[n];
  }
  lctx.putImageData(beeld, 0, 0);
  ctx.save();
  ctx.beginPath();
  ctx.arc(midX, midY, zicht.R, 0, 2 * Math.PI);
  ctx.clip();
  ctx.globalAlpha = $('dekking').value / 100;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(lapje, 0, 0, B, B);
  ctx.restore();
}

// ---- beeldlagen: een wereldkaart als plaatje (reliëf, satellietwolken)

let relief = null, wolken = null;   // { w, h, d: grijswaarde per pixel, … }

// Reliëf: 206 is in het Natural Earth-beeld 'vlak'. Donkerder wordt een
// koel blauwgrijze schaduw (#26323f; zwart maakt het land vaal), lichter een
// wit lichtje; vlak land blijft onaangeroerd. Pixels zijn 0xAABBGGRR.
const RELIEF_TABEL = new Uint32Array(256).map((_, v) => {
  if (v < 206) return ((Math.round(Math.min(1, (206 - v) / 90) * 80) << 24) | 0x3f3226) >>> 0;
  return ((Math.round(Math.min(1, (v - 206) / 49) * 70) << 24) | 0xffffff) >>> 0;
});

// Wolken volgens de wolkenschaal van Weatherscape (blad 'Regenkleurenschaal
// Weatherscape', tab Wolkenschaal): bedekking in % → kleur en dekking (0–255).
// Ons beeld is infrarood, geen bedekking: hoe kouder (= hoger wolkendek) hoe
// lichter. Grijswaarde 100 en lager rekenen we als 0 %, 210 en hoger als 100 %.
// Pixels zijn 0xAABBGGRR; 0 = geen opname.
// De dekking ligt hoger dan in het blad (daar 15 tot 115): op de globe kwamen de
// wolken te doorschijnend over. Kleuren en verloop zijn die van het blad.
const WOLKEN_SCHAAL = [
  [0, '#c2cedb', 0], [15, '#c2cedb', 0], [20, '#c2cedb', 25], [35, '#d3dce6', 55],
  [50, '#e2e8ef', 90], [65, '#eef2f6', 125], [80, '#f6f8fb', 155], [95, '#fcfdfe', 180],
  [100, '#ffffff', 195],
];
const WOLKEN_TABEL = new Uint32Array(256).map((_, v) => {
  const procent = Math.min(100, Math.max(0, (v - 100) / 110 * 100));
  let i = 0;
  while (i < WOLKEN_SCHAAL.length - 2 && procent > WOLKEN_SCHAAL[i + 1][0]) i++;
  const [w0, k0, a0] = WOLKEN_SCHAAL[i], [w1, k1, a1] = WOLKEN_SCHAAL[i + 1];
  const t = (procent - w0) / (w1 - w0);
  const n0 = parseInt(k0.slice(1), 16), n1 = parseInt(k1.slice(1), 16);
  const kanaal = (schuif) => Math.round(((n0 >> schuif) & 255) * (1 - t) + ((n1 >> schuif) & 255) * t);
  const a = Math.round(a0 * (1 - t) + a1 * t);
  return ((a << 24) | (kanaal(0) << 16) | (kanaal(8) << 8) | kanaal(16)) >>> 0;
});

function laadBeeld(url) {
  return new Promise((klaar, mislukt) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const cctx = c.getContext('2d', { willReadFrequently: true });
      cctx.drawImage(img, 0, 0);
      const rgba = cctx.getImageData(0, 0, c.width, c.height).data;
      const d = new Uint8Array(c.width * c.height);
      for (let i = 0; i < d.length; i++) d[i] = rgba[i * 4];
      klaar({ w: c.width, h: c.height, d });
    };
    img.onerror = mislukt;
    img.src = url;
  });
}

// Tekent een wereldkaart-plaatje (lengte -180…180, breedte 90…-90) op de bol.
// knip() geeft het pad waarbinnen getekend mag worden.
function tekenBeeldlaag(beeld, tabel, maat, knip) {
  if (gpuWerkt()) {
    const uit = gpu.beeld(gpuStand(maat), beeld, tabel);
    if (uit) {
      ctx.save();
      ctx.beginPath();
      knip();
      ctx.clip();
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(uit, 0, 0, B, B);
      ctx.restore();
      return;
    }
  }
  lapje.width = lapje.height = maat;
  const lctx = lapje.getContext('2d');
  const uit = lctx.createImageData(maat, maat);
  const px = new Uint32Array(uit.data.buffer);
  const { w, h, d } = beeld;
  // lengte en breedte per pixel delen de lagen op dezelfde maat (kleurlaag, wolken,
  // reliëf): de goniometrie (atan2, asin) gebeurt zo maar één keer per beeldstand
  const p = bolPunten(maat, false);
  const { lon, lat } = lonLatVan(p);
  const fu0 = w / 360, fv0 = h / 180;
  for (let k = 0; k < p.n; k++) {
    // vloeiend tussen de vier omliggende pixels van het plaatje
    let u = (lon[k] + 180) * fu0 - 0.5;
    let v = (90 - lat[k]) * fv0 - 0.5;
    if (u < 0) u += w;
    if (v < 0) v = 0; else if (v > h - 1) v = h - 1;
    const u0 = u | 0, v0 = v | 0, u1 = u0 + 1 < w ? u0 + 1 : 0, v1 = v0 + 1 < h ? v0 + 1 : v0;
    const fu = u - u0, fv = v - v0;
    const boven = d[v0 * w + u0] * (1 - fu) + d[v0 * w + u1] * fu;
    const onder = d[v1 * w + u0] * (1 - fu) + d[v1 * w + u1] * fu;
    px[p.idx[k]] = tabel[(boven * (1 - fv) + onder * fv + 0.5) | 0];
  }
  lctx.putImageData(uit, 0, 0);
  ctx.save();
  ctx.beginPath();
  knip();
  ctx.clip();
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(lapje, 0, 0, B, B);
  ctx.restore();
}

// ---- satellietkaart: een kleurenfoto van de aarde als ondergrond

// De foto is bewerkt voor leesbaarheid van wat eroverheen komt:
// - wit:   het lichtste punt (ijs, woestijn) wordt teruggebracht tot deze waarde.
//          Bij 146 haalt een witte lijn of letter overal minstens 3 : 1; nu
//          staat hij hoger omdat het beeld anders te vlak wordt (op ijs en
//          woestijn is wit dan ongeveer 1,9 : 1).
// - zwart: het donkerste punt (diepe oceaan) wordt opgetild, zodat de zee niet dichtloopt
// - gamma: kleiner dan 1 maakt de middentonen lichter (meer tekening in het land)
// - kleur: 1 = de kleuren van de foto, 0 = zwart-wit
const SATELLIET = { zwart: 10, wit: 190, gamma: 0.9, kleur: 0.92 };
const SATELLIET_TOON = new Uint8Array(256).map((_, v) =>
  SATELLIET.zwart + Math.pow(v / 255, SATELLIET.gamma) * (SATELLIET.wit - SATELLIET.zwart));
let satelliet = null;   // { w, h, px: kleur per pixel }, pas geladen als de keuze aan gaat

function laadSatelliet() {
  return new Promise((klaar, mislukt) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const cctx = c.getContext('2d', { willReadFrequently: true });
      cctx.drawImage(img, 0, 0);
      const data = cctx.getImageData(0, 0, c.width, c.height).data;
      klaar({ w: c.width, h: c.height, px: new Uint32Array(data.buffer) });
    };
    img.onerror = mislukt;
    img.src = 'geo/satelliet.jpg';
  });
}

function tekenSatelliet(maat) {
  if (gpuWerkt()) {
    const beeld = gpu.satelliet(gpuStand(maat), satelliet, SATELLIET_TOON, SATELLIET.kleur);
    if (beeld) { opDeBol(beeld); return; }
  }
  lapje.width = lapje.height = maat;
  const lctx = lapje.getContext('2d');
  const uit = lctx.createImageData(maat, maat);
  const px = new Uint32Array(uit.data.buffer);
  const { w, h, px: d } = satelliet;
  const stap = B / maat, R = zicht.R;
  const vanX = Math.max(0, Math.floor((midX - R) / stap)), totX = Math.min(maat, Math.ceil((midX + R) / stap));
  const vanY = Math.max(0, Math.floor((midY - R) / stap)), totY = Math.min(maat, Math.ceil((midY + R) / stap));
  for (let j = vanY; j < totY; j++) {
    const py = (midY - (j + 0.5) * stap) / R;
    for (let i = vanX; i < totX; i++) {
      const pxx = ((i + 0.5) * stap - midX) / R;
      const afstand = pxx * pxx + py * py;
      if (afstand > 1) continue;
      const pz = Math.sqrt(1 - afstand);
      const X = pxx * as.ex + py * as.nx + pz * as.cx;
      const Y = pxx * as.ey + py * as.ny + pz * as.cy;
      const Z = py * as.nz + pz * as.cz;
      let u = (Math.atan2(Y, X) / Math.PI + 1) / 2 * w - 0.5;
      let v = (0.5 - Math.asin(Z) / Math.PI) * h - 0.5;
      if (u < 0) u += w;
      if (v < 0) v = 0; else if (v > h - 1) v = h - 1;
      const u0 = u | 0, v0 = v | 0, u1 = (u0 + 1) % w, v1 = v0 + 1 < h ? v0 + 1 : v0;
      const fu = u - u0, fv = v - v0;
      const a = d[v0 * w + u0], b = d[v0 * w + u1], c = d[v1 * w + u0], e = d[v1 * w + u1];
      // per kleur (rood, groen, blauw) vloeiend tussen de vier omliggende pixels
      const g0 = (1 - fu) * (1 - fv), g1 = fu * (1 - fv), g2 = (1 - fu) * fv, g3 = fu * fv;
      const rood = (a & 255) * g0 + (b & 255) * g1 + (c & 255) * g2 + (e & 255) * g3;
      const groen = (a >> 8 & 255) * g0 + (b >> 8 & 255) * g1 + (c >> 8 & 255) * g2 + (e >> 8 & 255) * g3;
      const blauw = (a >> 16 & 255) * g0 + (b >> 16 & 255) * g1 + (c >> 16 & 255) * g2 + (e >> 16 & 255) * g3;
      // toon aanpassen (zie SATELLIET_TOON) en de kleur iets richting grijs
      const tr = SATELLIET_TOON[rood | 0], tg = SATELLIET_TOON[groen | 0], tb = SATELLIET_TOON[blauw | 0];
      const grijs = 0.3 * tr + 0.59 * tg + 0.11 * tb;
      px[j * maat + i] = (0xff000000
        | ((grijs + (tb - grijs) * SATELLIET.kleur) << 16)
        | ((grijs + (tg - grijs) * SATELLIET.kleur) << 8)
        | (grijs + (tr - grijs) * SATELLIET.kleur)) >>> 0;
    }
  }
  lctx.putImageData(uit, 0, 0);
  ctx.save();
  ctx.beginPath();
  ctx.arc(midX, midY, R, 0, 2 * Math.PI);
  ctx.clip();
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(lapje, 0, 0, B, B);
  ctx.restore();
}

// ---- vlakken, lijnen en punten uit een eigen bestand (GeoJSON, shapefile)

const vectorlaag = document.createElement('canvas');
vectorlaag.width = vectorlaag.height = B;
let vectorKlopt = false;        // het scherpe resultaat bewaren we, net als de ondergrond

function tekenVectorOp(c) {
  pad.context(c);
  pad.pointRadius(9);
  c.lineJoin = c.lineCap = 'round';
  laag.features.forEach((f, i) => {
    const kleur = laag.kleuren[i];
    if (!kleur) return;                          // geen waarde: niet tekenen
    const soort = f.geom.type;
    c.beginPath();
    pad(f.geom);
    if (/LineString/.test(soort)) {
      c.strokeStyle = kleur;
      c.lineWidth = 3;
      c.stroke();
    } else {
      c.fillStyle = kleur;
      c.fill();
      // punten krijgen een witte rand; vlakken een randje in eigen kleur tegen kieren
      c.strokeStyle = /Point/.test(soort) ? '#fff' : kleur;
      c.lineWidth = /Point/.test(soort) ? 2.5 : 1;
      c.stroke();
    }
  });
  pad.context(ctx);
}

// Een groot bestand (tienduizenden hoekpunten) is te traag om bij elk beeldje van
// het draaien opnieuw te tekenen. Daarom tekenen we het één keer plat uit op een
// plaatje (lengte tegen breedte) en lezen tijdens het draaien alleen dat plaatje af.
function vectorTextuur() {
  if (laag.textuur) return laag.textuur;
  let [w0, z0, o0, n0] = laag.omhullende;
  w0 = Math.max(-180, w0); o0 = Math.min(180, o0); z0 = Math.max(-90, z0); n0 = Math.min(90, n0);
  if (o0 - w0 > 300) { w0 = -180; o0 = 180; }
  const rand = Math.max(0.01, (o0 - w0) * 0.005);
  w0 = Math.max(-180, w0 - rand); o0 = Math.min(180, o0 + rand); z0 = Math.max(-90, z0 - rand); n0 = Math.min(90, n0 + rand);
  const w = o0 - w0 > 300 ? 4096 : 2048;
  const h = Math.max(2, Math.min(2048, Math.round(w * (n0 - z0) / (o0 - w0))));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const cctx = c.getContext('2d', { willReadFrequently: true });
  // plat: x loopt met de lengtegraad mee, y met de breedtegraad (verticaal opgerekt tot h)
  const k = w / ((o0 - w0) * RAD);
  const plat = d3.geoEquirectangular().scale(k).translate([-w0 * RAD * k, n0 * RAD * k]).precision(0);
  cctx.setTransform(1, 0, 0, h / ((n0 - z0) * RAD * k), 0, 0);
  const oud = pad.projection();
  pad.projection(plat);
  tekenVectorOp(cctx);
  pad.projection(oud);
  cctx.setTransform(1, 0, 0, 1, 0, 0);
  laag.textuur = { w, h, w0, o0, z0, n0, px: new Uint32Array(cctx.getImageData(0, 0, w, h).data.buffer) };
  return laag.textuur;
}

function tekenVectorSnel(maat) {
  const t = vectorTextuur();
  lapje.width = lapje.height = maat;
  const lctx = lapje.getContext('2d');
  const uit = lctx.createImageData(maat, maat);
  const px = new Uint32Array(uit.data.buffer);
  const stap = B / maat, R = zicht.R;
  const perLon = t.w / (t.o0 - t.w0), perLat = t.h / (t.n0 - t.z0);
  const vanX = Math.max(0, Math.floor((midX - R) / stap)), totX = Math.min(maat, Math.ceil((midX + R) / stap));
  const vanY = Math.max(0, Math.floor((midY - R) / stap)), totY = Math.min(maat, Math.ceil((midY + R) / stap));
  for (let j = vanY; j < totY; j++) {
    const py = (midY - (j + 0.5) * stap) / R;
    for (let i = vanX; i < totX; i++) {
      const pxx = ((i + 0.5) * stap - midX) / R;
      const afstand = pxx * pxx + py * py;
      if (afstand > 1) continue;
      const pz = Math.sqrt(1 - afstand);
      const X = pxx * as.ex + py * as.nx + pz * as.cx;
      const Y = pxx * as.ey + py * as.ny + pz * as.cy;
      const Z = py * as.nz + pz * as.cz;
      const u = (Math.atan2(Y, X) * DEG - t.w0) * perLon | 0;
      const v = (t.n0 - Math.asin(Z) * DEG) * perLat | 0;
      if (u < 0 || u >= t.w || v < 0 || v >= t.h) continue;
      px[j * maat + i] = t.px[v * t.w + u];
    }
  }
  lctx.putImageData(uit, 0, 0);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(lapje, 0, 0, B, B);
}

function tekenVector(snel) {
  ctx.save();
  ctx.globalAlpha = $('dekking').value / 100;
  if (snel && laag.zwaar) {
    ctx.beginPath();
    ctx.arc(midX, midY, zicht.R, 0, 2 * Math.PI);
    ctx.clip();
    tekenVectorSnel(640);
  } else if (snel) {
    tekenVectorOp(ctx);
  } else {
    if (!vectorKlopt) {
      const vctx = vectorlaag.getContext('2d');
      vctx.clearRect(0, 0, B, B);
      tekenVectorOp(vctx);
      vectorKlopt = true;
    }
    ctx.drawImage(vectorlaag, 0, 0);
  }
  ctx.restore();
}

function tekenAchtergrond() {
  ctx.fillStyle = STIJL.ruimte;
  ctx.fillRect(0, 0, B, B);
  const doorzichtig = STIJL.ruimteVerloop + '00';
  const onder = ctx.createLinearGradient(0, 932, 0, B);
  onder.addColorStop(0, doorzichtig);
  onder.addColorStop(1, STIJL.ruimteVerloop);
  ctx.fillStyle = onder;
  ctx.fillRect(0, 932, B, B - 932);
  const boven = ctx.createLinearGradient(0, 1670, 0, 0);
  boven.addColorStop(0, doorzichtig);
  boven.addColorStop(1, STIJL.ruimteVerloop);
  ctx.fillStyle = boven;
  ctx.fillRect(0, 0, B, 1670);
}

// De ondergrond (ruimte, zee, dieptes, land, reliëf, meren) verandert alleen als
// het beeld draait of zoomt. Het scherpe resultaat bewaren we, zodat een
// nieuwe tijdstap of andere laag niet alles opnieuw hoeft te tekenen.
const basis = document.createElement('canvas');
basis.width = basis.height = B;
let basisKlopt = false;

function tekenBasis(snel) {
  tekenAchtergrond();

  // zachte gloed achter de bol: licht aan de rand, uitlopend naar niets
  const R = zicht.R;
  const gloed = ctx.createRadialGradient(midX, midY, R * 0.9, midX, midY, R * 1.28);
  gloed.addColorStop(0, 'rgba(225, 242, 255, 0.55)');
  gloed.addColorStop(0.35, 'rgba(225, 242, 255, 0.22)');
  gloed.addColorStop(1, 'rgba(225, 242, 255, 0)');
  ctx.fillStyle = gloed;
  ctx.beginPath();
  ctx.arc(midX, midY, R * 1.28, 0, 2 * Math.PI);
  ctx.fill();
  if (satelliet && $('satelliet').checked) {    // de foto vervangt zee, land en reliëf
    tekenSatelliet(snel ? 480 : B);
    return;
  }

  ctx.beginPath();
  ctx.arc(midX, midY, zicht.R, 0, 2 * Math.PI);
  ctx.fillStyle = STIJL.water;
  ctx.fill();

  // de fijne zeedieptes zijn pas vanaf twee keer inzoomen echt anders dan de grove,
  // maar kosten bijna twintig keer zoveel tijd
  const dieptes = snel || zicht.R < 2 * BEGIN.R ? geo.dieptesGrof : geo.dieptes || geo.dieptesGrof;
  if (dieptes) {
    for (const [diepte, vorm] of dieptes) {
      ctx.beginPath();
      vlakkenPad(ctx, vorm);
      ctx.fillStyle = STIJL.dieptes[diepte];
      ctx.fill();
    }
  }

  const land = snel ? geo.landGrof : opZoom(geo.land) || geo.landGrof;
  if (land) {
    ctx.beginPath();
    vlakkenPad(ctx, land);
    ctx.fillStyle = STIJL.land;
    ctx.fill();
    const nederland = snel ? geo.nederlandGrof : geo.nederland || geo.nederlandGrof;
    if (nederland) {            // Nederland lichter dan de rest van het land
      ctx.beginPath();
      vlakkenPad(ctx, nederland);
      ctx.fillStyle = STIJL.nederland;
      ctx.fill();
    }
    // reliëf is zachte schaduw: op de halve resolutie (en vergroot) niet van echt te onderscheiden;
    // dezelfde maat als kleurlaag en wolken, zodat ze de rekensom per pixel delen
    if (relief && $('relief').checked) {
      tekenBeeldlaag(relief, RELIEF_TABEL, snel ? 384 : B / 2, () => vlakkenPad(ctx, land));
    }
    if (geo.meren) {            // onder meer het IJsselmeer
      ctx.beginPath();
      vlakkenPad(ctx, snel ? vereenvoudigdGrof(geo.meren) : geo.meren);
      ctx.fillStyle = STIJL.water;
      ctx.fill();
    }
  }
}

// ---- dag en nacht: de plek waar de zon loodrecht staat, en een schaduw daarvandaan

// Benadering van NOAA/Meeus, nauwkeurig tot ongeveer een tiende graad: ruim genoeg
// voor een schaduw. Geeft de eenheidsvector naar de zon in aardcoördinaten.
function zonVector(moment) {
  const d = moment.getTime() / 864e5 - 10957.5;          // dagen sinds 1 januari 2000, 12:00 UT
  const g = (357.529 + 0.98560028 * d) * RAD;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * RAD;
  const e = (23.439 - 0.00000036 * d) * RAD;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = ((18.697374558 + 24.06570982441908 * d) % 24) * 15 * RAD;
  const lon = ra - gmst;                                   // lengte waar de zon in het zenit staat
  return [Math.cos(dec) * Math.cos(lon), Math.cos(dec) * Math.sin(lon), Math.sin(dec)];
}

// welk moment de globe nu laat zien (dezelfde keuze als het tijdlabel)
function getoondMoment() {
  if (laag && laag.meta.id !== 'eigen' && !(laag.meta.stappen && laag.meta.stappen.length > 1) && laag.meta.tijd) {
    return new Date(laag.meta.tijd);
  }
  return huidigeTijd() || new Date();
}

// Schaduw: begint 2° vóór zonsondergang en is op zijn donkerst als de zon 12° onder
// de horizon staat (einde nautische schemering); daartussen een zachte overgang.
const NACHT = { kleur: [8, 18, 40], dekking: 0.55, licht: Math.sin(2 * RAD), donker: Math.sin(-12 * RAD) };
const NACHT_TABEL = new Uint32Array(256).map((_, n) => {
  const t = n / 255, zacht = t * t * (3 - 2 * t);
  const [r, g, b] = NACHT.kleur;
  return ((Math.round(zacht * NACHT.dekking * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
});

function tekenNacht() {
  const zon = zonVector(getoondMoment());
  if (gpuWerkt()) {
    const beeld = gpu.nacht({ ...gpuStand(0), maat: B / 2 }, zon, NACHT.licht, NACHT.donker, NACHT_TABEL);
    if (beeld) { opDeBol(beeld); return; }
  }
  const maat = 320;             // de overgang is zacht: een grof raster volstaat
  lapje.width = lapje.height = maat;
  const lctx = lapje.getContext('2d');
  const uit = lctx.createImageData(maat, maat);
  const px = new Uint32Array(uit.data.buffer);
  const schaal = 255 / (NACHT.licht - NACHT.donker);
  // pixels net buiten de rand doen mee (doorgetrokken), zodat de rand niet vervaagt
  const { n: aantal, idx, X, Y, Z } = bolPunten(maat, true);
  const [zx, zy, zz] = zon;
  for (let k = 0; k < aantal; k++) {
    const hoogte = X[k] * zx + Y[k] * zy + Z[k] * zz;      // sinus van de zonshoogte
    let n = (NACHT.licht - hoogte) * schaal;
    n = n < 0 ? 0 : n > 255 ? 255 : n | 0;
    px[idx[k]] = NACHT_TABEL[n];
  }
  lctx.putImageData(uit, 0, 0);
  ctx.save();
  ctx.beginPath();
  ctx.arc(midX, midY, zicht.R, 0, 2 * Math.PI);
  ctx.clip();
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(lapje, 0, 0, B, B);
  ctx.restore();
}

const grenslaag = document.createElement('canvas');
grenslaag.width = grenslaag.height = B;
let grenzenKloppen = null;      // null = opnieuw tekenen; anders: was er een kleurlaag?

function tekenGrenzen(c, land, grenzen) {
  // op de donkere satellietfoto zijn donkere grenzen niet te zien: daar licht
  c.strokeStyle = satelliet && $('satelliet').checked ? 'rgba(255, 255, 255, 0.6)' : STIJL.grens;
  c.lineJoin = 'round';
  if (laag) {                   // onder een kleurlaag is de kust anders niet te zien
    c.beginPath();
    vlakkenPad(c, land);
    c.lineWidth = 1.2;
    c.stroke();
  }
  if (!$('grenzen').checked) return;
  c.beginPath();
  vlakkenPad(c, grenzen, 'lijn');
  c.lineWidth = 1.4;
  c.stroke();
}

const NEERSLAG_IDS = new Set(['neerslag', 'imerg']);

// het satellietbeeld is één opname: alleen tonen bij het eerste tijdstip
// Het satellietbeeld is één opname: bij het eerste tijdstip helemaal, en als de
// tijd gaat lopen (afspelen, animatie) zacht weg in anderhalf uur (een halve stap).
const WOLKEN_WEG = 0.5;
function tekenWolken(snel) {
  if (!wolken || !$('wolken').checked || tijd.pos >= WOLKEN_WEG) return;
  ctx.save();
  ctx.globalAlpha = 1 - tijd.pos / WOLKEN_WEG;
  tekenBeeldlaag(wolken, WOLKEN_TABEL, snel ? 384 : 960,
    () => ctx.arc(midX, midY, zicht.R, 0, 2 * Math.PI));
  ctx.restore();
}

// snel = tijdens slepen: grove kaart en dieptes, kleurlaag op lage resolutie
// film = tijdens afspelen: scherpe ondergrond uit de tussenopslag, kleurlaag grover
function tekenKaart(snel, film = false) {
  rekenAssen();
  if (!snel && basisKlopt) {
    ctx.drawImage(basis, 0, 0);
  } else {
    tekenBasis(snel);
    if (!snel) {
      basis.getContext('2d').drawImage(kaart, 0, 0);
      basisKlopt = true;
    }
  }
  const land = snel ? geo.landGrof : opZoom(geo.land) || geo.landGrof;

  // neerslag ligt altijd bovenop de wolken; andere kleurlagen eronder
  const neerslagLaag = laag && NEERSLAG_IDS.has(laag.meta.id);
  // zee-ijs ligt op de grond: boven de kleurlaag, onder de wolken
  if (neerslagLaag) { tekenZeeijs(snel); tekenWolken(snel); }

  if (laag) {
    // optie: de kleurlaag alleen boven land, zonder de meren (zoals het IJsselmeer)
    const alleenLand = $('alleenland').checked && land;
    if (alleenLand) {
      ctx.save();
      ctx.beginPath();
      vlakkenPad(ctx, land);
      ctx.clip();
      if (geo.meren) {          // alles behalve de meren: rechthoek met de meren als gaten
        ctx.beginPath();
        ctx.rect(0, 0, B, B);
        vlakkenPad(ctx, snel ? vereenvoudigdGrof(geo.meren) : geo.meren);
        ctx.clip('evenodd');
      }
    }
    if (laag.vector) tekenVector(snel);
    else tekenKleurlaag(snel ? 384 : film ? 480 : 960);
    if (alleenLand) ctx.restore();
  }
  if (!neerslagLaag) { tekenZeeijs(snel); tekenWolken(snel); }

  const grenzen = snel ? geo.grenzenGrof : opZoom(geo.grenzen) || geo.grenzenGrof;
  if (land && grenzen) {
    if (snel) {
      tekenGrenzen(ctx, land, grenzen);
    } else {
      // ook de scherpe grenzen bewaren we; ze veranderen alleen met het beeld
      if (grenzenKloppen !== !!laag) {
        const gctx = grenslaag.getContext('2d');
        gctx.clearRect(0, 0, B, B);
        pad.context(gctx);
        tekenGrenzen(gctx, land, grenzen);
        pad.context(ctx);
        grenzenKloppen = !!laag;
      }
      ctx.drawImage(grenslaag, 0, 0);
    }
  }

  if ($('nacht').checked) tekenNacht();
  const metStormen = stormen && stormen.length && $('stormen').checked;
  if (metStormen) tekenStormbanen(snel);

  ectx.clearRect(0, 0, B, B);
  vast = meetTijdlabel();   // het vaste label gaat voor alles: andere labels wijken ervoor
  stormKaders = metStormen ? tekenStormsymbolen() : [];   // stormen gaan voor: steden wijken uit
  plaatsSteden();   // dan de steden: die hebben voorrang op de labels van de isobaren
  if (druk && $('isobaren').checked) tekenIsobaren(snel, film);
  else werkDrukFadeBij([]);     // isobaren uit: H en L zacht laten verdwijnen
  tekenTijdlabel();
}

// ---------------------------------------------------------------- dag en tijd

// Vast label met dag (wit vlak) en tijd in hele uren (donker vlak), links in
// beeld op twee derde van de hoogte, zoals in het weerbericht.
const TIJDLABEL = { x: 110, y: Math.round(B / 3), hoogte: 76 };
let vast = null;   // { dag, uur, bDag, bUur, kader } of null als het label uit staat

function meetTijdlabel() {
  // een laag met één eigen tijdstip (satelliet) bepaalt zelf wat het label toont
  // eigen data kan van elk jaar zijn; 'vrijdag 14:00' zegt dan niets, dus geen label
  if (laag && laag.meta.id === 'eigen') return null;
  const eigenTijd = laag && !(laag.meta.stappen && laag.meta.stappen.length > 1);
  const nu = eigenTijd ? new Date(laag.meta.tijd) : huidigeTijd();
  if (!nu || !$('tijdlabel').checked) return null;
  const heelUur = new Date(Math.round(nu.getTime() / 36e5) * 36e5);
  const dag = heelUur.toLocaleDateString('nl-NL', { weekday: 'long' });
  const uur = String(heelUur.getHours()).padStart(2, '0') + ':00';
  const { x, y, hoogte } = TIJDLABEL;
  ectx.font = `600 ${Math.round(hoogte * 0.7)}px "Effra CC", sans-serif`;
  const bDag = Math.ceil(ectx.measureText(dag).width + hoogte * 0.7);
  const bUur = Math.ceil(ectx.measureText('00:00').width + hoogte * 0.7);   // vaste breedte
  return { dag, uur, bDag, bUur, kader: [x - 12, y - hoogte / 2 - 12, x + bDag + bUur + 12, y + hoogte / 2 + 12] };
}

function tekenTijdlabel() {
  if (!vast) return;
  const { x, y, hoogte } = TIJDLABEL;
  ectx.font = `600 ${Math.round(hoogte * 0.7)}px "Effra CC", sans-serif`;
  ectx.textAlign = 'center';
  ectx.textBaseline = 'middle';
  ectx.fillStyle = '#fff';
  ectx.fillRect(x, y - hoogte / 2, vast.bDag, hoogte);
  ectx.fillStyle = '#1c1c1c';
  ectx.fillText(vast.dag, x + vast.bDag / 2, y + hoogte * 0.03);
  ectx.fillStyle = 'rgba(0, 0, 0, 0.4)';     // zwart, 60% doorzichtig
  ectx.fillRect(x + vast.bDag, y - hoogte / 2, vast.bUur, hoogte);
  ectx.fillStyle = '#fff';
  ectx.fillText(vast.uur, x + vast.bDag + vast.bUur / 2, y + hoogte * 0.03);
}

// ---------------------------------------------------------------- isobaren

let druk = null;   // { lijnen: [{ waarde, vorm }], kernen: [{ lon, lat, waarde, hoog }] }

// Maakt van het luchtdrukraster lijnen van gelijke druk (om de 4 hPa) en zoekt
// de kernen van hoge- en lagedrukgebieden.
let hoogte = null;   // hoogte van het land in meters (geo/hoogte.json), zelfde raster van 1°

// Isolijnen met 'marching squares': per hokje van vier rasterpunten kijken waar de
// lijn doorheen gaat, en de stukjes daarna aan elkaar rijgen. Geeft lijnen in
// rastercoördinaten (waarde i ligt op x = i). Open lijnen eindigen aan de rand.
// werkgeheugen, hergebruikt tussen aanroepen; alleen de gebruikte randen worden na afloop teruggezet
let isoGeheugen = null;
function isolijnen(veld, w, h, drempel) {
  if (!isoGeheugen || isoGeheugen.maat !== w * h * 2) {
    const maat = w * h * 2;
    isoGeheugen = { maat, buur1: new Int32Array(maat).fill(-1), buur2: new Int32Array(maat).fill(-1),
      gezien: new Uint8Array(maat), gebruikt: new Int32Array(maat) };
  }
  const { buur1, buur2, gezien, gebruikt } = isoGeheugen;
  let aantal = 0;
  const koppel = (a, b) => {
    if (buur1[a] < 0) { buur1[a] = b; gebruikt[aantal++] = a; } else buur2[a] = b;
    if (buur1[b] < 0) { buur1[b] = a; gebruikt[aantal++] = b; } else buur2[b] = a;
  };
  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w - 1; x++) {
      const i = y * w + x;
      const va = veld[i], vb = veld[i + 1], vc = veld[i + w + 1], vd = veld[i + w];
      const geval = (va >= drempel ? 8 : 0) | (vb >= drempel ? 4 : 0) | (vc >= drempel ? 2 : 0) | (vd >= drempel ? 1 : 0);
      if (geval === 0 || geval === 15) continue;
      // randen van het hokje: boven, rechts, onder, links
      const B = i * 2, R = (i + 1) * 2 + 1, O = (i + w) * 2, L = i * 2 + 1;
      switch (geval) {
        case 1: case 14: koppel(L, O); break;
        case 2: case 13: koppel(O, R); break;
        case 3: case 12: koppel(L, R); break;
        case 4: case 11: koppel(B, R); break;
        case 6: case 9: koppel(B, O); break;
        case 7: case 8: koppel(L, B); break;
        case 5: case 10: {        // zadelpunt: het gemiddelde in het midden beslist
          const midden = (va + vb + vc + vd) / 4 >= drempel;
          if ((geval === 5) === midden) { koppel(L, B); koppel(O, R); } else { koppel(L, O); koppel(B, R); }
          break;
        }
      }
    }
  }
  const punt = (k) => {          // waar op deze rand de lijn de drempel kruist
    const i = k >> 1, x = i % w, y = (i - x) / w;
    const v0 = veld[i], v1 = k & 1 ? veld[i + w] : veld[i + 1];
    const t = (drempel - v0) / (v1 - v0);
    return k & 1 ? [x, y + t] : [x + t, y];
  };
  const lijnen = [];
  const volg = (start) => {
    const lijn = [punt(start)];
    gezien[start] = 1;
    let vorige = -1, nu = start;
    for (;;) {
      const volgende = buur1[nu] !== vorige && buur1[nu] >= 0 ? buur1[nu] : buur2[nu] !== vorige ? buur2[nu] : -1;
      if (volgende < 0) break;
      if (volgende === start) { lijn.push(lijn[0]); break; }   // rondje gesloten
      if (gezien[volgende]) break;
      gezien[volgende] = 1;
      lijn.push(punt(volgende));
      vorige = nu; nu = volgende;
    }
    return lijn;
  };
  // eerst de open lijnen (beginnen bij een rand met maar één buur), dan de rondjes
  for (let n = 0; n < aantal; n++) { const k = gebruikt[n]; if (buur2[k] < 0 && !gezien[k]) lijnen.push(volg(k)); }
  for (let n = 0; n < aantal; n++) { const k = gebruikt[n]; if (!gezien[k]) lijnen.push(volg(k)); }
  for (let n = 0; n < aantal; n++) { const k = gebruikt[n]; buur1[k] = buur2[k] = -1; gezien[k] = 0; }
  return lijnen;
}

// Chaikin: elk hoekpunt wordt vervangen door twee punten op 1/4 en 3/4 van de
// aangrenzende stukken. Twee keer toegepast worden de knikken van het 1°-raster
// vloeiende bochten. Begin- en eindpunt blijven staan; een gesloten ring blijft gesloten.
function rondAf(punten) {
  const gesloten = punten.length > 3 && punten[0][0] === punten[punten.length - 1][0]
    && punten[0][1] === punten[punten.length - 1][1];
  let p = punten;
  for (let keer = 0; keer < 2; keer++) {
    const uit = gesloten ? [] : [p[0]];
    for (let i = 0; i < p.length - 1; i++) {
      const [x0, y0] = p[i], [x1, y1] = p[i + 1];
      if (Math.abs(x1 - x0) > 180) { uit.push(p[i + 1]); continue; }   // niet over de datumgrens heen
      uit.push([x0 * 0.75 + x1 * 0.25, y0 * 0.75 + y1 * 0.25], [x0 * 0.25 + x1 * 0.75, y0 * 0.25 + y1 * 0.75]);
    }
    if (gesloten) uit.push(uit[0]); else uit.push(p[p.length - 1]);
    p = uit;
  }
  return p;
}

function maakIsobaren(r, waarden = r.waarden, metKernen = true) {
  const { nx, ny } = r;
  // eerst wat gladstrijken: boven bergen is de druk in het model erg grillig
  // (3 × een 3×3-gemiddelde, uitgerekend als eerst horizontaal en dan verticaal: zelfde uitkomst, veel sneller)
  let d = Float32Array.from(waarden, (w) => (w === w ? w : 1013));
  const tussen = new Float32Array(d.length);
  for (let keer = 0; keer < 3; keer++) {
    for (let y = 0; y < ny; y++) {
      const rij = y * nx;
      for (let x = 0; x < nx; x++) {
        const links = x === 0 ? nx - 1 : x - 1, rechts = x === nx - 1 ? 0 : x + 1;
        tussen[rij + x] = d[rij + links] + d[rij + x] + d[rij + rechts];
      }
    }
    const uit = new Float32Array(d.length);
    for (let y = 0; y < ny; y++) {
      const boven = (y === 0 ? 0 : y - 1) * nx, hier = y * nx, onder = (y === ny - 1 ? y : y + 1) * nx;
      for (let x = 0; x < nx; x++) uit[hier + x] = (tussen[boven + x] + tussen[hier + x] + tussen[onder + x]) / 9;
    }
    d = uit;
  }

  // een kolom extra (gelijk aan de eerste), zodat de lijnen rond de aarde doorlopen
  const w = nx + 1;
  const veld = new Float64Array(w * ny);
  for (let y = 0; y < ny; y++) for (let x = 0; x < w; x++) veld[y * w + x] = d[y * nx + x % nx];
  let laagste = Infinity, hoogste = -Infinity;
  for (const w0 of d) { if (w0 < laagste) laagste = w0; if (w0 > hoogste) hoogste = w0; }
  const lijnen = [];
  for (let drempel = Math.ceil(laagste / 4) * 4; drempel < hoogste; drempel += 4) {
    const stukken = isolijnen(veld, w, ny, drempel)
      .filter((l) => l.length > 1)
      .map((l) => l.map(([x, y]) => [r.lon0 + x * r.dx, r.lat0 + y * r.dy]));
    if (!stukken.length) continue;
    // vorm: de punten op het raster (voor de plek van de waardelabels);
    // glad: dezelfde lijn afgerond, om te tekenen
    lijnen.push({ waarde: drempel, vorm: { type: 'MultiLineString', coordinates: stukken }, glad: stukken.map(rondAf) });
  }

  if (!metKernen && druk) {     // tijdens afspelen: de H en L van de vorige keer houden
    druk = { lijnen, kernen: druk.kernen };
    return;
  }

  // kernen: de hoogste of laagste waarde in een ruime omgeving (± 10°)
  const kernen = [];
  for (let y = 11; y < ny - 11; y++) {
    const breed = Math.min(60, Math.round(10 / Math.cos((r.lat0 + y * r.dy) * RAD)));
    for (let x = 0; x < nx; x++) {
      const w0 = d[y * nx + x];
      const hoog = w0 >= 1020, laag = w0 <= 1004;
      if (!hoog && !laag) continue;
      // Boven hoog terrein (Groenland, Tibet, Antarctica) is de 'druk op
      // zeeniveau' een rekensom door het land heen: zulke kernen bestaan niet echt.
      if (hoogte && hoogte.nx === nx && hoogte.waarden[y * nx + x] > 1000) continue;
      // Snelle voortoets: een uiterste in ± 10° is zeker ook een uiterste tussen
      // de 8 directe buren. Dat schrapt bijna alle punten vóór de dure zoektocht.
      let buurtOk = true;
      for (let b = -1; b <= 1 && buurtOk; b++) {
        for (let a = -1; a <= 1; a++) {
          const buur = d[(y + b) * nx + (x + a + nx) % nx];
          if (hoog ? buur > w0 : buur < w0) { buurtOk = false; break; }
        }
      }
      if (!buurtOk) continue;
      let uiterste = true;
      for (let b = -10; b <= 10 && uiterste; b++) {
        for (let a = -breed; a <= breed; a++) {
          const buur = d[(y + b) * nx + (x + a + nx) % nx];
          if (hoog ? buur > w0 : buur < w0) { uiterste = false; break; }
        }
      }
      // bij een vlak stuk met gelijke waarden niet twee keer dezelfde kern
      if (uiterste && !kernen.some((k) => Math.abs(k.lat - (r.lat0 + y * r.dy)) < 8
          && Math.abs(((k.lon - x * r.dx + 540) % 360) - 180) < 8 / Math.cos(k.lat * RAD))) {
        kernen.push({ lon: r.lon0 + x * r.dx, lat: r.lat0 + y * r.dy, waarde: Math.round(w0), hoog });
      }
    }
  }
  druk = { lijnen, kernen };
}

// Een NOS-label: gekleurd vlak met tekst, gecentreerd op (x, y). Labels staan
// op een eigen laag bóven de windlijnen, zodat ze altijd leesbaar blijven.
const ectx = $('etiketten').getContext('2d');
function label(x, y, tekst, vlak, kleur, hoogte, breedte, c = ectx) {
  c.font = `600 ${Math.round(hoogte * 0.68)}px "Effra CC", sans-serif`;
  const b = breedte || Math.ceil(c.measureText(tekst).width + hoogte * 0.55);
  c.fillStyle = vlak;
  c.fillRect(Math.round(x - b / 2), Math.round(y - hoogte / 2), b, hoogte);
  c.fillStyle = kleur;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText(tekst, x, y + hoogte * 0.04);
  return b;
}

// ---- H en L vervagen, net als de plaatslabels
// Welke kernen een label krijgen bepaalt tekenIsobaren (bij elk beeld); tekenen
// gebeurt in tekenSteden, met een dekking die naar zijn doel loopt. Bij een nieuwe
// berekening (afspelen van de tijd) wordt een kern gekoppeld aan de oude van
// dezelfde soort in de buurt en schuift hij zacht naar zijn nieuwe plek.
const drukFade = [];   // { hoog, waarde, lon, lat, doelLon, doelLat, a, doel }
const KOPPEL_GRADEN = 8;

function hoekTussen(lon1, lat1, lon2, lat2) {
  const f1 = lat1 * RAD, f2 = lat2 * RAD;
  const c = Math.sin(f1) * Math.sin(f2) + Math.cos(f1) * Math.cos(f2) * Math.cos((lon2 - lon1) * RAD);
  return Math.acos(Math.max(-1, Math.min(1, c))) * DEG;
}

function werkDrukFadeBij(geplaatst) {
  const vrij = new Set(drukFade);
  for (const k of geplaatst) {
    let beste = null, kleinste = KOPPEL_GRADEN;
    for (const f of vrij) {
      if (f.hoog !== k.hoog) continue;
      const d = hoekTussen(f.doelLon, f.doelLat, k.lon, k.lat);
      if (d < kleinste) { kleinste = d; beste = f; }
    }
    if (beste) vrij.delete(beste);
    else drukFade.push(beste = { hoog: k.hoog, lon: k.lon, lat: k.lat, a: 0 });
    Object.assign(beste, { doelLon: k.lon, doelLat: k.lat, waarde: k.waarde, doel: 1 });
  }
  for (const f of vrij) f.doel = 0;
}

// dekking en plek een stapje verder (ms sinds het vorige beeldje); true als er iets veranderde
function stapDrukFade(ms) {
  let anders = false;
  const da = ms / FADE_MS, glij = 1 - Math.exp(-ms / 350);   // glijden: ruim een derde seconde
  for (let i = drukFade.length - 1; i >= 0; i--) {
    const f = drukFade[i];
    if (f.a !== f.doel) {
      anders = true;
      f.a = f.doel > f.a ? Math.min(1, f.a + da) : Math.max(0, f.a - da);
    }
    if (f.lon !== f.doelLon || f.lat !== f.doelLat) {
      anders = true;
      const dlon = ((f.doelLon - f.lon + 540) % 360) - 180;
      if (Math.abs(dlon) < 0.02 && Math.abs(f.doelLat - f.lat) < 0.02) { f.lon = f.doelLon; f.lat = f.doelLat; }
      else { f.lon += dlon * glij; f.lat += (f.doelLat - f.lat) * glij; }
    }
    if (f.a === 0 && f.doel === 0) drukFade.splice(i, 1);
  }
  return anders;
}

function tekenDrukLabels(c) {
  for (const f of drukFade) {
    if (f.a <= 0) continue;
    if (!naarBeeld(f.lon, f.lat)) { if (f.doel === 0) f.a = 0; continue; }
    c.globalAlpha = f.a;
    label(sx, sy - 30, f.hoog ? 'H' : 'L', f.hoog ? '#e4321b' : '#2577bd', '#fff', 50, 50, c);
    label(sx, sy + 28, String(f.waarde), '#000', '#fff', 44, 0, c);
  }
  c.globalAlpha = 1;
}

const raakt = (a, b) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];

function tekenIsobaren(snel, film) {
  ctx.save();
  // Zelf projecteren is veel sneller dan d3.geoPath: de punten liggen al dicht
  // genoeg bij elkaar, dus bijrekenen en afknippen op de horizon is niet nodig.
  // Achter de bol wordt de lijn onderbroken.
  ctx.beginPath();
  for (const l of druk.lijnen) {
    for (const stuk of l.glad) {
      let bezig = false;
      for (const [lon, lat] of stuk) {
        if (!naarBeeld(lon, lat)) { bezig = false; continue; }
        if (bezig) ctx.lineTo(sx, sy); else { ctx.moveTo(sx, sy); bezig = true; }
      }
    }
  }
  ctx.lineJoin = ctx.lineCap = 'round';
  // wit zoals in het weersysteem, met een smalle donkere rand eronder: zo blijft de
  // lijn ook op licht land en wolken leesbaar (rand tegen wit 5 : 1). Twee keer
  // trekken is goedkoper dan een schaduw en werkt ook tijdens het afspelen.
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.3)';
  ctx.lineWidth = 4.2;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();

  // Labels mogen elkaar nooit raken. Volgorde van voorrang: steden (staan al
  // vast), dan de H- en L-kernen, dan de waarden op de lijnen.
  const bezet = stedenInBeeld.flatMap((s) => s.kaders).concat(stormKaders);
  if (vast) bezet.push(vast.kader);
  const past = (kader) => !bezet.some((b) => raakt(kader, b));
  const inBeeld = (rand) => sx > rand && sx < B - rand && sy > rand && sy < B - rand
    && Math.hypot(sx - midX, sy - midY) < zicht.R * 0.94;
  const geplaatst = [];
  for (const k of druk.kernen) {
    if (!naarBeeld(k.lon, k.lat) || !inBeeld(70)) continue;
    const kader = [sx - 56, sy - 64, sx + 56, sy + 59];
    if (!past(kader)) continue;
    bezet.push(kader);
    geplaatst.push(k);          // getekend wordt in tekenSteden, met vervagen
  }
  werkDrukFadeBij(geplaatst);
  // Waarden op de lijnen. Elk label onthoudt zijn plek op aarde (druk.ankers), zodat
  // het bij draaien met de lijn meebeweegt in plaats van te verspringen. Een nieuwe
  // plek wordt alleen gezocht als het beeld stilstaat.
  if (film) return;
  if (!druk.ankers) druk.ankers = new Map();
  const waarden = [];   // middelpunten van al geplaatste waardelabels, voor de spreiding
  const zetWaarde = (x, y, waarde) => {
    waarden.push([x, y]);
    bezet.push([x - 58, y - 32, x + 58, y + 32]);
    label(x, y, String(waarde), '#1c1c1c', '#fff', 44);
  };
  for (let li = 0; li < druk.lijnen.length; li++) {
    const l = druk.lijnen[li];
    for (let si = 0; si < l.vorm.coordinates.length; si++) {
      const stuk = l.vorm.coordinates[si];
      if (stuk.length < 60) continue;       // alleen lange lijnen krijgen een waarde
      const sleutel = li + ':' + si;
      const anker = druk.ankers.get(sleutel);
      if (anker) {
        if (naarBeeld(anker[0], anker[1]) && inBeeld(60) && past([sx - 58, sy - 32, sx + 58, sy + 32])
            && !waarden.some(([wx, wy]) => Math.hypot(wx - sx, wy - sy) < 620)) {
          zetWaarde(sx, sy, l.waarde);
          continue;
        }
        if (snel) continue;                 // tijdens slepen niets nieuws zoeken
        druk.ankers.delete(sleutel);        // plek is uit beeld of bezet: nieuwe zoeken
      }
      if (snel) continue;
      // het punt van de lijn dat het dichtst bij het midden van het beeld ligt
      let beste = null, kleinste = Infinity;
      for (let i = 0; i < stuk.length; i += 3) {
        if (!naarBeeld(stuk[i][0], stuk[i][1]) || !inBeeld(60)) continue;
        const afstand = Math.hypot(sx - midX, sy - midY);
        if (afstand >= kleinste) continue;
        if (!past([sx - 58, sy - 32, sx + 58, sy + 32])) continue;
        if (waarden.some(([wx, wy]) => Math.hypot(wx - sx, wy - sy) < 620)) continue;
        kleinste = afstand;
        beste = [sx, sy, stuk[i]];
      }
      if (beste) {
        druk.ankers.set(sleutel, beste[2]);
        zetWaarde(beste[0], beste[1], l.waarde);
      }
    }
  }
}

// ---------------------------------------------------------------- tropische stormen

// Uit data/stormen.json (GDACS): per storm de baan (gemeten en verwacht), de gebieden
// met windkracht vanaf 60, 90 en 120 km/u en de plek waar hij nu is.
let stormen = null, stormBron = null;
let stormKaders = [];          // plek van de stormlabels, zodat andere labels uitwijken
const STORMKLEUR = { Red: '#e4321b', Orange: '#f08a2c', Green: '#2f9e5b' };
const ZONEKLEUR = { 60: 'rgba(245, 209, 66, 0.22)', 90: 'rgba(240, 138, 44, 0.28)', 120: 'rgba(228, 50, 27, 0.32)' };

// Pad langs lengte/breedte-punten; achter de bol wordt het pad onderbroken.
function padLangs(c, punten, dicht) {
  let bezig = false, alles = true;
  for (const [lon, lat] of punten) {
    if (!naarBeeld(lon, lat)) { bezig = false; alles = false; continue; }
    if (bezig) c.lineTo(sx, sy); else { c.moveTo(sx, sy); bezig = true; }
  }
  if (dicht && alles) c.closePath();
  return alles;
}

function tekenStormbanen(snel) {
  ctx.save();
  // windgebieden, de grootste (60 km/u) eerst
  for (const s of stormen) {
    for (const z of [...s.zones].sort((a, b) => a.wind - b.wind)) {
      ctx.beginPath();
      let heel = true;
      for (const ring of z.ringen) heel = padLangs(ctx, ring, true) && heel;
      if (!heel) continue;            // deels achter de bol: niet vullen, dat geeft vlekken
      ctx.fillStyle = ZONEKLEUR[z.wind] || ZONEKLEUR[60];
      ctx.fill('evenodd');
    }
  }
  // de baan: gemeten doorgetrokken, verwacht gestippeld; wit met een donkere rand
  ctx.lineJoin = ctx.lineCap = 'round';
  for (const verwacht of [false, true]) {
    ctx.beginPath();
    for (const s of stormen) for (const b of s.banen) if (b.verwachting === verwacht) padLangs(ctx, b.punten);
    ctx.setLineDash(verwacht ? [10, 9] : []);
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.35)';
    ctx.lineWidth = 6;
    ctx.stroke();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 3;
    ctx.stroke();
  }
  ctx.restore();
}

// Het bekende stormteken: een gekleurde schijf met twee witte armen eromheen.
function stormteken(c, x, y, r, kleur) {
  c.save();
  c.translate(x, y);
  c.beginPath();
  c.arc(0, 0, r, 0, 2 * Math.PI);
  c.fillStyle = kleur;
  c.fill();
  c.lineWidth = 3;
  c.strokeStyle = '#fff';
  c.stroke();
  c.lineCap = 'round';
  c.lineWidth = r * 0.26;
  for (const hoek of [0, Math.PI]) {
    c.save();
    c.rotate(hoek);
    c.beginPath();
    c.moveTo(r * 0.3, -r * 0.05);
    c.quadraticCurveTo(r * 0.72, -r * 0.18, r * 0.58, -r * 0.7);
    c.stroke();
    c.restore();
  }
  c.beginPath();
  c.arc(0, 0, r * 0.22, 0, 2 * Math.PI);
  c.fillStyle = '#fff';
  c.fill();
  c.restore();
}

// Teken en naam met windkracht; geeft de plek van de labels terug.
function tekenStormsymbolen() {
  const kaders = [];
  const R = 34, H = 46;
  // de zwaarste storm eerst; een storm die een andere zou overlappen valt af
  for (const s of [...stormen].sort((a, b) => b.wind - a.wind)) {
    if (!s.positie || !naarBeeld(s.positie[0], s.positie[1])) continue;
    const x = sx, y = sy;
    ectx.font = `600 ${Math.round(H * 0.68)}px "Effra CC", sans-serif`;
    const bNaam = Math.ceil(ectx.measureText(s.naam).width + H * 0.55);
    const wind = s.wind ? `${s.wind} km/u` : '';
    const bWind = wind ? Math.ceil(ectx.measureText(wind).width + H * 0.55) : 0;
    const links = x + R + 12;
    const eigen = [[x - R - 6, y - R - 6, x + R + 6, y + R + 6],
      [links, y - H, links + Math.max(bNaam, bWind), y + (wind ? H : 0)]];
    if (eigen.some((e) => kaders.some((k) => raakt(k, e)))) continue;
    stormteken(ectx, x, y, R, STORMKLEUR[s.niveau] || STORMKLEUR.Green);
    label(links + bNaam / 2, y - H / 2, s.naam, '#fff', '#1c1c1c', H, bNaam);
    if (wind) label(links + bWind / 2, y + H / 2, wind, '#1c1c1c', '#fff', H, bWind);
    kaders.push(...eigen);
  }
  return kaders;
}

// ---------------------------------------------------------------- steden

// Elke stad krijgt een bewegend weericoon met rechts ernaast minimum (donker)
// en maximum (wit) en daaronder de plaatsnaam, zoals in 'plinth assets NOS.psd'.
// De iconen staan in iconen/<naam>.png: 100 beeldjes van 180 px in een raster
// van 10 × 10, af te spelen met 25 beeldjes per seconde.
const pctx = $('plaatsen').getContext('2d');
const ICOON = 138, VAK = 46, DONKER = '#1c1c1c';
let steden = [];            // uit data/steden.json
let stedenInBeeld = [];     // wat er bij deze stand getekend wordt, met plek en maten
let vasteSteden = new Set(); // namen van de steden die nu in beeld staan
const plaatjes = new Map(); // naam van het icoon -> Image
let vorigBeeldje = -1;

function plaatje(naam) {
  if (!plaatjes.has(naam)) {
    const img = new Image();
    img.onload = () => { vorigBeeldje = -1; };
    img.src = `iconen/${naam}.png`;
    plaatjes.set(naam, img);
  }
  return plaatjes.get(naam);
}

// Bepaalt na elke verandering van het beeld welke steden passen. Steden die
// eerder in de lijst staan gaan voor; wie een ander zou overlappen valt af.
// Vervagen: elke stad die getekend wordt heeft een dekking (a) die naar zijn doel
// loopt: 1 als hij in beeld hoort, 0 als hij weg moet. Zo verschijnt en verdwijnt
// een label zacht in plaats van ineens.
const stadFade = new Map();     // naam -> { a, doel, s: plek en maten }
const FADE_MS = 220;
let vorigeStadTijd = 0;

function werkFadeBij() {
  const namen = new Set();
  for (const s of stedenInBeeld) {
    namen.add(s.naam);
    const f = stadFade.get(s.naam) || { a: 0 };
    f.s = s;
    f.doel = 1;
    stadFade.set(s.naam, f);
  }
  for (const [naam, f] of stadFade) {
    if (namen.has(naam)) continue;
    f.doel = 0;
    // een verdwijnend label draait nog mee met de bol zolang het zichtbaar is
    if (naarBeeld(f.s.lon, f.s.lat)) f.s = { ...f.s, x: Math.round(sx), y: Math.round(sy) };
    else f.a = 0;               // achter de bol verdwenen: meteen weg
  }
}

function plaatsSteden() {
  stedenInBeeld = [];
  vorigBeeldje = -1;
  if (!$('steden').checked) { werkFadeBij(); return; }
  pctx.font = `600 ${Math.round(VAK * 0.68)}px "Effra CC", sans-serif`;
  const breed = (tekst) => Math.ceil(pctx.measureText(tekst).width + VAK * 0.5);
  // Volgorde: eerst de grootste steden (de eerste elf van de lijst), dan de rest.
  // Binnen elke groep gaan steden die er al stonden voor: zo blijft een label staan
  // tot het uit beeld draait, in plaats van te wisselen met een buurstad.
  const rang = (i) => (i < 11 ? 0 : 2) + (vasteSteden.has(steden[i].naam) ? 0 : 1);
  const volgorde = steden.map((_, i) => i).sort((a, b) => rang(a) - rang(b) || a - b);
  for (const i of volgorde) {
    const stad = steden[i];
    if (!naarBeeld(stad.lon, stad.lat)) continue;
    if (Math.hypot(sx - midX, sy - midY) > zicht.R * 0.97) continue;
    const s = {
      ...stad, x: Math.round(sx), y: Math.round(sy),
      bMin: breed(String(stad.min)), bMax: breed(String(stad.max)), bNaam: breed(stad.naam),
    };
    const links = s.x - ICOON / 2, boven = s.y - ICOON / 2;
    const rechts = s.x + ICOON / 2 + 6 + Math.max(s.bMin + s.bMax, s.bNaam);
    const onder = s.y + VAK * 1.5 + 8;
    if (links < 0 || rechts > B || boven < 0 || onder > B) continue;   // alleen als het hele label past
    // Twee kaders per stad: het icoon en het blok met getallen en naam. Zo telt
    // de lege hoek onder het icoon niet mee en passen er meer steden naast elkaar.
    const lx = s.x + ICOON / 2 + 6;
    s.kaders = [
      [links - 6, boven - 6, s.x + ICOON / 2 + 6, s.y + ICOON / 2 + 6],
      [lx - 6, s.y - VAK / 2 - 6, rechts + 6, onder + 6],
    ];
    if (vast && s.kaders.some((k) => raakt(k, vast.kader))) continue;
    if (s.kaders.some((k) => stormKaders.some((st) => raakt(k, st)))) continue;
    if (stedenInBeeld.some((ander) => s.kaders.some((k) => ander.kaders.some((a) => raakt(k, a))))) continue;
    stedenInBeeld.push(s);
  }
  vasteSteden = new Set(stedenInBeeld.map((s) => s.naam));
  werkFadeBij();
}

function tekenSteden(nu) {
  // dekking van elke stad een stapje naar zijn doel
  const ms = Math.max(0, Math.min(100, nu - vorigeStadTijd));
  const dt = ms / FADE_MS;
  vorigeStadTijd = nu;
  let vervaagt = stapDrukFade(ms);
  for (const [naam, f] of stadFade) {
    if (f.a !== f.doel) {
      vervaagt = true;
      f.a = f.doel > f.a ? Math.min(1, f.a + dt) : Math.max(0, f.a - dt);
    }
    if (f.a === 0 && f.doel === 0) stadFade.delete(naam);
  }
  const beeldje = Math.floor(nu / 40) % 100;      // 25 beeldjes per seconde
  if (beeldje === vorigBeeldje && !vervaagt) return;
  vorigBeeldje = beeldje;
  pctx.clearRect(0, 0, B, B);
  pctx.font = `600 ${Math.round(VAK * 0.68)}px "Effra CC", sans-serif`;
  pctx.textAlign = 'center';
  pctx.textBaseline = 'middle';
  const vak = (x, y, b, tekst, vlak, kleur) => {
    pctx.fillStyle = vlak;
    pctx.fillRect(x, y - VAK / 2, b, VAK);
    pctx.fillStyle = kleur;
    pctx.fillText(tekst, x + b / 2, y + VAK * 0.04);
  };
  for (const { s, a } of stadFade.values()) {
    pctx.globalAlpha = a;
    const img = plaatje(s.icoon);
    if (img.complete && img.naturalWidth) {
      pctx.drawImage(img, (beeldje % 10) * 180, Math.floor(beeldje / 10) * 180, 180, 180,
        s.x - ICOON / 2, s.y - ICOON / 2, ICOON, ICOON);
    }
    const x = s.x + ICOON / 2 + 6;
    vak(x, s.y, s.bMin, String(s.min), DONKER, '#fff');
    vak(x + s.bMin, s.y, s.bMax, String(s.max), '#fff', DONKER);
    vak(x, s.y + VAK + 8, s.bNaam, s.naam, '#fff', DONKER);
  }
  pctx.globalAlpha = 1;
  tekenDrukLabels(pctx);
}

let tekenWacht = 0, scherpWacht = 0;
let animatie = null;            // de animatie in de rechterkolom (js/animatie.js)
// Na een verandering: meteen een snel beeld, en zodra het stil is een scherp beeld.
function ververs() {
  if (animatie) animatie.zichtVeranderd();
  basisKlopt = false;
  grenzenKloppen = null;
  vectorKlopt = false;
  dctx.clearRect(0, 0, B, B);
  if (!tekenWacht) {
    tekenWacht = requestAnimationFrame(() => { tekenWacht = 0; tekenKaart(true); });
  }
  clearTimeout(scherpWacht);
  // Het scherpe beeld kost veel meer tijd dan een snel beeld. Tijdens het slepen
  // wachten we ermee tot de muis los is; anders hapert het slepen bij elke korte pauze.
  if (!sleept) planScherp(180);
}

function planScherp(wacht) {
  clearTimeout(scherpWacht);
  scherpWacht = setTimeout(() => { tekenKaart(false); herplaatsDeeltjes(); }, wacht);
}

// Alleen de lagen boven de ondergrond opnieuw tekenen (andere kleur, andere dekking).
let opnieuwWacht = 0;
function tekenOpnieuw() {
  vectorKlopt = false;
  if (!opnieuwWacht) opnieuwWacht = requestAnimationFrame(() => { opnieuwWacht = 0; tekenKaart(false); });
}

// ---------------------------------------------------------------- tijdlijn

// De GFS-lagen hebben een reeks tijdstappen (om de 3 uur). tijd.pos is de plek
// in die reeks en mag tussen twee stappen in liggen: dan mengen we de twee
// rasters, zodat het weer vloeiend verschuift in plaats van te verspringen.
const tijd = { stappen: [], pos: 0, speelt: false };
const reeksen = new Map();      // id van de laag -> rasters per tijdstap
const STAPPEN_PER_SECONDE = 0.5;  // afspeelsnelheid: een halve stap = 1,5 uur weer per seconde
let drukRaster = null, drukWaarden = null;

function huidigeTijd() {
  const n = tijd.stappen.length;
  if (!n) return null;
  const i = Math.min(n - 1, Math.floor(tijd.pos));
  const a = Date.parse(tijd.stappen[i]), b = Date.parse(tijd.stappen[Math.min(n - 1, i + 1)]);
  return new Date(a + (b - a) * (tijd.pos - i));
}

async function laadReeks(meta) {
  if (!reeksen.has(meta.id)) {
    const perTijd = new Map(meta.stappen.map((s) => [s.tijd, s.bestand]));
    reeksen.set(meta.id, await Promise.all(tijd.stappen.map((t) =>
      (perTijd.has(t) ? laadRaster(meta, perTijd.get(t)).catch(() => null) : null))));
  }
  return reeksen.get(meta.id);
}

// Laadt alle tijdstappen van de lagen die nu in beeld zijn (eenmalig per laag).
async function laadReeksen() {
  const nodig = ['wind', 'luchtdruk', laag && laag.meta.id]
    .map((id) => index.lagen.find((l) => l.id === id))
    .filter((meta) => meta && meta.stappen && meta.stappen.length > 1 && !reeksen.has(meta.id));
  if (!nodig.length) return;
  melding('Tijdstappen laden…', 'melding wacht');
  await Promise.all(nodig.map(laadReeks));
  melding('');
}

function meng(reeks, veld, uit) {
  const i = Math.min(reeks.length - 1, Math.floor(tijd.pos)), f = tijd.pos - i;
  const a = reeks[i] && reeks[i][veld];
  const volgende = reeks[Math.min(reeks.length - 1, i + 1)];
  const b = (volgende && volgende[veld]) || a;
  if (!a) return;
  if (f === 0 || a === b) uit.set(a);
  else for (let k = 0; k < uit.length; k++) uit[k] = a[k] + (b[k] - a[k]) * f;
  if (gpu) gpu.gewijzigd(uit);
}

// Zet alle lagen op tijd.pos en tekent opnieuw.
const isoStand = { lijnen: -1, kernen: -1 };   // bij welke tijd.pos de isobaren zijn uitgerekend

function toonTijd(film) {
  zetTijd(film);
  tekenKaart(false, film);
}

// Mengt alle lagen naar tijd.pos (wind, kleurlaag, luchtdruk), zonder te tekenen.
// film = tijdens afspelen: isobaren minder vaak opnieuw uitrekenen.
function zetTijd(film) {
  const w = reeksen.get('wind');
  if (w && wind) {
    meng(w, 'u', wind.u);
    meng(w, 'v', wind.v);
    for (let k = 0; k < wind.u.length; k++) wind.snelheid[k] = Math.hypot(wind.u[k], wind.v[k]);
    if (gpu) gpu.gewijzigd(wind.snelheid);
  }
  if (laag && laag.eigen && reeksen.has(laag.meta.id)) {
    meng(reeksen.get(laag.meta.id), 'waarden', laag.waarden);
    if (laag.glad) strijkGlad(laag.waarden, laag.raster.nx, laag.raster.ny, laag.glad);
    if (laag.sneeuw) meng(reeksen.get(laag.meta.id), 'sneeuw', laag.sneeuw);
  }
  if (drukRaster && reeksen.has('luchtdruk') && $('isobaren').checked) {
    // Isobaren uitrekenen kost tientallen milliseconden. Tijdens afspelen schuiven
    // ze maar langzaam, dus de lijnen om de 1/30 tijdstap (15 keer per seconde) en H en L om de 1/4 stap.
    const lijnenOud = !film || Math.abs(tijd.pos - isoStand.lijnen) >= 1 / 30;
    const kernenOud = !film || Math.abs(tijd.pos - isoStand.kernen) >= 1 / 4;
    if (lijnenOud || kernenOud) {
      meng(reeksen.get('luchtdruk'), 'waarden', drukWaarden);
      maakIsobaren(drukRaster, drukWaarden, kernenOud);
      isoStand.lijnen = tijd.pos;
      if (kernenOud) isoStand.kernen = tijd.pos;
    }
  }
  const nu = huidigeTijd();
  $('tijdstip').textContent = nu ? nu.toLocaleString('nl-NL',
    { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  $('tijdschuif').value = tijd.pos;
  toonBron();
}

function speel(aan) {
  tijd.speelt = aan;
  $('speel').textContent = aan ? '❚❚ Pauze' : '▶ Afspelen';
  if (!aan) toonTijd(false);     // bij stilstaan weer het scherpe beeld
}

// ---------------------------------------------------------------- windlijnen

const deeltjes = new Float32Array(AANTAL_DEELTJES * 3);   // lengte, breedte, leeftijd

function nieuwDeeltje(i) {
  const vanX = Math.max(0, midX - zicht.R), breed = Math.min(B, midX + zicht.R) - vanX;
  const vanY = Math.max(0, midY - zicht.R), hoog = Math.min(B, midY + zicht.R) - vanY;
  for (let poging = 0; poging < 8; poging++) {
    const p = naarLonLat(vanX + Math.random() * breed, vanY + Math.random() * hoog);
    if (p) {
      deeltjes[i * 3] = p[0];
      deeltjes[i * 3 + 1] = p[1];
      deeltjes[i * 3 + 2] = Math.random() * MAX_LEEFTIJD;
      return;
    }
  }
  deeltjes[i * 3 + 2] = 0;      // niets gevonden: volgend beeldje opnieuw proberen
}

function herplaatsDeeltjes() {
  for (let i = 0; i < AANTAL_DEELTJES; i++) nieuwDeeltje(i);
}

let vorigeNu = 0;

function beweeg(nu) {
  requestAnimationFrame(beweeg);
  if (opname) return;           // de animatie tekent zelf elk beeldje
  if (tijd.speelt && !sleept) {
    tijd.pos += Math.min(100, nu - vorigeNu) / 1000 * STAPPEN_PER_SECONDE;
    if (tijd.pos >= tijd.stappen.length - 1) tijd.pos = 0;     // opnieuw van voren af aan
    toonTijd(true);             // elk beeldje opnieuw, zo vloeiend als de computer kan
  }
  vorigeNu = nu;
  tekenSteden(nu);
  if (!wind || !$('wind').checked || sleept) return;

  // wat er stond een beetje laten vervagen: zo krijgt elke lijn een staart
  dctx.globalCompositeOperation = 'destination-out';
  dctx.fillStyle = 'rgba(0, 0, 0, 0.045)';   // trager vervagen: trage lijnen houden zo even lange staarten
  dctx.fillRect(0, 0, B, B);
  dctx.globalCompositeOperation = 'source-over';

  // 10 m/s is ongeveer een derde pixel per beeldje, bij elke zoomstand
  const tempo = 0.0035 * BEGIN.R / zicht.R;
  dctx.beginPath();
  for (let i = 0; i < AANTAL_DEELTJES; i++) {
    const k = i * 3;
    if (--deeltjes[k + 2] <= 0) { nieuwDeeltje(i); continue; }
    const lon = deeltjes[k], lat = deeltjes[k + 1];
    const u = monster(wind, wind.u, lon, lat), v = monster(wind, wind.v, lon, lat);
    if (u !== u || !naarBeeld(lon, lat)) { deeltjes[k + 2] = 0; continue; }
    const x0 = sx, y0 = sy;
    const lat1 = lat + v * tempo;
    const lon1 = lon + u * tempo / Math.max(0.05, Math.cos(lat * RAD));
    if (Math.abs(lat1) > 89.5 || !naarBeeld(lon1, lat1)) { deeltjes[k + 2] = 0; continue; }
    dctx.moveTo(x0, y0);
    dctx.lineTo(sx, sy);
    deeltjes[k] = lon1;
    deeltjes[k + 1] = lat1;
  }
  dctx.strokeStyle = 'rgba(255, 255, 255, 0.62)';
  dctx.lineWidth = 2;
  dctx.lineCap = 'round';
  dctx.stroke();
}

// ---------------------------------------------------------------- animatie

// Tijdens afspelen en renderen van een animatie tekent animatie.js elk beeldje
// zelf (beeldje()); de gewone lus (beweeg) staat dan stil. De windlijnen werken
// dan anders: de bol draait elk beeldje, dus een vervagende vorige laag zou
// uitsmeren. Elke lijn onthoudt daarom zijn laatste plekken (lengte, breedte)
// en de staart wordt elk beeldje opnieuw op de bol getekend.
let opname = false;
const SPOOR_MAX = 48;
const sporen = new Float32Array(AANTAL_DEELTJES * SPOOR_MAX * 2);
const spoorLengte = new Uint8Array(AANTAL_DEELTJES);
let spoorKop = 0, spoorPunten = 30;

// stap = hoeveel beeldjes van 1/60 seconde er voorbij zijn
function stapSporen(stap) {
  const tempo = 0.0035 * BEGIN.R / zicht.R * stap;
  spoorPunten = Math.min(SPOOR_MAX, Math.max(4, Math.round(30 / stap)));   // staart van een halve seconde
  spoorKop = (spoorKop + 1) % SPOOR_MAX;
  for (let i = 0; i < AANTAL_DEELTJES; i++) {
    const k = i * 3;
    if ((deeltjes[k + 2] -= stap) <= 0) {
      nieuwDeeltje(i);
      spoorLengte[i] = 0;
      if (deeltjes[k + 2] <= 0) continue;
    } else {
      const lon = deeltjes[k], lat = deeltjes[k + 1];
      const u = monster(wind, wind.u, lon, lat), v = monster(wind, wind.v, lon, lat);
      const lat1 = lat + v * tempo;
      const lon1 = lon + u * tempo / Math.max(0.05, Math.cos(lat * RAD));
      if (u !== u || Math.abs(lat1) > 89.5 || !naarBeeld(lon1, lat1)) { deeltjes[k + 2] = 0; spoorLengte[i] = 0; continue; }
      deeltjes[k] = lon1;
      deeltjes[k + 1] = lat1;
    }
    const j = (i * SPOOR_MAX + spoorKop) * 2;
    sporen[j] = deeltjes[k];
    sporen[j + 1] = deeltjes[k + 1];
    if (spoorLengte[i] < SPOOR_MAX) spoorLengte[i]++;
  }
}

function tekenSporen() {
  dctx.clearRect(0, 0, B, B);
  const n = spoorPunten, GROEPEN = 6;
  dctx.lineWidth = 2;
  dctx.lineCap = 'round';
  for (let g = 0; g < GROEPEN; g++) {           // van kop (fel) naar staart (vaag)
    const van = Math.floor(g * (n - 1) / GROEPEN), tot = Math.floor((g + 1) * (n - 1) / GROEPEN);
    dctx.beginPath();
    for (let i = 0; i < AANTAL_DEELTJES; i++) {
      const lengte = Math.min(spoorLengte[i], n);
      for (let a = van; a < tot && a + 1 < lengte; a++) {
        const j0 = (i * SPOOR_MAX + (spoorKop - a + SPOOR_MAX) % SPOOR_MAX) * 2;
        const j1 = (i * SPOOR_MAX + (spoorKop - a - 1 + SPOOR_MAX) % SPOOR_MAX) * 2;
        if (!naarBeeld(sporen[j0], sporen[j0 + 1])) break;
        const x0 = sx, y0 = sy;
        if (!naarBeeld(sporen[j1], sporen[j1 + 1])) break;
        dctx.moveTo(x0, y0);
        dctx.lineTo(sx, sy);
      }
    }
    dctx.strokeStyle = `rgba(255, 255, 255, ${(0.62 * (1 - g / GROEPEN)).toFixed(3)})`;
    dctx.stroke();
  }
}

const metWind = () => wind && $('wind').checked;

const animatieApi = {
  B,
  lagen: [kaart, $('deeltjes'), $('etiketten'), $('plaatsen')],
  huidig: () => ({ lon: zicht.lon, lat: zicht.lat, R: zicht.R }),
  steden: () => steden,
  ververs,
  zetCamera(lon, lat, R) {
    zicht.lon = lon;
    zicht.lat = Math.max(-90, Math.min(90, lat));
    zicht.R = R;
    rekenAssen();
  },
  beginOpname() {
    opname = true;
    clearTimeout(scherpWacht);
    cancelAnimationFrame(tekenWacht); tekenWacht = 0;
    spoorLengte.fill(0);
    herplaatsDeeltjes();
    vorigeStadTijd = -1;
  },
  eindOpname() {
    opname = false;
    dctx.clearRect(0, 0, B, B);
    herplaatsDeeltjes();
    vorigeNu = performance.now();
    vorigeStadTijd = performance.now();
    ververs();
  },
  // windlijnen alvast laten lopen (zonder tekenen), zodat ze meteen een staart hebben
  voorloop(aantal, stap) {
    herplaatsDeeltjes();
    spoorLengte.fill(0);
    if (metWind()) for (let i = 0; i < aantal; i++) stapSporen(stap);
  },
  // één beeldje van de animatie; nu in milliseconden (voor de weericonen)
  beeldje(snel, nu, stap) {
    basisKlopt = false;
    grenzenKloppen = null;
    vectorKlopt = false;
    tekenKaart(snel);
    if (metWind()) { stapSporen(stap); tekenSporen(); } else dctx.clearRect(0, 0, B, B);
    if (vorigeStadTijd < 0) vorigeStadTijd = nu;
    tekenSteden(nu);
  },
  // ---- weertijd tijdens de animatie
  tijdstappen: () => tijd.stappen,
  weerPos: () => tijd.pos,
  async bereidWeerVoor() {
    if (tijd.stappen.length < 2) return false;
    await laadReeksen();
    return true;
  },
  zetWeer(pos, film) {
    tijd.pos = Math.max(0, Math.min(tijd.stappen.length - 1, pos));
    zetTijd(film);
  },
  herstelWeer(pos) {
    tijd.pos = pos;
    toonTijd(false);
  },
  // labels van steden meteen helemaal zichtbaar (eerste beeld van een video)
  stedenMeteen() {
    for (const f of stadFade.values()) f.a = f.doel;
    for (const f of drukFade) { f.a = f.doel; f.lon = f.doelLon; f.lat = f.doelLat; }
    vorigBeeldje = -1;
    tekenSteden(vorigeStadTijd);
  },
};

// ---------------------------------------------------------------- eigen data

// Een eigen bestand (NetCDF, GeoJSON, shapefile) wordt een extra keuze onder
// 'Kleurlaag'. Het lezen gebeurt in eigen.js; hier staan de keuzes en de kleurenschaal.
//
// eigen = { ds, keuze, tijd, stops, egaal, … }: ds is wat leesBestanden() teruggeeft,
// keuze de gekozen variabele of kolom, stops de kleurenschaal: [{ w: waarde, kleur: '#rrggbb' }].
let eigen = null;

const RAMPEN = {
  'Blauw → wit → rood': ['#2166ac', '#67a9cf', '#f7f7f7', '#ef8a62', '#b2182b'],
  'Temperatuur': LAGEN.temperatuur.schaal.map((st) => st[1]),
  'Neerslag': ['#8cc1e8', '#3f8ff0', '#4ad3ea', '#86e85a', '#e4e83a', '#ff8f2a', '#d42450', '#9a3cf0'],
  'Geel → rood': ['#ffffb2', '#fecc5c', '#fd8d3c', '#e31a1c', '#800026'],
  'Wit → blauw': ['#f7fbff', '#9ecae1', '#3182bd', '#08306b'],
  'Groen → paars': ['#fde725', '#5ec962', '#21918c', '#3b528b', '#440154'],
  'Wit → NOS-rood': ['#fff5f0', '#fcae91', '#e61e14'],
  'Wit → zwart': ['#ffffff', '#000000'],
};
const SOORTKLEUREN = ['#e61e14', '#2a6cb5', '#f2a900', '#14a36f', '#8e44ad', '#e67e22', '#16a3b8', '#d6336c', '#6b7280', '#84b527'];
const OPSLAG = 'weerglobe.schalen';

const hexNaarRgb = (hex) => { const n = parseInt(hex.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; };
const mengKleur = (a, b, f) => '#' + hexNaarRgb(a).map((x, k) => Math.round(x + (hexNaarRgb(b)[k] - x) * f).toString(16).padStart(2, '0')).join('');
// een getal kort opschrijven voor in een invulveld (geen 0.30000000004)
const kort = (w) => String(Number(w.toPrecision(6)));

function eigenKeuze() {
  return eigen.ds.soort === 'raster' ? eigen.ds.vars[eigen.keuze] : eigen.ds.kolommen[eigen.keuze];
}

// kleuren van een ramp gelijk verdeeld tussen min en max
function stopsVan(kleuren, min, max) {
  if (!(max > min)) max = min + 1;
  return kleuren.map((kleur, i) => ({ w: min + (max - min) * i / (kleuren.length - 1), kleur }));
}

// bereik van de data, zonder de 2% uitschieters aan beide kanten
function dataBereik() {
  const geldig = Array.from(eigen.getallen).filter((w) => w === w).sort((a, b) => a - b);
  if (!geldig.length) return [0, 1];
  const laag_ = geldig[Math.floor(geldig.length * 0.02)], hoog = geldig[Math.min(geldig.length - 1, Math.floor(geldig.length * 0.98))];
  return hoog > laag_ ? [laag_, hoog] : [geldig[0], geldig[geldig.length - 1] > geldig[0] ? geldig[geldig.length - 1] : geldig[0] + 1];
}

function bewaardeSchalen() {
  try { return JSON.parse(localStorage.getItem(OPSLAG)) || {}; } catch { return {}; }
}
function bewaarSchaal() {
  try {
    const alle = bewaardeSchalen();
    alle[eigenKeuze().naam] = eigen.stops;
    localStorage.setItem(OPSLAG, JSON.stringify(alle));
  } catch { /* opslag vol of geblokkeerd: dan alleen voor deze keer */ }
}

// Leest de gekozen variabele of kolom en zet de kleurenschaal klaar.
function kiesEigen(keuze) {
  eigen.keuze = keuze;
  const v = eigenKeuze();
  eigen.eenheid = v.eenheid || '';
  if (eigen.ds.soort === 'raster') {
    const t = v.heeftTijd ? eigen.tijd : 0;
    const { raster, waarden } = v.lees(t);
    if (/^(k|kelvin)$/i.test(eigen.eenheid.trim())) {     // kelvin leest niemand: naar graden Celsius
      for (let i = 0; i < waarden.length; i++) waarden[i] -= 273.15;
      eigen.eenheid = '°C';
    }
    eigen.raster = raster;
    eigen.getallen = eigen.waarden = waarden;
    const datum = v.heeftTijd ? eigen.ds.tijden[t] : null;
    eigen.tijdstip = datum ? datum.toISOString() : null;
  } else {
    eigen.getallen = v.soort === 'num' ? eigen.ds.features.map(v.waarde) : [];
    eigen.tijdstip = null;
  }
  if (eigen.ds.soort === 'raster' || v.soort === 'num') {
    const bewaard = bewaardeSchalen()[v.naam];
    if (!eigen.vasteSchaal) {                       // bij een andere tijdstap blijft de schaal staan
      // staat een groot deel van de data op de laagste waarde (nul neerslag, geen ijs),
      // dan die waarde standaard doorzichtig maken
      const geldig = Array.from(eigen.getallen).filter((w) => w === w);
      const laagste = geldig.reduce((m, w) => (w < m ? w : m), Infinity);
      eigen.onderDoor = geldig.filter((w) => w === laagste).length > geldig.length * 0.3;
      if (Array.isArray(bewaard) && bewaard.length > 1) eigen.stops = bewaard;
      else {
        const ramp = /°C|celsius|degc/i.test(eigen.eenheid) ? 'Temperatuur'
          : /^(mm|kg m-2|kg\/m2|m of water)/i.test(eigen.eenheid.trim()) ? 'Neerslag' : 'Blauw → wit → rood';
        eigen.stops = stopsVan(RAMPEN[ramp], ...dataBereik());
      }
    }
  }
  toonEigenPaneel();
}

function maakEigenLaag() {
  const v = eigenKeuze();
  const meta = { id: 'eigen', naam: v.label.replace(/ \((getal|\d+ soorten)\)$/, ''), eenheid: eigen.eenheid, bron: eigen.ds.naam, tijd: eigen.tijdstip };
  const metSchaal = eigen.ds.soort === 'raster' || v.soort === 'num';
  // 'laagste waarde doorzichtig': de eerste kleur loopt uit naar niets (handig bij
  // neerslag of zee-ijs, waar nul 'niets te zien' betekent)
  const lut = metSchaal ? maakLut(eigen.stops.map((st, i) => [st.w, st.kleur, i === 0 && eigen.onderDoor ? 0 : 1])) : null;
  const streepjes = lut ? d3.ticks(lut.min, lut.max, 4) : [];
  if (eigen.ds.soort === 'raster') {
    return { meta, raster: eigen.raster, waarden: eigen.waarden, lut, streepjes, eigen: false, glad: 0 };
  }
  const kleuren = eigen.ds.features.map((f, i) => {
    if (v.soort === 'kleur') return v.kleur(f);
    if (v.soort === 'egaal') return eigen.egaal;
    if (v.soort === 'tekst') { const n = v.waarde(f); return n < 0 ? '#999999' : SOORTKLEUREN[n % SOORTKLEUREN.length]; }
    const w = eigen.getallen[i];
    if (w !== w) return null;
    const n = Math.max(0, Math.min(LUT_EIND, Math.round((w - lut.min) / (lut.max - lut.min) * LUT_EIND)));
    const k = lut.tabel[n];
    return `rgba(${k & 255}, ${(k >> 8) & 255}, ${(k >> 16) & 255}, ${(k >>> 24) / 255})`;
  });
  return { meta, vector: true, features: eigen.ds.features, kleuren, lut, streepjes,
    omhullende: eigen.ds.omhullende, zwaar: eigen.ds.punten > 20000 };
}

// Zet het paneel 'Eigen data' in de stand van 'eigen'.
function toonEigenPaneel() {
  $('eigen-opties').hidden = !eigen;
  if (!eigen) return;
  const v = eigenKeuze(), raster = eigen.ds.soort === 'raster';
  $('eigen-naam').textContent = `${eigen.ds.naam} · ${eigen.ds.formaat}`;
  $('eigen-varlabel').textContent = raster ? 'Variabele' : 'Kleuren op';
  const tijden = eigen.ds.tijden || [];
  $('eigen-tijdveld').hidden = !(raster && v.heeftTijd && tijden.length > 1);
  if (!$('eigen-tijdveld').hidden) {
    $('eigen-tijd').max = tijden.length - 1;
    $('eigen-tijd').value = eigen.tijd;
    const datum = tijden[eigen.tijd];
    $('eigen-tijdtekst').textContent = datum ? datum.toLocaleString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC'
      : `${eigen.tijd + 1} van ${tijden.length}`;
  }
  const metSchaal = raster || v.soort === 'num';
  $('schaalblok').hidden = !metSchaal;
  $('egaalveld').hidden = v.soort !== 'egaal';
  $('egaal-kleur').value = eigen.egaal;
  $('soortenlijst').hidden = v.soort !== 'tekst';
  if (v.soort === 'tekst') {
    $('soortenlijst').innerHTML = v.soorten.map((naam, i) =>
      `<span><i style="background:${SOORTKLEUREN[i % SOORTKLEUREN.length]}"></i>${naam.replace(/[<&]/g, '')}</span>`).join('');
  }
  if (metSchaal) {
    $('schaal-min').value = kort(eigen.stops[0].w);
    $('schaal-max').value = kort(eigen.stops[eigen.stops.length - 1].w);
    $('schaal-eenheid').textContent = eigen.eenheid ? `(${eigen.eenheid})` : '';
    $('schaal-onder').checked = !!eigen.onderDoor;
    $('schaal-stops').innerHTML = eigen.stops.map((st, i) => `<div class="stop">
      <input type="color" value="${st.kleur}" data-i="${i}" data-wat="kleur" aria-label="Kleur ${i + 1}">
      <input type="number" step="any" value="${kort(st.w)}" data-i="${i}" data-wat="w" aria-label="Waarde ${i + 1}">
      <button class="mini" data-i="${i}" data-wat="weg" ${eigen.stops.length <= 2 ? 'disabled' : ''} aria-label="Kleur ${i + 1} weghalen">×</button>
    </div>`).join('');
  }
}

// Na een wijziging van de schaal: bewaren en de kaart bijwerken.
function schaalGewijzigd(paneelOok = true) {
  eigen.stops.sort((a, b) => a.w - b.w);
  eigen.vasteSchaal = true;
  bewaarSchaal();
  if (paneelOok) toonEigenPaneel();
  if ($('laag').value === 'eigen') { laag = maakEigenLaag(); tekenLegenda(); tekenOpnieuw(); }
}

function zetBereik(min, max) {
  const oudMin = eigen.stops[0].w, oudMax = eigen.stops[eigen.stops.length - 1].w;
  if (!(max > min) || !(oudMax > oudMin)) return;
  for (const st of eigen.stops) st.w = min + (st.w - oudMin) / (oudMax - oudMin) * (max - min);
  schaalGewijzigd();
}

async function laadEigen(files) {
  melding('Bestand lezen…', 'melding wacht');
  await new Promise((r) => setTimeout(r, 30));       // eerst de melding laten zien
  try {
    const ds = await leesBestanden(files);
    eigen = { ds, keuze: 0, tijd: 0, stops: null, egaal: '#e61e14', vasteSchaal: false };
    const lijst = ds.soort === 'raster' ? ds.vars : ds.kolommen;
    $('eigen-var').innerHTML = '';
    lijst.forEach((v, i) => $('eigen-var').add(new Option(v.label + (v.eenheid ? ` (${v.eenheid})` : ''), i)));
    if (ds.soort === 'raster' && ds.tijden.length > 1) eigen.tijd = ds.tijden.length - 1;   // nieuwste tijdstap
    kiesEigen(0);
    const keuze = $('laag');
    if (![...keuze.options].some((o) => o.value === '')) keuze.add(new Option('Geen', ''), 0);
    [...keuze.options].filter((o) => o.value === 'eigen').forEach((o) => o.remove());
    keuze.add(new Option('Eigen data: ' + ds.naam, 'eigen'), 1);
    keuze.value = 'eigen';
    await kiesLaag('eigen');
    melding('');
  } catch (fout) {
    console.error(fout);
    melding(fout.message || 'Het bestand kon niet worden gelezen.');
  }
}

function koppelEigen() {
  const invoer = $('bestandinvoer');
  $('kiesbestand').addEventListener('click', () => invoer.click());
  // eerst een kopie van de lijst maken: het leegmaken van het veld (zodat hetzelfde
  // bestand nog eens gekozen kan worden) maakt de oorspronkelijke lijst ook leeg
  invoer.addEventListener('change', () => { const gekozen = [...invoer.files]; invoer.value = ''; if (gekozen.length) laadEigen(gekozen); });
  // een bestand op de globe laten vallen
  stage.addEventListener('dragover', (ev) => { ev.preventDefault(); stage.classList.add('dragover'); });
  stage.addEventListener('dragleave', () => stage.classList.remove('dragover'));
  stage.addEventListener('drop', (ev) => {
    ev.preventDefault();
    stage.classList.remove('dragover');
    const gekozen = [...ev.dataTransfer.files];
    if (gekozen.length) laadEigen(gekozen);
  });

  const naKeuze = () => { if ($('laag').value === 'eigen') kiesLaag('eigen'); };
  $('eigen-var').addEventListener('change', (ev) => { eigen.vasteSchaal = false; kiesEigen(Number(ev.target.value)); naKeuze(); });
  $('eigen-tijd').addEventListener('input', (ev) => { eigen.tijd = Number(ev.target.value); kiesEigen(eigen.keuze); naKeuze(); });
  $('egaal-kleur').addEventListener('input', (ev) => { eigen.egaal = ev.target.value; if ($('laag').value === 'eigen') { laag = maakEigenLaag(); tekenOpnieuw(); } });

  $('schaal-keuze').innerHTML = '<option value="">Kies een verloop…</option>' + Object.keys(RAMPEN).map((n) => `<option>${n}</option>`).join('');
  $('schaal-keuze').addEventListener('change', (ev) => {
    if (!ev.target.value) return;
    eigen.stops = stopsVan(RAMPEN[ev.target.value], eigen.stops[0].w, eigen.stops[eigen.stops.length - 1].w);
    ev.target.value = '';
    schaalGewijzigd();
  });
  const bereik = () => zetBereik(Number($('schaal-min').value), Number($('schaal-max').value));
  $('schaal-min').addEventListener('change', bereik);
  $('schaal-max').addEventListener('change', bereik);
  $('schaal-data').addEventListener('click', () => zetBereik(...dataBereik()));
  $('schaal-om').addEventListener('click', () => {
    const kleuren = eigen.stops.map((st) => st.kleur).reverse();
    eigen.stops.forEach((st, i) => { st.kleur = kleuren[i]; });
    schaalGewijzigd();
  });
  $('schaal-erbij').addEventListener('click', () => {
    // in het grootste gat tussen twee kleuren, met de mengkleur van de buren
    let plek = 0;
    for (let i = 1; i < eigen.stops.length - 1; i++) if (eigen.stops[i + 1].w - eigen.stops[i].w > eigen.stops[plek + 1].w - eigen.stops[plek].w) plek = i;
    const a = eigen.stops[plek], b = eigen.stops[plek + 1];
    eigen.stops.splice(plek + 1, 0, { w: (a.w + b.w) / 2, kleur: mengKleur(a.kleur, b.kleur, 0.5) });
    schaalGewijzigd();
  });
  $('schaal-onder').addEventListener('change', (ev) => { eigen.onderDoor = ev.target.checked; schaalGewijzigd(false); });
  const lijst = $('schaal-stops');
  lijst.addEventListener('input', (ev) => {         // kleur: meteen meekijken, zonder de rijen te herbouwen
    if (ev.target.dataset.wat !== 'kleur') return;
    eigen.stops[Number(ev.target.dataset.i)].kleur = ev.target.value;
    schaalGewijzigd(false);
  });
  lijst.addEventListener('change', (ev) => {
    if (ev.target.dataset.wat !== 'w') return;
    const w = Number(ev.target.value);
    if (Number.isFinite(w)) eigen.stops[Number(ev.target.dataset.i)].w = w;
    schaalGewijzigd();
  });
  lijst.addEventListener('click', (ev) => {
    if (ev.target.dataset.wat !== 'weg' || eigen.stops.length <= 2) return;
    eigen.stops.splice(Number(ev.target.dataset.i), 1);
    schaalGewijzigd();
  });

  $('eigen-weg').addEventListener('click', () => {
    eigen = null;
    [...$('laag').options].filter((o) => o.value === 'eigen').forEach((o) => o.remove());
    toonEigenPaneel();
    if (laag && laag.meta.id === 'eigen') { $('laag').value = ''; kiesLaag(''); }
  });
}

// ---------------------------------------------------------------- bediening

const getal = (w, decimalen = 1) =>
  w.toLocaleString('nl-NL', { minimumFractionDigits: decimalen, maximumFractionDigits: decimalen });

function tijdTekst(iso) {
  return new Date(iso).toLocaleString('nl-NL',
    { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
}

function melding(tekst, soort = 'waarschuwing') {
  $('meldingen').innerHTML = tekst ? `<p class="${soort}">${tekst}</p>` : '';
}

// Naam van een laag met de bron erachter tussen haakjes, kort gehouden:
// 'NOAA GFS 0,5° (via PacIOOS ERDDAP)' wordt 'NOAA GFS'. Staat er in de naam al
// iets tussen haakjes, dan komt de bron daarbij: 'Neerslag wereldwijd (satelliet, NASA GPM IMERG)'.
function kortBron(bron) {
  return (bron || '').replace(/\s*\(.*\)\s*$/, '').replace(/\s+[\d,.]+°/, '').replace(/\s+global$/i, '').split(',')[0].trim();
}
function metBron(naam, bron) {
  const kort = kortBron(bron);
  if (!kort) return naam;
  return /\)$/.test(naam) ? naam.replace(/\)$/, `, ${kort})`) : `${naam} (${kort})`;
}

// Kleurbalk van een opzoektabel in een canvas, op de plekken van de legenda.
function vulBalk(balk, lut) {
  const bctx = balk.getContext('2d');
  const beeld = bctx.createImageData(balk.width, 1);
  const px = new Uint32Array(beeld.data.buffer);
  for (let i = 0; i < balk.width; i++) {
    const w = lut.waardeOp(i / (balk.width - 1));
    px[i] = lut.tabel[Math.round((w - lut.min) / (lut.max - lut.min) * LUT_EIND)];
  }
  bctx.clearRect(0, 0, balk.width, balk.height);
  for (let y = 0; y < balk.height; y++) bctx.putImageData(beeld, 0, y);
}

function tekenLegenda() {
  $('legenda').hidden = !laag || !laag.lut;
  $('sneeuwkeuze').hidden = !(laag && laag.sneeuwLut);
  if (!laag || !laag.lut) return;
  const metSneeuw = !!(laag.sneeuwLut && $('sneeuw').checked);
  $('legenda-sneeuw').hidden = $('legenda-uitleg').hidden = !metSneeuw;
  vulBalk($('legenda-balk'), laag.lut);
  if (metSneeuw) vulBalk($('legenda-sneeuwbalk'), laag.sneeuwLut);
  const { min, max, plek } = laag.lut;
  const decimalen = max - min < 0.5 ? 2 : max - min < 5 ? 1 : 0;
  $('legenda-streepjes').innerHTML = laag.streepjes.map((w, i, alle) =>
    `<span style="left:${plek(w) * 100}%">${getal(w, laag.lut.gelijk && !Number.isInteger(w) ? 1 : decimalen)}${i === alle.length - 1 ? ' ' + laag.meta.eenheid : ''}</span>`).join('');
}

function toonBron() {
  const meta = laag ? laag.meta : wind && wind.meta;
  const regels = [];
  const reeks = meta && meta.stappen && meta.stappen.length > 1;
  if (meta && meta.id === 'eigen') regels.push(meta.bron + (meta.tijd ? ` · ${tijdTekst(meta.tijd)}` : ''));
  else if (meta) regels.push(`${meta.bron} · geldig ${tijdTekst(reeks ? huidigeTijd() : meta.tijd)}`);
  if (zeeijs && $('zeeijs').checked) regels.push(`Zee-ijs: ${zeeijs.meta.bron} · ${tijdTekst(zeeijs.meta.tijd)}`);
  if (wolken && $('wolken').checked) regels.push(`Wolken: ${wolken.bron} · ${tijdTekst(wolken.tijd)}`);
  if (stormen && stormen.length && $('stormen').checked) regels.push(`Stormen: ${stormBron.bron} · ${tijdTekst(stormBron.tijd)}`);
  $('bron').innerHTML = regels.join('<br>');
}

async function kiesLaag(id) {
  melding('');
  if (!id) {
    laag = null;
  } else if (id === 'eigen') {
    laag = eigen ? maakEigenLaag() : null;
  } else {
    const meta = id === 'windsnelheid'
      ? { ...wind.meta, id, naam: 'Windsnelheid' }
      : index.lagen.find((l) => l.id === id);
    const raster = id === 'windsnelheid' ? wind : await laadRaster(meta);
    const vorm = LAGEN[id] || LAGEN.standaard;
    laag = {
      meta, raster,
      // eigen = een eigen kopie van de waarden, die per tijdstap overschreven wordt
      eigen: id !== 'windsnelheid',
      waarden: id === 'windsnelheid' ? raster.snelheid : Float32Array.from(raster.waarden),
      lut: maakLut(vorm.schaal, vorm.gelijk), streepjes: vorm.streepjes, glad: vorm.glad || 0,
    };
    if (laag.glad) strijkGlad(laag.waarden, raster.nx, raster.ny, laag.glad);
    if (raster.sneeuw) {          // neerslag met sneeuw: tweede kleurschaal op dezelfde waarden
      laag.sneeuw = Float32Array.from(raster.sneeuw);
      laag.sneeuwLut = maakLut(LAGEN.sneeuw.schaal, true);
    }
  }
  tekenLegenda();
  if (tijd.pos > 0 || tijd.speelt) { await laadReeksen(); toonTijd(tijd.speelt); } else { toonBron(); ververs(); }
}

function toonAflezing(ev) {
  const maat = B / kaart.clientWidth;
  const p = naarLonLat(ev.offsetX * maat, ev.offsetY * maat);
  if (!p) { $('aflezing').innerHTML = '&nbsp;'; return; }
  const delen = [
    `${getal(Math.abs(p[1]))}° ${p[1] >= 0 ? 'N' : 'Z'}, ${getal(Math.abs(p[0]))}° ${p[0] >= 0 ? 'O' : 'W'}`,
  ];
  if (laag && !laag.vector && laag.meta.id !== 'windsnelheid') {
    const w = monster(laag.raster, laag.waarden, p[0], p[1]);
    if (w === w) delen.push(`${laag.meta.naam} ${getal(w)} ${laag.meta.eenheid}`);
  }
  if (wind) {
    const s = monster(wind, wind.snelheid, p[0], p[1]);
    if (s === s) delen.push(`wind ${getal(s)} m/s (${getal(s * 3.6, 0)} km/u)`);
  }
  $('aflezing').textContent = delen.join(' · ');
}

// De bol verschuiven op het beeld (in pixels van het beeld van 1920), bijvoorbeeld
// naar beneden zodat er boven ruimte is voor een titel.
function zetVerschuiving(dx, dy) {
  zicht.dx = Math.max(-1200, Math.min(1200, Math.round(dx)));
  zicht.dy = Math.max(-1200, Math.min(1200, Math.round(dy)));
  $('schuif-x').value = zicht.dx;
  $('schuif-y').value = zicht.dy;
  $('schuif-x-waarde').textContent = zicht.dx;
  $('schuif-y-waarde').textContent = zicht.dy;
  ververs();
}

function koppelBediening() {
  let vorige = null, bewogen = false;
  stage.addEventListener('pointerdown', (ev) => {
    if (animatie && animatie.bezig()) return;
    vorige = [ev.clientX, ev.clientY];
    bewogen = false;
    sleept = true;
    stage.classList.add('sleept');
    stage.setPointerCapture(ev.pointerId);
  });
  stage.addEventListener('pointermove', (ev) => {
    if (!vorige) { toonAflezing(ev); return; }
    const maat = B / kaart.clientWidth;
    const dx = (ev.clientX - vorige[0]) * maat, dy = (ev.clientY - vorige[1]) * maat;
    vorige = [ev.clientX, ev.clientY];
    bewogen = true;
    if (ev.shiftKey) {            // Shift ingedrukt: de bol verschuiven in plaats van draaien
      zetVerschuiving(zicht.dx + dx, zicht.dy + dy);
      return;
    }
    zicht.lon -= dx / zicht.R * DEG;
    zicht.lat = Math.max(-90, Math.min(90, zicht.lat + dy / zicht.R * DEG));
    ververs();
  });
  const los = () => {
    vorige = null; sleept = false; stage.classList.remove('sleept');
    if (bewogen) planScherp(60);     // alleen na echt slepen, niet na een klik
    bewogen = false;
  };
  stage.addEventListener('pointerup', los);
  stage.addEventListener('pointercancel', los);
  stage.addEventListener('pointerleave', () => { $('aflezing').innerHTML = '&nbsp;'; });
  stage.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    if (animatie && animatie.bezig()) return;
    zicht.R = Math.max(300, Math.min(8000, zicht.R * Math.exp(-ev.deltaY * 0.0015)));
    ververs();
  }, { passive: false });
  stage.addEventListener('dblclick', () => {
    if (animatie && animatie.bezig()) return;
    Object.assign(zicht, BEGIN);
    ververs();
  });

  $('schuif-x').addEventListener('input', (ev) => zetVerschuiving(Number(ev.target.value), zicht.dy));
  $('schuif-y').addEventListener('input', (ev) => zetVerschuiving(zicht.dx, Number(ev.target.value)));
  $('schuif-midden').addEventListener('click', () => zetVerschuiving(VERSCHUIVING.dx, VERSCHUIVING.dy));

  $('laag').addEventListener('change', (ev) => kiesLaag(ev.target.value));
  $('dekking').addEventListener('input', () => {
    $('dekking-waarde').textContent = $('dekking').value + '%';
    tekenOpnieuw();
  });
  $('dekking-waarde').textContent = $('dekking').value + '%';
  $('wind').addEventListener('change', () => dctx.clearRect(0, 0, B, B));
  $('isobaren').addEventListener('change', () => { if (tijd.pos > 0) toonTijd(false); else ververs(); });
  $('steden').addEventListener('change', ververs);
  $('relief').addEventListener('change', ververs);
  $('stormen').addEventListener('change', () => { toonBron(); ververs(); });
  $('sneeuw').addEventListener('change', () => { tekenLegenda(); ververs(); });
  $('grenzen').addEventListener('change', ververs);
  $('alleenland').addEventListener('change', ververs);
  $('nacht').addEventListener('change', ververs);
  $('tijdlabel').addEventListener('change', ververs);
  $('satelliet').addEventListener('change', async () => {
    if ($('satelliet').checked && !satelliet) {
      melding('Satellietkaart laden…', 'melding wacht');
      try {
        satelliet = await laadSatelliet();
        melding('');
      } catch {
        melding('De satellietkaart (geo/satelliet.jpg) kon niet worden geladen.');
        $('satelliet').checked = false;
      }
    }
    ververs();
  });
  $('wolken').addEventListener('change', () => { toonBron(); ververs(); });
  $('zeeijs').addEventListener('change', () => { toonBron(); ververs(); });

  $('speel').addEventListener('click', async () => {
    if (!tijd.speelt) await laadReeksen();
    speel(!tijd.speelt);
  });
  let schuifWacht = 0;
  $('tijdschuif').addEventListener('input', async () => {
    if (tijd.speelt) speel(false);
    tijd.pos = Number($('tijdschuif').value);
    await laadReeksen();
    toonTijd(true);
    clearTimeout(schuifWacht);
    schuifWacht = setTimeout(() => toonTijd(false), 200);
  });

  $('download').addEventListener('click', () => {
    const uit = document.createElement('canvas');
    uit.width = uit.height = B;
    const uctx = uit.getContext('2d');
    uctx.drawImage(kaart, 0, 0);
    uctx.drawImage($('deeltjes'), 0, 0);
    uctx.drawImage($('etiketten'), 0, 0);
    uctx.drawImage($('plaatsen'), 0, 0);
    uit.toBlob((blob) => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `weerglobe-${laag ? laag.meta.id : 'wind'}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
  });
}

// ---------------------------------------------------------------- opstarten

async function laadKaart() {
  const json = (pad_) => fetch(pad_).then((r) => r.json());
  const grof = await json('geo/countries-110m.json');
  geo.landGrof = topojson.merge(grof, grof.objects.countries.geometries);
  geo.grenzenGrof = topojson.mesh(grof, grof.objects.countries, (a, b) => a !== b);
  // 528 is de landcode (ISO 3166) van Nederland
  const nederlandUit = (topo) => {
    const g = topo.objects.countries.geometries.find((land) => land.id === '528');
    return g ? topojson.feature(topo, g) : null;
  };
  geo.nederlandGrof = nederlandUit(grof);
  ververs();
  const fijn = await json('geo/countries-50m.json');
  geo.land = topojson.merge(fijn, fijn.objects.countries.geometries);
  geo.grenzen = topojson.mesh(fijn, fijn.objects.countries, (a, b) => a !== b);
  geo.nederland = nederlandUit(fijn);
  ververs();
  const metVormen = (j) => Object.entries(j).filter(([, vorm]) => vorm.coordinates.length);
  geo.dieptesGrof = await json('geo/dieptes-grof.json').then(metVormen).catch(() => null);
  ververs();
  geo.dieptes = metVormen(await json('geo/dieptes.json'));
  geo.meren = await json('geo/meren.json').catch(() => null);
  ververs();
}

async function laadData() {
  try {
    index = await (await fetch('data/index.json', { cache: 'no-cache' })).json();
  } catch {
    melding('Nog geen weerdata gevonden. Draai eerst <code>python3 haal_data.py</code> in de projectmap.');
    return;
  }
  const keuze = $('laag');
  keuze.innerHTML = '<option value="">Geen</option>';
  const windMeta = index.lagen.find((l) => l.soort === 'vector');
  if (windMeta) {
    const r = await laadRaster(windMeta);
    // eigen kopieën: die worden per tijdstap overschreven
    wind = { ...r, u: Float32Array.from(r.u), v: Float32Array.from(r.v),
      snelheid: Float32Array.from(r.snelheid), meta: windMeta };
    tijd.stappen = (windMeta.stappen || []).map((st) => st.tijd);
    animatie.vulTijden();
    if (tijd.stappen.length > 1) {
      $('tijdschuif').max = tijd.stappen.length - 1;
      $('tijdpaneel').hidden = false;
      const uren = (Date.parse(tijd.stappen.at(-1)) - Date.parse(tijd.stappen[0])) / 36e5;
      $('tijduitleg').textContent = `GFS-verwachting, ${tijd.stappen.length} stappen van 3 uur (${uren} uur vooruit). De steden en het satellietbeeld bewegen niet mee.`;
    }
    keuze.add(new Option(metBron('Windsnelheid', wind.meta.bron), 'windsnelheid'));
  }
  // zee-ijs staat niet in het menu maar is een vinkje (wit, over elke kleurlaag heen)
  const ijsMeta = index.lagen.find((l) => l.id === 'zeeijs');
  $('zeeijs').closest('label').hidden = !ijsMeta;
  if (ijsMeta) laadRaster(ijsMeta).then((raster) => {
    zeeijs = { meta: ijsMeta, raster, lut: maakLut(LAGEN.zeeijs.schaal) };
    toonBron(); ververs();
  });
  for (const l of index.lagen) if (l.soort === 'scalar' && l.id !== 'zeeijs') keuze.add(new Option(metBron(l.naam, l.bron), l.id));
  const drukMeta = index.lagen.find((l) => l.id === 'luchtdruk');
  $('isobaren').closest('label').hidden = !drukMeta;
  if (drukMeta) {
    hoogte = await fetch('geo/hoogte.json').then((r) => r.json())
      .then((j) => ({ nx: j.nx, waarden: j.waarden })).catch(() => null);
    drukRaster = await laadRaster(drukMeta);
    drukWaarden = Float32Array.from(drukRaster.waarden);
    maakIsobaren(drukRaster, drukWaarden);
  }
  const eerste = '';            // standaard een lege kaart: geen kleurlaag
  keuze.value = eerste;
  await kiesLaag(eerste);
  $('tijdstip').textContent = huidigeTijd() ? tijdTekst(huidigeTijd()) : '';
}

rekenAssen();
koppelBediening();
koppelEigen();
animatie = koppelAnimatie(animatieApi);
tekenKaart(true);
laadKaart();
laadData();
fetch('data/steden.json', { cache: 'no-cache' }).then((r) => r.json())
  .then((j) => { steden = j.steden; animatie.vulSteden(); ververs(); })
  .catch(() => { $('steden').closest('label').hidden = true; });
laadBeeld('geo/relief.jpg').then((b) => { relief = b; ververs(); })
  .catch(() => { $('relief').closest('label').hidden = true; });
fetch('data/stormen.json', { cache: 'no-cache' }).then((r) => r.json())
  .then((j) => {
    stormen = j.stormen;
    stormBron = j;
    const tekst = $('stormen').closest('label').querySelector('.stormtal');
    tekst.textContent = stormen.length ? '' : ' – nu geen actief';
    $('stormen').disabled = !stormen.length;
    toonBron(); ververs();
  })
  .catch(() => { $('stormen').closest('label').hidden = true; });
fetch('data/wolken.json', { cache: 'no-cache' }).then((r) => r.json())
  .then(async (meta) => { wolken = { ...await laadBeeld('data/wolken.png?' + meta.tijd), ...meta }; toonBron(); ververs(); })
  .catch(() => { $('wolken').closest('label').hidden = true; });
document.fonts.load('600 30px "Effra CC"').then(ververs);
requestAnimationFrame(beweeg);
