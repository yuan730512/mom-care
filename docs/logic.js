// 純計算：點數、期間、分配。不碰畫面與資料庫，方便測試。
import { parseDate, toDate, addDays, todayStr, pad } from './util.js';

export function withinWindow(record, settings, now = new Date()) {
  const c = toDate(record.createdAt);
  if (!c || isNaN(c)) return true; // 剛建立、伺服器時間尚未回來
  return now < addDays(c, settings.objectionDays || 7);
}

// 有效的異議：在異議期內提出、且未撤回
export function activeObjections(record, settings) {
  const c = toDate(record.createdAt);
  const limit = c && !isNaN(c) ? addDays(c, settings.objectionDays || 7) : null;
  return (record.objections || []).filter(o => !o.withdrawn && (!limit || toDate(o.at) <= limit));
}

export function recordState(record, settings, now = new Date()) {
  if (record.status === 'void') return 'void';
  if (activeObjections(record, settings).length) return 'disputed';
  if (withinWindow(record, settings, now)) return 'pending';
  return 'confirmed';
}

// 列入計算：未作廢、無有效異議（待確認的照算，異議期過後自動確認）
export function countable(record, settings, now = new Date()) {
  const s = recordState(record, settings, now);
  return s === 'pending' || s === 'confirmed';
}

export function periodRange(period, ref) {
  // ref: {year, month(0-11)}
  const y = ref.year, m = ref.month;
  const first = (yy, mm) => `${yy}-${pad(mm + 1)}-01`;
  const lastOf = (yy, mm) => { const d = new Date(yy, mm + 1, 0); return `${yy}-${pad(mm + 1)}-${pad(d.getDate())}`; };
  if (period === 'month') return { from: first(y, m), to: lastOf(y, m), label: `${y} 年 ${m + 1} 月` };
  if (period === 'quarter') {
    const sm = m - 2; const sd = new Date(y, sm, 1);
    return { from: first(sd.getFullYear(), sd.getMonth()), to: lastOf(y, m), label: `${sd.getFullYear()}/${sd.getMonth() + 1} – ${y}/${m + 1}` };
  }
  if (period === 'year') return { from: `${y}-01-01`, to: `${y}-12-31`, label: `${y} 全年` };
  return { from: '0000-01-01', to: '9999-12-31', label: '全部累計' };
}

export function totals(records, members, settings, range, managerUid = null) {
  const t = {}, c = {};
  members.forEach(m => { t[m.uid] = 0; c[m.uid] = 0; });
  for (const r of records) {
    if (r.date < range.from || r.date > range.to) continue;
    if (settings.startDate && r.date < settings.startDate && range.from === '0000-01-01') continue;
    if (!countable(r, settings)) continue;
    if (!(r.uid in t)) { t[r.uid] = 0; c[r.uid] = 0; }
    t[r.uid] += Number(r.points) || 0;
    c[r.uid] += 1;
  }
  let guarantee = 0;
  if (managerUid) {
    guarantee = guaranteePoints(settings, range.from === '0000-01-01' ? { from: settings.startDate || range.from, to: range.to } : range);
    if (!(managerUid in t)) { t[managerUid] = 0; c[managerUid] = 0; }
    t[managerUid] = Math.round((t[managerUid] + guarantee) * 10) / 10;
  }
  return { points: t, counts: c, guarantee, sum: Math.round(Object.values(t).reduce((a, b) => a + b, 0) * 10) / 10 };
}

// 依比例分配基金；最後一人拿餘數，避免四捨五入差額
export function split(fund, points, order) {
  const sum = order.reduce((a, uid) => a + (points[uid] || 0), 0);
  const out = {}; let used = 0;
  order.forEach((uid, i) => {
    if (sum === 0) { out[uid] = Math.round(fund / order.length); used += out[uid]; return; }
    if (i < order.length - 1) { out[uid] = Math.round(fund * (points[uid] || 0) / sum); used += out[uid]; }
    else out[uid] = fund - used;
  });
  return out;
}

export function backfillOk(dateStr, settings, today = todayStr()) {
  const min = todayStr(addDays(parseDate(today), -(settings.backfillDays || 7)));
  return dateStr >= min && dateStr <= today;
}

export function monthGrid(year, month) {
  // 回傳 42 格（6 週）的 'YYYY-MM-DD'
  const first = new Date(year, month, 1);
  const start = addDays(first, -first.getDay());
  const out = [];
  for (let i = 0; i < 42; i++) out.push(todayStr(addDays(start, i)));
  return out;
}

export function toCSV(records, members, settings) {
  const name = uid => (members.find(m => m.uid === uid) || {}).name || uid;
  const stateName = { pending: '待確認', confirmed: '已確認', disputed: '異議中', void: '作廢' };
  const rows = [['日期', '開始', '結束', '登錄人', '項目', '內容', '計點時數', '同行家人', '人數倍數', '基本點數', '加減點', '調整原因', '點數', '狀態', '照片數', '備註', '登錄時間']];
  for (const r of [...records].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time))) {
    rows.push([r.date, r.time, r.endTime || '', name(r.uid), r.itemName, r.phrase, r.hours ?? '', (r.companions || []).join('、'), r.multiplier ?? 1, r.basePoints ?? r.points, r.adjust || 0, r.adjustReason || '', r.points, stateName[recordState(r, settings)], (r.photos || []).length, r.note || '', fmt(r.createdAt)]);
  }
  return '﻿' + rows.map(row => row.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
}
function fmt(d) { const x = toDate(d); return x && !isNaN(x) ? x.toISOString().slice(0, 16).replace('T', ' ') : ''; }

