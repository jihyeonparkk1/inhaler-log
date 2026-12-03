import { store } from "./store.js";
import * as A from "./analysis.js";
import { currentWeather, weatherAt, dailyRange, searchPlace, placeName } from "./weather.js";

const VERSION = "1.8.0";
const TAGS = [["exercise", "운동"], ["cold", "감기·기침"], ["night", "밤에 깸"], ["smoke", "담배 연기"], ["dust", "먼지·청소"],
  ["pollen", "꽃가루"], ["pet", "반려동물"], ["chill", "찬 공기"], ["stress", "스트레스"], ["smell", "강한 냄새"],
  ["cooking", "요리 연기"], ["mold", "곰팡이"], ["hvac", "에어컨·난방"]];
const PLACENAME = Object.fromEntries(A.PLACES);
const TAGNAME = Object.fromEntries(TAGS);

const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const today = () => A.ymd(new Date());
const r1 = v => (Math.round(v * 10) / 10).toFixed(1);
const hm = ts => { const d = new Date(ts); return `${A.pad(d.getHours())}:${A.pad(d.getMinutes())}`; };
const prettyDate = s => { const d = A.parseYmd(s); return `${d.getMonth() + 1}월 ${d.getDate()}일 (${A.WEEKDAYS[d.getDay()]})`; };

const S = { events: [], daily: new Map(), meta: {}, view: "log", period: "month", wxFilter: "all", shown: 7, syncing: false, syncNote: "", editing: null };

/* ---------- 저장 ---------- */
async function saveEvent(ev) { await store.put("events", ev); }
async function setMeta(k, v) { S.meta[k] = v; if (v == null) await store.del("meta", k); else await store.put("meta", v, k); }
function sortEvents() { S.events.sort((a, b) => b.ts - a.ts); }

/* ---------- 위치 ---------- */
function gps() {
  return new Promise(resolve => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      p => resolve({ lat: +p.coords.latitude.toFixed(4), lon: +p.coords.longitude.toFixed(4), acc: Math.round(p.coords.accuracy), src: "gps", at: Date.now() }),
      err => { S.gpsError = err.code; resolve(null); },
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 5 * 60 * 1000 });
  });
}
async function getLocation() {
  const g = await gps();
  if (g) { S.gpsError = null; await setMeta("lastLoc", g); return g; }
  if (S.meta.manualLoc) return { ...S.meta.manualLoc, src: "manual" };
  if (S.meta.lastLoc) return { ...S.meta.lastLoc, src: "last" };
  return null;
}
const fallbackLoc = () => S.meta.manualLoc || S.meta.lastLoc || null;

/* ---------- 기록 ---------- */
async function logPuff() {
  const btn = $("#pressBtn");
  btn.classList.remove("pulse"); void btn.offsetWidth; btn.classList.add("pulse");
  if (navigator.vibrate) navigator.vibrate(25);
  const ev = { id: uid(), ts: Date.now(), puffs: 1, tags: [], note: "", place: S.meta.place || null, indoor: null, loc: null, wx: null, wxStatus: "loading" };
  S.events.unshift(ev);
  await saveEvent(ev);
  renderLog(); showJust(ev);
  toast(`${hm(ev.ts)} 기록했어요`, "취소", () => removeEvent(ev.id));
  askPersist();

  const loc = await getLocation();
  if (!S.events.includes(ev)) return; // 그새 취소됨
  if (!loc) { ev.wxStatus = "noloc"; await saveEvent(ev); renderLog(); showJust(ev); return; }
  ev.loc = loc;
  try { ev.wx = await currentWeather(loc.lat, loc.lon); ev.wxStatus = "ok"; }
  catch { ev.wxStatus = "pending"; }
  if (!S.events.includes(ev)) return;
  await saveEvent(ev); renderLog(); showJust(ev);
  const place = loc.place || await placeName(loc.lat, loc.lon);
  if (place && S.events.includes(ev)) { ev.loc.place = place; await saveEvent(ev); if (loc.src === "gps") await setMeta("lastLoc", { ...S.meta.lastLoc, place }); renderLog(); showJust(ev); }
  scheduleSync();
}

async function removeEvent(id) {
  S.events = S.events.filter(e => e.id !== id);
  await store.del("events", id);
  if (S.justId === id) $("#justCard").hidden = true;
  renderAll();
}

/* 날씨를 못 붙인 기록(오프라인·시간 수정·위치 없음)에 나중에 그 시각 날씨를 채운다 */
let backfilling = false;
async function backfill() {
  if (backfilling || !navigator.onLine) return;
  backfilling = true;
  try {
    const todo = S.events.filter(e => e.wxStatus === "pending" || e.wxStatus === "loading" && Date.now() - e.ts > 120000 || (e.wxStatus === "noloc" && fallbackLoc()));
    for (const ev of todo.slice(0, 30)) {
      if (!ev.loc) { const f = fallbackLoc(); ev.loc = { lat: f.lat, lon: f.lon, place: f.place || null, src: "assumed" }; }
      try { ev.wx = await weatherAt(ev.loc.lat, ev.loc.lon, ev.ts); ev.wxStatus = "ok"; }
      catch { ev.wxStatus = "pending"; }
      await saveEvent(ev);
    }
    if (todo.length) renderAll();
  } finally { backfilling = false; }
}

/* ---------- 분석용 하루 날씨 ---------- */
let syncTimer;
function scheduleSync() { clearTimeout(syncTimer); syncTimer = setTimeout(syncDaily, 1500); }
async function syncDaily() {
  if (S.syncing || !navigator.onLine) return;
  const t = today();
  const days = A.dailyCounts(S.events, t);
  if (!days.length) return;
  const locs = A.dayLocations(days, S.events, fallbackLoc());
  const need = [];
  for (const d of days) {
    const l = locs.get(d.date); if (!l) continue;
    const rec = S.daily.get(`${d.date}@${l.key}`);
    const fresh = rec && (d.date < A.addDays(t, -1) ? rec.fetchedDay > d.date : Date.now() - rec.fetchedAt < 3 * 3600e3);
    if (!fresh) need.push({ date: d.date, ...l });
  }
  if (!need.length) return;
  const groups = [];
  for (const n of need) {
    const g = groups[groups.length - 1];
    if (g && g.key === n.key && A.addDays(g.end, 1) === n.date) g.end = n.date;
    else groups.push({ key: n.key, lat: +n.key.split(",")[0], lon: +n.key.split(",")[1], start: n.date, end: n.date });
  }
  S.syncing = true; S.syncNote = ""; renderStats();
  let failed = 0;
  for (const g of groups) {
    try {
      const rows = await dailyRange(g.lat, g.lon, g.start, g.end);
      const recs = rows.filter(r => r.date >= g.start && r.date <= g.end).map(r => ({ ...r, key: `${r.date}@${g.key}`, fetchedAt: Date.now(), fetchedDay: t }));
      if (recs.length) { await store.putMany("daily", recs); recs.forEach(r => S.daily.set(r.key, r)); }
    } catch { failed++; }
  }
  S.syncing = false;
  S.syncNote = failed ? "일부 날짜의 날씨를 가져오지 못했어요. 인터넷이 연결되면 다시 시도해요." : "";
  renderStats();
}

