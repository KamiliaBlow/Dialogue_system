/*
  Генератор застройки для редактора брифингов: город, станция, порт, космопорт, форт.

  Ставит обычные объекты каталога core.js (жилые блоки, склады, дороги, причалы, площадки, стены…) с пометкой
  auto:'city'. Их можно двигать, править и удалять, а перегенерация заменяет только их — как кратеры
  у типа местности «Кратеры». Земля под зданиями выравнивается площадками (hasPad/compose) с узким склоном
  (o.blend), под всем районом — объектом «Выравнивание».

  Обычный (не модульный) скрипт, как core.js:
      const City = BriefingCityGen(Core);
      const { objects, info } = City.generate('city', { seed, x, z, radius, density, hf, objects:прочие_объекты });

  hf — карта высот БЕЗ прошлой застройки (редактор пересобирает её перед генерацией). Ручные объекты, реки,
  озёра и шахты генератор обходит; порт ставится у ближайшей реки или озера, а без воды роет свой ковш.
  Всё строится в локальной системе района (u — вдоль, v — поперёк), повёрнутой на случайный угол.
*/
(function () {
'use strict';

window.BriefingCityGen = function (Core) {

const { CATALOG, RMAX, DEG, makeObject, makeNoise, smoothPath, valOf, hasPad } = Core;

const TYPES = {
  city:      { name:'Город',     icon:'block',  radius:60, density:.7, desc:'Сетка улиц с проспектами и площадями, плотные кварталы, высотки в центре, склады на окраинах' },
  station:   { name:'Станция',   icon:'module', radius:50, density:.6, desc:'Модули вдоль переходов и шлюзов, рельсовый путь, солнечные поля' },
  port:      { name:'Порт',      icon:'crane',  radius:55, density:.7, desc:'Причалы и краны у воды, контейнерный двор, склады. Ставится у ближайшей реки или озера, без воды роет ковш' },
  spaceport: { name:'Космопорт', icon:'spad',   radius:65, density:.6, desc:'Посадочные площадки, рулёжки, ангары, диспетчерская башня, терминал' },
  fort:      { name:'Форт',      icon:'ftower', radius:50, density:.7, desc:'Стены по периметру, башни на углах, ворота, внутренний двор' },
};
const MAX_OBJECTS = 320;

const r1 = v => Math.round(v * 10) / 10;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const normDeg = d => r1(((d % 360) + 540) % 360 - 180);
/* Расстояние до ломаной [{x,z}]. */
function distP(P, x, z) { let best = 1e9;
  for (let i = 0; i < P.length - 1; i++) { const a = P[i], b = P[i + 1], dx = b.x - a.x, dz = b.z - a.z;
    const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz || 1))); best = Math.min(best, Math.hypot(a.x + dx * t - x, a.z + dz * t - z)); }
  return best; }

