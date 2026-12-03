// De lagen die per pixel gekleurd worden (kleurlaag, zee-ijs, reliëf, wolken,
// satellietkaart, dag en nacht) op de grafische kaart, met WebGL2. Elke pixel
// van het beeld zoekt zijn plek op aarde (dezelfde rekensom als bolPunten in
// app.js) en leest daar de data af. Het resultaat is een canvas dat app.js met
// drawImage op de kaart zet, met dezelfde knip en dekking als de CPU-versie.
//
// De rekenregels zijn die van app.js, zodat de kleuren gelijk blijven:
// - monster(): vloeiend tussen de vier omliggende rasterpunten; een ontbrekende
//   buur (NaN) maakt de hele plek leeg;
// - de opzoektabel (LUT) met dezelfde afronding;
// - sneeuw: tweede tabel, gemengd naar het sneeuwdeel (mengPixel).
// Lukt WebGL2 niet, dan geeft maakGpu() null en tekent app.js alles zelf (CPU).

const LEEG = 3.0e38;          // ontbrekende waarde in een textuur (NaN kan niet betrouwbaar)
const LAAD_KANAAL = 7;        // textuurkanaal om te laden; 0 tot 3 zijn voor tekenen

const HOEKPUNTEN = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`;

// gemeenschappelijk: van pixel naar lengte en breedte
const KOP = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform vec2 u_maat;          // (beeldbreedte B, canvasmaat)
uniform vec3 u_bol;           // (midX, midY, R)
uniform vec3 u_e, u_n, u_c;   // assen van het beeld (zie rekenAssen)
uniform bool u_rand;          // ook net buiten de bol (doorgetrokken), voor de nacht
out vec4 kleur;
const float DEG = 57.29577951308232;

// eenheidsvector op aarde bij deze pixel; false buiten de bol
bool punt(out vec3 P) {
  float stap = u_maat.x / u_maat.y;
  float x = gl_FragCoord.x * stap;
  float y = (u_maat.y - gl_FragCoord.y) * stap;
  float px = (x - u_bol.x) / u_bol.z, py = (u_bol.y - y) / u_bol.z;
  float d = px * px + py * py;
  if (d > 1.0) {
    if (!u_rand) return false;
    float k = inversesqrt(d);
    px *= k; py *= k; d = 1.0;
  }
  float pz = sqrt(max(0.0, 1.0 - d));
  P = vec3(px * u_e.x + py * u_n.x + pz * u_c.x,
           px * u_e.y + py * u_n.y + pz * u_c.y,
                        py * u_n.z + pz * u_c.z);
  return true;
}
vec2 lonLat(vec3 P) { return vec2(atan(P.y, P.x) * DEG, asin(clamp(P.z, -1.0, 1.0)) * DEG); }
vec4 voor(vec4 k) { return vec4(k.rgb * k.a, k.a); }   // canvas verwacht voorvermenigvuldigd
`;

// kleurlaag en zee-ijs: een raster met waarden en een opzoektabel
const RASTER = KOP + `
const float LEEG = ${LEEG.toExponential()};
uniform sampler2D u_data, u_sneeuw, u_lut, u_sneeuwLut;
uniform vec4 u_raster;        // lon0, lat0, dx, dy
uniform ivec2 u_n2;           // nx, ny
uniform bool u_regionaal, u_metSneeuw, u_ijs;
uniform vec3 u_lutBereik;     // min, max, laatste index

float waarde(sampler2D t, vec2 ll) {
  float gx = (ll.x - u_raster.x) / u_raster.z;
  float gy = (ll.y - u_raster.y) / u_raster.w;
  float nx = float(u_n2.x), ny = float(u_n2.y);
  if (u_regionaal) {
    if (gx < 0.0) gx += 360.0 / u_raster.z;
    if (gx > nx - 1.0 || gy < 0.0 || gy > ny - 1.0) return LEEG;
  }
  gx -= floor(gx / nx) * nx;
  gy = clamp(gy, 0.0, ny - 1.0);
  int x0 = int(gx), y0 = int(gy);
  int x1 = (x0 + 1) % u_n2.x, y1 = y0 + 1 < u_n2.y ? y0 + 1 : y0;
  float fx = gx - float(x0), fy = gy - float(y0);
  float a = texelFetch(t, ivec2(x0, y0), 0).r, b = texelFetch(t, ivec2(x1, y0), 0).r;
  float c = texelFetch(t, ivec2(x0, y1), 0).r, d = texelFetch(t, ivec2(x1, y1), 0).r;
  if (max(max(a, b), max(c, d)) > 1.0e37) return LEEG;
  return (a * (1.0 - fx) + b * fx) * (1.0 - fy) + (c * (1.0 - fx) + d * fx) * fy;
}

void main() {
  vec3 P;
  if (!punt(P)) discard;
  vec2 ll = lonLat(P);
  if (u_ijs && ll.y > -50.0 && ll.y < 35.0) discard;   // zee-ijs alleen ver naar de polen
  float w = waarde(u_data, ll);
  if (w > 1.0e37) discard;
  if (u_ijs && !(w > 0.0)) discard;
  float eind = u_lutBereik.z;
  float n = (w - u_lutBereik.x) * (eind / (u_lutBereik.y - u_lutBereik.x));
  int i = int(clamp(n, 0.0, eind));
  vec4 k = texelFetch(u_lut, ivec2(i, 0), 0);
  if (u_metSneeuw) {
    float f = waarde(u_sneeuw, ll);
    if (f < 1.0e37) {
      vec4 s = texelFetch(u_sneeuwLut, ivec2(i, 0), 0);
      if (f >= 0.98) k = s;
      else if (f > 0.02) k = floor((k * (1.0 - f) + s * f) * 255.0) / 255.0;
    }
  }
  kleur = voor(k);
}`;

