// The console's monoline icon set (src/admin/icons.js: 24 px grid, 1.75 px stroke, round
// caps), with the workspace's own screens drawn to match.
const PATHS = {
  today: 'M5 6h14M5 12h9M5 18h6M17 14.5l2 2 3-3.5',
  inquiries: 'M4 13l2.4-7.2A1.2 1.2 0 0 1 7.5 5h9a1.2 1.2 0 0 1 1.1.8L20 13v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM4 13h4.5a3.5 3.5 0 0 0 7 0H20',
  activity: 'M6.6 3.5h2.6l1.4 4-2 1.3a11 11 0 0 0 6.6 6.6l1.3-2 4 1.4v2.6A2 2 0 0 1 18.4 19.5 15 15 0 0 1 4.5 5.6 2 2 0 0 1 6.6 3.5z',
  quotes: 'M6 3.5h8l4 4V20a.5.5 0 0 1-.5.5h-11A.5.5 0 0 1 6 20zM14 3.5v4h4M9 12h6M9 15.5h4',
  jobs: 'M4 6.5h16V20H4zM4 10.5h16M8 4v4M16 4v4M8.5 15l2.3 2.2 4.4-4.4',
  invoices: 'M6 3.5h12v17l-2.4-1.6L13.2 20.5 12 19.6l-1.2.9-2.4-1.6L6 20.5zM9 8h6M9 11.5h6M12.5 15H15',
  documents: 'M4 7a1.5 1.5 0 0 1 1.5-1.5h4l2 2.5h7A1.5 1.5 0 0 1 20 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z',
  contacts: 'M12 11.5a3.75 3.75 0 1 0 0-7.5 3.75 3.75 0 0 0 0 7.5zM4.5 20a7.5 7.5 0 0 1 15 0',
  assistant: 'M4.5 5h15a.5.5 0 0 1 .5.5v10a.5.5 0 0 1-.5.5H12l-4.5 4v-4h-3a.5.5 0 0 1-.5-.5v-10a.5.5 0 0 1 .5-.5zM10 8.9a2 2 0 1 1 2.6 1.9c-.4.2-.6.4-.6.9M12 13.6v.01',
  research: 'M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.3 15.3L20 20M8 11.5V13M10.5 9v4M13 10.5V13',
  payments: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h15A1.5 1.5 0 0 1 21 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5zM3 10h18M7 15h3',
  updates: 'M6 10a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4S6 15 6 10zM10 19.5a2.2 2.2 0 0 0 4 0',
  pin: 'M7.5 11V8a4.5 4.5 0 0 1 9 0v3M5.5 11h13v9h-13zM12 14.5v2',
  more: 'M5 7h14M5 12h14M5 17h14',
  search: 'M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.3 15.3L20 20',
  menu: 'M8 6h12M8 12h12M8 18h12M4 6v.01M4 12v.01M4 18v.01',
  up: 'M12 19V5M6 11l6-6 6 6', down: 'M12 5v14M6 13l6 6 6-6',
  back: 'M15 5l-7 7 7 7', next: 'M9 5l7 7-7 7', close: 'M6 6l12 12M18 6L6 18', check: 'M5 12.5l4.5 4.5L19 7.5',
  refresh: 'M20 11a8 8 0 0 0-14.6-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5L20 16M20 20v-4h-4',
  signout: 'M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 16l-4-4 4-4M6 12h10',
  open: 'M13 5h6v6M19 5l-8 8M17 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h4',
  company: 'M4 20V6a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v14M14 10h5a1 1 0 0 1 1 1v9M3 20h18M8 9h2M8 13h2M8 17h2',
  plus: 'M12 5v14M5 12h14', mail: 'M4 6h16v12H4zM4 7l8 6 8-6', star: 'M12 4l2.4 5 5.6.7-4.1 3.8 1.1 5.5-5-2.8-5 2.8 1.1-5.5L4 9.7 9.6 9z', note: 'M5 4h14v11l-5 5H5zM14 20v-5h5',
  text: 'M4.5 5h15a.5.5 0 0 1 .5.5v10a.5.5 0 0 1-.5.5H12l-4.5 4v-4h-3a.5.5 0 0 1-.5-.5v-10a.5.5 0 0 1 .5-.5zM8.5 10.6v.01M12 10.6v.01M15.5 10.6v.01',
  map: 'M12 21s6.5-6 6.5-11a6.5 6.5 0 0 0-13 0c0 5 6.5 11 6.5 11zM12 12.3a2.3 2.3 0 1 0 0-4.6 2.3 2.3 0 0 0 0 4.6z', clock: 'M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17zM12 7.5V12l3 2',
  flag: 'M6 21V4M6 5h11l-2 3.5L17 12H6',
};
export function icon(name, size = 20) {
  const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.75, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'icon' })) svg.setAttribute(k, v);
  path.setAttribute('d', PATHS[name] || ''); svg.append(path); return svg;
}
