// Kleine mp4-schrijver: één videospoor met H.264-beelden van de VideoEncoder van
// de browser (WebCodecs, formaat 'avc': elk beeld met lengtes ervoor). Zonder
// bibliotheek: alleen de dozen die een speler nodig heeft. De index (moov) staat
// vóór de beelden, zodat de video direct kan starten.

const tekst = (s) => [...s].map((c) => c.charCodeAt(0));

function u32(n) { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]; }
function u16(n) { return [(n >>> 8) & 255, n & 255]; }

// een doos: grootte (4 bytes), soort (4 letters), inhoud
function doos(soort, ...delen) {
  const inhoud = delen.flatMap((d) => (d instanceof Uint8Array ? [...d] : d));
  return [...u32(8 + inhoud.length), ...tekst(soort), ...inhoud];
}
// een 'volle' doos heeft ook een versie en vlaggen
const volleDoos = (soort, versie, vlaggen, ...delen) =>
  doos(soort, [versie, (vlaggen >> 16) & 255, (vlaggen >> 8) & 255, vlaggen & 255], ...delen);

const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].flatMap(u32);

// beelden: [{ data: Uint8Array, sleutel: bool, tijd: µs }], in de volgorde van de encoder
export function maakMp4({ beelden, avcC, breed, hoog, fps }) {
  const schaal = fps * 1000, delta = 1000;             // tijdschaal van het spoor
  const n = beelden.length;
  const duurSpoor = n * delta;
  const duurFilm = Math.round(n / fps * 1000);         // film in milliseconden

  // Weergavetijd tegenover volgorde: zonder B-beelden gelijk; anders een ctts-doos.
  const verschuiving = beelden.map((b, i) => Math.round(b.tijd * fps / 1e6) - i);
  const metCtts = verschuiving.some((v) => v !== 0);

  const stbl = (offset) => doos('stbl',
    volleDoos('stsd', 0, 0, u32(1), doos('avc1',
      [0, 0, 0, 0, 0, 0], u16(1),                       // gereserveerd, verwijzing 1
      u16(0), u16(0), u32(0), u32(0), u32(0),
      u16(breed), u16(hoog), u32(0x00480000), u32(0x00480000), u32(0), u16(1),
      new Array(32).fill(0), u16(0x18), u16(0xffff),
      doos('avcC', avcC))),
    volleDoos('stts', 0, 0, u32(1), u32(n), u32(delta)),
    ...(metCtts ? [volleDoos('ctts', 1, 0, u32(n), verschuiving.flatMap((v) => [...u32(1), ...u32(v * delta)]))] : []),
    volleDoos('stss', 0, 0, (() => {
      const sleutels = [];
      beelden.forEach((b, i) => { if (b.sleutel) sleutels.push(i + 1); });
      return [...u32(sleutels.length), ...sleutels.flatMap(u32)];
    })()),
    volleDoos('stsc', 0, 0, u32(1), u32(1), u32(n), u32(1)),   // alles in één brok
    volleDoos('stsz', 0, 0, u32(0), u32(n), beelden.flatMap((b) => u32(b.data.length))),
    volleDoos('stco', 0, 0, u32(1), u32(offset)));

  const moov = (offset) => doos('moov',
    volleDoos('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(duurFilm), u32(0x00010000), u16(0x0100),
      new Array(10).fill(0), MATRIX, new Array(24).fill(0), u32(2)),
    doos('trak',
      volleDoos('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(duurFilm), new Array(8).fill(0),
        u16(0), u16(0), u16(0), u16(0), MATRIX, u32(breed << 16), u32(hoog << 16)),
      doos('mdia',
        volleDoos('mdhd', 0, 0, u32(0), u32(0), u32(schaal), u32(duurSpoor), u16(0x55c4), u16(0)),
        volleDoos('hdlr', 0, 0, u32(0), tekst('vide'), new Array(12).fill(0), tekst('VideoHandler'), [0]),
        doos('minf',
          volleDoos('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0)),
          doos('dinf', volleDoos('dref', 0, 0, u32(1), volleDoos('url ', 0, 1))),
          stbl(offset)))));

  const ftyp = doos('ftyp', tekst('isom'), u32(512), tekst('isomiso2avc1mp41'));
  const moovLengte = moov(0).length;                    // de lengte hangt niet af van de plek
  const dataGrootte = beelden.reduce((s, b) => s + b.data.length, 0);
  const begin = ftyp.length + moovLengte + 8;           // eerste byte van de beelden
  return new Blob([
    new Uint8Array(ftyp), new Uint8Array(moov(begin)),
    new Uint8Array([...u32(8 + dataGrootte), ...tekst('mdat')]),
    ...beelden.map((b) => b.data),
  ], { type: 'video/mp4' });
}
