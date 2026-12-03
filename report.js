// 진료용 한 장 요약: A4 세로(150dpi, 1240×1754px) 캔버스에 그리고 PDF 한 쪽으로 감싼다. 외부 라이브러리 없음.
import * as A from "./analysis.js";

const PW = 1240, PH = 1754, M = 70, CW = PW - M * 2;
const C = { ink: "#14212b", muted: "#5a6a74", line: "#dce4e8", soft: "#eef3f5", accent: "#1d5f8a", routine: "#2e8b57", extra: "#e8734f", night: "#8a3b8f", less: "#c9a227", none: "#c9d2d7" };
const FONT = `-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Pretendard","Noto Sans KR","Malgun Gothic",sans-serif`;
const dot = s => s.replaceAll("-", ".");
const r1 = v => (Math.round(v * 10) / 10).toFixed(1);

function txt(ctx, s, x, y, { size = 22, weight = 400, color = C.ink, align = "left", base = "alphabetic" } = {}) {
  ctx.font = `${weight} ${size}px ${FONT}`; ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = base; ctx.fillText(s, x, y);
}
function wrap(ctx, s, x, y, maxW, lh, opt = {}) {
  // 띄어쓰기 단위로 줄바꿈, 한 낱말이 한 줄보다 길 때만 글자 단위로 자름
  ctx.font = `${opt.weight || 400} ${opt.size || 22}px ${FONT}`;
  const fits = t => ctx.measureText(t).width <= maxW;
  let line = "", yy = y;
  const flush = () => { txt(ctx, line, x, yy, opt); yy += lh; line = ""; ctx.font = `${opt.weight || 400} ${opt.size || 22}px ${FONT}`; };
  for (const word of String(s).split(/(?<= )/)) {
    if (fits(line + word.trimEnd())) { line += word; continue; }
    if (line) flush();
    if (fits(word.trimEnd())) { line = word; continue; }
    for (const ch of [...word]) { if (!fits(line + ch) && line) flush(); line += ch; }
  }
  if (line.trim()) { txt(ctx, line.trimEnd(), x, yy, opt); yy += lh; }
  return yy;
}
function rule(ctx, y) { ctx.fillStyle = C.line; ctx.fillRect(M, y, CW, 2); }
function heading(ctx, s, x, y, sub) { txt(ctx, s, x, y, { size: 27, weight: 700 }); if (sub) txt(ctx, sub, x, y + 30, { size: 19, color: C.muted }); }
function roundTop(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h); ctx.beginPath(); ctx.moveTo(x, y + h); ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r); ctx.lineTo(x + w, y + h); ctx.closePath(); ctx.fill();
}
function niceMax(v) { if (v <= 0) return 1; const e = Math.pow(10, Math.floor(Math.log10(v))); for (const s of [1, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (s * e >= v) return s * e; return 10 * e; }

/** 보고서에 들어갈 숫자를 모은다 (그리기와 분리 — node에서 검증 가능) */
export function reportData({ events, days, plan, from, to, sleep = [] }) {
  const inRange = d => d >= from && d <= to;
  const re = events.filter(e => inRange(A.evDate(e)));
  const pt = A.planTotals(plan);
  const sp = A.splitDoses(re, plan);
  const zero = { routine: 0, extra: 0, extraDay: 0, extraNight: 0 };
  const rd = days.filter(d => inRange(d.date)).map(d => ({ ...d, ...zero, ...(sp.byDay.get(d.date) || {}) }));
  const n = rd.length, total = rd.reduce((a, d) => a + d.puffs, 0);
  const sum = k => rd.reduce((a, d) => a + d[k], 0);
  const adherent = rd.filter(d => d.routine >= pt.base).length;      // 정기 복용 준수일
  const extraDays = rd.filter(d => d.puffs > pt.base).length;        // 추가 흡입일 (기준+1회 이상)
  const missed = rd.filter(d => d.puffs < pt.base);                  // 미복용(0회)·누락(1회)
  const dayExtra = sum("extraDay"), nightExtra = sum("extraNight");
  const weeks = n / 7;
  // 월별
  const months = new Map();
  for (const d of rd) { const k = d.date.slice(0, 7); if (!months.has(k)) months.set(k, []); months.get(k).push(d); }
  const monthly = [...months].map(([k, ds]) => ({ key: k, n: ds.length, avg: ds.reduce((a, d) => a + d.puffs, 0) / ds.length, extraDays: ds.filter(d => d.puffs > pt.base).length })).slice(-6);
  // 기록에 적은 메모(최근 것부터)
  const notes = re.filter(e => (e.note || "").trim()).sort((a, b) => b.ts - a.ts).map(e => ({ ts: e.ts, text: e.note.trim() }));
  return {
    from, to, nDays: n, total, avg: n ? total / n : 0, pt,
    adherent, extraDays, missed: missed.length, missedNone: missed.filter(d => d.puffs === 0).length, missedLess: missed.filter(d => d.puffs > 0).length,
    dayExtra, dayExtraPerWeek: weeks ? dayExtra / weeks : 0,
    nightExtra, nightExtraDays: rd.filter(d => d.extraNight > 0).length, nightExtraPerWeek: weeks ? nightExtra / weeks : 0,
    days: rd, hourRoutine: sp.hourRoutine, hourExtra: sp.hourExtra,
    places: A.placeSplit(re), tags: re, notes, monthly,
    sleep: A.sleepNights(sleep, re).filter(nt => inRange(nt.date)),
  };
}

export const OLD_MEMO_LINES = [["일상·운동 시 심한 호흡곤란 없음", "평소 가벼운 일상엔 무리 없으나 계단 오르기 등 급격한 활동 시 간헐적 기침/숨참 있음"]];
export const MEMO_TEMPLATE = [
  "주요 기침 시간대: 아침 기상 직후 및 밤에 찬 공기 노출 시 깊은 기침",
  "흡입 후 반응: 추가 흡입 시 약 5분 이내 기침 증상 호전",
  "동반 증상 및 기타: 재채기·맑은 콧물 약간 동반, 평소 가벼운 일상엔 무리 없으나 계단 오르기 등 급격한 활동 시 간헐적 기침/숨참 있음",
].join("\n");

/** 글씨가 칸을 넘으면 줄여서 한 줄에 */
function fitTxt(ctx, s, x, y, maxW, opt) {
  let size = opt.size;
  for (; size > 12; size--) { ctx.font = `${opt.weight || 400} ${size}px ${FONT}`; if (ctx.measureText(s).width <= maxW) break; }
  txt(ctx, s, x, y, { ...opt, size });
}
function legendRow(ctx, items, right, y) {
  let lx = right;
  for (const [name, col] of [...items].reverse()) {
    ctx.font = `400 19px ${FONT}`; const w = ctx.measureText(name).width;
    lx -= w; txt(ctx, name, lx, y, { size: 19, color: C.muted }); lx -= 26; ctx.fillStyle = col; ctx.fillRect(lx, y - 16, 18, 18); lx -= 22;
  }
}
const isNight = h => A.isNightHour(h);

/** A4 한 장을 캔버스에 그린다 */
export function drawReport(D, plan, tagNames, memo = MEMO_TEMPLATE) {
  const cv = document.createElement("canvas"); cv.width = PW; cv.height = PH;
  const ctx = cv.getContext("2d");
  ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, PW, PH);
  const B = D.pt.base;

  // 머리말
  txt(ctx, "흡입기 사용 기록 요약", M, 112, { size: 46, weight: 800 });
  txt(ctx, `${dot(D.from)} – ${dot(D.to)} (${D.nDays}일)`, PW - M, 112, { size: 25, weight: 600, align: "right" });
  fitTxt(ctx, `${plan.name || "흡입기"}(MART 요법) · 정기 복용: 아침 ${plan.am}·저녁 ${plan.pm}회(총 ${B}회) / 기침·증상 발생 시 1회씩 추가 흡입`, M, 156, CW, { size: 22, color: C.muted });
  rule(ctx, 180);

  // 핵심 숫자 6칸: 정기 복용과 추가 흡입을 나눠서
  const pct = n => (D.nDays ? Math.round((n / D.nDays) * 100) : 0);
  const r1w = v => r1(v).replace(/\.0$/, "");
  const lessRange = B - 1 > 1 ? `1–${B - 1}` : "1";
  const tiles = [
    ["하루 평균 흡입", `${r1(D.avg)}회`, `총 ${D.total}회`, C.ink],
    [`정기 복용 준수일 · 하루 ${B}회`, `${D.adherent}일`, `${D.nDays}일 중 ${pct(D.adherent)}%`, C.routine],
    [`추가 흡입(증상 발생)일 · ${B + 1}회 이상`, `${D.extraDays}일`, `${D.nDays}일 중 ${pct(D.extraDays)}%`, C.extra],
    ["주간 추가 흡입 · 06–22시", `${D.dayExtra}회`, `주 ${r1w(D.dayExtraPerWeek)}회`, C.extra],
    ["야간 추가 흡입 · 22–06시", `${D.nightExtra}회`, `${D.nightExtraDays}일 · 주 ${r1w(D.nightExtraPerWeek)}회`, C.night],
    [`미복용/누락일 · 0–${B - 1}회`, `${D.missed}일`, `0회 ${D.missedNone}일 · ${lessRange}회 ${D.missedLess}일`, C.less],
  ];
  const tw = (CW - 40) / 3, th = 118;
  tiles.forEach(([k, v, s, col], i) => {
    const x = M + (i % 3) * (tw + 20), y = 206 + Math.floor(i / 3) * (th + 18);
    ctx.fillStyle = C.soft; ctx.fillRect(x, y, tw, th);
    ctx.fillStyle = col; ctx.fillRect(x, y, 6, th);
    fitTxt(ctx, k, x + 24, y + 36, tw - 40, { size: 21, color: C.muted, weight: 600 });
    txt(ctx, v, x + 24, y + 84, { size: 40, weight: 800, color: col });
    txt(ctx, s, x + tw - 18, y + 84, { size: 18, color: C.muted, align: "right" });
  });

  // 날짜별(또는 주별) 누적 막대: 정기 복용 + 증상 시 추가
  let y0 = 500;
  const weekly = D.days.length > 120;
  const series = weekly ? weeklySeries(D.days) : D.days.map(d => ({ label: d.date, routine: d.routine, extra: d.extra, short: d.puffs < B, zero: d.puffs === 0 }));
  heading(ctx, weekly ? "주별 하루 평균 흡입 횟수" : "날짜별 흡입 횟수", M, y0);
  legendRow(ctx, [["정기 복용", C.routine], ["증상시 추가", C.extra], ["부족/누락", C.less]], PW - M, y0 - 4);
  const cx0 = M + 44, cy0 = y0 + 30, cw = CW - 44, ch = 300;
  const UP = D.pt.up;                                                  // 일일 권장 상한(악화 시 아침·저녁 증량 합)
  const peak = Math.max(0, ...series.map(s => s.routine + s.extra));
  const maxV = peak <= UP ? UP : niceMax(peak);                        // 보통은 0–4로 고정해 위쪽 여백 확보
  const yy = v => cy0 + ch - (v / maxV) * ch;
  ctx.strokeStyle = C.line; ctx.lineWidth = 1.5;
  for (let v = 0; v <= maxV; v += maxV <= 6 ? 1 : 2) { ctx.beginPath(); ctx.moveTo(cx0, yy(v)); ctx.lineTo(cx0 + cw, yy(v)); ctx.stroke(); txt(ctx, String(v), cx0 - 10, yy(v) + 7, { size: 18, color: C.muted, align: "right" }); }
  const band = cw / Math.max(1, series.length), bw = Math.max(1.5, Math.min(26, band * 0.72));
  series.forEach((s, i) => {
    const x = cx0 + band * i + (band - bw) / 2, r = bw > 8 ? 4 : 0;
    if (s.zero) { ctx.fillStyle = C.less; ctx.fillRect(x, cy0 + ch - 5, bw, 5); return; }   // 0회: 바닥에 얇게
    if (s.routine > 0) {
      ctx.fillStyle = s.short ? C.less : C.routine;
      if (s.extra > 0) ctx.fillRect(x, yy(s.routine), bw, cy0 + ch - yy(s.routine));
      else roundTop(ctx, x, yy(s.routine), bw, cy0 + ch - yy(s.routine), r);
    }
    if (s.extra > 0) { ctx.fillStyle = C.extra; roundTop(ctx, x, yy(s.routine + s.extra), bw, yy(s.routine) - yy(s.routine + s.extra) - (s.routine > 0 && bw > 4 ? 1.5 : 0), r); }
  });
  // 권장 상한: 연한 점선 + 작은 라벨
  ctx.setLineDash([4, 6]); ctx.lineWidth = 1.5; ctx.strokeStyle = "#a9b4ba";
  ctx.beginPath(); ctx.moveTo(cx0, yy(UP)); ctx.lineTo(cx0 + cw, yy(UP)); ctx.stroke(); ctx.setLineDash([]);
  txt(ctx, `일일 권장 상한 ${UP}회`, cx0 + cw - 4, yy(UP) - 8, { size: 16, color: C.muted, align: "right" });
  ctx.setLineDash([10, 7]); ctx.lineWidth = 2; ctx.strokeStyle = C.routine;
  ctx.beginPath(); ctx.moveTo(cx0, yy(B)); ctx.lineTo(cx0 + cw, yy(B)); ctx.stroke(); ctx.setLineDash([]);
  {
    const name = `정기 ${B}회`; ctx.font = `700 18px ${FONT}`; const w = ctx.measureText(name).width;
    ctx.fillStyle = "rgba(255,255,255,0.92)"; ctx.fillRect(cx0 + cw - w - 12, yy(B) - 28, w + 12, 24);
    txt(ctx, name, cx0 + cw - 6, yy(B) - 10, { size: 18, color: C.routine, align: "right", weight: 700 });
  }
  let lastM = "";
  series.forEach((s, i) => {
    const m = s.label.slice(0, 7);
    if (m !== lastM) { lastM = m; const x = cx0 + band * i; ctx.fillStyle = C.line; ctx.fillRect(x, cy0 + ch, 2, 10); txt(ctx, `${+m.slice(5)}월${i === 0 ? ` ${+s.label.slice(8)}일` : ""}`, x + 4, cy0 + ch + 32, { size: 18, color: C.muted }); }
  });

  // 시간대별 누적 막대 + 월별 표
  y0 = 930;
  heading(ctx, "시간대별 사용 (합계)", M, y0, "음영 = 야간(22–06시)");
  const hx = M + 10, hy = y0 + 66, hw = 540, hh = 200, hb = hw / 24;
  const hmax = niceMax(Math.max(1, ...D.hourRoutine.map((v, h) => v + D.hourExtra[h])));
  ctx.fillStyle = "#f3eef6"; ctx.fillRect(hx, hy, hb * 6, hh); ctx.fillRect(hx + hb * 22, hy, hb * 2, hh);
  const hY = v => hy + hh - (v / hmax) * hh;
  for (let h = 0; h < 24; h++) {
    const r = D.hourRoutine[h], e = D.hourExtra[h], x = hx + h * hb + 2, w = hb - 4;
    if (r) { ctx.fillStyle = C.routine; if (e) ctx.fillRect(x, hY(r), w, hy + hh - hY(r)); else roundTop(ctx, x, hY(r), w, hy + hh - hY(r), 3); }
    if (e) { ctx.fillStyle = isNight(h) ? C.night : C.extra; roundTop(ctx, x, hY(r + e), w, hY(r) - hY(r + e) - (r ? 1.5 : 0), 3); }
  }
  ctx.fillStyle = C.line; ctx.fillRect(hx, hy + hh, hw, 2);
  for (const h of [0, 6, 12, 18, 22]) txt(ctx, `${h}시`, hx + h * hb + hb / 2, hy + hh + 28, { size: 17, color: C.muted, align: "center" });
  txt(ctx, `최대 ${hmax}`, hx, hy - 10, { size: 16, color: C.muted });
  const hr = D.hourRoutine.reduce((a, v) => a + v, 0);
  const keyY = hy + hh + 66;
  [[C.routine, `정기 ${hr}회`, 0], [C.extra, `주간 추가 ${D.dayExtra}회`, 160], [C.night, `야간 추가 ${D.nightExtra}회`, 360]].forEach(([col, s, dx]) => {
    ctx.fillStyle = col; ctx.fillRect(hx + dx, keyY - 15, 16, 16); txt(ctx, s, hx + dx + 24, keyY, { size: 19 });
  });

  const tx = M + 640, tw2 = CW - 640;
  heading(ctx, "월별", tx, y0, "하루 평균 · 추가 흡입일");
  let ty = y0 + 78;
  txt(ctx, "월", tx, ty, { size: 19, color: C.muted, weight: 600 }); txt(ctx, "하루 평균", tx + tw2 * 0.55, ty, { size: 19, color: C.muted, weight: 600, align: "right" }); txt(ctx, "추가 흡입일", tx + tw2, ty, { size: 19, color: C.muted, weight: 600, align: "right" });
  ty += 12; ctx.fillStyle = C.line; ctx.fillRect(tx, ty, tw2, 2);
  for (const mo of D.monthly) {
    ty += 36;
    txt(ctx, `${mo.key.slice(0, 4)}.${+mo.key.slice(5)}월${mo.n < 28 ? ` (${mo.n}일)` : ""}`, tx, ty, { size: 21 });
    txt(ctx, `${r1(mo.avg)}회`, tx + tw2 * 0.55, ty, { size: 21, weight: 700, align: "right" });
    txt(ctx, `${mo.extraDays}일`, tx + tw2, ty, { size: 21, weight: 700, align: "right", color: mo.extraDays ? C.extra : C.ink });
  }

  // 환자 증상 및 경과 메모
  y0 = 1310;
  heading(ctx, "환자 증상 및 경과 메모", M, y0);
  const bx = M, by = y0 + 22, bwid = CW, bh = PH - 104 - by;
  ctx.fillStyle = "#f7fafb"; ctx.fillRect(bx, by, bwid, bh);
  ctx.strokeStyle = C.line; ctx.lineWidth = 2; ctx.strokeRect(bx, by, bwid, bh);
  let my = by + 48;
  const bottom = by + bh - 18;
  for (const line of String(memo || "").split("\n").map(s => s.trim()).filter(Boolean)) {
    if (my > bottom - 20) break;
    const m = line.replace(/^[•·\-*]\s*/, "").match(/^([^:：]{1,20})[:：]\s*(.+)$/);
    txt(ctx, "•", bx + 26, my, { size: 22, color: C.accent, weight: 700 });
    if (m) {
      txt(ctx, m[1], bx + 50, my, { size: 22, weight: 700 }); ctx.font = `700 22px ${FONT}`; const lw = ctx.measureText(m[1]).width;
      my = wrap(ctx, m[2], bx + 50 + lw + 16, my, bwid - 76 - lw - 16, 32, { size: 22 }) + 8;
    } else my = wrap(ctx, line.replace(/^[•·\-*]\s*/, ""), bx + 50, my, bwid - 76, 32, { size: 22 }) + 8;
  }
  const extras = [];
  if (D.sleep.length) {
    const sl = D.sleep, avg = Math.round(sl.reduce((a, nt) => a + nt.asleepMin, 0) / sl.length);
    const woke = sl.filter(nt => nt.wakes.length).length, puffed = sl.filter(nt => nt.puffs.length).length, both = sl.filter(nt => nt.puffs.some(p => p.duringWake)).length;
    extras.push(["수면(애플 건강)", `${sl.length}밤 · 평균 ${Math.floor(avg / 60)}시간 ${avg % 60}분 · 중간에 깬 밤 ${woke} · 자는 중 흡입한 밤 ${puffed}${puffed ? ` (그중 깼을 때 ${both})` : ""}`]);
  }
  if (D.notes.length) extras.push(["기록 메모", D.notes.slice(0, 4).map(n => { const d = new Date(n.ts); return `${d.getMonth() + 1}/${d.getDate()} ${n.text}`; }).join(" · ")]);
  const tc = A.tagCounts(D.tags, tagNames).filter(t => t.n > 0).slice(0, 6).map(t => `${t.name} ${t.n}`).join(" · ");
  if (tc) extras.push(["기록된 상황", tc]);
  const pl = D.places.rows.filter(r => r.sum > 0).map(r => `${r.key === "move" ? "드나든 직후" : r.name} ${Math.round(r.share * 100)}%`).join(" · ");
  if (pl) extras.push(["있던 곳", pl]);
  if (extras.length && my < bottom - 30) {
    ctx.fillStyle = C.line; ctx.fillRect(bx + 26, my - 10, bwid - 52, 1.5); my += 22;
    for (const [k, v] of extras) { if (my > bottom) break; txt(ctx, k, bx + 26, my, { size: 19, weight: 700, color: C.muted }); my = wrap(ctx, v, bx + 196, my, bwid - 222, 28, { size: 19, color: C.muted }); }
  }

  // 꼬리말 (한 줄)
  rule(ctx, PH - 76);
  const today = new Date(); const gen = `${today.getFullYear()}.${today.getMonth() + 1}.${today.getDate()}`;
  fitTxt(ctx, `집계 ${dot(D.from)}–${dot(D.to)} (${D.nDays}일, 환자 직접 기록, 생성 ${gen}) · 정기 복용(1일 ${B}회) 외 사용분은 증상 완화 목적의 추가 흡입(PRN)으로 집계됨`, M, PH - 40, CW, { size: 18, color: C.muted });
  return cv;
}

function weeklySeries(days) {
  const out = [];
  for (let i = 0; i < days.length; i += 7) { const w = days.slice(i, i + 7); out.push({ label: w[0].date, routine: w.reduce((a, d) => a + d.routine, 0) / w.length, extra: w.reduce((a, d) => a + d.extra, 0) / w.length, short: false, zero: false }); }
  return out;
}

/** JPEG 한 장을 A4 한 쪽에 꽉 채운 PDF */
export function jpegToPdf(jpeg, wpx, hpx) {
  const W = 595.28, H = 841.89, enc = new TextEncoder();
  const chunks = []; const off = []; let len = 0;
  const put = x => { const b = typeof x === "string" ? enc.encode(x) : x; chunks.push(b); len += b.length; };
  const obj = (n, parts) => { off[n] = len; put(`${n} 0 obj\n`); parts.forEach(put); put("\nendobj\n"); };
  put("%PDF-1.4\n%âãÏÓ\n");
  obj(1, ["<< /Type /Catalog /Pages 2 0 R >>"]);
  obj(2, ["<< /Type /Pages /Kids [3 0 R] /Count 1 >>"]);
  obj(3, [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`]);
  obj(4, [`<< /Type /XObject /Subtype /Image /Width ${wpx} /Height ${hpx} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`, jpeg, "\nendstream"]);
  const content = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`;
  obj(5, [`<< /Length ${content.length} >>\nstream\n${content}\nendstream`]);
  const xref = len;
  put(`xref\n0 6\n0000000000 65535 f \n${off.slice(1).map(o => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`);
  put(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(chunks, { type: "application/pdf" });
}

export const canvasJpeg = cv => new Promise(res => cv.toBlob(b => b.arrayBuffer().then(a => res(new Uint8Array(a))), "image/jpeg", 0.92));