// reliëf en wolken: een grijs plaatje van de wereld en een tabel van 256 kleuren
const BEELD = KOP + `
uniform sampler2D u_beeld, u_tabel;
uniform ivec2 u_wh;
void main() {
  vec3 P;
  if (!punt(P)) discard;
  vec2 ll = lonLat(P);
  float w = float(u_wh.x), h = float(u_wh.y);
  float u = (ll.x + 180.0) * w / 360.0 - 0.5;
  float v = (90.0 - ll.y) * h / 180.0 - 0.5;
  if (u < 0.0) u += w;
  v = clamp(v, 0.0, h - 1.0);
  int u0 = int(u), v0 = int(v);
  int u1 = u0 + 1 < u_wh.x ? u0 + 1 : 0, v1 = v0 + 1 < u_wh.y ? v0 + 1 : v0;
  float fu = u - float(u0), fv = v - float(v0);
  float a = texelFetch(u_beeld, ivec2(u0, v0), 0).r, b = texelFetch(u_beeld, ivec2(u1, v0), 0).r;
  float c = texelFetch(u_beeld, ivec2(u0, v1), 0).r, d = texelFetch(u_beeld, ivec2(u1, v1), 0).r;
  float g = ((a * (1.0 - fu) + b * fu) * (1.0 - fv) + (c * (1.0 - fu) + d * fu) * fv) * 255.0;
  kleur = voor(texelFetch(u_tabel, ivec2(int(g + 0.5), 0), 0));
}`;

// satellietkaart: kleurenfoto, toon via een tabel en iets richting grijs
const SATELLIET = KOP + `
uniform sampler2D u_foto, u_toon;
uniform ivec2 u_wh;
uniform float u_verzadiging;
float toon(float v) { return texelFetch(u_toon, ivec2(int(v), 0), 0).r * 255.0; }
void main() {
  vec3 P;
  if (!punt(P)) discard;
  float w = float(u_wh.x), h = float(u_wh.y);
  float u = (atan(P.y, P.x) / 3.141592653589793 + 1.0) / 2.0 * w - 0.5;
  float v = (0.5 - asin(clamp(P.z, -1.0, 1.0)) / 3.141592653589793) * h - 0.5;
  if (u < 0.0) u += w;
  v = clamp(v, 0.0, h - 1.0);
  int u0 = int(u), v0 = int(v);
  int u1 = (u0 + 1) % u_wh.x, v1 = v0 + 1 < u_wh.y ? v0 + 1 : v0;
  float fu = u - float(u0), fv = v - float(v0);
  vec3 c = (texelFetch(u_foto, ivec2(u0, v0), 0).rgb * (1.0 - fu) * (1.0 - fv)
          + texelFetch(u_foto, ivec2(u1, v0), 0).rgb * fu * (1.0 - fv)
          + texelFetch(u_foto, ivec2(u0, v1), 0).rgb * (1.0 - fu) * fv
          + texelFetch(u_foto, ivec2(u1, v1), 0).rgb * fu * fv) * 255.0;
  vec3 t = vec3(toon(c.r), toon(c.g), toon(c.b));
  float grijs = 0.3 * t.r + 0.59 * t.g + 0.11 * t.b;
  kleur = vec4(floor(grijs + (t - grijs) * u_verzadiging) / 255.0, 1.0);
}`;

