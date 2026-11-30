import savedRoutes from './shilin-demo-routes.json' with { type: 'json' };

export const demoStops = [
  { name: '臺北車站', lat: 25.04867, lng: 121.51513 },
  { name: '士林夜市（士林市場對面）', lat: 25.087808, lng: 121.523924 },
];

export function demoData(now) {
  const [lat, lng] = [25.06853, 121.51853];
  const startsAt = new Date(now.getTime() - 15 * 60_000).toISOString();
  const endsAt = new Date(now.getTime() + 90 * 60_000).toISOString();
  const ring = Array.from({ length: 33 }, (_, i) => [
    lng + 1100 * Math.cos(i * Math.PI / 16) / 102000,
    lat + 1100 * Math.sin(i * Math.PI / 16) / 111320,
  ]);
  const flood = {
    id: 'demo-chengde-flood', type: 'flood', title: '模擬封閉 · 承德路三段與民族西路口',
    description: '模擬豪雨積水封閉。建議比對經中山北路的替代路線。',
    lat, lng, radiusM: 150, mustAvoid: true, startsAt, endsAt, source: '課堂模擬',
  };
  const wrap = (items, status = items.length ? 'ok' : 'empty') =>
    ({ status, items, source: '課堂模擬', updatedAt: now.toISOString() });
  return {
    routes: savedRoutes.map(({ distance, duration, path }, i) => ({
      id: 'demo-' + (i + 1), distance, duration, path, legs: [{ distance, duration }], waypoints: [],
    })),
    feeds: {
      traffic: wrap([]),
      incidents: wrap([flood]),
      alerts: wrap([{
        id: 'demo-heavy-rain', type: 'rain', title: '模擬豪雨特報', description: '橘色區域為示範豪雨範圍。',
        areas: [], geometry: { type: 'Polygon', coordinates: [ring] }, startsAt, endsAt, source: '課堂模擬',
      }]),
      forecast: wrap([]),
    },
    cameras: wrap([]),
  };
}