/* ---------- 화면: 공통 ---------- */
let toastTimer;
function toast(msg, actionLabel, action) {
  const el = $("#toast");
  el.innerHTML = `<span>${esc(msg)}</span>${actionLabel ? `<button type="button">${esc(actionLabel)}</button>` : ""}`;
  el.hidden = false;
  if (actionLabel) el.querySelector("button").onclick = () => { el.hidden = true; action(); };
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, actionLabel ? 6000 : 3000);
}

function switchView(v) {
  S.view = v;
  for (const id of ["log", "stats", "settings"]) $(`#view-${id}`).hidden = id !== v;
  document.querySelectorAll(".tabs button").forEach(b => b.toggleAttribute("aria-current", b.dataset.view === v));
  if (b(v)) b(v)();
  window.scrollTo(0, 0);
  function b(x) { return { log: renderLog, stats: () => { renderStats(); scheduleSync(); }, settings: renderSettings }[x]; }
}

function placePills(ev) {
  if (!ev.place) return "";
  let s = `<span class="pill place">${PLACENAME[ev.place]}</span>`;
  const i = ev.indoor;
  if (ev.place === "in" && i) {
    const p = [];
    if (i.t != null) p.push(`${i.t}°C`); if (i.rh != null) p.push(`습도 ${i.rh}%`);
    if (i.pm25 != null) p.push(`초미세 ${i.pm25} ${A.pm25Grade(i.pm25)}`);
    if (p.length) s += `<span class="pill">실내 ${p.join(" · ")}</span>`;
  }
  if (ev.place === "in" && !(i && i.t != null && i.rh != null)) {
    const v = A.indoorOf(ev, humOffset());
    const p = [];
    if (v.tEst) p.push(`약 ${v.t}°C`);
    if (v.rhEst) p.push(`습도 약 ${v.rh}%`);
    s += `<span class="pill${v.rhEst && v.rh < 30 ? " bad" : ""}" title="그 달 한국 가정의 평균적인 실내값${humOffset() ? `, 우리 집 보정 ${humOffset() > 0 ? "+" : ""}${humOffset()}%p` : ""}">실내 ${p.join(" · ")} (평균값)</span>`;
  }
  return s;
}
const humOffset = () => A.humidityOffset(S.events).offset;
const plan = () => ({ ...A.DEFAULT_PLAN, ...(S.meta.plan || {}) });
function wxPills(ev) {
  return placePills(ev) + (ev.place === "in" ? `<span class="pill status">바깥</span>` : "") + outdoorPills(ev);
}
function outdoorPills(ev) {
  if (ev.wxStatus === "loading") return `<span class="pill status">날씨 가져오는 중…</span>`;
  if (ev.wxStatus === "noloc") return `<span class="pill status">위치를 몰라 날씨 없음</span>`;
  if (ev.wxStatus === "pending" || !ev.wx) return `<span class="pill status">날씨 대기 중 (인터넷 연결 시 채움)</span>`;
  const w = ev.wx, p = [];
  if (w.t != null) p.push(`<span class="pill">${Math.round(w.t)}°C${w.feels != null && Math.abs(w.feels - w.t) >= 3 ? ` (체감 ${Math.round(w.feels)}°)` : ""}</span>`);
  const tx = A.wmoText(w.code); if (tx) p.push(`<span class="pill">${tx}</span>`);
  if (w.rh != null) p.push(`<span class="pill">습도 ${Math.round(w.rh)}%</span>`);
  const g10 = A.pm10Grade(w.pm10), g25 = A.pm25Grade(w.pm25);
  const cls = g => (g === "나쁨" || g === "매우나쁨" ? " bad" : g === "좋음" ? " good" : "");
  if (g10) p.push(`<span class="pill${cls(g10)}">미세 ${Math.round(w.pm10)} ${g10}</span>`);
  if (g25) p.push(`<span class="pill${cls(g25)}">초미세 ${Math.round(w.pm25)} ${g25}</span>`);
  if (w.wind != null && w.wind >= 30) p.push(`<span class="pill">바람 ${Math.round(w.wind)}km/h</span>`);
  const pol = Object.keys(w.pollen || {}); if (pol.length) p.push(`<span class="pill">꽃가루 ${esc(pol.join("·"))}</span>`);
  return p.join("");
}
const placeText = ev => !ev.loc ? "" : (ev.loc.place ? esc(ev.loc.place) : `${ev.loc.lat.toFixed(2)}, ${ev.loc.lon.toFixed(2)}`) + (ev.loc.src === "manual" ? " (기본 지역)" : ev.loc.src === "last" ? " (마지막 위치)" : ev.loc.src === "assumed" ? " (추정 위치)" : "");

/* ---------- 화면: 기록 ---------- */
function renderLog() {
  const t = today();
  const todays = S.events.filter(e => A.evDate(e) === t);
  const n = todays.reduce((a, e) => a + A.evPuffs(e), 0);
  const last = S.events[0];
  const pt = A.planTotals(plan());
  let line = `오늘 ${n}회 (계획 ${pt.base}회 · 증량 시 ${pt.up}회)`;
  if (last) { const mins = Math.round((Date.now() - last.ts) / 60000); line += ` · 마지막 ${A.evDate(last) === t ? hm(last.ts) : prettyDate(A.evDate(last))}` + (mins < 60 ? ` (${mins}분 전)` : mins < 24 * 60 ? ` (${Math.floor(mins / 60)}시간 전)` : ""); }
  else line = "아직 기록이 없어요. 흡입할 때 아래 버튼을 눌러 주세요.";
  $("#todayLine").textContent = line;

  const byDay = new Map();
  for (const e of S.events) { const d = A.evDate(e); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(e); }
  const dayKeys = [...byDay.keys()].slice(0, S.shown);
  $("#recent").innerHTML = dayKeys.length ? dayKeys.map(d => {
    const evs = byDay.get(d), sum = evs.reduce((a, e) => a + A.evPuffs(e), 0);
    const st = A.dayStatus(sum, plan());
    const badge = d === t ? `${sum}/${pt.base}회` : `${sum}회 · <span class="st st-${st}">${A.STATUS[st]}</span>`;
    return `<div id="day-${d}"><div class="dayhead"><b>${d === t ? "오늘" : prettyDate(d)}</b><span>${badge}</span></div><div class="daygroup">${evs.map(e => `
      <button class="ev" type="button" data-id="${e.id}">
        <span class="t">${hm(e.ts)}</span>
        <span class="body"><span class="wx">${wxPills(e)}</span>${(e.tags || []).length || e.note ? `<span class="tagline">${esc([...(e.tags || []).map(k => TAGNAME[k]).filter(Boolean), e.note].filter(Boolean).join(" · "))}</span>` : ""}<span class="place">${placeText(e)}</span></span>
        <span class="cnt">${A.evPuffs(e) > 1 ? `×${A.evPuffs(e)}` : ""}</span>
      </button>`).join("")}</div></div>`;
  }).join("") : `<div class="card empty"><p>기록이 여기에 날짜별로 쌓여요. 각 기록에는 시각, 위치, 기온, 습도, 미세먼지가 붙어요.</p><p class="sub">깜빡하고 못 누른 흡입은 “시간 정해서 추가”로 넣으면 그 시각 날씨를 찾아 붙여요.</p></div>`;
  $("#moreBtn").hidden = byDay.size <= S.shown;
}

