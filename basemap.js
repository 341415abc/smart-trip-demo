(() => {
  const cdn = 'https://cdn.jsdelivr.net/npm/';
  const maplibre = cdn + 'maplibre-gl@5.15.0/dist/maplibre-gl';
  const osmCredit = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
  const vectorCredit = '<a href="https://openfreemap.org/">OpenFreeMap</a> · '
    + '© <a href="https://www.openmaptiles.org/">OpenMapTiles</a> · ' + osmCredit;
  let vectorAssets;

  function loadAsset(url, hash) {
    return new Promise((resolve, reject) => {
      const css = url.endsWith('.css');
      const tag = document.createElement(css ? 'link' : 'script');
      Object.assign(tag, css ? { rel: 'stylesheet', href: url } : { src: url });
      tag.crossOrigin = 'anonymous';
      tag.integrity = 'sha384-' + hash;
      tag.onload = resolve;
      tag.onerror = reject;
      document.head.append(tag);
    });
  }

  function loadVectorAssets() {
    vectorAssets ??= Promise.all([
      loadAsset(maplibre + '.css', 'mnM9NG1099tBMNxdDQNDKIxYcn/fmqQXFJvbT5l1MsrWvzfxBEffceBsw75/cW2R'),
      loadAsset(maplibre + '.js', 'YhF9vhIfvucb/wOyTQ2aaSCaHO3Tzp/lb74ZMq7t2VBHZfrW3+FojKSxIEVynxN8')
        .then(() => loadAsset(cdn + '@maplibre/maplibre-gl-leaflet@0.1.3/leaflet-maplibre-gl.js',
          'LIxE/QjpJKC2A91yD40ZisdYtFbgAjl58jqpo9/MUZNgwhqsTfzwrTlqv6nDdzzB')),
    ]);
    return vectorAssets;
  }

  async function localizedStyle() {
    const response = await fetch('https://tiles.openfreemap.org/styles/bright', { signal: AbortSignal.timeout(6500) });
    if (!response.ok) throw new Error('無法載入向量底圖');
    const style = await response.json();
    const name = ['coalesce', ['get', 'name:zh-Hant'], ['get', 'name'], ['get', 'name:zh'], ['get', 'name:en']];
    const fills = {
      water: '#97d4f2', 'water-intermittent': '#97d4f2',
      park: '#c5e9c4', 'landcover-grass-park': '#c5e9c4',
      'landcover-wood': '#b3deb4', 'landcover-grass': '#cfeacd',
      'landuse-residential': '#f1f2ef', 'landuse-commercial': '#eeeef0',
      'landuse-industrial': '#e9e9e9', 'landuse-school': '#f3efdf',
      building: '#e2e4e4', 'building-top': '#ebedec',
    };
    for (const layer of style.layers) {
      const { id, type, paint, layout } = layer;
      if (type === 'background') paint['background-color'] = '#f1f2ef';
      if (type === 'fill' && fills[id]) {
        paint['fill-color'] = fills[id];
        paint['fill-opacity'] = id === 'park' ? 0.65 : 1;
        if (id.startsWith('building')) {
          paint['fill-opacity'] = ['interpolate', ['linear'], ['zoom'], 13, 0.15, 16, 0.95];
        }
      }
      if (type === 'line' && id.startsWith('waterway')) paint['line-color'] = '#97d4f2';
      if (type === 'line' && /^(highway|bridge|tunnel)-/.test(id) && !/railway|path/.test(id)) {
        const major = /motorway|trunk|primary/.test(id);
        paint['line-color'] = id.endsWith('-casing') ? '#d4d8d7' : major ? '#ffe4a0' : '#ffffff';
      }
      if (type !== 'symbol' || !layout?.['text-field']) continue;
      if (id.includes('shield')) {
        layer.filter = ['all', ['has', 'ref_length'], layer.filter];
        layout['symbol-spacing'] = 550;
        layout['text-padding'] = 7;
        continue;
      }
      layout['text-field'] = name;
      layout['text-font'] = ['Noto Sans Regular'];
      layout['text-letter-spacing'] = 0.02;
      paint['text-halo-color'] = 'rgba(255,255,255,0.9)';
      paint['text-halo-width'] = 1.3;
      if (id.startsWith('label_')) paint['text-color'] = '#405365';
      if (id.startsWith('highway-name')) paint['text-color'] = '#56616d';
      if (id === 'label_other') {
        layer.minzoom = 14;
        layout['text-size'] = 12;
        layout['text-padding'] = 10;
      }
      if (id === 'poi_transit') {
        layer.filter = ['all', ['has', 'name'],
          ['in', ['get', 'subclass'], ['literal', ['station', 'subway', 'light_rail', 'halt']]]];
        layout['icon-image'] = ['case', ['==', ['get', 'subclass'], 'subway'], 'railway_metro', 'railway'];
        layout['icon-optional'] = true;
        layout['icon-size'] = 0.85;
        paint['text-color'] = '#225f99';
      }
    }
    const transitIndex = style.layers.findIndex(layer => layer.id === 'poi_transit');
    style.layers.splice(transitIndex < 0 ? style.layers.length : transitIndex, 0, {
      id: 'local-park-label', type: 'symbol', source: 'openmaptiles', 'source-layer': 'poi', minzoom: 14,
      filter: ['all', ['==', ['get', 'class'], 'park'], ['has', 'name']],
      layout: {
        'text-field': name, 'text-font': ['Noto Sans Regular'], 'text-size': 12, 'text-padding': 14,
        'symbol-sort-key': ['coalesce', ['get', 'rank'], 100],
      },
      paint: { 'text-color': '#337653', 'text-halo-color': '#f4fff4', 'text-halo-width': 1.3 },
    });
    return style;
  }

  window.mountBasemap = function mountBasemap(map, report = () => {}) {
    const emap = L.tileLayer('https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}', {
      attribution: '<a href="https://maps.nlsc.gov.tw/">內政部國土測繪中心・臺灣通用電子地圖</a>',
      maxZoom: 19, maxNativeZoom: 19,
    });
    const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: osmCredit, maxZoom: 19,
    });
    let raster = emap;
    let vector;
    let closed = false;
    let tileTimer;
    let vectorTimer;

    function switchRaster() {
      if (raster !== emap || !map.hasLayer(emap)) return;
      raster = osm;
      osm.addTo(map);
    }

    emap.on('tileerror', switchRaster);
    emap.on('loading', () => { tileTimer = setTimeout(switchRaster, 5500); });
    emap.on('load remove', () => clearTimeout(tileTimer));
    osm.once('tileload', () => {
      if (map.hasLayer(emap)) emap.remove();
      report('');
    });
    osm.on('tileerror', () => report('部分底圖暫時無法載入，請檢查網路連線。'));
    emap.addTo(map);

    function useRaster() {
      clearTimeout(vectorTimer);
      if (closed) return;
      if (!map.hasLayer(raster)) raster.addTo(map);
      if (vector && map.hasLayer(vector)) {
        // The adapter's onRemove assumes initialization completed, even if the GPU refused a context.
        if (!vector.getMaplibreMap()) vector.onRemove = () => vector.getContainer()?.remove();
        vector.remove();
      }
      vector = null;
    }

    map.once('unload', () => {
      closed = true;
      clearTimeout(tileTimer);
      clearTimeout(vectorTimer);
    });
    if (!window.WebGL2RenderingContext || navigator.connection?.saveData) return;
    const context = document.createElement('canvas').getContext('webgl2');
    if (!context) return;
    context.getExtension('WEBGL_lose_context')?.loseContext();
    vectorTimer = setTimeout(useRaster, 12000);
    Promise.all([localizedStyle(), loadVectorAssets()]).then(([style]) => {
      if (closed || vector === null) return;
      const pane = map.createPane('vectorBasemap');
      Object.assign(pane.style, { zIndex: 201, opacity: 0, pointerEvents: 'none' });
      vector = L.maplibreGL({
        style, pane: 'vectorBasemap', interactive: false,
        localIdeographFontFamily: '"PingFang TC", "Microsoft JhengHei", "Noto Sans CJK TC", sans-serif',
        attributionControl: { customAttribution: vectorCredit },
      });
      vector.addTo(map);
      const gl = vector.getMaplibreMap();
      gl.once('load', () => {
        if (closed || !vector) return;
        clearTimeout(vectorTimer);
        pane.style.opacity = 1;
        emap.remove();
        osm.remove();
        report('');
      });
      gl.on('error', useRaster);
      gl.on('webglcontextlost', useRaster);
    }).catch(useRaster);
  };
})();
