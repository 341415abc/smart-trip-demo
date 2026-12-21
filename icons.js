'use strict';

const $ = id => document.getElementById(id);
const iconPaths = {
  speaker: '<path d="M3 9h4l5-4v14l-5-4H3ZM16 8a6 6 0 0 1 0 8M19 5a10 10 0 0 1 0 14"/>',
  silent: '<path d="M3 9h4l5-4v14l-5-4H3ZM16 9l6 6m0-6-6 6"/>',
  mic: '<rect x="8.5" y="2" width="7" height="13" rx="3.5"/><path d="M5 10v1.5a7 7 0 0 0 14 0V10M12 19v3M9 22h6"/>',
  route: '<circle cx="5" cy="18" r="3"/><circle cx="19" cy="6" r="3"/><path d="M8 18h9a3 3 0 0 0 0-6H7a3 3 0 0 1 0-6h9"/>',
  bookmark: '<path d="M6 3.5h12a1 1 0 0 1 1 1V21l-7-4.5L5 21V4.5a1 1 0 0 1 1-1Z"/>',
  history: '<path d="M3 5v5h5M3.6 10a8.7 8.7 0 1 1 1.1 7M12 7v5l3 2"/>',
  cloud: '<path d="M7 19a5 5 0 1 1 .4-10 6.4 6.4 0 0 1 12.3 2A4.1 4.1 0 0 1 18 19Z"/>',
  sun: '<circle cx="12" cy="12" r="4.5" fill="#ffd35b"/><path d="M12 1v3m0 16v3M1 12h3m16 0h3M4.2 4.2l2.1 2.1m11.4 11.4 2.1 2.1M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>',
  partly: '<g stroke="#ed9a17" fill="#ffc848"><circle cx="15" cy="9" r="5"/><path d="M15 1v1m6 1-1 1m3 5h-1M9 3l1 1"/></g><path fill="#eaf6ff" stroke="#5594c7" d="M6 20a4 4 0 1 1 .3-8 5.6 5.6 0 0 1 10.8 1.8A3.2 3.2 0 0 1 16 20Z"/>',
  rain: '<path d="M5 15a4 4 0 0 1 .6-7.9A6.4 6.4 0 0 1 18 8a4 4 0 0 1 1 7.6M9 14l-2 5m7-5-3 7m7-4-1 3"/>',
  help: '<circle cx="12" cy="12" r="9.3"/><path d="M9.4 9a2.7 2.7 0 1 1 4.4 2.2c-1.1.8-1.8 1.3-1.8 2.6M12 17h.01"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  traffic: '<rect x="6" y="2" width="12" height="20" rx="4"/><g stroke="none"><circle fill="#ff5b5e" cx="12" cy="6.7" r="1.85"/><circle fill="#f4ac17" cx="12" cy="12" r="1.85"/><circle fill="#12af75" cx="12" cy="17.3" r="1.85"/></g>',
  video: '<rect x="2" y="5" width="13.5" height="14" rx="3"/><path d="m15.5 10 6-3.5v11l-6-3.5"/>',
  layers: '<path d="m12 3 10 5-10 5L2 8l10-5ZM2 12l10 5 10-5M2 16l10 5 10-5"/>',
  down: '<path d="m6 9 6 6 6-6"/>', left: '<path d="m15 6-6 6 6 6"/>', right: '<path d="m9 6 6 6-6 6"/>',
  fit: '<path d="M3 9V4a1 1 0 0 1 1-1h5m6 0h5a1 1 0 0 1 1 1v5m0 6v5a1 1 0 0 1-1 1h-5m-6 0H4a1 1 0 0 1-1-1v-5"/>',
  locate: '<circle cx="12" cy="12" r="7.6"/><circle cx="12" cy="12" r="2.6" fill="currentColor"/><path d="M12 1v3M1 12h3m8 8v3m8-11h3"/>',
  plus: '<path d="M5 12h14M12 5v14"/>', minus:'<path d="M5 12h14"/>',
  minusCircle:'<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>',
  sparkles: '<path d="M10 3.8C8.5 10 7.5 11 2 12.5 8 14 9 15 10.5 21c1-6 2-7 8-8.5C12.5 11 11.5 10 10 3.8Z" fill="currentColor" stroke-width="1"/><path d="M18.5 2v6M15.5 5h6m-2 11v4m-2-2h4"/>',
  car: '<path d="m4 10 2.2-5A2 2 0 0 1 8 4h8a2 2 0 0 1 1.8 1L20 10m-16 0h16a2 2 0 0 1 2 2v5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-5a2 2 0 0 1 2-2ZM5 18v2m14-2v2M6 14h2m8 0h2M2 8.5l2 1.5m16 0 2-1.5"/>',
  walk: '<circle cx="14" cy="3.5" r="1.7"/><path d="m6 13 1-4 4.5-2.5 2 .8 2 3.7 3.5 1.5m-6.2-5-2.4 6.6 4.6 3.5L16 22M10.4 14l-2 4-4 3"/>',
  swap: '<path d="M8 20V4m-4 4 4-4 4 4m4-4v16m-4-4 4 4 4-4"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 6.5V12l3.3 2.2"/>',
  turn: '<path d="m10.5 2.8-7.7 7.7a2 2 0 0 0 0 3l7.7 7.7a2 2 0 0 0 3 0l7.7-7.7a2 2 0 0 0 0-3l-7.7-7.7a2 2 0 0 0-3 0Z"/><path d="M9 15v-3a1 1 0 0 1 1-1h6m-2.5-2.5L16 11l-2.5 2.5"/>',
  refresh: '<path d="M20 4v6h-6M4 20v-6h6M20 10A8.2 8.2 0 0 0 5 7m-1 7a8.2 8.2 0 0 0 15 3"/>',
  external:'<path d="M14 3h7v7M10 14 21 3M9 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>',
  close: '<path d="M6 6l12 12M6 18 18 6"/>',
  pin: '<path d="M20 10c0 5.5-8 12-8 12S4 15.5 4 10a8 8 0 1 1 16 0Z" fill="currentColor"/><circle cx="12" cy="10" r="3" stroke="none" fill="white"/>',
  arrow:'<path d="M4 12h16m-6-6 6 6-6 6"/>',
  train:'<rect x="5" y="3" width="14" height="15" rx="3"/><path d="M5 11h14M8 18l-3 4m11-4 3 4M9 14.5h.01m6 0h.01M12 3v8"/>',
  tower:'<path d="M12 1v3m-5 18v-3h10v3M8 19l-1-5h10l-1 5M9 14l-1-5h8l-1 5m-5-5-1-5h6l-1 5M4 22h16"/>',
  building:'<path d="M3 9h18L12 3 3 9ZM5 18h14M3 21h18M7 9v9m5-9v9m5-9v9"/>',
  tree:'<path d="m12 2 6 8h-3l5 7H4l5-7H6l6-8ZM12 17v5"/>',
  shop:'<path d="M3 10l2-6h14l2 6a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0Zm2 3v7h14v-7M10 20v-4h4v4"/>',
};
function icon(name) {
  return '<svg class="icon icon-' + name + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">' + iconPaths[name] + '</svg>';
}
for (const scope of [document, $('live-field-template').content]) {
  for (const el of scope.querySelectorAll('[data-icon]')) el.outerHTML = icon(el.dataset.icon);
}