function showJust(ev) {
  S.justId = ev.id;
  const el = $("#justCard");
  el.hidden = false;
  const needIndoor = ev.place === "in" && !ev.indoor;
  el.innerHTML = `<div class="row between"><span class="when">${hm(ev.ts)} 기록됨</span><button class="ghost small" type="button" data-edit="${ev.id}">${needIndoor ? "실내 수치·상황 적기" : "상황 추가·수정"}</button></div>
    <div class="wx">${wxPills(ev)}</div>${ev.loc ? `<span class="sub">${placeText(ev)}</span>` : ""}
    ${ev.place ? "" : `<span class="sub">실내였는지 실외였는지 위의 “지금 있는 곳”에서 골라 두면 다음 기록부터 함께 저장돼요.</span>`}`;
}

/* ---------- 수정 창 ---------- */
function toLocalInput(ts) { const d = new Date(ts); return `${A.ymd(d)}T${A.pad(d.getHours())}:${A.pad(d.getMinutes())}`; }
function openEdit(ev, isNew) {
  S.editing = { ev, isNew, puffs: A.evPuffs(ev), tags: [...(ev.tags || [])], place: isNew ? (S.meta.place || null) : (ev.place || null), delArm: false };
  const i = ev.indoor || {};
  $("#inT").value = i.t ?? ""; $("#inRh").value = i.rh ?? ""; $("#inPm").value = i.pm25 ?? "";
  const ty = A.indoorOf({ ts: ev.ts }, humOffset());
  $("#inRh").placeholder = `평균 ${ty.rh}`;
  $("#inT").placeholder = `평균 ${ty.t}`;
  $("#inLast").hidden = !lastIndoor(ev.id);
  $("#editTitle").textContent = isNew ? "지난 기록 추가" : "기록 수정";
  $("#editTime").value = toLocalInput(ev.ts);
  $("#editTime").max = toLocalInput(Date.now());
  $("#editNote").value = ev.note || "";
  $("#editDelete").hidden = isNew;
  $("#editDelete").textContent = "삭제";
  $("#editWx").innerHTML = isNew ? "저장하면 그 시각·마지막 위치의 날씨를 찾아 붙여요." : "";
  paintEdit();
  $("#editDlg").showModal();
}
function paintEdit() {
  const e = S.editing;
  $("#editPuffs").textContent = e.puffs;
  $("#editTags").innerHTML = TAGS.map(([k, n]) => `<button type="button" class="chip" data-tag="${k}" aria-pressed="${e.tags.includes(k)}">${n}</button>`).join("");
  $("#editPlace").innerHTML = A.PLACES.map(([k, n]) => `<button type="button" class="chip" data-place="${k}" aria-pressed="${e.place === k}">${n}</button>`).join("");
  $("#indoorBox").hidden = e.place !== "in";
}
function lastIndoor(exceptId) { return S.events.find(x => x.id !== exceptId && x.place === "in" && x.indoor); }
$("#editPlace").onclick = e => { const b = e.target.closest("[data-place]"); if (!b) return; const k = b.dataset.place; S.editing.place = S.editing.place === k ? null : k; paintEdit(); };
$("#inLast").onclick = () => { const l = lastIndoor(S.editing.ev.id); if (!l) return; $("#inT").value = l.indoor.t ?? ""; $("#inRh").value = l.indoor.rh ?? ""; $("#inPm").value = l.indoor.pm25 ?? ""; };
function readIndoor() {
  const num = (id, lo, hi) => { const v = $(id).value.trim(); if (v === "") return null; const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n * 10) / 10 : undefined; };
  const t = num("#inT", -10, 45), rh = num("#inRh", 0, 100), pm25 = num("#inPm", 0, 999);
  if ([t, rh, pm25].includes(undefined)) return undefined;
  return t == null && rh == null && pm25 == null ? null : { t, rh, pm25 };
}
$("#editPlus").onclick = () => { S.editing.puffs = Math.min(20, S.editing.puffs + 1); paintEdit(); };
$("#editMinus").onclick = () => { S.editing.puffs = Math.max(1, S.editing.puffs - 1); paintEdit(); };
$("#editTags").onclick = e => { const b = e.target.closest("[data-tag]"); if (!b) return; const k = b.dataset.tag, t = S.editing.tags; S.editing.tags = t.includes(k) ? t.filter(x => x !== k) : [...t, k]; paintEdit(); };
$("#editCancel").onclick = () => $("#editDlg").close();
$("#editDelete").onclick = async () => {
  const e = S.editing;
  if (!e.delArm) { e.delArm = true; $("#editDelete").textContent = "한 번 더 누르면 삭제"; return; }
  $("#editDlg").close(); await removeEvent(e.ev.id); toast("기록을 삭제했어요");
};
$("#editForm").onsubmit = async e => {
  e.preventDefault();
  const ed = S.editing, ev = ed.ev;
  const ts = new Date($("#editTime").value).getTime();
  if (!Number.isFinite(ts)) { $("#editWx").textContent = "시각을 다시 골라 주세요."; return; }
  if (ts > Date.now() + 60000) { $("#editWx").textContent = "앞으로의 시각은 기록할 수 없어요."; return; }
  const indoor = ed.place === "in" ? readIndoor() : null;
  if (indoor === undefined) { $("#editWx").textContent = "실내 수치를 확인해 주세요 (기온 −10~45, 습도 0~100, 초미세먼지 0~999)."; return; }
  const hourChanged = Math.floor(ts / 3600000) !== Math.floor(ev.ts / 3600000);
  ev.ts = ts; ev.puffs = ed.puffs; ev.tags = ed.tags; ev.note = $("#editNote").value.trim().slice(0, 300);
  ev.place = ed.place; ev.indoor = indoor;
  if (ed.isNew) {
    const f = fallbackLoc();
    ev.loc = f ? { lat: f.lat, lon: f.lon, place: f.place || null, src: "assumed" } : null;
    ev.wxStatus = f ? "pending" : "noloc"; ev.wx = null;
    S.events.push(ev);
  } else if (hourChanged && ev.loc) { ev.wxStatus = "pending"; ev.wx = null; }
  sortEvents();
  await saveEvent(ev);
  $("#editDlg").close();
  renderAll(); if (S.justId === ev.id) showJust(ev);
  toast(ed.isNew ? "기록을 추가했어요" : "저장했어요");
  backfill().then(() => { if (S.justId === ev.id) showJust(ev); scheduleSync(); });
};

