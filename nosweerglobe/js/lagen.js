// Hoe elke datalaag eruitziet: kleurschaal en getallen bij de legenda.
// De data zelf komt uit data/<id>.json; een laag zonder regel hier krijgt 'standaard'.
// Een kleur is [waarde, 'hex', dekking 0–1 (optioneel)].
// glad (optioneel): hoe vaak het raster wordt gladgestreken voor het getekend wordt.

export const LAGEN = {
  temperatuur: {
    schaal: [
      [-40, '#4a1486'], [-25, '#2a4fa8'], [-10, '#3f8fd0'], [0, '#bde0ee'],
      [8, '#f5f0b8'], [16, '#fbc45a'], [24, '#f08a2c'], [32, '#d9361e'], [42, '#7a0f1a'],
    ],
    streepjes: [-40, -20, 0, 20, 40],
  },
  windsnelheid: {
    schaal: [
      [0, '#ffffff', 0], [4, '#a6d8e8', 0.7], [9, '#5fb7a2'], [14, '#f2d24b'],
      [20, '#ee8a2f'], [28, '#d5301f'], [40, '#7a1260'],
    ],
    streepjes: [0, 10, 20, 30, 40],
  },
  luchtdruk: {
    schaal: [
      [955, '#4a1486'], [985, '#3f8fd0'], [1013, '#f3efe5'], [1030, '#f08a2c'], [1050, '#a8201a'],
    ],
    streepjes: [960, 980, 1000, 1020, 1040],
  },
  // Neerslag volgens de regenkleurenschaal van Weatherscape (het NOS-weersysteem),
  // uit het blad 'Regenkleurenschaal Weatherscape'. Waarden in mm/u. Motregen is
  // half doorzichtig lichtblauw; vanaf 0,5 mm/u volle kleur: blauw, cyaan, groen,
  // geel, oranje, rood en voor de zwaarste buien paars tot lichtroze.
  // gelijk: in de legenda krijgt elke stap even veel ruimte (zoals in Weatherscape).
  neerslag: {
    schaal: [
      [0, '#8cc1e8', 0], [0.324, '#8cc1e8', 170 / 255], [0.5, '#58a2ec'], [0.8, '#3f8ff0'],
      [1.2, '#38b2f4'], [1.8, '#4ad3ea'], [2.5, '#3ee0a8'], [3.5, '#86e85a'], [5, '#e4e83a'],
      [6.5, '#ffc42a'], [8, '#ff8f2a'], [10, '#f5502f'], [14, '#d42450'], [19, '#c21cb4'],
      [25, '#9a3cf0'], [30, '#e3a0ff'],
    ],
    streepjes: [0.5, 1.2, 2.5, 5, 10, 19, 30],
    gelijk: true,
    glad: 1,
  },
  // Sneeuw: hetzelfde deel van de neerslag, maar waar het als sneeuw valt (afgeleid
  // van de temperatuur). Zelfde stappen als de neerslag, zodat de legenda's gelijk
  // lopen; van licht lila naar diep paars (wit valt weg tegen de wolken). Waarden in mm water per uur.
  sneeuw: {
    schaal: [
      [0, '#d9c8ff', 0], [0.324, '#d9c8ff', 0.85], [0.5, '#cbb4ff'], [0.8, '#bca0fc'],
      [1.2, '#ad8cf8'], [1.8, '#9e78f2'], [2.5, '#8f65ea'], [3.5, '#8053e0'], [5, '#7042d4'],
      [6.5, '#6234c4'], [8, '#5529b2'], [10, '#48209e'], [14, '#3c1888'], [19, '#311272'],
      [25, '#270d5e'], [30, '#1e094c'],
    ],
    gelijk: true,
  },
  // Sneeuwhoogte (geschat uit NASA SMAP, in cm): wit sneeuwdek dat bij meer sneeuw
  // koel blauw wordt, zodat het afsteekt tegen het lichtgrijze land en de wolken.
  sneeuwdek: {
    schaal: [
      [0, '#ffffff', 0], [1, '#ffffff', 0.45], [5, '#f7f9fc', 0.8], [10, '#eaf1f9'],
      [20, '#d3e2f3'], [40, '#aec6e8'], [60, '#86a6da'], [80, '#5f82c6'],
    ],
    streepjes: [1, 5, 10, 20, 40, 60, 80],
    gelijk: true,
  },
  // Golfhoogte (significant, in meters): rustige zee doorzichtig, dan cyaan en groen,
  // vanaf 4 m geel en oranje, storm op zee rood tot paars.
  golven: {
    schaal: [
      [0, '#56c3e0', 0], [0.5, '#56c3e0', 0.35], [1, '#56c3e0', 0.8], [2, '#5fd39a'],
      [3, '#c8e055'], [4, '#f2c43a'], [6, '#f08a2c'], [8, '#e0402a'], [10, '#b0206a'], [14, '#6a1a8a'],
    ],
    streepjes: [0, 2, 4, 6, 8, 10, 14],
  },
  zeewater: {
    schaal: [
      [-2, '#4a1486'], [0, '#2a4fa8'], [5, '#3f8fd0'], [10, '#5fc0d8'], [15, '#8ad6a0'],
      [20, '#f5e27a'], [25, '#f5a03a'], [28, '#e0502a'], [32, '#8a1020'],
    ],
    streepjes: [0, 10, 20, 30],
  },
  // afwijking ten opzichte van het gemiddelde 1991-2020: blauw kouder, rood warmer
  zeewaterafwijking: {
    schaal: [
      [-4, '#1f4f9e'], [-2, '#5d9bd6'], [-0.5, '#e6edf3'], [0.5, '#f4ebe4'],
      [2, '#ee7f55'], [4, '#b8221a'],
    ],
    streepjes: [-4, -2, 0, 2, 4],
  },
  zeeijs: {
    schaal: [[0, '#ffffff', 0], [15, '#ffffff', 0.35], [50, '#f2f7fc', 0.75], [100, '#ffffff', 0.95]],
    streepjes: [0, 50, 100],
  },
  vochtigheid: {
    schaal: [[0, '#c98a3d'], [40, '#f1e3b0'], [70, '#a8d8c8'], [100, '#1f5fa8']],
    streepjes: [0, 25, 50, 75, 100],
  },
  pm25: {
    schaal: [
      [0, '#ffeca0', 0], [5, '#ffeca0', 0.5], [15, '#f6c244'], [35, '#ee7d2b'],
      [75, '#c9301f'], [150, '#7a1260'], [250, '#3a0a3a'],
    ],
    streepjes: [0, 50, 100, 150, 200, 250],
  },
  standaard: {
    schaal: [[0, '#ffffff', 0], [1, '#e61e14']],
    streepjes: [],
  },
};