/* =========================== площадка района =========================== */
function Site(opt) {
  const N = makeNoise((opt.seed | 0) * 31 + 7), rnd = N.rnd, hf = opt.hf;
  const S = { N, rnd, hf, R:opt.radius, dens:opt.density, cx:opt.x, cz:opt.z, ang:0, c:1, s:0, out:[], occ:[], counts:{}, obst:[], water:[], rejected:{} };

  /* То, что уже стоит на карте: обходим. Вода — для порта и чтобы площадки не засыпали русло. */
  for (const o of opt.objects || []) {
    const d = CATALOG[o.type]; if (!d || d.kind) continue;
    if (o.type === 'lake') { S.obst.push({ x:o.x, z:o.z, r:o.radius * 1.2, water:true }); S.water.push({ lake:o }); continue; }
    if (d.terra === 'channel') { const P = smoothPath(o.pts, 3); if (P.length < 2) continue; S.obst.push({ P, r:o.width / 2 + 2, water:o.type === 'river' }); if (o.type === 'river') S.water.push({ P, o }); continue; }
    if (o.type === 'shaft') { S.obst.push({ x:o.x, z:o.z, r:o.radius * 1.8 }); continue; }
    if (d.cat === 'terra') continue;                                   // кратеры, холмы, плато — площадки подстроят землю
    if (d.path) { if (o.pts && o.pts.length > 1) S.obst.push({ P:smoothPath(o.pts, 3), r:(o.width || 4) / 2 + 1.5 }); continue; }
    S.obst.push({ x:o.x, z:o.z, r:valOf(d.r, o) * (o.scale || 1) });
  }

  S.frame = (x, z, ang) => { S.cx = x; S.cz = z; S.ang = ang; S.c = Math.cos(ang); S.s = Math.sin(ang); };
  S.toW = (u, v) => [S.cx + u * S.c + v * S.s, S.cz - u * S.s + v * S.c];
  S.toL = (x, z) => { const dx = x - S.cx, dz = z - S.cz; return [dx * S.c - dz * S.s, dx * S.s + dz * S.c]; };
  S.rot = phi => normDeg(S.ang / DEG + phi);                          // поворот объекта: угол района + свой
  S.edge = (u, v) => { const a = Math.atan2(v, u); return .8 + .38 * N.v(Math.cos(a) * 1.6 + 11, Math.sin(a) * 1.6 - 7); };
  S.inside = (u, v, ext) => Math.hypot(u, v) + ext * .3 < S.R * S.edge(u, v);
  S.wet = (x, z, m = 0) => S.water.some(w => w.lake ? Math.hypot(x - w.lake.x, z - w.lake.z) < w.lake.radius * 1.15 + m : distP(w.P, x, z) < w.o.width / 2 + m);
  S.blocked = (x, z, rad, skipWater) => S.obst.some(b => (skipWater && b.water) ? false : b.P ? distP(b.P, x, z) < b.r + rad : Math.hypot(x - b.x, z - b.z) < b.r + rad);
  S.inMap = (x, z, m = 0) => Math.hypot(x, z) < RMAX - m;
  S.free = (r, m) => !S.occ.some(q => r.u0 - m < q.u1 && r.u1 + m > q.u0 && r.v0 - m < q.v1 && r.v1 + m > q.v0);
  S.flat = (u, v, eu, ev, lim) => { let mn = 1e9, mx = -1e9;
    for (const [a, b] of [[0, 0], [1, 1], [1, -1], [-1, 1], [-1, -1]]) { const [x, z] = S.toW(u + a * eu, v + b * ev), h = hf.sample(x, z); mn = Math.min(mn, h); mx = Math.max(mx, h); }
    return mx - mn <= (lim ?? 3 + Math.max(eu, ev) * .45); };
  S.full = () => S.out.length >= MAX_OBJECTS;
  S.pick = a => a[Math.floor(rnd() * a.length)];
  S.range = (a, b) => a + rnd() * (b - a);

  /* Объект в локальных координатах района. phi — поворот внутри района, градусы. */
  S.add = (type, u, v, phi, props, rect) => {
    const d = CATALOG[type], [x, z] = S.toW(u, v), o = makeObject(type, r1(x), r1(z));
    Object.assign(o, props || {}); o.rot = d.path || d.terra ? 0 : S.rot(phi || 0);
    o.auto = 'city'; o.label = false; o.mark = 'never';
    S.counts[type] = (S.counts[type] || 0) + 1; o.name = `${d.name} ${S.counts[type]}`;
    if (hasPad(o) && !(o.blend > 0)) o.blend = 3;
    S.out.push(o); if (rect) S.occ.push(rect); return o;
  };
  /* Здание с проверками: внутри района, не на занятом месте, не в воде, не на круче. null — не встало. */
  S.place = (type, u, v, phi = 0, props = {}, o2 = {}) => {
    if (S.full() && !o2.force) return null;
    const d = CATALOG[type], tmp = Object.assign(makeObject(type, 0, 0), props);
    const fp = d.fp ? valOf(d.fp, tmp) : [valOf(d.r, tmp) * .75, valOf(d.r, tmp) * .75], a = phi * DEG;
    const eu = Math.abs(Math.cos(a)) * fp[0] + Math.abs(Math.sin(a)) * fp[1], ev = Math.abs(Math.sin(a)) * fp[0] + Math.abs(Math.cos(a)) * fp[1];
    const rect = o2.rect || { u0:u - eu, u1:u + eu, v0:v - ev, v1:v + ev };
    if (!o2.force) {
      const [x, z] = o2.rect ? S.toW((rect.u0 + rect.u1) / 2, (rect.v0 + rect.v1) / 2) : S.toW(u, v);
      const rad = o2.rect ? Math.hypot((rect.u1 - rect.u0) / 2, (rect.v1 - rect.v0) / 2) : Math.hypot(eu, ev);
      const no = why => { why += ':' + type; S.rejected[why] = (S.rejected[why] || 0) + 1; return null; };   // для отладки: info.rejected
      if (o2.inside !== false && !S.inside(u, v, Math.max(eu, ev))) return no('outside');
      if (!S.free(rect, o2.margin ?? 1)) return no('busy');
      if (!S.inMap(x, z, rad + 2)) return no('map');
      if (!o2.water && S.wet(x, z, rad + (o2.wetMargin ?? 5))) return no('water');      // площадка у самой воды засыпала бы русло
      if (S.blocked(x, z, rad, o2.water)) return no('blocked');
      if (o2.slope !== false && !S.flat(u, v, eu, ev, o2.slope)) return no('slope');
    }
    return S.add(type, u, v, phi, props, o2.noOcc ? null : rect);
  };
  /* Путь-объект (дорога, стена, переход) по локальным точкам. Занимает полосу шириной w. */
  S.path = (type, ptsL, props, w) => {
    const W = ptsL.map(([u, v]) => S.toW(u, v)), o = S.add(type, ptsL[0][0], ptsL[0][1], 0, props, null);
    o.pts = W.map(p => [r1(p[0]), r1(p[1])]); o.x = o.pts[0][0]; o.z = o.pts[0][1];
    for (let i = 0; i < ptsL.length - 1; i++) { const [u0, v0] = ptsL[i], [u1, v1] = ptsL[i + 1], L = Math.hypot(u1 - u0, v1 - v0), hw = w / 2;
      if (Math.abs(u1 - u0) < .01 || Math.abs(v1 - v0) < .01) S.occ.push({ u0:Math.min(u0, u1) - hw, u1:Math.max(u0, u1) + hw, v0:Math.min(v0, v1) - hw, v1:Math.max(v0, v1) + hw });
      else for (let t = 0; t <= L; t += 2.5) { const u = u0 + (u1 - u0) * t / L, v = v0 + (v1 - v0) * t / L; S.occ.push({ u0:u - hw, u1:u + hw, v0:v - hw, v1:v + hw }); } }
    return o;
  };
  /* Годится ли точка под полотно дороги шириной w. */
  S.okRoad = (u, v, w) => { const [x, z] = S.toW(u, v); return S.inMap(x, z, w / 2 + 3) && !S.wet(x, z, w / 2 + 3) && !S.blocked(x, z, w / 2); };
  S.segOk = (u0, v0, u1, v1, w) => { const L = Math.hypot(u1 - u0, v1 - v0), n = Math.max(1, Math.ceil(L / 2));
    for (let i = 0; i <= n; i++) if (!S.okRoad(u0 + (u1 - u0) * i / n, v0 + (v1 - v0) * i / n, w)) return false; return true; };
  /* Дорога по ломаной, обрезанная на первой помехе (вода, край карты, чужой объект). */
  S.road = (ptsL, w, style = 'street', minLen = 8) => {
    const keep = [ptsL[0]]; if (!S.okRoad(...ptsL[0], w)) return null;
    for (let i = 0; i < ptsL.length - 1; i++) { const [u0, v0] = ptsL[i], [u1, v1] = ptsL[i + 1], L = Math.hypot(u1 - u0, v1 - v0), n = Math.max(1, Math.ceil(L / 2));
      let k = 1; for (; k <= n; k++) if (!S.okRoad(u0 + (u1 - u0) * k / n, v0 + (v1 - v0) * k / n, w)) break;
      if (k <= n) { if (k > 1) keep.push([u0 + (u1 - u0) * (k - 1) / n, v0 + (v1 - v0) * (k - 1) / n]); break; }
      keep.push(ptsL[i + 1]); }
    let len = 0; for (let i = 1; i < keep.length; i++) len += Math.hypot(keep[i][0] - keep[i - 1][0], keep[i][1] - keep[i - 1][1]);
    if (keep.length < 2 || len < minLen) return null;
    return S.path('road', keep.map(([u, v]) => [r1(u), r1(v)]), { width:w, style }, w + 1);
  };
  /* Несколько случайных попыток поставить объект в кольце радиусов [a, b]·R. */
  S.scatter = (type, n, props, a = .3, b = .95, o2 = {}) => { let placed = 0;
    for (let k = 0; k < n * 25 && placed < n; k++) { const t = rnd() * 6.283, r = S.R * S.range(a, b);
      const p = typeof props === 'function' ? props() : props;
      if (S.place(type, Math.cos(t) * r, Math.sin(t) * r, S.pick([0, 90, 180, -90]), p, o2)) placed++; }
    return placed; };
  S.level = (u, v, radius, strength) => S.add('level', u, v, 0, { radius:r1(radius), strength });
  return S;
}