/* ---------- 화면: 분석 ---------- */
function niceMax(v) { if (v <= 0) return 1; const e = Math.pow(10, Math.floor(Math.log10(v))); for (const s of [1, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (s * e >= v) return s * e; return 10 * e; }
function barChart(el, items, { height = 190, fmt = r1, every = 0, mark = [], ref = null } = {}) {
  if (!items.length) { el.innerHTML = ""; return; }
  const W = Math.max(280, el.clientWidth || 600), H = height, ml = 30, mr = 6, mt = 20, mb = 24;
  const pw = W - ml - mr, ph = H - mt - mb;
  const max = niceMax(Math.max(...items.map(i => i.value), ref ? ref.value : 0) * 1.1);
  const band = pw / items.length, bw = Math.min(36, band * 0.64);
  const y = v => mt + ph - (v / max) * ph;
  const step = every || Math.ceil(items.length / (W < 420 ? 6 : 12));
  const maxI = items.reduce((b, it, i) => (it.value > items[b].value ? i : b), 0);
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img">`;
  for (const t of [0, max / 2, max]) s += `<line x1="${ml}" x2="${W - mr}" y1="${y(t)}" y2="${y(t)}" stroke="var(--line)"/><text x="${ml - 6}" y="${y(t) + 4}" text-anchor="end">${+t.toFixed(1)}</text>`;
  items.forEach((it, i) => {
    const cx = ml + band * i + band / 2, x = cx - bw / 2, top = y(it.value), h = mt + ph - top, rr = Math.min(4, h, bw / 2);
    if (h > 0.5) s += `<path d="M${x},${mt + ph}V${top + rr}Q${x},${top} ${x + rr},${top}H${x + bw - rr}Q${x + bw},${top} ${x + bw},${top + rr}V${mt + ph}Z" fill="${it.alt ? "var(--more)" : "var(--accent)"}"/>`;
    if ((i === maxI || mark.includes(i)) && it.value > 0) s += `<text class="val" x="${cx}" y="${top - 6}" text-anchor="middle">${fmt(it.value)}</text>`;
    if (i % step === 0 || i === items.length - 1 && step === 1) s += `<text x="${cx}" y="${H - 7}" text-anchor="middle">${esc(it.label)}</text>`;
    s += `<rect x="${ml + band * i}" y="${mt}" width="${band}" height="${ph}" fill="transparent" data-i="${i}"/>`;
  });
  if (ref) s += `<line x1="${ml}" x2="${W - mr}" y1="${y(ref.value)}" y2="${y(ref.value)}" stroke="var(--ink)" stroke-width="1.5" stroke-dasharray="5 4" opacity=".55" pointer-events="none"/><text x="${W - mr}" y="${y(ref.value) - 5}" text-anchor="end" pointer-events="none">${esc(ref.label)}</text>`;
  s += `</svg><div class="tip" hidden></div>`;
  el.innerHTML = s;
  const tip = el.querySelector(".tip"), svg = el.querySelector("svg");
  const show = e => {
    const r = e.target.closest("[data-i]"); if (!r) { tip.hidden = true; return; }
    const i = +r.dataset.i, it = items[i], sb = svg.getBoundingClientRect(), eb = el.getBoundingClientRect(), sc = sb.width / W;
    tip.style.left = Math.max(90, Math.min(eb.width - 90, (ml + band * i + band / 2) * sc)) + "px";
    tip.style.top = (y(it.value) * sc - 8) + "px";
    tip.textContent = it.tip; tip.hidden = false;
  };
  svg.addEventListener("pointermove", show); svg.addEventListener("pointerdown", show); svg.addEventListener("pointerleave", () => { tip.hidden = true; });
}

function divRows(cmp) {
  const ok = cmp.rows.filter(r => r.n >= A.INSIGHT_MIN_N);
  const maxAbs = Math.max(0.5, ...ok.map(r => Math.abs(r.diff)));
  return `<div class="axis-note"><div></div><div><span>덜 씀</span><span>평균 ${r1(cmp.overall)}회</span><span>더 씀</span></div><div></div></div>` +
    cmp.rows.map(r => {
      if (!r.n) return `<div class="drow thin"><div class="name">${esc(r.name)}</div><div class="track"></div><div class="figs">없음</div></div>`;
      const w = Math.min(50, (Math.abs(r.diff) / maxAbs) * 50);
      const bar = Math.abs(r.diff) < 0.05 ? "" : r.diff > 0 ? `<div class="bar more" style="left:50%;width:${w}%"></div>` : `<div class="bar less" style="right:50%;width:${w}%"></div>`;
      return `<div class="drow${r.n < A.INSIGHT_MIN_N ? " thin" : ""}"><div class="name">${esc(r.name)}<small>${r.n}일</small></div><div class="track">${bar}</div><div class="figs">${r1(r.avg)}회<span>${r.diff >= 0 ? "+" : "−"}${r1(Math.abs(r.diff))}</span></div></div>`;
    }).join("");
}
function insight(rows, what) {
  const N = A.INSIGHT_MIN_N, DF = A.INSIGHT_MIN_DIFF;
  const ok = rows.filter(r => r.n >= N);
  if (ok.length < 2) return `<div class="insight"><span>${what}별로 ${N}일 이상 기록이 쌓이면 어디서 더 쓰는지 알려 드려요.</span></div>`;
  const more = ok.filter(r => r.diff >= DF).sort((a, b) => b.diff - a.diff).slice(0, 3);
  const less = ok.filter(r => r.diff <= -DF).sort((a, b) => a.diff - b.diff).slice(0, 3);
  const lst = a => a.map(r => `${esc(r.name)}(${r1(r.avg)}회)`).join(", ");
  let h = "";
  if (more.length) h += `<div><b class="more">더 많이 씀</b> ${lst(more)}</div>`;
  if (less.length) h += `<div><b class="less">덜 씀</b> ${lst(less)}</div>`;
  return `<div class="insight">${h || `<span>${what}에 따른 뚜렷한 차이는 아직 없어요 (하루 ${DF}회 이상 차이 나는 조건이 없음).</span>`}</div>`;
}

function renderStats() {
  if (S.view !== "stats") return;
  const t = today();
  const days = A.completedDays(S.events, t); // 끝난 날만 (오늘·오후에 시작한 첫날 제외)
  const locsCache = A.dayLocations(days, S.events, fallbackLoc());
  $("#statsEmpty").hidden = !!days.length; $("#statsBody").hidden = !days.length;
  if (!days.length) {
    $("#statsLine").textContent = "";
    $("#statsEmpty").innerHTML = S.events.length
      ? `<p>오늘 기록은 저장됐어요. 분석은 하루가 끝난 날부터 계산해서 내일부터 나와요.</p><p class="sub">진행 중인 오늘이나 저녁에 처음 시작한 날을 넣으면 평균이 실제보다 낮게 보여서 빼고 계산해요.</p>`
      : `<p>기록이 쌓이면 여기에 월·분기·연 평균, 시간대, 계절, 날씨·미세먼지별 패턴이 나타나요.</p><p class="sub">기록 탭에서 흡입할 때마다 버튼을 눌러 주세요. 버튼을 누르지 않은 날은 0회로 계산해요.</p>`;
    return;
  }
  $("#statsLine").textContent = `${prettyDate(days[0].date)} ~ ${prettyDate(days[days.length - 1].date)} · ${days.length}일 · 총 ${days.reduce((a, d) => a + d.puffs, 0)}회 (진행 중인 오늘은 빼고 계산)`;

  const T = A.tiles(days, t), P = plan(), pt = A.planTotals(P);
  const tdt = A.parseYmd(t), y = tdt.getFullYear(), m = tdt.getMonth() + 1, q = Math.ceil(m / 3);
  const inQ = d => { const dd = A.parseYmd(d.date); return dd.getFullYear() === y && Math.ceil((dd.getMonth() + 1) / 3) === q; };
  const ups = { month: A.upDays(days.filter(d => d.date.startsWith(`${y}-${A.pad(m)}`)), P), quarter: A.upDays(days.filter(inQ), P), year: A.upDays(days.filter(d => d.date.startsWith(`${y}-`)), P), all: A.upDays(days, P) };
  const tile = (s, k) => s.n
    ? `<div class="tile"><div class="k">${s.label} 하루 평균</div><div class="v">${r1(s.avg)}<small>회</small></div><div class="n">${s.n}일 · 증량 ${ups[k]}일</div></div>`
    : `<div class="tile"><div class="k">${s.label} 하루 평균</div><div class="v">–</div><div class="n">끝난 날이 아직 없어요</div></div>`;
  $("#tiles").innerHTML = tile(T.month, "month") + tile(T.quarter, "quarter") + tile(T.year, "year") + tile(T.all, "all");

  // 복용 현황: 기록한 전체 기간(끝난 날)의 계획대로·증량·적게 일수. 정기 복용 흡입기라 "자주 썼는지"가 아니라 계획 대비를 본다
  const W = A.statusSummary(days, t, P, Infinity);
  const R7 = A.statusSummary(days, t, P, 7);
  const upTotal = W.up + W.over, up7 = R7.up + R7.over;
  const pct = n => (W.days ? Math.round((n / W.days) * 100) : 0);
  let note;
  if (W.over) note = `계획한 증량(하루 ${pt.up}회)보다 많이 쓴 날이 ${W.over}일 있어요. 담당 의사가 알려 준 행동 계획을 확인해 보세요.`;
  else if (up7 >= 3) note = `최근 7일 중 ${up7}일 증량했어요. 증량하는 날이 이어지면 담당 의사와 상의해 보세요.`;
  else if (W.none || W.less) note = `정기 복용(하루 ${pt.base}회)보다 적게 기록된 날이 ${W.less}일${W.none ? `, 버튼을 한 번도 누르지 않은 날이 ${W.none}일` : ""} 있어요. 깜빡하고 기록하지 못했다면 아래 날짜를 확인하고 “시간 정해서 추가”로 넣어 주세요.`;
  else note = `기록한 ${W.days}일 동안 증량한 날을 빼면 모두 계획대로 복용했어요.`;
  // 어느 날이 어디에 들어갔는지 직접 확인할 수 있게 날짜 목록
  const byStatus = k => days.filter(d => k.includes(A.dayStatus(d.puffs, P)));
  const dayList = (k, title) => { const ds = byStatus(k); return ds.length ? `<div class="dlist"><b>${title} ${ds.length}일</b>${ds.map(d => `<button type="button" data-day="${d.date}">${+d.date.slice(5, 7)}/${+d.date.slice(8)}(${A.WEEKDAYS[A.parseYmd(d.date).getDay()]}) ${d.puffs}회</button>`).join("")}</div>` : ""; };
  const lists = dayList(["up", "over"], "증량한 날") + dayList(["less"], "계획보다 적게 쓴 날") + dayList(["none"], "기록이 없는 날 (0회)");
  $("#controlCard").className = `card control${W.over || up7 >= 3 ? " alert" : ""}`;
  $("#controlCard").innerHTML = `<div class="wk">${[["routine", W.routine, "계획대로"], ["up", upTotal, "증량"], ["less", W.less, "적게"], ["none", W.none, "기록 없음"]].map(([k, v, name]) => `<div class="st-${k}"><b>${v}<small>/${W.days}일</small></b>${name}<span>${pct(v)}%</span></div>`).join("")}</div>
    <div><b>전체 ${W.days}일 복용 현황 <small class="sub">(${esc(P.name || "흡입기")} · 평소 아침 ${P.am}·저녁 ${P.pm}, 증량 시 아침 ${P.amUp}·저녁 ${P.pmUp} · 진행 중인 오늘 제외)</small></b><p class="sub">${note}</p><p class="sub">최근 ${R7.days}일 중: 계획대로 ${R7.routine}일 · 증량 ${up7}일 · 적게 ${R7.less}일 · 기록 없음 ${R7.none}일</p>
    ${lists ? `<details class="daydetails"><summary>어느 날인지 보기</summary>${lists}<p class="sub">날짜를 누르면 기록 탭의 그날로 가요.</p></details>` : ""}</div>`;

  const ps = A.periodSeries(days, S.period);
  barChart($("#periodChart"), ps.map(p => ({ label: p.label, value: p.avg, tip: `${p.full} · 하루 ${r1(p.avg)}회 · ${p.n}일 · 총 ${p.sum}회` })), { mark: [ps.length - 1], every: ps.length <= 8 ? 1 : 0, ref: { value: pt.base, label: `계획 ${pt.base}회` } });

  const tod = A.timeOfDay(S.events);
  $("#blocks").innerHTML = tod.blocks.map((b, i) => `<div class="${i === 0 && b.share >= 0.15 ? "night" : ""}"><b>${Math.round(b.share * 100)}%</b>${b.name}</div>`).join("");
  barChart($("#hourChart"), tod.hours.map((v, h) => ({ label: `${h}시`, value: v, alt: h < 6, tip: `${h}시대 · ${v}회` })), { height: 160, fmt: v => String(v), every: 6 });

  const ps2 = A.placeSplit(S.events);
  $("#placeBlocks").innerHTML = ps2.rows.filter(r => r.key !== null || r.sum > 0).map(r => `<div><b>${Math.round(r.share * 100)}%</b>${esc(r.key === "move" ? "드나든 직후" : r.name)}<br><span class="num">${r.sum}회</span></div>`).join("");
  const ins = A.indoorStats(S.events, humOffset());
  $("#indoorStats").innerHTML = ins.length
    ? ins.map(s => `<div class="wxsec"><h3>${esc(s.title)} <small>(${s.estimated ? `직접 적은 ${s.measured}회 · 그 달 평균값 ${s.estimated}회` : `직접 적은 ${s.n}회`})</small></h3>${s.rows.map(r => `<div class="inrow"><span>${esc(r.name)}</span><span class="num">${r.sum}회</span></div>`).join("")}</div>`).join("")
    : `<p class="sub">실내에서 쓸 때 기록을 눌러 실내 기온·습도·초미세먼지를 적어 두면 여기에 어떤 실내 환경에서 많이 썼는지 나와요.</p>`;

  // 날씨 비교: 전체 / 실외에서 쓴 횟수만 / 실내에서 쓴 횟수만 (0회 날 포함, 기간은 같음)
  const pick = S.wxFilter === "out" ? S.events.filter(e => e.place === "out" || e.place === "move") : S.wxFilter === "in" ? S.events.filter(e => e.place === "in") : S.events;
  const fdays = S.wxFilter === "all" ? days : A.dailyCounts(pick, t, days[0].date).filter(d => d.date < t);
  const daysWx = fdays.map(d => { const l = locsCache.get(d.date); const rec = l && S.daily.get(`${d.date}@${l.key}`); return { ...d, wx: rec || null }; });
  const wc = A.weatherCompare(daysWx);
  const syncing = S.syncing ? " · 날씨 기록 가져오는 중…" : "";
  const fnote = S.wxFilter === "out" ? ` · 실외·드나든 직후 ${pick.length}건만 셈` : S.wxFilter === "in" ? ` · 실내 ${pick.length}건만 셈` : "";
  $("#wxLine").textContent = `날씨를 아는 ${wc.n}일 / 전체 ${days.length}일${fnote}${syncing}${S.syncNote ? " · " + S.syncNote : ""}`;
  if (!wc.n) {
    $("#wxInsight").innerHTML = `<div class="insight"><span>${fallbackLoc() || S.events.some(e => e.loc) ? (navigator.onLine ? "날씨 기록을 가져오는 중이에요." : "인터넷이 연결되면 날씨 기록을 가져와요.") : "위치를 알 수 없어 날씨를 비교할 수 없어요. 설정에서 위치를 허용하거나 기본 지역을 정해 주세요."}</span></div>`;
    $("#wxSections").innerHTML = "";
  } else {
    $("#wxInsight").innerHTML = insight(wc.sections.flatMap(s => s.rows.map(r => ({ ...r, name: `${s.title.split(" ")[0]} ${r.name}` }))), "날씨 조건");
    $("#wxSections").innerHTML = wc.sections.map(s => `<div class="wxsec"><h3>${esc(s.title)}</h3><div class="div-list">${divRows(s)}</div></div>`).join("");
  }

  const sc = A.seasonCompare(days);
  $("#seasonInsight").innerHTML = insight(sc.rows, "계절");
  $("#seasonRows").innerHTML = divRows(sc);

  const wd = A.weekdayAvg(days);
  barChart($("#weekChart"), wd.map(w => ({ label: w.name, value: w.avg, tip: `${w.name}요일 · 하루 ${r1(w.avg)}회 · ${w.n}일` })), { height: 150, every: 1 });

  const tc = A.tagCounts(S.events, TAGS);
  $("#tagCard").hidden = !tc.length;
  $("#tagRows").innerHTML = tc.map(x => `<div class="tagrow"><span>${esc(x.name)}</span><span class="num">${x.n}회</span></div>`).join("");
  renderSleep();
}

/* ---------- 수면 (애플 건강 → 단축어) ---------- */
const durTxt = min => `${Math.floor(min / 60)}시간${min % 60 ? ` ${min % 60}분` : ""}`;
function renderSleep() {
  const segs = S.meta.sleep || [];
  $("#sleepCard").hidden = !segs.length;
  if (!segs.length) return;
  const nights = A.sleepNights(segs, S.events).slice(-14).reverse();
  if (!nights.length) { $("#sleepRows").innerHTML = `<p class="sub">밤잠으로 볼 만한 기록(2시간 이상)이 아직 없어요.</p>`; return; }
  const avg = Math.round(nights.reduce((a, n) => a + n.asleepMin, 0) / nights.length);
  const woke = nights.filter(n => n.wakes.length).length, puffN = nights.filter(n => n.puffs.length).length;
  const both = nights.filter(n => n.puffs.some(p => p.duringWake)).length;
  $("#sleepSub").textContent = `애플 건강 수면 기록 · 최근 ${nights.length}밤 · 깬 날짜 기준`;
  $("#sleepRows").innerHTML = `<div class="sleepsum"><div><b>${durTxt(avg)}</b>평균 수면</div><div><b>${woke}밤</b>중간에 깸</div><div><b>${puffN}밤</b>자는 중 흡입</div><div><b>${both}밤</b>깼을 때 흡입</div></div>` +
    nights.map(n => {
      const d = A.parseYmd(n.date);
      const wk = n.wakes.length ? `깸 ${n.wakes.length}번 (${n.wakes.map(w => hm(w.s)).join(", ")})` : "중간에 안 깸";
      const pf = n.puffs.length ? `흡입 ${n.puffs.reduce((a, p) => a + p.n, 0)}회 (${n.puffs.map(p => hm(p.ts) + (p.duringWake ? " 깼을 때" : "")).join(", ")})` : "";
      return `<div class="sleeprow"><span class="d">${d.getMonth() + 1}/${d.getDate()}(${A.WEEKDAYS[d.getDay()]})</span><span>${hm(n.start)}–${hm(n.end)} · ${durTxt(n.asleepMin)}${n.staged ? "" : " (침대에 있던 시간)"}</span><span class="m">${wk}</span>${pf ? `<span class="p">${pf}</span>` : ""}</div>`;
    }).join("");
}
function sleepStatus() {
  const segs = S.meta.sleep || [];
  $("#sleepClearBtn").hidden = !segs.length;
  if (!segs.length) { $("#sleepLine").textContent = "아직 가져온 수면 기록이 없어요."; return; }
  const nights = A.sleepNights(segs);
  $("#sleepLine").textContent = `수면 기록 ${nights.length}밤 · 마지막: ${new Date(segs[segs.length - 1].e).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}`;
}
async function addSleep(segs, bad = []) {
  const before = (S.meta.sleep || []).length;
  const merged = A.mergeSleep(S.meta.sleep || [], segs);
  await setMeta("sleep", merged);
  sleepStatus(); renderStats();
  const added = merged.length - before, nights = A.sleepNights(segs.filter(x => x.e > Date.now() - 400 * 864e5)).length;
  toast(`${added ? `수면 ${nights}밤을 가져왔어요` : "이미 다 들어 있는 수면 기록이에요"}${bad.length ? ` (읽지 못한 줄 ${bad.length}개)` : ""}`);
}
$("#healthFile").onchange = async e => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  const line = $("#sleepLine"), label = document.querySelector('label[for="healthFile"]');
  label.classList.add("busy"); line.textContent = "파일을 읽는 중… 0%";
  try {
    const H = await import("./healthimport.js");
    const segs = await H.readHealthExport(f, { sinceMs: Date.now() - 400 * 864e5, onProgress: p => { line.textContent = `파일을 읽는 중… ${p}%`; } });
    if (!segs.length) { sleepStatus(); toast("이 파일에는 수면 기록이 없어요. 애플워치를 차고 자거나 시계 앱의 수면 일정을 켜 두면 쌓여요"); return; }
    await addSleep(segs);
  } catch (err) { console.error(err); sleepStatus(); toast(`파일을 읽지 못했어요 (${String(err && err.message || err).slice(0, 60)})`); }
  finally { label.classList.remove("busy"); }
};
async function importSleep(text) {
  const { segs, bad } = A.parseSleepText(text);
  if (!segs.length) {
    toast(bad.length ? "수면 기록 형식이 아니에요. 단축어의 텍스트가 S|시작일|종료일|값 인지 확인해 주세요" : "클립보드가 비어 있어요. 단축어를 먼저 실행해 주세요");
    return false;
  }
  await addSleep(segs, bad);
  return true;
}
$("#sleepPasteBtn").onclick = async () => {
  let text = "";
  try { text = await navigator.clipboard.readText(); } catch { /* 권한 없음 → 직접 붙여넣기 */ }
  if (text) { await importSleep(text); return; }
  $("#sleepManual").hidden = false; $("#sleepText").focus();
};
$("#sleepTextBtn").onclick = async () => { if (await importSleep($("#sleepText").value)) { $("#sleepText").value = ""; $("#sleepManual").hidden = true; } };
$("#sleepClearBtn").onclick = async () => {
  if (!confirm("가져온 수면 기록을 모두 지울까요? 흡입 기록은 그대로예요. (단축어로 다시 가져올 수 있어요)")) return;
  await setMeta("sleep", null); sleepStatus(); renderStats(); toast("수면 기록을 지웠어요");
};

/* ---------- 화면: 설정 ---------- */
async function renderSettings() {
  const l = S.meta.lastLoc;
  let perm = "";
  try { const p = await navigator.permissions?.query({ name: "geolocation" }); if (p) perm = { granted: "허용됨", denied: "거부됨", prompt: "아직 묻지 않음" }[p.state] || ""; } catch { /* Safari 일부 버전 */ }
  $("#locStatus").textContent = (perm ? `위치 권한: ${perm}. ` : "") + (l ? `마지막 위치: ${l.place || `${l.lat}, ${l.lon}`} (${new Date(l.at).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })})` : "아직 위치를 받은 적이 없어요.") + (S.gpsError === 1 ? " 위치 권한이 꺼져 있어요. 설정 앱 → 개인정보 보호 → 위치 서비스에서 허용해 주세요." : "");
  const m = S.meta.manualLoc;
  $("#manualLine").innerHTML = m ? `기본 지역: <b>${esc(m.place)}</b> <button class="ghost small" type="button" id="clearManual">지우기</button>` : "기본 지역: 정하지 않음";
  const c = S.events.length, lb = S.meta.lastBackup;
  $("#backupLine").textContent = `기록 ${c}건 · 마지막 백업: ${lb ? new Date(lb).toLocaleDateString("ko-KR") : "없음"}`;
  try { const p = await navigator.storage?.persisted?.(); $("#persistLine").textContent = p ? "이 기기에 영구 저장으로 설정됨" : "브라우저가 공간이 부족할 때 지울 수 있는 상태예요. 홈 화면에 추가해서 쓰고 백업을 자주 만들어 주세요."; } catch { $("#persistLine").textContent = ""; }
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  $("#installCard").hidden = !!standalone;
  $("#versionLine").textContent = `버전 ${VERSION}`;
  sleepStatus();
  const P = plan();
  for (const k of ["am", "pm", "amUp", "pmUp"]) if (document.activeElement !== $(`#plan-${k}`)) $(`#plan-${k}`).value = P[k];
  if (document.activeElement !== $("#plan-name")) $("#plan-name").value = P.name;
  const ho = A.humidityOffset(S.events);
  const cur = new Date().getMonth();
  $("#indoorTable").innerHTML = A.TYPICAL_INDOOR.map(([t, rh], m) => `<div class="${m === cur ? "cur" : ""}"><b>${m + 1}월</b><span>${t}°C</span><span>${Math.max(10, Math.min(90, rh + ho.offset))}%</span></div>`).join("");
  $("#indoorOffsetLine").textContent = ho.n
    ? `습도계로 적은 ${ho.n}번의 값을 보면 우리 집은 ${ho.offset === 0 ? "평균과 비슷해요" : `평균보다 ${Math.abs(ho.offset)}%p ${ho.offset > 0 ? "습해요" : "건조해요"}`}. 위 표에 반영했어요.`
    : "실내 기록에 습도계 값을 한 번이라도 적으면, 우리 집이 평균보다 습한지 건조한지 계산해서 표를 맞춰요.";
}
$("#locCheckBtn").onclick = async () => { $("#locStatus").textContent = "위치 확인 중…"; const g = await gps(); if (g) { await setMeta("lastLoc", g); const p = await placeName(g.lat, g.lon); if (p) await setMeta("lastLoc", { ...g, place: p }); backfill(); scheduleSync(); } renderSettings(); };
$("#placeForm").onsubmit = async e => {
  e.preventDefault(); const q = $("#placeInput").value.trim(); if (!q) return;
  $("#placeResults").innerHTML = `<p class="sub">찾는 중…</p>`;
  try {
    const r = await searchPlace(q); S.placeHits = r;
    $("#placeResults").innerHTML = r.length ? r.map((x, i) => `<button type="button" data-i="${i}">${esc(x.place)}</button>`).join("") : `<p class="sub">“${esc(q)}”을(를) 찾지 못했어요. 영어 이름으로도 찾아보세요.</p>`;
  } catch { $("#placeResults").innerHTML = `<p class="sub">검색하지 못했어요. 인터넷 연결을 확인해 주세요.</p>`; }
};
$("#placeResults").onclick = async e => { const b = e.target.closest("[data-i]"); if (!b) return; await setMeta("manualLoc", S.placeHits[+b.dataset.i]); $("#placeResults").innerHTML = ""; $("#placeInput").value = ""; renderSettings(); backfill(); scheduleSync(); toast("기본 지역을 정했어요"); };
$("#manualLine").onclick = async e => { if (e.target.id === "clearManual") { await setMeta("manualLoc", null); renderSettings(); } };

$("#planForm").onchange = async () => {
  const n = id => { const v = Math.round(Number($(id).value)); return Number.isFinite(v) && v >= 0 && v <= 10 ? v : null; };
  const p = { name: $("#plan-name").value.trim().slice(0, 30) || A.DEFAULT_PLAN.name, am: n("#plan-am"), pm: n("#plan-pm"), amUp: n("#plan-amUp"), pmUp: n("#plan-pmUp") };
  if ([p.am, p.pm, p.amUp, p.pmUp].includes(null)) { toast("횟수는 0~10 사이로 적어 주세요"); renderSettings(); return; }
  if (p.am + p.pm < 1) { toast("평소 복용은 하루 1회 이상이어야 해요"); renderSettings(); return; }
  if (p.amUp + p.pmUp < p.am + p.pm) { toast("증량 시 횟수는 평소보다 같거나 많아야 해요"); renderSettings(); return; }
  await setMeta("plan", p); renderSettings(); renderLog(); toast("복용 계획을 저장했어요");
};
$("#planForm").onsubmit = e => e.preventDefault();
$("#exportBtn").onclick = async () => {
  const data = { app: "inhaler-log", version: 1, exportedAt: new Date().toISOString(), events: S.events, meta: { manualLoc: S.meta.manualLoc || null, plan: S.meta.plan || null, sleep: S.meta.sleep || null, reportMemo: S.meta.reportMemo ?? null } };
  const name = `흡입기기록-${today()}.json`;
  const blob = new Blob([JSON.stringify(data)], { type: "application/json" });
  try {
    await shareOrDownload(blob, name, "흡입기 기록 백업");
    await setMeta("lastBackup", Date.now()); renderSettings(); toast("백업 파일을 만들었어요. 파일 앱이나 iCloud에 보관하세요.");
  } catch (err) { if (err && err.name !== "AbortError") toast("백업을 만들지 못했어요"); }
};
/** 아이폰: 공유 시트(파일에 저장·AirDrop·메시지), 그 밖: 내려받기 */
async function shareOrDownload(blob, name, title) {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title }); return; }
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