// Satellietneerslag (mm/u) gebruikt dezelfde kleuren als de neerslag uit het model.
LAGEN.imerg = LAGEN.neerslag;

// De vaste kaartstijl, naar het NOS-weersysteem maar met een middenweg voor de
// leesbaarheid: het land is lichtgrijs, maar zo donker dat een witte isobaar er
// 2,6 : 1 op haalt (zuiver NOS-grijs #bdbdb9 gaf 1,8 : 1). Samen met de donkere
// rand om de isobaren (5 : 1 tegen het wit) blijven de lijnen overal te volgen.
// Grenzen 2,4 : 1 op land, 3,2 : 1 op Nederland; wit op zee 6 : 1.
export const STIJL = {
  ruimte: '#9ac3de',
  ruimteVerloop: '#537d9a',
  water: '#126199',          // diep petrolblauw, zoals de zee in het weersysteem
  land: '#9d9d99',           // lichtgrijs, net donker genoeg voor witte lijnen
  nederland: '#b4b4b0',      // lichter, zodat Nederland eruit springt
  grens: '#5a5e5e',          // donkergrijs, dun
  dieptes: {
    200: '#0f5c93', 1000: '#0e578b', 2000: '#0e5587', 3000: '#0d5283',
    4000: '#0d507f', 5000: '#0c4d7b', 6000: '#0c4a76', 7000: '#0b4873',
    8000: '#0b456f', 9000: '#0b436b', 10000: '#0a4167',
  },
};