/* =========================== город =========================== */
function genCity(S) {
  const { R, dens, rnd } = S; S.frame(S.cx, S.cz, (rnd() - .5) * Math.PI / 2);
  S.level(0, 0, R * 1.1, .55);
  const step = () => (15 + rnd() * 11) * (1.2 - dens * .35);
  const lines = () => { const a = [0]; let p = 0; while (p < R * 1.2) { p += step(); a.push(r1(p)); } p = 0; while (p > -R * 1.2) { p -= step(); a.unshift(r1(p)); } return a; };
  const U = lines(), V = lines(), i0 = U.indexOf(0), j0 = V.indexOf(0);
  const wU = U.map((_, i) => i === i0 ? 7 : 4.5), wV = V.map((_, j) => j === j0 ? 7 : 4.5);
  const node = (u, v) => S.inside(u, v, 0) && S.okRoad(u, v, 5);
  const nodes = U.map(u => V.map(v => node(u, v)));
  // улицы между соседними узлами; часть второстепенных выпадает — кварталы сливаются, сетка неровная
  const segU = U.map((u, i) => V.slice(0, -1).map((v, j) => nodes[i][j] && nodes[i][j + 1] && (i === i0 || rnd() > .14) && S.segOk(u, v, u, V[j + 1], wU[i])));
  const segV = V.map((v, j) => U.slice(0, -1).map((u, i) => nodes[i][j] && nodes[i + 1][j] && (j === j0 || rnd() > .14) && S.segOk(u, v, U[i + 1], v, wV[j])));
  const runs = (flags, at, along, w, vert) => { let s = -1;
    for (let k = 0; k <= flags.length; k++) { if (k < flags.length && flags[k]) { if (s < 0) s = k; continue; }
      if (s >= 0) { S.path('road', vert ? [[at, along[s]], [at, along[k]]] : [[along[s], at], [along[k], at]], { width:w, style:'street' }, w + 1); s = -1; } } };
  U.forEach((u, i) => runs(segU[i], u, V, wU[i], true));
  V.forEach((v, j) => runs(segV[j], v, U, wV[j], false));
  // проспекты уходят за город, плюс пара грунтовок-ответвлений с края
  const out = (u, v, du, dv, w, style, len) => { const nx = -dv, nz = du, j1 = (rnd() - .5) * len * .25, j2 = (rnd() - .5) * len * .45;
    S.road([[u, v], [u + du * len * .5 + nx * j1, v + dv * len * .5 + nz * j1], [u + du * len + nx * j2, v + dv * len + nz * j2]], w, style, 10); };
  const ends = (flags, along) => { const k = flags.map((f, i) => f ? i : -1).filter(i => i >= 0); return k.length ? [along[k[0]], along[k[k.length - 1] + 1]] : null; };
  const eU = ends(segU[i0], V); if (eU) { out(0, eU[0], 0, -1, 7, 'street', R * .8); out(0, eU[1], 0, 1, 7, 'street', R * .8); }
  const eV = ends(segV[j0], U); if (eV) { out(eV[0], 0, -1, 0, 7, 'street', R * .8); out(eV[1], 0, 1, 0, 7, 'street', R * .8); }
  for (let k = 0, made = 0; k < 12 && made < 1 + Math.round(dens * 2); k++) {
    const i = Math.floor(rnd() * U.length), e = ends(segU[i], V); if (!e || i === i0) continue;
    const sgn = rnd() < .5 ? -1 : 1; if (S.road([[U[i], e[sgn < 0 ? 0 : 1]], [U[i] + (rnd() - .5) * 12, e[sgn < 0 ? 0 : 1] + sgn * R * .35], [U[i] + (rnd() - .5) * 30, e[sgn < 0 ? 0 : 1] + sgn * R * .6]], 3.5, 'track', 10)) made++; }
  // перекрёстки проспектов — с разметкой
  U.forEach((u, i) => V.forEach((v, j) => { if (!nodes[i][j] || (i !== i0 && j !== j0)) return;
    const busy = (segU[i][j] || segU[i][j - 1]) && (segV[j][i] || segV[j][i - 1]); if (!busy || (!(i === i0 && j === j0) && rnd() > .45)) return;
    S.place('plaza', u, v, 0, { width:r1(wU[i] + 1.5), depth:r1(wV[j] + 1.5), style:'cross' }, { force:true, noOcc:true }); }));
  // кварталы — от центра к краю, чтобы при ограничении числа объектов отпадали окраины
  const cells = [];
  for (let i = 0; i < U.length - 1; i++) for (let j = 0; j < V.length - 1; j++) {
    const corners = [nodes[i][j], nodes[i + 1][j], nodes[i][j + 1], nodes[i + 1][j + 1]].filter(Boolean).length; if (corners < 3) continue;
    const cu = (U[i] + U[i + 1]) / 2, cv = (V[j] + V[j + 1]) / 2;
    const ins = (has, w) => has ? w / 2 + 1.3 : .8;
    cells.push({ i, j, d:Math.hypot(cu, cv), u0:U[i] + ins(segU[i][j], wU[i]), u1:U[i + 1] - ins(segU[i + 1][j], wU[i + 1]), v0:V[j] + ins(segV[j][i], wV[j]), v1:V[j + 1] - ins(segV[j + 1][i], wV[j + 1]) });
  }
  cells.sort((a, b) => a.d - b.d);
  let plazas = 0;
  for (const c of cells) {
    if (S.full()) break;
    const W = c.u1 - c.u0, D = c.v1 - c.v0, cu = (c.u0 + c.u1) / 2, cv = (c.v0 + c.v1) / 2, central = clamp(1 - c.d / R, 0, 1);
    if (W < 4 || D < 4) continue;
    if (plazas === 0) {                                                          // главная площадь — у центра
      if (S.place('plaza', cu, cv, 0, { width:r1(W), depth:r1(D), style:'plaza', blend:4 }, { margin:0, slope:false })) { plazas++; continue; } }
    if (rnd() < .06 + (1 - dens) * .12) { S.place('plaza', cu, cv, 0, { width:r1(W), depth:r1(D), style:'park' }, { margin:0, slope:false }); continue; }
    if (central < .28 && rnd() < .3) {                                           // промзона на окраине
      const long = W >= D, L = Math.min(long ? W : D, 40) * .9, wd = clamp((long ? D : W) * .42, 6, 14);
      for (const k of [-1, 1]) S.place('warehouse', long ? cu : cu + k * W / 4, long ? cv + k * D / 4 : cv, long ? 90 : 0, { width:r1(wd), depth:r1(Math.max(8, L)) }, { margin:.5 });
      S.place(S.pick(['silo', 'crates', 'fuel', 'factory']), cu, cv, S.pick([0, 90]), {}, { margin:.8 });
      continue; }
    // жилые участки: рекурсивная нарезка квартала
    const lots = [], min = 3.8 + (1 - dens) * 2.5 + (1 - central) * 2;
    (function split(u0, u1, v0, v1, depth) { const w = u1 - u0, d = v1 - v0;
      if ((w < min * 1.7 && d < min * 1.7) || depth > 4) { lots.push([u0, u1, v0, v1]); return; }
      if (w >= d) { const m = u0 + w * (.38 + rnd() * .24); split(u0, m, v0, v1, depth + 1); split(m, u1, v0, v1, depth + 1); }
      else { const m = v0 + d * (.38 + rnd() * .24); split(u0, u1, v0, m, depth + 1); split(u0, u1, m, v1, depth + 1); } })(c.u0, c.u1, c.v0, c.v1, 0);
    for (const [u0, u1, v0, v1] of lots) {
      if (rnd() > .55 + dens * .42) continue;
      const LW = u1 - u0 - 1.2, LD = v1 - v0 - 1.2; if (LW < 3 || LD < 3) continue;
      const w = LW * (.68 + rnd() * .32), d = LD * (.68 + rnd() * .32), u = (u0 + u1) / 2 + (LW - w) / 2 * (rnd() * 2 - 1), v = (v0 + v1) / 2 + (LD - d) / 2 * (rnd() * 2 - 1);
      let f = Math.round((2 + 26 * central * central * (.6 + dens * .6)) * (.45 + rnd() * .9));
      if (w * d < 45) f = Math.min(f, 9); f = clamp(f, 1, 40);
      const roof = f >= 14 ? S.pick(['stepped', 'antenna', 'flat', 'stepped']) : f >= 4 ? (rnd() < .25 ? 'antenna' : 'flat') : (rnd() < .6 ? 'pitched' : 'flat');
      const turn = rnd() < .5;
      S.place('block', r1(u), r1(v), turn ? 90 : 0, { width:r1(turn ? d : w), depth:r1(turn ? w : d), floors:f, roof }, { margin:.3 });
    }
  }
}