/* ---------- 진료용 한 장 요약 ---------- */
S.rp = 90;
document.querySelectorAll("[data-rp]").forEach(b => { b.onclick = () => { S.rp = +b.dataset.rp; document.querySelectorAll("[data-rp]").forEach(x => x.setAttribute("aria-pressed", x === b)); }; });
$("#reportBtn").onclick = async () => {
  const t = today(), all = A.completedDays(S.events, t);
  if (!all.length) { toast("하루가 끝난 기록이 생기면 요약을 만들 수 있어요"); return; }
  $("#reportBtn").disabled = true;
  try {
    const R = await import("./report.js");
    if (typeof A.splitDoses !== "function" || typeof R.MEMO_TEMPLATE !== "string") throw new Error("앱 파일이 아직 다 바뀌지 않았어요. 앱을 완전히 닫았다 다시 열어 주세요");
    const to = all[all.length - 1].date; // 끝난 날까지만
    let from = S.rp ? A.addDays(to, -(S.rp - 1)) : all[0].date;
    if (from < all[0].date) from = all[0].date;
    const D = R.reportData({ events: S.events, days: all, plan: plan(), from, to, sleep: S.meta.sleep || [] });
    let memo = S.meta.reportMemo ?? R.MEMO_TEMPLATE;
    for (const [o, n] of R.OLD_MEMO_LINES || []) if (memo.includes(o)) { memo = memo.replace(o, n); setMeta("reportMemo", memo); } // 예전 기본 문구 갱신
    $("#repMemo").value = memo;
    S.report = { R, D, name: `흡입기기록-요약-${from}~${to}` };
    drawReportNow(memo);
    $("#reportDlg").showModal();
  } catch (err) { console.error(err); toast(`요약을 만들지 못했어요 (${String(err && err.message || err).slice(0, 80)})`); }
  finally { $("#reportBtn").disabled = false; }
};
function drawReportNow(memo) {
  const { R, D } = S.report;
  S.report.cv = R.drawReport(D, plan(), TAGS, memo);
  $("#reportImg").src = S.report.cv.toDataURL("image/jpeg", 0.85);
}
let memoTimer;
$("#repMemo").oninput = () => {
  clearTimeout(memoTimer);
  memoTimer = setTimeout(() => { const v = $("#repMemo").value; setMeta("reportMemo", v); if (S.report) drawReportNow(v); }, 350);
};
$("#repMemoReset").onclick = () => { $("#repMemo").value = S.report.R.MEMO_TEMPLATE; setMeta("reportMemo", null); drawReportNow(S.report.R.MEMO_TEMPLATE); };
$("#repPdf").onclick = async () => {
  const { R, cv, name } = S.report;
  try { const jpg = await R.canvasJpeg(cv); await shareOrDownload(R.jpegToPdf(jpg, cv.width, cv.height), `${name}.pdf`, "흡입기 기록 요약"); }
  catch (err) { if (err && err.name !== "AbortError") toast("PDF를 만들지 못했어요"); }
};
$("#repImg").onclick = async () => {
  const { cv, name } = S.report;
  try { const png = await new Promise(r => cv.toBlob(r, "image/png")); await shareOrDownload(png, `${name}.png`, "흡입기 기록 요약"); }
  catch (err) { if (err && err.name !== "AbortError") toast("이미지를 만들지 못했어요"); }
};
$("#repClose").onclick = () => $("#reportDlg").close();
$("#importInput").onchange = async e => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  try {
    const j = JSON.parse(await f.text());
    if (j.app !== "inhaler-log" || !Array.isArray(j.events)) throw new Error("bad");
    const have = new Set(S.events.map(x => x.id)); let added = 0;
    const fresh = j.events.filter(x => x && x.id && Number.isFinite(x.ts) && !have.has(x.id));
    for (const x of fresh) { S.events.push(x); added++; }
    await store.putMany("events", fresh); sortEvents();
    if (!S.meta.manualLoc && j.meta?.manualLoc) await setMeta("manualLoc", j.meta.manualLoc);
    if (!S.meta.plan && j.meta?.plan) await setMeta("plan", j.meta.plan);
    if (Array.isArray(j.meta?.sleep)) await setMeta("sleep", A.mergeSleep(S.meta.sleep || [], j.meta.sleep));
    if (S.meta.reportMemo == null && typeof j.meta?.reportMemo === "string") await setMeta("reportMemo", j.meta.reportMemo);
    renderAll(); toast(`${added}건을 불러왔어요 (이미 있던 ${j.events.length - added}건은 건너뜀)`); backfill(); scheduleSync();
  } catch { toast("이 파일은 흡입기 기록 백업이 아니에요"); }
};