// dag en nacht: zonshoogte per pixel, kleur uit een tabel
const NACHT = KOP + `
uniform sampler2D u_tabel;
uniform vec3 u_zon;
uniform vec2 u_grens;          // sinus van de zonshoogte bij licht en bij donker
void main() {
  vec3 P;
  if (!punt(P)) discard;
  float n = (u_grens.x - dot(P, u_zon)) * (255.0 / (u_grens.x - u_grens.y));
  kleur = voor(texelFetch(u_tabel, ivec2(int(clamp(n, 0.0, 255.0)), 0), 0));
}`;

export function maakGpu() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 8;
  let gl;
  try {
    gl = canvas.getContext('webgl2', { premultipliedAlpha: true, preserveDrawingBuffer: true, antialias: false, depth: false });
  } catch { gl = null; }
  if (!gl) return null;
  let kapot = false;
  canvas.addEventListener('webglcontextlost', (ev) => { ev.preventDefault(); kapot = true; });
  const maxTextuur = gl.getParameter(gl.MAX_TEXTURE_SIZE);

  function programma(bron) {
    const maak = (soort, code) => {
      const s = gl.createShader(soort);
      gl.shaderSource(s, code);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, maak(gl.VERTEX_SHADER, HOEKPUNTEN));
    gl.attachShader(p, maak(gl.FRAGMENT_SHADER, bron));
    gl.bindAttribLocation(p, 0, 'p');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const plekken = new Map();
    const plek = (naam) => {
      if (!plekken.has(naam)) plekken.set(naam, gl.getUniformLocation(p, naam));
      return plekken.get(naam);
    };
    return { p, plek };
  }

  let prog;
  try {
    prog = { raster: programma(RASTER), beeld: programma(BEELD), satelliet: programma(SATELLIET), nacht: programma(NACHT) };
  } catch (e) {
    console.warn('WebGL2: shaders niet gelukt, de globe tekent op de CPU.', e);
    return null;
  }

  // één driehoek die het hele beeld bedekt
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

  // ---- texturen, bewaard per bronarray (en per versie: zie gewijzigd())
  const texturen = new WeakMap();
  const versies = new WeakMap();
  function textuur(bron, breed, hoog, soort) {
    const versie = versies.get(bron) || 0;
    let t = texturen.get(bron);
    if (t && t.versie === versie) return t.tex;
    if (!t) {
      t = { tex: gl.createTexture() };
      texturen.set(bron, t);
    }
    // laden via een vrij kanaal: anders verdringt deze textuur er een die al klaarstaat
    gl.activeTexture(gl.TEXTURE0 + LAAD_KANAAL);
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    for (const [k, w] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, w);
    if (soort === 'getal') {                 // Float32Array; NaN wordt LEEG
      const data = new Float32Array(bron.length);
      for (let i = 0; i < bron.length; i++) { const w = bron[i]; data[i] = w === w ? w : LEEG; }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, breed, hoog, 0, gl.RED, gl.FLOAT, data);
    } else if (soort === 'grijs') {          // Uint8Array, één kanaal
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, breed, hoog, 0, gl.RED, gl.UNSIGNED_BYTE, bron);
    } else {                                 // Uint32Array met pixels (ABGR = bytes RGBA)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, breed, hoog, 0, gl.RGBA, gl.UNSIGNED_BYTE,
        new Uint8Array(bron.buffer, bron.byteOffset, bron.length * 4));
    }
    t.versie = versie;
    return t.tex;
  }
  const bind = (eenheid, tex, plaats) => {
    gl.activeTexture(gl.TEXTURE0 + eenheid);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(plaats, eenheid);
  };

  // stand van het beeld: { B, maat, midX, midY, R, as }
  function begin(pr, stand, rand = false) {
    if (canvas.width !== stand.maat) canvas.width = canvas.height = stand.maat;
    gl.viewport(0, 0, stand.maat, stand.maat);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(pr.p);
    const { as } = stand;
    gl.uniform2f(pr.plek('u_maat'), stand.B, stand.maat);
    gl.uniform3f(pr.plek('u_bol'), stand.midX, stand.midY, stand.R);
    gl.uniform3f(pr.plek('u_e'), as.ex, as.ey, 0);
    gl.uniform3f(pr.plek('u_n'), as.nx, as.ny, as.nz);
    gl.uniform3f(pr.plek('u_c'), as.cx, as.cy, as.cz);
    gl.uniform1i(pr.plek('u_rand'), rand ? 1 : 0);
  }
  const klaar = () => { gl.drawArrays(gl.TRIANGLES, 0, 3); return canvas; };
  const past = (b, h) => b <= maxTextuur && h <= maxTextuur;

  return {
    canvas,
    werkt: () => !kapot && !gl.isContextLost(),
    // de inhoud van een array is veranderd (meng, strijkGlad): textuur opnieuw laden
    gewijzigd(bron) { versies.set(bron, (versies.get(bron) || 0) + 1); },

    // kleurlaag of zee-ijs. r = raster (nx, ny, lon0, lat0, dx, dy, regionaal)
    raster(stand, { r, waarden, lut, sneeuw = null, sneeuwLut = null, ijs = false }) {
      if (kapot || !past(r.nx, r.ny)) return null;
      const pr = prog.raster;
      begin(pr, stand);
      gl.uniform4f(pr.plek('u_raster'), r.lon0, r.lat0, r.dx, r.dy);
      gl.uniform2i(pr.plek('u_n2'), r.nx, r.ny);
      gl.uniform1i(pr.plek('u_regionaal'), r.regionaal ? 1 : 0);
      gl.uniform1i(pr.plek('u_ijs'), ijs ? 1 : 0);
      gl.uniform3f(pr.plek('u_lutBereik'), lut.min, lut.max, lut.tabel.length - 1);
      bind(0, textuur(waarden, r.nx, r.ny, 'getal'), pr.plek('u_data'));
      bind(1, textuur(lut.tabel, lut.tabel.length, 1, 'kleur'), pr.plek('u_lut'));
      const metSneeuw = !!(sneeuw && sneeuwLut);
      gl.uniform1i(pr.plek('u_metSneeuw'), metSneeuw ? 1 : 0);
      bind(2, metSneeuw ? textuur(sneeuw, r.nx, r.ny, 'getal') : textuur(waarden, r.nx, r.ny, 'getal'), pr.plek('u_sneeuw'));
      bind(3, metSneeuw ? textuur(sneeuwLut.tabel, sneeuwLut.tabel.length, 1, 'kleur') : textuur(lut.tabel, lut.tabel.length, 1, 'kleur'), pr.plek('u_sneeuwLut'));
      return klaar();
    },

    // reliëf, wolken: beeld = { w, h, d: Uint8Array }, tabel = Uint32Array(256)
    beeld(stand, beeld, tabel) {
      if (kapot || !past(beeld.w, beeld.h)) return null;
      const pr = prog.beeld;
      begin(pr, stand);
      gl.uniform2i(pr.plek('u_wh'), beeld.w, beeld.h);
      bind(0, textuur(beeld.d, beeld.w, beeld.h, 'grijs'), pr.plek('u_beeld'));
      bind(1, textuur(tabel, 256, 1, 'kleur'), pr.plek('u_tabel'));
      return klaar();
    },

    // satellietkaart: foto = { w, h, px: Uint32Array }, toon = Uint8Array(256)
    satelliet(stand, foto, toon, verzadiging) {
      if (kapot || !past(foto.w, foto.h)) return null;
      const pr = prog.satelliet;
      begin(pr, stand);
      gl.uniform2i(pr.plek('u_wh'), foto.w, foto.h);
      gl.uniform1f(pr.plek('u_verzadiging'), verzadiging);
      bind(0, textuur(foto.px, foto.w, foto.h, 'kleur'), pr.plek('u_foto'));
      bind(1, textuur(toon, 256, 1, 'grijs'), pr.plek('u_toon'));
      return klaar();
    },

    // dag en nacht: zon = eenheidsvector, tabel = Uint32Array(256)
    nacht(stand, zon, licht, donker, tabel) {
      if (kapot) return null;
      const pr = prog.nacht;
      begin(pr, stand, true);
      gl.uniform3f(pr.plek('u_zon'), zon[0], zon[1], zon[2]);
      gl.uniform2f(pr.plek('u_grens'), licht, donker);
      bind(0, textuur(tabel, 256, 1, 'kleur'), pr.plek('u_tabel'));
      return klaar();
    },
  };
}