/* =========================== станция =========================== */
function genStation(S) {
  const { R, dens, rnd } = S; S.frame(S.cx, S.cz, rnd() * Math.PI);
  S.level(0, 0, R * 1.05, .6);
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]], HUB = 4.7;
  const hubs = [], hub = (u, v) => { const o = S.place('hub', u, v, 0, {}, { margin:1.5 }); if (!o) return null; const h = { u, v, used:new Set() }; hubs.push(h); return h; };
  const tube = (a, b) => { const du = Math.sign(b.u - a.u), dv = Math.sign(b.v - a.v);
    S.path('tube', [[a.u + du * (HUB + 1), a.v + dv * (HUB + 1)], [b.u - du * (HUB + 1), b.v - dv * (HUB + 1)]], {}, 3.4);
    a.used.add(`${du},${dv}`); b.used.add(`${-du},${-dv}`); };
  // хребет станции: шлюзы через 18–28, между ними переходы; где шлюз не встал — хребет рвётся
  const L = R * .82, gap = () => (18 + rnd() * 9) * (1.25 - dens * .35);
  let prev = null;
  for (let u = -L + rnd() * 6; u <= L; u += gap()) { const h = hub(r1(u), 0); if (h && prev) tube(prev, h); prev = h; }
  // ответвления в стороны
  for (const h of hubs.slice()) { if (S.full() || rnd() > .3 + dens * .25) continue;
    const sv = rnd() < .5 ? -1 : 1, b = hub(h.u, r1(sv * (17 + rnd() * 7))); if (!b) continue; tube(h, b);
    if (rnd() < .4) { const c = hub(b.u, r1(b.v + sv * (17 + rnd() * 6))); if (c) tube(b, c); } }
  // модули на свободных стыках: стыковочный узел модуля смотрит на шлюз
  for (const h of hubs) for (const [du, dv] of DIRS) {
    if (h.used.has(`${du},${dv}`) || rnd() > .5 + dens * .4) continue;
    const len = r1(10 + rnd() * 10 * (.7 + dens * .5)), off = HUB + 1.4 + len / 2, phi = du ? (du > 0 ? 180 : 0) : (dv > 0 ? 90 : -90);
    if (rnd() < .18) S.place('habitat', h.u + du * (HUB + 9), h.v + dv * (HUB + 9), du ? 90 : 0, {}, { margin:1 });
    else if (S.place('module', h.u + du * off, h.v + dv * off, phi, { length:len }, { margin:.3 })) h.used.add(`${du},${dv}`);
  }
  // рельсовый путь вдоль хребта и платформа с площадкой на конце
  const side = rnd() < .5 ? -1 : 1, rv = side * (R * .34 + rnd() * 6);
  const rail = S.road([[-R * .95, rv], [0, rv + (rnd() - .5) * 6], [R * .95, rv]], 4, 'rail', 20) || S.road([[R * .95, rv], [-R * .95, rv]], 4, 'rail', 20);
  if (rail) { const P = rail.pts, end = S.toL(...P[P.length - 1]);
    S.place('pad', end[0] - Math.sign(end[0] || 1) * 8, end[1] + side * 14, 0, {}, { margin:2 });
    S.place('crates', end[0] - Math.sign(end[0] || 1) * 20, end[1] + side * 9, 90, {}, { margin:1 }); }
  // ровер-колея от центра наружу
  const ta = rnd() * 6.283; S.road([[0, side * -8], [Math.cos(ta) * R * .6, Math.sin(ta) * R * .6], [Math.cos(ta + .3) * R * 1.3, Math.sin(ta + .3) * R * 1.3]], 3.5, 'track', 12);
  // энергетика и обеспечение
  S.scatter('solar', 2 + Math.round(dens * 3), {}, .45, 1);
  S.scatter('silo', 1 + Math.round(rnd()), {}, .3, .9);
  S.scatter(S.pick(['array', 'radar']), 1, {}, .35, .9);
  S.scatter('tower', 1, {}, .2, .8);
  if (dens > .5) S.scatter('fuel', 1, {}, .3, .9);
}