let persistAsked = false;
function askPersist() { if (persistAsked) return; persistAsked = true; try { navigator.storage?.persist?.(); } catch { /* 무시 */ } }

/* ---------- 이벤트 연결 ---------- */
$("#pressBtn").onclick = logPuff;
$("#addPastBtn").onclick = () => openEdit({ id: uid(), ts: Date.now() - 30 * 60000, puffs: 1, tags: [], note: "" }, true);
$("#moreBtn").onclick = () => { S.shown += 14; renderLog(); };
$("#recent").onclick = e => { const b = e.target.closest("[data-id]"); if (!b) return; const ev = S.events.find(x => x.id === b.dataset.id); if (ev) openEdit(ev, false); };
$("#justCard").onclick = e => { const b = e.target.closest("[data-edit]"); if (!b) return; const ev = S.events.find(x => x.id === b.dataset.edit); if (ev) openEdit(ev, false); };
document.querySelectorAll(".tabs button").forEach(b => { b.onclick = () => switchView(b.dataset.view); });
document.querySelectorAll("[data-wxf]").forEach(b => { b.onclick = () => { S.wxFilter = b.dataset.wxf; document.querySelectorAll("[data-wxf]").forEach(x => x.setAttribute("aria-pressed", x === b)); renderStats(); }; });
function paintPlaceSeg() { document.querySelectorAll("#placeSeg [data-place]").forEach(x => x.setAttribute("aria-pressed", x.dataset.place === S.meta.place)); }
$("#placeSeg").onclick = async e => {
  const b = e.target.closest("[data-place]"); if (!b) return;
  const k = b.dataset.place;
  await setMeta("place", S.meta.place === k ? null : k);
  paintPlaceSeg();
};
document.querySelectorAll("[data-period]").forEach(b => { b.onclick = () => { S.period = b.dataset.period; document.querySelectorAll("[data-period]").forEach(x => x.setAttribute("aria-pressed", x === b)); renderStats(); }; });
window.addEventListener("online", () => { backfill(); scheduleSync(); });
document.addEventListener("visibilitychange", () => { if (!document.hidden) { renderAll(); backfill(); scheduleSync(); } });
let rz; window.addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(renderStats, 150); });