// ---------------- 計點（v2：時間制＋同行家人＋特殊項目＋加減點）----------------
// 點數表項目：kind 'time' → points 為每小時點數，乘時數；kind 'fixed' → points 為固定點數。
// multiply：是否乘以（1＋同行家人數）。一般陪伴預設乘，特殊項目預設不乘。
// 協議附件一（第一版）：全部依時間計點；過夜、陪床另有加點。加點與時間點數一樣乘以（1＋同行家人數）。
// bonusType：'none' 無加點、'once' 每筆一次（過夜每晚）、'per8h' 每滿 8 小時一次（住院陪床）
export const DEFAULT_ITEMS = [
  { name: '陪伴照顧', phrase: '陪媽媽', kind: 'time', points: 10, multiply: true, bonus: 0, bonusType: 'none', rule: '每人每半小時 5 點，不足半小時不計；請寫明做什麼', active: true },
  { name: '過夜照顧', phrase: '陪媽媽過夜', kind: 'time', points: 10, multiply: true, bonus: 50, bonusType: 'once', rule: '時間點數外，每晚每人另加 50 點', active: true },
  { name: '住院陪床', phrase: '陪媽媽住院', kind: 'time', points: 10, multiply: true, bonus: 50, bonusType: 'per8h', rule: '時間點數外，每滿 8 小時每人另加 50 點', active: true },
  { name: '出遊・當日', phrase: '帶媽媽出遊', kind: 'time', points: 10, multiply: true, bonus: 30, bonusType: 'once', rule: '當日往返不過夜，時間點數外每次每人另加 30 點', active: true },
  { name: '出遊・過夜', phrase: '帶媽媽出遊過夜', kind: 'time', points: 10, multiply: true, bonus: 50, bonusType: 'once', rule: '過夜出遊，每晚登錄一筆，時間點數外每晚每人另加 50 點', active: true },
];
export const MANAGER_MONTHLY_DEFAULT = 100;

export function itemKind(it) { return it && it.kind === 'fixed' ? 'fixed' : (it && it.kind === 'time' ? 'time' : 'fixed'); }

// 起訖時間 → 分鐘數；結束早於開始視為跨日
export function minutesBetween(start, end) {
  if (!start || !end) return 0;
  const [sh, sm] = start.split(':').map(Number), [eh, em] = end.split(':').map(Number);
  let m = (eh * 60 + em) - (sh * 60 + sm);
  if (m < 0) m += 24 * 60;
  return m;
}
// 以半小時為單位，不足半小時不計
export function billableHours(minutes) { return Math.floor((minutes || 0) / 30) / 2; }

export function bonusCount(item, minutes) {
  const t = item?.bonusType || 'none';
  if (!(Number(item?.bonus) > 0)) return 0;
  if (t === 'once') return 1;
  if (t === 'per8h') return Math.floor((minutes || 0) / 480);
  return 0;
}

export function calcPoints(item, { minutes = 0, companions = 0, adjust = 0 } = {}) {
  const kind = itemKind(item);
  const hours = kind === 'time' ? billableHours(minutes) : 0;
  const unit = Number(item?.points) || 0;
  const bonusEach = Number(item?.bonus) || 0;
  const bonusN = bonusCount(item, minutes);
  const bonus = bonusEach * bonusN;
  const raw = (kind === 'time' ? unit * hours : unit) + bonus;
  const multiplier = item?.multiply ? 1 + Math.max(0, Number(companions) || 0) : 1;
  const base = Math.round(raw * multiplier);
  const final = Math.max(0, base + (Number(adjust) || 0));
  return { kind, hours, unit, bonus, bonusN, bonusEach, multiplier, base, adjust: Number(adjust) || 0, points: final };
}

export function formulaText(c) {
  let core = c.kind === 'time' ? `${Math.round(c.hours * 2)} 個半小時 × ${c.unit / 2}` : `固定 ${c.unit}`;
  if (c.bonus) core = `（${core} ＋ 加點 ${c.bonus}${c.bonusN > 1 ? `（${c.bonusN} × ${c.bonusEach}）` : ''}）`;
  let s = core + (c.multiplier > 1 ? ` × ${c.multiplier} 人` : '') + ` = ${c.base}`;
  if (c.adjust) s += ` ${c.adjust > 0 ? '+' : '−'} ${Math.abs(c.adjust)}（調整）= ${c.points}`;
  return s + ' 點';
}

// ---------------- 管理者保障點數 ----------------
// 自 startDate 所在月起至截止日（endDate，空白＝今天）止，每月 monthly 點；首末月按該月日數比例。
export function guaranteePoints(settings, range, today = todayStr()) {
  const monthly = settings.managerMonthly == null ? MANAGER_MONTHLY_DEFAULT : Number(settings.managerMonthly) || 0;
  if (!monthly || !settings.startDate) return 0;
  const end = [settings.endDate || today, today, range.to].sort()[0];
  const start = [settings.startDate, range.from].sort().at(-1);
  if (start > end) return 0;
  let total = 0;
  let d = parseDate(start);
  const last = parseDate(end);
  while (d <= last) {
    const y = d.getFullYear(), m = d.getMonth();
    const dim = new Date(y, m + 1, 0).getDate();
    const monthEnd = new Date(y, m, dim);
    const segEnd = monthEnd < last ? monthEnd : last;
    const days = segEnd.getDate() - d.getDate() + 1;
    total += monthly * days / dim;
    d = new Date(y, m + 1, 1);
  }
  return Math.round(total * 10) / 10;
}