/* =========================== порт =========================== */
function genPort(S) {
  const { R, dens, rnd } = S;
  // ближайшая вода: река или озеро; без воды — свой ковш-гавань (короткий широкий канал с водой)
  let best = null;
  for (const w of S.water) { const d = w.lake ? Math.hypot(S.cx - w.lake.x, S.cz - w.lake.z) - w.lake.radius : distP(w.P, S.cx, S.cz) - w.o.width / 2; if (!best || d < best.d) best = { w, d }; }
  if (!best || best.d > R * 2.5) {
    const a = rnd() * 6.283, tx = Math.cos(a), tz = Math.sin(a), wd = r1(clamp(R * .4, 16, 28));
    let ox = S.cx + tz * (wd / 2 + 6), oz = S.cz - tx * (wd / 2 + 6);           // ось канала — сбоку от центра района
    const lim = RMAX - wd / 2 - 6, oo = Math.hypot(ox, oz); if (oo > lim - 20) { ox *= (lim - 20) / oo; oz *= (lim - 20) / oo; }
    let L = R * .85; const inMap = k => Math.hypot(ox + tx * L * k, oz + tz * L * k) < lim;
    while (L > 20 && !(inMap(1) && inMap(-1))) L -= 4;
    const canal = makeObject('river', r1(ox - tx * L), r1(oz - tz * L));
    Object.assign(canal, { pts:[-1, 0, 1].map(k => [r1(ox + tx * L * k), r1(oz + tz * L * k)]), width:wd, depth:6, auto:'city', name:'Гавань' });
    const w = { P:smoothPath(canal.pts, 3), o:canal }; S.harbor = canal; S.water.push(w); best = { w };
  }
  const w = best.w; let px, pz, nx, nz, reach;
  if (w.lake) { const L = w.lake; nx = S.cx - L.x; nz = S.cz - L.z; let n = Math.hypot(nx, nz); if (n < 1) { const a = rnd() * 6.283; nx = Math.cos(a); nz = Math.sin(a); n = 1; }
    nx /= n; nz /= n; px = L.x + nx * L.radius * 1.12; pz = L.z + nz * L.radius * 1.12; reach = Math.min(L.radius * .45, 18); }
  else { const P = w.P; let bi = 0, bd = 1e9; P.forEach((p, i) => { const d = Math.hypot(p.x - S.cx, p.z - S.cz); if (d < bd) { bd = d; bi = i; } });
    const a = P[Math.max(0, bi - 8)], b = P[Math.min(P.length - 1, bi + 8)], tl = Math.hypot(b.x - a.x, b.z - a.z) || 1; nx = -(b.z - a.z) / tl; nz = (b.x - a.x) / tl;
    if ((S.cx - P[bi].x) * nx + (S.cz - P[bi].z) * nz < 0 || (bd < 2 && rnd() < .5)) { nx = -nx; nz = -nz; }
    px = P[bi].x + nx * (w.o.width / 2 + 2); pz = P[bi].z + nz * (w.o.width / 2 + 2); reach = Math.max(5, w.o.width * .35); }
  S.frame(px, pz, Math.atan2(nx, nz));                                      // ось v — от воды вглубь берега
  S.inside = (u, v, ext) => v > -3 && Math.hypot(u * .85, v * .8) + ext * .3 < R * S.edge(u, v);
  S.level(0, R * .55, R * .62, .5);
  if (S.harbor) S.out.push(S.harbor);
  // профиль берега: v, где кончается суша, для каждого u
  const shore = u => { for (let v = 14; v >= -30; v -= .5) { const [x, z] = S.toW(u, v); if (S.wet(x, z, 0)) return v + .5; } return null; };
  const QU = [], span = R * .85;
  for (let u = -span; u <= span; u += 4) { const v = shore(u); QU.push({ u, v:v != null && v > -14 ? v : null }); }
  const sv = u => { let b = null, bd = 1e9; for (const q of QU) if (q.v != null && Math.abs(q.u - u) < bd) { bd = Math.abs(q.u - u); b = q.v; } return bd <= 4 ? b : null; };
  // набережная: дорога вдоль берега, разорванная там, где воды нет
  let run = [];
  const flush = () => { if (run.length >= 3) S.road(run, 5, 'street', 10); run = []; };
  for (const q of QU) { if (q.v == null) { flush(); continue; } run.push([q.u, r1(q.v + 12)]); } flush();
  // причалы и краны
  const pg = () => (13 + rnd() * 8) * (1.3 - dens * .4);
  for (let u = -span + 6 + rnd() * 6; u < span - 4; u += pg()) { const v = sv(u); if (v == null) continue;
    const len = r1(1.5 + S.range(.65, 1) * reach), wd = r1(4 + rnd() * 2), o0 = v + 1.5;
    if (!S.place('pier', u, o0, 90, { length:len, width:wd }, { water:true, slope:false, inside:false, margin:.5, rect:{ u0:u - wd / 2, u1:u + wd / 2, v0:o0 - len, v1:o0 } })) continue;
    for (const k of rnd() < dens ? [-1, 1] : [S.pick([-1, 1])]) { const cu = u + k * (wd / 2 + 3.6), cvv = sv(cu); if (cvv == null) continue;
      S.place('crane', cu, cvv + 4, 90, {}, { water:true, slope:false, inside:false, margin:.3, rect:{ u0:cu - 3.2, u1:cu + 3.2, v0:cvv + 1.2, v1:cvv + 6.6 } }); } }
  // контейнерный двор, за ним дорога и склады
  const rows = 1 + Math.round(dens * 2), base = u => { const v = sv(u); return (v == null ? 0 : v) + 17.5; };
  for (let u = -span * .85; u < span * .85;) { const bays = 2 + Math.floor(rnd() * 4), half = bays * 2.5 + .3;
    for (let r = 0; r < rows; r++) S.place('stack', r1(u + half), r1(base(u + half) + 2.8 + r * 6.5), 0, { bays, tiers:2 + Math.floor(rnd() * 3) }, { margin:.8, wetMargin:3 });
    u += half * 2 + 3 + rnd() * 3; }
  const backV = u => base(u) + rows * 6.5 + 2.5;
  const back = []; for (let u = -span * .9; u <= span * .9; u += 8) back.push([r1(u), r1(backV(u))]); S.road(back, 5, 'street', 12);
  let farV = 0;
  for (let u = -span * .8; u < span * .8;) { const wd = r1(10 + rnd() * 6), dp = r1(16 + rnd() * 14), v = r1(backV(u + dp / 2) + 4.5 + wd / 2);
    if (S.place('warehouse', r1(u + dp / 2), v, 90, { width:wd, depth:dp }, { margin:1 })) farV = Math.max(farV, v + wd / 2);
    u += dp + 4 + rnd() * 4; }
  farV = Math.max(farV, backV(0) + 4);
  // подъездные дороги вглубь берега
  for (const u of dens > .6 ? [-span * .5, 0, span * .5] : [-span * .45, span * .45]) { const v0 = sv(u) != null ? sv(u) + 12 : base(u);
    S.road([[r1(u), r1(v0)], [r1(u + (rnd() - .5) * 6), r1(R * .75)], [r1(u + (rnd() - .5) * 30), r1(R * 1.35)]], 5, 'street', 10); }
  // конторы, топливо, всякое
  const offices = 3 + Math.round(dens * 6);
  for (let k = 0, made = 0; k < offices * 20 && made < offices; k++) {
    const u = (rnd() - .5) * span * 1.8, v = S.range(farV + 5, farV + 30), w = r1(6 + rnd() * 6), d = r1(6 + rnd() * 5);
    if (S.place('block', r1(u), r1(v), 0, { width:w, depth:d, floors:1 + Math.floor(rnd() * 5), roof:rnd() < .3 ? 'pitched' : 'flat' }, { margin:1.5 })) made++; }
  S.scatter('silo', 1 + Math.round(dens), {}, .4, .9);
  S.scatter('fuel', 1, {}, .35, .9);
  if (dens > .55) S.scatter('crates', 2, {}, .3, .8);
}