function renderAll() { renderLog(); renderStats(); if (S.view === "settings") renderSettings(); }

/* ---------- 시작 ---------- */
(async function start() {
  try {
    const [events, daily] = await Promise.all([store.all("events"), store.all("daily")]);
    S.events = events; sortEvents();
    daily.forEach(r => S.daily.set(r.key, r));
    for (const k of ["lastLoc", "manualLoc", "lastBackup", "place", "plan", "sleep", "reportMemo"]) S.meta[k] = await store.get("meta", k);
    paintPlaceSeg();
  } catch {
    $("#todayLine").textContent = "이 브라우저에서는 기록을 저장할 수 없어요 (개인정보 보호 모드인지 확인해 주세요).";
    $("#pressBtn").disabled = true; return;
  }
  renderAll();
  backfill(); scheduleSync();
  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
})();

/* 복용 현황의 날짜를 누르면: 기록이 있는 날은 기록 탭의 그날로, 기록이 없는 날은 그날 기록 추가 창 */
$("#controlCard").onclick = e => {
  const b = e.target.closest("[data-day]"); if (!b) return;
  const d = b.dataset.day;
  const hasEvents = S.events.some(x => A.evDate(x) === d);
  switchView("log");
  if (!hasEvents) { const ts = A.parseYmd(d); ts.setHours(8, 0, 0, 0); openEdit({ id: uid(), ts: ts.getTime(), puffs: 1, tags: [], note: "" }, true); return; }
  const idx = [...new Set(S.events.map(A.evDate))].indexOf(d);
  if (idx >= S.shown) { S.shown = idx + 1; renderLog(); }
  const el = document.getElementById(`day-${d}`);
  if (el) { el.scrollIntoView({ behavior: "smooth", block: "start" }); el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 1600); }
};
