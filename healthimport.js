// 애플 건강 앱 "모든 건강 데이터 내보내기" 파일(내보내기.zip / export.zip, 또는 그 안의 .xml)에서 수면 기록만 꺼낸다.
// 파일 전체를 메모리에 올리지 않고 조금씩 풀어 읽는다 (수백 MB여도 됨). 외부 라이브러리 없음.
import { sleepKind } from "./analysis.js";

/** "2026-12-02 23:40:00 +0900" → ms */
export function parseHealthDate(s) {
  const m = String(s).match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-])(\d{2})(\d{2})$/);
  if (m) return Date.parse(`${m[1]}T${m[2]}${m[3]}${m[4]}:${m[5]}`);
  return Date.parse(s);
}

/** 텍스트 조각을 차례로 넣으면 수면 구간을 모은다 */
export function createSleepScanner(sinceMs = 0) {
  const RE = /<Record type="HKCategoryTypeIdentifierSleepAnalysis"[^>]*?startDate="([^"]+)"[^>]*?endDate="([^"]+)"[^>]*?value="([^"]+)"/g;
  const segs = []; let buf = "";
  const scan = text => {
    RE.lastIndex = 0; let m;
    while ((m = RE.exec(text))) {
      const s = parseHealthDate(m[1]), e = parseHealthDate(m[2]);
      if (Number.isFinite(s) && Number.isFinite(e) && e > s && e - s <= 24 * 3600e3 && e >= sinceMs) segs.push({ s, e, k: sleepKind(m[3]) });
    }
  };
  return {
    push(chunk) {
      buf += chunk;
      const cut = buf.lastIndexOf("<Record");           // 마지막 레코드는 다음 조각과 이어질 수 있어 남겨 둠
      if (cut > 0) { scan(buf.slice(0, cut)); buf = buf.slice(cut); }
      if (buf.length > 4e6) { scan(buf); buf = buf.slice(-20000); }
    },
    done() { scan(buf); buf = ""; return segs; },
  };
}

const u16 = (v, o) => v.getUint16(o, true), u32 = (v, o) => v.getUint32(o, true);
const u64 = (v, o) => u32(v, o) + u32(v, o + 4) * 2 ** 32;
async function view(file, a, b) { return new DataView(await file.slice(a, b).arrayBuffer()); }

/** zip 안의 파일 목록 (중앙 디렉터리) */
async function zipEntries(file) {
  const tailLen = Math.min(file.size, 66000 + 22), tail = await view(file, file.size - tailLen, file.size);
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (u32(tail, i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("zip 파일이 아니에요");
  let cdSize = u32(tail, eocd + 12), cdOff = u32(tail, eocd + 16);
  if (cdOff === 0xffffffff || cdSize === 0xffffffff) {    // zip64
    const loc = eocd - 20;
    if (loc < 0 || u32(tail, loc) !== 0x07064b50) throw new Error("zip64 정보를 찾지 못했어요");
    const z64 = await view(file, u64(tail, loc + 8), u64(tail, loc + 8) + 56);
    cdSize = u64(z64, 40); cdOff = u64(z64, 48);
  }
  const cd = await view(file, cdOff, cdOff + cdSize), dec = new TextDecoder();
  const out = [];
  for (let p = 0; p + 46 <= cd.byteLength && u32(cd, p) === 0x02014b50;) {
    const method = u16(cd, p + 10), nameLen = u16(cd, p + 28), extraLen = u16(cd, p + 30), commentLen = u16(cd, p + 32);
    let comp = u32(cd, p + 20), size = u32(cd, p + 24), off = u32(cd, p + 42);
    const name = dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen));
    for (let x = p + 46 + nameLen; x + 4 <= p + 46 + nameLen + extraLen;) {   // zip64 확장 필드
      const id = u16(cd, x), len = u16(cd, x + 2); let q = x + 4;
      if (id === 1) { if (size === 0xffffffff) { size = u64(cd, q); q += 8; } if (comp === 0xffffffff) { comp = u64(cd, q); q += 8; } if (off === 0xffffffff) { off = u64(cd, q); } }
      x += 4 + len;
    }
    out.push({ name, method, comp, size, off });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** 진행률을 알려 주며 바이트를 흘려보내는 스트림 */
function counting(total, onProgress) {
  let n = 0, last = 0;
  return new TransformStream({ transform(chunk, c) { n += chunk.byteLength; const p = Math.floor((n / total) * 100); if (p !== last) { last = p; onProgress?.(p); } c.enqueue(chunk); } });
}

async function scanStream(byteStream, scanner) {
  const reader = byteStream.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) { const { value, done } = await reader.read(); if (done) break; scanner.push(value); }
  return scanner.done();
}

/** 파일 하나(zip 또는 xml)에서 수면 구간 읽기 */
export async function readHealthExport(file, { sinceMs = 0, onProgress } = {}) {
  const scanner = createSleepScanner(sinceMs);
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const isZip = head[0] === 0x50 && head[1] === 0x4b;
  if (!isZip) return scanStream(file.stream().pipeThrough(counting(file.size, onProgress)), scanner);

  const entries = (await zipEntries(file)).filter(e => /\.xml$/i.test(e.name) && !/cda/i.test(e.name) && !/(workout|electrocardiogram)/i.test(e.name));
  if (!entries.length) throw new Error("건강 앱 내보내기 파일이 아닌 것 같아요");
  const ent = entries.sort((a, b) => b.size - a.size)[0];
  const lh = await view(file, ent.off, ent.off + 30);
  if (u32(lh, 0) !== 0x04034b50) throw new Error("zip 파일이 손상됐어요");
  const start = ent.off + 30 + u16(lh, 26) + u16(lh, 28);
  let s = file.slice(start, start + ent.comp).stream().pipeThrough(counting(ent.comp, onProgress));
  if (ent.method === 8) {
    if (typeof DecompressionStream !== "function") throw new Error("이 기기의 iOS가 오래돼서 zip을 풀 수 없어요. iOS를 업데이트해 주세요");
    s = s.pipeThrough(new DecompressionStream("deflate-raw"));
  } else if (ent.method !== 0) throw new Error("지원하지 않는 압축 방식이에요");
  return scanStream(s, scanner);
}