/* =========================== космопорт =========================== */
function genSpaceport(S) {
  const { R, dens, rnd } = S; S.frame(S.cx, S.cz, rnd() * Math.PI);
  S.level(0, 0, R * 1.05, .9);
  // ряд посадочных площадок
  const nP = 2 + Math.round(dens * 2 + rnd()), rads = Array.from({ length:nP }, () => r1(9 + rnd() * 5)), sp = 10;
  const total = rads.reduce((s, r) => s + r * 2, 0) + (nP - 1) * sp, pv = -R * .38, maxR = Math.max(...rads), tv = r1(pv + maxR + 9);
  const pads = []; let u = -total / 2;
  for (const r of rads) { u += r; const o = S.place('spad', r1(u), r1(pv), 0, { radius:r, blend:4 }, { margin:2, slope:6 + r * .3 }); if (o) pads.push({ u:r1(u), r }); u += r + sp; }
  // рулёжка вдоль площадок и подходы к каждой
  S.road([[r1(-total / 2 - 8), tv], [r1(total / 2 + 8), tv]], 6, 'taxi', 10);
  for (const p of pads) S.road([[p.u, r1(pv + p.r * 1.08 + 1)], [p.u, tv]], 5, 'taxi', 2);
  // ангары воротами к рулёжке, вплотную рядом
  const nH = 2 + Math.round(dens * 2), hs = Array.from({ length:nH }, () => ({ w:r1(18 + rnd() * 8), d:r1(22 + rnd() * 10) })), hangars = [];
  let hu = -(hs.reduce((s, h) => s + h.w, 0) + (nH - 1) * 7) / 2;
  for (const h of hs) { const u = r1(hu + h.w / 2), v = r1(tv + 9 + h.d / 2); hu += h.w + 7;
    if (S.place('bighangar', u, v, 180, { width:h.w, depth:h.d, blend:4 }, { margin:2 })) hangars.push({ u, v0:r1(v - h.d / 2), w:h.w }); }
  for (const h of hangars) S.road([[h.u, r1(h.v0 - 1)], [h.u, tv]], 6, 'taxi', 2);
  // башня и терминал у края стоянки, выезд из порта
  const ends = hangars.length ? [hangars[hangars.length - 1].u + hangars[hangars.length - 1].w / 2 + 10, hangars[0].u - hangars[0].w / 2 - 10] : [20, -20];
  let tower = null;
  for (const u of [...ends, total / 2 + 12, -total / 2 - 12]) { tower = S.place('ctower', r1(u), r1(tv + 13), 0, { height:r1(18 + rnd() * 14) }, { margin:2 }); if (tower) break; }
  const tu = tower ? S.toL(tower.x, tower.z)[0] : ends[0];
  let term = null;
  for (const [du, dv] of [[0, 20], [Math.sign(tu || 1) * 16, 6], [0, 30], [-Math.sign(tu || 1) * 20, 22]]) {
    term = S.place('block', r1(tu + du), r1(tv + 13 + dv), du ? 90 : 0, { width:r1(20 + rnd() * 8), depth:r1(9 + rnd() * 3), floors:2 + Math.floor(rnd() * 2), roof:'flat' }, { margin:1.5 }); if (term) break; }
  const tl = term ? S.toL(term.x, term.z) : [tu, tv + 30];
  S.road([[r1(tl[0]), r1(tv + 4)], [r1(tl[0] + (rnd() - .5) * 8), r1(Math.max(tl[1] + 12, R * .8))], [r1(tl[0] + (rnd() - .5) * 40), r1(R * 1.5)]], 6, 'street', 10);
  // топливо у края лётного поля, радары, стартовый стол на отшибе
  S.place('silo', r1(-total / 2 - 14), r1(pv), 90, {}, { margin:1.5 }) || S.scatter('silo', 1, {}, .5, .95);
  S.place('fuel', r1(total / 2 + 14), r1(pv), 90, {}, { margin:1.5 }) || S.scatter('fuel', 1, {}, .5, .95);
  S.scatter('radar', 1, {}, .45, .95);
  S.scatter('array', dens > .5 ? 1 : 0, {}, .5, .95);
  if (rnd() < .4 + dens * .4) for (let k = 0; k < 30; k++) { const a = S.range(-2.6, -.5), r = R * S.range(.62, .92), lu = Math.cos(a) * r, lv = Math.sin(a) * r;
    if (S.place('launch', r1(lu), r1(lv), 0, { blend:4 }, { margin:3 })) { S.road([[r1(lu), r1(lv + 12)], [r1(lu), r1(pv - maxR - 6)], [r1(lu > 0 ? total / 2 + 8 : -total / 2 - 8), tv]], 4, 'track', 8); break; } }
  S.scatter('crates', Math.round(dens * 2), {}, .3, .8);
}

/* =========================== форт =========================== */
function genFort(S) {
  const { R, dens, rnd } = S; S.frame(S.cx, S.cz, rnd() * Math.PI);
  const n = 4 + Math.floor(rnd() * 3), Rf = R * .8;
  // углы по возрастанию угла; угол, попавший в воду или за край карты, подтягивается к центру
  const C = [];
  for (let k = 0; k < n; k++) { const a = (k + (rnd() - .5) * .3) / n * 6.283; let r = Rf * S.range(.85, 1.1);
    for (let t = 0; t < 6; t++) { const [x, z] = S.toW(Math.cos(a) * r, Math.sin(a) * r); if (S.inMap(x, z, 8) && !S.wet(x, z, 6)) break; r *= .86; }
    C.push([r1(Math.cos(a) * r), r1(Math.sin(a) * r)]); }
  const cu = C.reduce((s, p) => s + p[0], 0) / n, cv = C.reduce((s, p) => s + p[1], 0) / n;
  S.level(cu, cv, Rf * 1.2, .65);
  const inPoly = (u, v) => { let ins = false; for (let i = 0, j = n - 1; i < n; j = i++) { const [ui, vi] = C[i], [uj, vj] = C[j]; if ((vi > v) !== (vj > v) && u < (uj - ui) * (v - vi) / (vj - vi) + ui) ins = !ins; } return ins; };
  const edgeDist = (u, v) => { let m = 1e9; for (let i = 0; i < n; i++) { const [au, av] = C[i], [bu, bv] = C[(i + 1) % n], du = bu - au, dv = bv - av;
    const t = Math.max(0, Math.min(1, ((u - au) * du + (v - av) * dv) / (du * du + dv * dv || 1))); m = Math.min(m, Math.hypot(au + du * t - u, av + dv * t - v)); } return m; };
  S.inside = (u, v, ext) => inPoly(u, v) && edgeDist(u, v) > ext * .75 + 2.5;
  const H = r1(6.5 + rnd() * 2.5), TH = r1(H + 4 + rnd() * 3);
  C.forEach(([u, v]) => S.place('ftower', u, v, 0, { height:TH }, { force:true }));
  // ворота: одни, на плотном форте с 5+ углами — двое, напротив
  const g0 = Math.floor(rnd() * n), gates = new Set([g0]); if (dens > .6 && n >= 5) gates.add((g0 + Math.floor(n / 2)) % n);
  const gatePts = [];
  for (let k = 0; k < n; k++) {
    const [au, av] = C[k], [bu, bv] = C[(k + 1) % n], L = Math.hypot(bu - au, bv - av), du = (bu - au) / L, dv = (bv - av) / L, T = 4.2;
    const A = [r1(au + du * T), r1(av + dv * T)], B = [r1(bu - du * T), r1(bv - dv * T)];
    if (gates.has(k) && L > 30) { const gw = r1(8 + rnd() * 4), half = gw / 2 + 4.6, mu = (au + bu) / 2, mv = (av + bv) / 2;
      S.place('gate', mu, mv, Math.atan2(-dv, du) / DEG, { width:gw }, { force:true });
      S.path('fwall', [A, [r1(mu - du * half), r1(mv - dv * half)]], { height:H }, 3);
      S.path('fwall', [[r1(mu + du * half), r1(mv + dv * half)], B], { height:H }, 3);
      let iu = cu - mu, iv = cv - mv; const il = Math.hypot(iu, iv) || 1; iu /= il; iv /= il;
      gatePts.push({ mu, mv, iu, iv, du, dv }); }
    else S.path('fwall', [A, B], { height:H }, 3);
  }
  // двор: площадь в центре, дороги от ворот к ней и наружу, заграждения перед воротами
  S.place('plaza', r1(cu), r1(cv), 0, { width:r1(Rf * .3), depth:r1(Rf * .3), style:rnd() < .5 ? 'empty' : 'plaza' }, { margin:0, slope:false });
  for (const g of gatePts) {
    S.path('road', [[r1(g.mu + g.iu * 5), r1(g.mv + g.iv * 5)], [r1(cu - g.iu * Rf * .19), r1(cv - g.iv * Rf * .19)]], { width:4.5, style:'street' }, 5);
    const ou = -g.iu, ov = -g.iv, j = (rnd() - .5) * R * .3;
    S.road([[r1(g.mu + ou * 5), r1(g.mv + ov * 5)], [r1(g.mu + ou * R * .45), r1(g.mv + ov * R * .45)], [r1(g.mu + ou * R * .9 + g.du * j), r1(g.mv + ov * R * .9 + g.dv * j)]], 4.5, dens > .5 ? 'street' : 'track', 8);
    if (rnd() < .3 + dens * .5) for (const k of [-1, 1]) S.place('barricade', r1(g.mu + ou * 12 + g.du * k * 9), r1(g.mv + ov * 12 + g.dv * k * 9), Math.atan2(-g.dv, g.du) / DEG, { length:10, side:'neutral' }, { inside:false, margin:.5 });
  }
  // постройки двора: цитадель, казармы, склады, техника
  const keepO = S.place('block', r1(cu + (rnd() - .5) * 6), r1(cv + Rf * .36), 0, { width:r1(12 + rnd() * 4), depth:r1(10 + rnd() * 3), floors:5 + Math.floor(rnd() * 4), roof:'antenna' }, { margin:1 })
    || S.scatter('cmd', 1, {}, 0, .6);
  // вдоль стен изнутри — казармы, склады, ангар; повёрнуты по стене
  const along = ['barracks', 'crates', 'barracks', 'hangar', 'bunker', 'fuel', 'barracks', 'silo'];
  let ai = 0;
  for (let k = 0; k < n; k++) { const [au, av] = C[k], [bu, bv] = C[(k + 1) % n], L = Math.hypot(bu - au, bv - av), du = (bu - au) / L, dv = (bv - av) / L;
    let iu = -dv, iv = du; if ((cu - au) * iu + (cv - av) * iv < 0) { iu = -iu; iv = -iv; }
    for (const t of gates.has(k) ? [.2, .8] : [.3, .7]) { if (rnd() > .45 + dens * .5) continue;
      const type = along[ai++ % along.length], d = CATALOG[type], fp = d.fp ? valOf(d.fp, makeObject(type, 0, 0)) : [4, 4], off = fp[1] + 3.2;
      const pu = au + du * L * t + iu * off, pv = av + dv * L * t + iv * off, q = Math.min(fp[0], fp[1]) * .85;   // повёрнутый по стене — занимаем вписанный квадрат
      S.place(type, r1(pu), r1(pv), Math.atan2(-dv, du) / DEG, {}, { margin:.5, inside:false, slope:8, rect:{ u0:pu - q, u1:pu + q, v0:pv - q, v1:pv + q } }); } }
  const list = ['barracks', 'bunker', 'crates', 'fuel', 'radar', 'tower', 'silo', 'habitat'];
  const want = Math.round(2 + dens * 4);
  for (let k = 0, made = 0, tries = 0; made < want && tries < want * 40; tries++) {
    const t = list[k % list.length], a = rnd() * 6.283, r = Rf * Math.sqrt(rnd()), u = cu + Math.cos(a) * r, v = cv + Math.sin(a) * r;
    if (S.place(t, r1(u), r1(v), S.pick([0, 90, 180, -90]), {}, { margin:1.5 })) { made++; k++; } else if (tries % 40 === 39) k++; }
  void keepO;
}

const GEN = { city:genCity, station:genStation, port:genPort, spaceport:genSpaceport, fort:genFort };

/* Сгенерировать район. opt: { seed, x, z, radius, density, hf, objects }. */
function generate(type, opt) {
  const t = TYPES[type] ? type : 'city', def = TYPES[t];
  const S = Site({ seed:opt.seed ?? 1, x:opt.x ?? 0, z:opt.z ?? 0, radius:clamp(opt.radius ?? def.radius, 15, 140), density:clamp(opt.density ?? def.density, .1, 1), hf:opt.hf, objects:opt.objects });
  GEN[t](S);
  const roads = S.out.filter(o => o.type === 'road').length, skip = new Set(['road', 'level', 'river', 'fwall', 'tube']);
  return { objects:S.out, info:{ type:t, buildings:S.out.filter(o => !skip.has(o.type)).length, roads, total:S.out.length, center:S.toW(0, 0), harbor:!!S.harbor, rejected:S.rejected } };
}

return { TYPES, generate, MAX_OBJECTS };
};
})();
