/* 外勤路線規劃 — 全部資料存喺 browser localStorage，冇 server */
(() => {
'use strict';

const CFG = window.APP_CONFIG || {};
const STORE_KEY = 'kpr.v1';
const WEEK = ['日','一','二','三','四','五','六'];
const FAIL_REASONS = [
  {k:'closed_down', t:'執咗'},
  {k:'not_open', t:'冇開'},
  {k:'wrong_addr', t:'錯地址'},
  {k:'other', t:'其他'},
];
const STATUS_TEXT = {pending:'未去', success:'成功', retry:'冇開·再去', fail:'不成功'};
const MODE_GMAPS = {walk:'walking', transit:'transit'};
const MAX_WAIT = 90;       // 最多等開門幾多分鐘

/* ---------- utils ---------- */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad = n => String(n).padStart(2,'0');
const fmtMin = m => `${pad(Math.floor(m/60)%24)}:${pad(Math.round(m%60))}`;
const parseHM = s => { const m = /^(\d{1,2}):?(\d{2})$/.exec(String(s).trim()); return m ? (+m[1])*60 + (+m[2]) : null; };
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
const todayStr = () => ymd(new Date());
const nowMin = () => { const d = new Date(); return d.getHours()*60 + d.getMinutes(); };
const parseDate = s => { const [y,m,d] = s.split('-').map(Number); return new Date(y, m-1, d); };
const addDays = (s, n) => { const d = parseDate(s); d.setDate(d.getDate()+n); return ymd(d); };
const wdOf = s => parseDate(s).getDay();
const dateLabel = s => { const d = parseDate(s); return `${d.getMonth()+1}/${d.getDate()}（${WEEK[d.getDay()]}）`; };
function distM(a, b){
  const R = 6371000, r = Math.PI/180;
  const dLat = (b.lat-a.lat)*r, dLng = (b.lng-a.lng)*r;
  const x = Math.sin(dLat/2)**2 + Math.cos(a.lat*r)*Math.cos(b.lat*r)*Math.sin(dLng/2)**2;
  return 2*R*Math.asin(Math.sqrt(x));
}
function toast(msg, ms=2200){
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}
function openModal(html){ $('#modalBox').innerHTML = html; $('#modal').classList.remove('hidden'); }
function closeModal(){ $('#modal').classList.add('hidden'); $('#modalBox').innerHTML = ''; }
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });
function confirmBox(title, msg, okText='確定', danger=true){
  return new Promise(res => {
    openModal(`<h3>${esc(title)}</h3><p>${esc(msg)}</p>
      <div class="foot"><button class="btn" id="cfNo">取消</button>
      <button class="btn ${danger?'danger':'primary'}" id="cfOk">${esc(okText)}</button></div>`);
    $('#cfNo').onclick = () => { closeModal(); res(false); };
    $('#cfOk').onclick = () => { closeModal(); res(true); };
  });
}

/* ---------- state ---------- */
function blankState(){
  return { merchants:{}, order:[], imports:[], plan:null, draft:null };
}
let S;
try { S = JSON.parse(localStorage.getItem(STORE_KEY)) || blankState(); } catch { S = blankState(); }
S = Object.assign(blankState(), S);
function save(){
  try { localStorage.setItem(STORE_KEY, JSON.stringify(S)); }
  catch(e){ toast('儲存失敗：部機空間唔夠'); }
}
const M = mid => S.merchants[mid];
const allM = () => S.order.map(M).filter(Boolean);
const hasGeo = m => m && typeof m.lat === 'number';

/* ---------- Excel import ---------- */
const REGIONS = new Set(['九龍','香港','香港島','新界','離島','KOWLOON','HONG KONG','NEW TERRITORIES','KLN','HK','NT']);
const ADDR_RE = /(號|号|舖|铺|室|樓|楼|座|街|道|路|里|邨|村|中心|大廈|大厦|商場|廣場|地下|地庫)/;

function colValues(rows, c){ return rows.map(r => String(r[c] ?? '').trim()).filter(Boolean); }
function frac(vals, fn){ return vals.length ? vals.filter(fn).length / vals.length : 0; }

function guessMapping(header, rows){
  const n = Math.max(header.length, ...rows.slice(0,50).map(r => r.length));
  const H = i => String(header[i] ?? '').toLowerCase();
  const sample = rows.slice(0, 200);
  const score = {};
  for (let c = 0; c < n; c++){
    const v = colValues(sample, c);
    score[c] = {
      mid: frac(v, x => /^\d{9,17}(\.0)?$/.test(x)) + (/\bmid\b/.test(H(c)) ? .5 : 0),
      addr: frac(v, x => x.length >= 6 && ADDR_RE.test(x) && /\d/.test(x)),
      region: frac(v, x => REGIONS.has(x.toUpperCase())),
      batch: frac(v, x => /^batch/i.test(x)),
    };
  }
  const best = key => { let b = -1, bv = 0; for (let c = 0; c < n; c++) if (score[c][key] > bv){ bv = score[c][key]; b = c; } return bv >= .4 ? b : -1; };
  const map = { mid: best('mid'), addr: best('addr'), region: best('region'), batch: best('batch'), name: -1, district:-1, area:-1, industry:-1, business:-1, product:-1, phone:-1, hours:-1 };
  for (let c = 0; c < n; c++){
    const h = H(c);
    if (map.name < 0 && /(merchant|shop|store|business)[\s_]*name|^name$|商戶名|店名|舖名|名稱/.test(h) && !/address/.test(h)) map.name = c;
    if (map.phone < 0 && /phone|tel|電話|聯絡/.test(h)) map.phone = c;
    if (map.hours < 0 && /opening|hours|營業|時間/.test(h)) map.hours = c;
    if (map.batch < 0 && /batch/.test(h)) map.batch = c;
  }
  if (map.name < 0 && map.addr > 0){
    const c = map.addr - 1;
    if (![map.mid, map.batch].includes(c)) map.name = c;
  }
  if (map.region >= 0){
    map.district = map.region + 1 < n ? map.region + 1 : -1;
    map.area = map.region + 2 < n ? map.region + 2 : -1;
    map.industry = map.region + 3 < n ? map.region + 3 : -1;
    map.business = map.region + 4 < n ? map.region + 4 : -1;
    map.product = map.region + 5 < n ? map.region + 5 : -1;
  }
  return { map, n };
}

const MAP_FIELDS = [
  ['mid','MID（必須）'], ['name','舖名'], ['addr','地址（必須）'],
  ['district','地區'], ['area','分區'], ['industry','行業'], ['business','類別'], ['product','產品'],
  ['batch','Batch'], ['phone','電話（如有）'], ['hours','營業時間（如有）'],
];

function readWorkbook(file){
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => {
      try {
        const wb = XLSX.read(fr.result, {type:'array'});
        const sheets = wb.SheetNames.map(name => {
          const aoa = XLSX.utils.sheet_to_json(wb.Sheets[name], {header:1, raw:false, defval:''});
          let hi = aoa.findIndex(r => r.filter(x => String(x).trim()).length >= 3);
          if (hi < 0) return null;
          return { name, header: aoa[hi], rows: aoa.slice(hi+1).filter(r => r.some(x => String(x).trim())) };
        }).filter(s => s && s.rows.length);
        res(sheets);
      } catch(e){ rej(e); }
    };
    fr.onerror = () => rej(fr.error);
    fr.readAsArrayBuffer(file);
  });
}

function sampleOf(rows, c){ const v = colValues(rows.slice(0,3), c)[0] || ''; return v.length > 18 ? v.slice(0,18)+'…' : v; }

function mappingDialog(fileName, sheet){
  const { map, n } = guessMapping(sheet.header, sheet.rows);
  const opts = sel => `<option value="-1">（冇）</option>` + Array.from({length:n}, (_, c) =>
    `<option value="${c}" ${c===sel?'selected':''}>${esc(sheet.header[c] || `第${c+1}欄`)}｜${esc(sampleOf(sheet.rows, c))}</option>`).join('');
  return new Promise(res => {
    openModal(`<h3>確認欄位</h3>
      <p class="muted small">${esc(fileName)} · ${esc(sheet.name)} · ${sheet.rows.length} 行。我已經按內容自動對好（欄名錯位都認得），睇吓啱唔啱。</p>
      <table>${MAP_FIELDS.map(([k,t]) => `<tr><td>${t}</td><td><select data-k="${k}">${opts(map[k])}</select></td></tr>`).join('')}</table>
      <div class="foot"><button class="btn" id="mpNo">取消</button><button class="btn primary" id="mpOk">匯入</button></div>`);
    $('#mpNo').onclick = () => { closeModal(); res(null); };
    $('#mpOk').onclick = () => {
      const m = {}; document.querySelectorAll('#modalBox select').forEach(s => m[s.dataset.k] = +s.value);
      if (m.mid < 0 || m.addr < 0){ toast('一定要揀 MID 同地址'); return; }
      closeModal(); res(m);
    };
  });
}

function importRows(fileName, sheet, map){
  const seenFile = S.imports.some(i => i.file === fileName);
  const get = (r, k) => map[k] >= 0 ? String(r[map[k]] ?? '').trim() : '';
  let added = 0, updated = 0, reassigned = 0, skipped = 0;
  for (const r of sheet.rows){
    const mid = get(r,'mid').replace(/\.0$/, '');
    const addr = get(r,'addr');
    if (!mid || !addr){ skipped++; continue; }
    const fields = {
      name: get(r,'name') || mid, address: addr,
      district: get(r,'district'), area: get(r,'area'),
      industry: get(r,'industry'), business: get(r,'business'), product: get(r,'product'),
      batch: get(r,'batch'), file: fileName,
    };
    const xPhone = get(r,'phone'), xHours = get(r,'hours');
    let m = S.merchants[mid];
    if (!m){
      m = S.merchants[mid] = { mid, ...fields, status:'pending', history:[], addedAt: Date.now() };
      S.order.push(mid); added++;
    } else {
      if (m.address !== addr){ delete m.lat; delete m.lng; m.geo = null; m.lookedUp = false; }
      Object.assign(m, fields);
      if (!seenFile && m.status !== 'pending'){ m.status = 'pending'; m.failReason = null; reassigned++; }
      else updated++;
    }
    if (xPhone) m.phone = xPhone;
    if (xHours) m.manualHours = xHours;
  }
  S.imports.push({ file: fileName, at: Date.now(), count: sheet.rows.length });
  save();
  return { added, updated, reassigned, skipped };
}

$('#fileInput').addEventListener('change', async e => {
  const files = [...e.target.files]; e.target.value = '';
  const log = [];
  for (const f of files){
    try {
      const sheets = await readWorkbook(f);
      if (!sheets.length){ log.push(`${f.name}：搵唔到資料`); continue; }
      for (const sh of sheets){
        const map = await mappingDialog(f.name, sh);
        if (!map) continue;
        const r = importRows(f.name, sh, map);
        log.push(`${f.name}（${sh.name}）：新增 ${r.added}，更新 ${r.updated}` +
          (r.reassigned ? `，之前做過再派 ${r.reassigned}（會顯示上次結果）` : '') +
          (r.skipped ? `，略過 ${r.skipped} 行（冇MID或地址）` : ''));
      }
    } catch(err){ console.error(err); log.push(`${f.name}：讀唔到（${err.message}）`); }
  }
  $('#importLog').innerHTML = log.map(esc).join('<br>');
  renderAll();
  const need = allM().filter(m => !m.lookedUp).length;
  if (need) toast(`有 ${need} 間未查地圖資料，撳「開始查」`);
});

/* ---------- geocoding ---------- */
function findKey(obj, key){
  if (!obj || typeof obj !== 'object') return undefined;
  if (key in obj) return obj[key];
  for (const v of Object.values(obj)){ const r = findKey(v, key); if (r !== undefined) return r; }
}
async function alsLookup(q){
  const url = 'https://www.als.gov.hk/lookup?n=1&q=' + encodeURIComponent(q);
  const r = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error('ALS ' + r.status);
  const j = await r.json();
  const s = j.SuggestedAddress && j.SuggestedAddress[0];
  if (!s) return null;
  const lat = parseFloat(findKey(s, 'Latitude')), lng = parseFloat(findKey(s, 'Longitude'));
  const score = parseFloat(findKey(s, 'Score'));
  if (!isFinite(lat) || !isFinite(lng)) return null;
  return { lat, lng, score };
}
function cleanAddr(a){
  return a.replace(/^香港/, '').replace(/\s+/g, '');
}

async function lookupMerchant(m){
  let als = null, err = null;
  try { als = await alsLookup(cleanAddr(m.address)); } catch(e){ err = e; }
  if (als){ m.lat = als.lat; m.lng = als.lng; m.geo = 'als'; }
  m.lookedUp = true; m.lookupErr = als ? null : (err ? err.message : '搵唔到');
}

let lookupBusy = false;
async function runLookup(list){
  if (lookupBusy) return;
  if (!list.length){ toast('冇需要查嘅鋪'); return; }
  lookupBusy = true;
  const bar = $('#lookupBar'), txt = $('#lookupText'), box = $('#lookupProgress');
  box.classList.remove('hidden');
  let done = 0, i = 0;
  const upd = () => { bar.style.width = (done/list.length*100) + '%'; txt.textContent = `${done} / ${list.length}`; };
  upd();
  const worker = async () => {
    while (i < list.length){
      const m = list[i++];
      try { await lookupMerchant(m); } catch(e){ console.warn(e); }
      done++; upd();
      if (done % 10 === 0) save();
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  save(); lookupBusy = false;
  setTimeout(() => box.classList.add('hidden'), 800);
  const miss = list.filter(m => !hasGeo(m)).length;
  toast(miss ? `查完，${miss} 間地圖搵唔到，可以喺總覽改地址` : '全部查完');
  renderAll();
}
$('#btnLookup').onclick = () => runLookup(allM().filter(m => !m.lookedUp));
$('#btnLookupRetry').onclick = () => runLookup(allM().filter(m => !hasGeo(m)));

async function geocodeText(q){
  try { const a = await alsLookup(cleanAddr(q)); if (a) return { lat: a.lat, lng: a.lng }; } catch(e){}
  return null;
}

/* ---------- opening hours ---------- */
function parseManualHours(s){
  const out = [];
  String(s).replace(/[：]/g, ':').replace(/[–—~至到]/g, '-').split(/[,，;、\/]/).forEach(part => {
    const m = /(\d{1,2}:?\d{2})\s*-\s*(\d{1,2}:?\d{2})/.exec(part);
    if (m){ const a = parseHM(m[1]), b = parseHM(m[2]); if (a != null && b != null) out.push([a, b <= a ? b + 1440 : b]); }
  });
  return out.length ? out : null;
}
// 回傳當日營業時段 [[開,收],...]（分鐘）；null = 唔知（當全日開）；[] = 當日唔開
// Excel 有營業時間欄先會有；冇就用估計
function knownWindows(m, date){
  if (m.manualHours){ const w = parseManualHours(m.manualHours); if (w) return w; }
  return null;
}
// ---- 公眾假期（1823 政府資料）----
const HOLIDAYS = {
  '2026-01-01':'一月一日','2026-02-17':'農曆年初一','2026-02-18':'農曆年初二','2026-02-19':'農曆年初三',
  '2026-04-03':'耶穌受難節','2026-04-04':'耶穌受難節翌日','2026-04-06':'清明節翌日','2026-04-07':'復活節星期一翌日',
  '2026-05-01':'勞動節','2026-05-25':'佛誕翌日','2026-06-19':'端午節','2026-07-01':'回歸紀念日',
  '2026-09-26':'中秋節翌日','2026-10-01':'國慶日','2026-10-19':'重陽節翌日','2026-12-25':'聖誕節','2026-12-26':'聖誕節後第一個周日',
  '2027-01-01':'一月一日','2027-02-06':'農曆年初一','2027-02-08':'農曆年初三','2027-02-09':'農曆年初四',
  '2027-03-26':'耶穌受難節','2027-03-27':'耶穌受難節翌日','2027-03-29':'復活節星期一','2027-04-05':'清明節',
  '2027-05-01':'勞動節','2027-05-13':'佛誕','2027-06-09':'端午節','2027-07-01':'回歸紀念日',
  '2027-09-16':'中秋節翌日','2027-10-01':'國慶日','2027-10-08':'重陽節','2027-12-25':'聖誕節','2027-12-27':'聖誕節後第一個周日',
};
const holidayOf = date => HOLIDAYS[date] || null;
const isRestDay = date => wdOf(date) === 0 || !!holidayOf(date);

// ---- 冇營業時間時，按行業同地址估 ----
const UPPER_FLOOR = /(\d+\s*(樓|字樓|\/F|F\b)|室|單位)/i;
const GROUND = /(地下|地舖|地鋪|地庫|G\/F)/i;
const INDUSTRIAL = /(工業|工廠|工貿|廠廈|貨倉|倉庫|INDUSTRIAL|FACTORY)/i;
function guessProfile(m){
  const cat = `${m.industry || ''} ${m.business || ''} ${m.product || ''}`;
  const addr = m.address || '';
  if (INDUSTRIAL.test(addr) && UPPER_FLOOR.test(addr) && !GROUND.test(addr))
    return { label:'工廈辦公時間', wk:[[600,1080]], sat:[[600,780]], rest:[], risky:'工廈樓上單位，成日冇人喺度' };
  if (/醫療|中醫|診所|牙科|物理治療/.test(cat))
    return { label:'診所時間', wk:[[570,780],[900,1140]], sat:[[570,780]], rest:[] };
  if (/教育|補習|學校|學院|教育中心|興趣班/.test(cat))
    return { label:'補習社時間', wk:[[840,1200]], sat:[[600,1080]], rest:[[600,1080]] };
  if (/餐飲|餐廳|小食|茶餐廳|快餐|酒樓|甜品|飲品|咖啡/.test(cat))
    return { label:'食肆時間', wk:[[660,1290]], sat:[[660,1290]], rest:[[660,1290]] };
  if (UPPER_FLOOR.test(addr) && !GROUND.test(addr))
    return { label:'樓上鋪時間', wk:[[720,1200]], sat:[[720,1200]], rest:[[720,1200]] };
  return { label:'一般鋪頭時間', wk:[[660,1200]], sat:[[660,1200]], rest:[[660,1200]] };
}
function guessWindows(m, date){
  const g = guessProfile(m);
  if (isRestDay(date)) return g.rest;
  return wdOf(date) === 6 ? g.sat : g.wk;
}
function hoursSrc(m){
  return (m.manualHours && parseManualHours(m.manualHours)) ? 'excel' : 'guess';
}
// 規劃用：有真營業時間用真嘅，冇就用估計
function windowsFor(m, date){
  return knownWindows(m, date);   // 估計時間只用嚟寫「今日注意」，唔再限制排路線
}
const fmtWins = w => w.length ? w.map(x => `${fmtMin(x[0])}–${fmtMin(x[1])}`).join(', ') : '休息';

function notOpenTries(m){ return (m.history || []).filter(x => x.status === 'retry'); }

function hoursText(m, date){
  return m.manualHours || '';
}

/* ---------- travel model ---------- */
function travelMin(a, b, mode){
  const d = distM(a, b) / 1000;
  if (d < 0.03) return 1;
  const walk = d * 1.3 / 4.5 * 60;
  if (mode === 'walk') return walk;
  return d <= 1.2 ? walk : Math.min(walk, 10 + d * 1.3 / 20 * 60);
}

/* ---------- planner ---------- */
// 計某間鋪喺 t 時到達後幾時可以開始做；回 null 表示做唔到
function slotFor(m, date, arrive, dwell, dayEnd){
  const w = windowsFor(m, date);
  let start = arrive, close = Infinity;
  if (w){
    const win = w.find(x => x[1] >= arrive + dwell);
    if (!win) return null;
    start = Math.max(arrive, win[0]); close = win[1];
    if (start - arrive > MAX_WAIT || start + dwell > close) return null;
  }
  if (start + dwell > dayEnd) return null;
  return { start, close };
}
function simulate(route, day, opts){
  let pos = day.from, t = day.fromMin, pen = 0;
  const stops = [];
  for (const mid of route){
    const m = M(mid);
    const tr = travelMin(pos, m, opts.mode);
    const s = slotFor(m, day.date, t + tr, opts.dwell, day.endMin);
    if (!s) return { ok:false };
    stops.push({ mid, travel: tr, arrive: t + tr, start: s.start, leave: s.start + opts.dwell });
    for (const x of notOpenTries(m)){
      const d = new Date(x.at), tm = d.getHours()*60 + d.getMinutes();
      if (d.getDay() === wdOf(day.date) && Math.abs(tm - s.start) <= 90) pen += 40;
    }
    t = s.start + opts.dwell; pos = m;
  }
  return { ok:true, stops, end: t, cost: t + pen };
}
// 附近嘅鋪（同一幢／隔籬）當一組，一次過去哂
// 80 米內，或者地址係同一幢大廈／商場（600 米內，防止地址落點有偏差），都當同一組
const GROUP_M = 80, SAME_BLD_M = 600;
const REGION_RE = /^(新界|九龍|香港|荃灣區|荃灣|葵涌|葵芳|葵興|大窩口|青衣|長沙灣|深水埗|荔枝角|美孚|馬灣)/;
const BLD_RE = /([A-Z0-9\u4e00-\u9fff]{2,10}?(?:工業大廈|工業中心|工廠大廈|中心|大廈|廣場|商場|花園|大樓|新天地|匯|PLAZA|PLACE|TOWER|MEGA|MIDTOWN))/;
const GENERIC_RE = /^(?:工業|工廠)?(?:中心|大廈|廣場|商場|花園|大樓|新邨|新村|新天地)/;
function bldKey(addr){
  let a = String(addr || '').replace(/\s+/g, '').toUpperCase().replace(/滙/g, '匯').replace(/厦/g, '廈').replace(/鋪/g, '舖');
  a = a.replace(/^.*?(?:街|道|路|里|圍|坊|徑|段)\d+[A-Z]?(?:(?:至|及|-)\d+[A-Z]?)*號/, '');
  for (let k = 0; k < 4; k++){
    const b = a.replace(REGION_RE, '').replace(/^[\u4e00-\u9fff]{1,4}(?:街|道|路)(?=[\u4e00-\u9fffA-Z])/, '');
    if (b === a || GENERIC_RE.test(b)) break;   // 「荃灣中心」唔好刪剩「中心」
    a = b;
  }
  const m = a.match(BLD_RE);
  return m && m[1].length >= 3 && !GENERIC_RE.test(m[1]) ? m[1] : '';
}
const BK = new Map();
const bkOf = addr => BK.has(addr) ? BK.get(addr) : (BK.set(addr, bldKey(addr)), BK.get(addr));
function sameSpot(a, b){
  const d = distM(a, b);
  if (d <= GROUP_M) return true;
  if (d > SAME_BLD_M) return false;
  const ka = bkOf(a.address), kb = bkOf(b.address);
  return !!ka && ka === kb;
}
function unionGroups(list, join){
  const par = list.map((_, i) => i);
  const f = i => par[i] === i ? i : (par[i] = f(par[i]));
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++)
    if (f(i) !== f(j) && join(list[i], list[j])) par[f(i)] = f(j);
  return list.map((_, i) => f(i));
}
function clusterOf(list){
  const pts = list.filter(hasGeo), root = unionGroups(pts, sameSpot), cid = new Map();
  pts.forEach((m, i) => cid.set(m.mid, root[i] + 1));
  return cid;
}
function contiguous(route, cl){
  if (!cl) return true;
  const seen = new Set(); let prev = null;
  for (const mid of route){
    const c = cl.get(mid);
    if (c !== prev){ if (seen.has(c)) return false; seen.add(c); prev = c; }
  }
  return true;
}
// 將一間鋪插入最慳時間嘅位置；冇位就放最尾
function insertBest(route, mid, day, opts){
  let best = null;
  for (let k = 0; k <= route.length; k++){
    const r = route.slice(); r.splice(k, 0, mid);
    const sim = simulate(r, day, opts);
    if (sim.ok && (!best || sim.cost < best.cost)) best = { r, cost: sim.cost };
  }
  if (best) return best.r;
  let near = -1, nd = Infinity;                      // 時間唔夠：放喺最近嗰間後面
  route.forEach((x, k) => { const dd = distM(M(x), M(mid)); if (dd < nd){ nd = dd; near = k; } });
  const r = route.slice(); r.splice(near + 1, 0, mid); return r;
}
const isOpenTask = m => m && (m.status === 'pending' || m.status === 'retry');
const resOf = (d, mid) => (d.res || (d.res = {}))[mid];
function plannable(){ return allM().filter(m => (m.status === 'pending' || m.status === 'retry') && hasGeo(m)); }

// ---- 排法：先畫一條全程最順路線，按次序切開日子；附近嘅鋪永遠連埋一齊 ----
function optPath(start, ms){
  const n = ms.length;
  if (n < 2) return ms.slice();
  const pts = [start, ...ms];
  const D = pts.map(a => pts.map(b => distM(a, b)));
  // 最近鄰居起步
  const used = new Array(n + 1).fill(false); used[0] = true;
  const r = [0];
  for (let k = 0; k < n; k++){
    const last = r[r.length - 1]; let bi = -1, bd = Infinity;
    for (let i = 1; i <= n; i++) if (!used[i] && D[last][i] < bd){ bd = D[last][i]; bi = i; }
    used[bi] = true; r.push(bi);
  }
  for (let round = 0; round < 8; round++){
    let changed = false;
    // 2-opt（起點固定，終點唔使返轉頭）
    for (let guard = 0, imp = true; imp && guard < 60; guard++){
      imp = false;
      for (let i = 1; i < n; i++){
        for (let j = i + 1; j <= n; j++){
          const a = r[i-1], b = r[i], c = r[j], d = j < n ? r[j+1] : -1;
          const before = D[a][b] + (d >= 0 ? D[c][d] : 0);
          const after = D[a][c] + (d >= 0 ? D[b][d] : 0);
          if (after < before - 0.5){
            for (let x = i, y = j; x < y; x++, y--){ const t = r[x]; r[x] = r[y]; r[y] = t; }
            imp = true; changed = true;
          }
        }
      }
    }
    // or-opt：搬 1–3 間去更好嘅位置（用差額計，快好多）
    const dd = (x, y) => (x < 0 || y < 0) ? 0 : D[x][y];
    for (let L = 1; L <= 3; L++){
      for (let i = 1; i + L - 1 <= n; i++){
        const pIdx = r[i-1], qIdx = i + L <= n ? r[i+L] : -1;
        const s0 = r[i], sL = r[i+L-1];
        const gain = D[pIdx][s0] + dd(sL, qIdx) - dd(pIdx, qIdx);
        let best = null;
        for (let k = 0; k <= n; k++){            // 插喺 r[k] 後面（k 係原本位置，跳過段本身同佢前一格）
          if (k >= i - 1 && k <= i + L - 1) continue;
          const u = r[k], v = k + 1 <= n ? r[k+1] : -1;
          for (const rev of [false, true]){
            const a1 = rev ? sL : s0, b1 = rev ? s0 : sL;
            const delta = D[u][a1] + dd(b1, v) - dd(u, v) - gain;
            if (delta < -0.5 && (!best || delta < best.delta)) best = { k, rev, delta };
          }
        }
        if (best){
          const seg = r.splice(i, L); if (best.rev) seg.reverse();
          const at = best.k < i ? best.k + 1 : best.k + 1 - L;
          r.splice(at, 0, ...seg); changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return r.slice(1).map(i => ms[i - 1]);
}
// 將同一組（80 米內）嘅鋪連埋一齊，組入面再順路排
function groupBlocks(order, cl){
  const byC = new Map();
  order.forEach(m => { const c = cl.get(m.mid) ?? ('x' + m.mid); if (!byC.has(c)) byC.set(c, []); byC.get(c).push(m); });
  const out = [], seen = new Set();
  for (const m of order){
    const c = cl.get(m.mid) ?? ('x' + m.mid);
    if (seen.has(c)) continue; seen.add(c);
    out.push(byC.get(c));
  }
  return out;
}
const AREA_M = 200;
function areasOf(list, T, cl){
  // 200 米內連住嘅鋪，或者同一組（同一幢）嘅鋪，一定同一區
  const root = unionGroups(list, (a, b) => distM(a, b) <= T || (cl && cl.get(a.mid) === cl.get(b.mid)));
  const g = new Map(); list.forEach((m, i) => { const c = root[i]; if (!g.has(c)) g.set(c, []); g.get(c).push(m); });
  return [...g.values()];
}
function pathEnd(from, fromMin, ms, opts){
  let pos = from, t = fromMin;
  for (const m of ms){ t += travelMin(pos, m, opts.mode) + opts.dwell; pos = m; }
  return t;
}
function replan(){
  const P = S.plan; if (!P) return { placed:0, unplaced:0 };
  const opts = P.settings, today = todayStr(), now = nowMin();
  const doneSet = new Set();
  // 手動調整過次序嘅日子：保留原本次序（除咗已做／下次再去嘅）
  const lockedOf = new Map();
  for (const d of P.days){
    if (!d.locked) continue;
    const skip = new Set(d.skip || []);
    lockedOf.set(d, d.stops.filter(mid => !resOf(d, mid) && isOpenTask(M(mid)) && hasGeo(M(mid)) && !skip.has(mid)));
  }
  for (const d of P.days){
    d.stops = d.stops.filter(mid => M(mid) && resOf(d, mid));
    d.stops.forEach(x => doneSet.add(x));
  }
  const usable = P.days.filter(d => !d.closed && (d.date > today || (d.date === today && now < d.endMin - opts.dwell)));
  let cands = plannable();
  const cl = clusterOf(cands);
  // 手動加入咗某日嘅鋪（地圖灰點撳「加入路線」）
  const pinOf = new Map(), pinned = new Set();
  for (const d of usable){
    if (lockedOf.has(d)) continue;
    const skip = new Set(d.skip || []);
    const list = (d.pin || []).filter(mid => isOpenTask(M(mid)) && hasGeo(M(mid)) && !skip.has(mid) && !pinned.has(mid));
    d.pin = list; list.forEach(x => pinned.add(x)); pinOf.set(d, list);
  }
  cands = cands.filter(m => !pinned.has(m.mid));
  const lockedMids = new Set(); usable.forEach(d => (lockedOf.get(d) || []).forEach(x => lockedMids.add(x)));
  cands = cands.filter(m => !lockedMids.has(m.mid));
  const plans = [];
  const free = usable.filter(d => !lockedOf.has(d));
  usable.forEach(d => {
    if (!lockedOf.has(d)) return;
    plans.push({ d, day: { date: d.date, from: d.planFrom || d.start, fromMin: d.planFromMin ?? d.startMin, endMin: d.endMin, skip: new Set(d.skip || []) }, route: lockedOf.get(d), locked: true });
  });
  // 1) 將鋪分成「區」：200 米內連住嘅鋪當同一區，盡量一日做晒一區
  // 2) 區嘅次序跟最順路線；3) 每日再排一次最順路，同幢／隔籬（80 米內）嘅連埋
  let queue = [];
  if (free.length && cands.length){
    const areas = areasOf(cands, AREA_M, cl);
    const cent = areas.map((ar, i) => ({ mid: 'A' + i, i,
      lat: ar.reduce((t, m) => t + m.lat, 0) / ar.length, lng: ar.reduce((t, m) => t + m.lng, 0) / ar.length }));
    queue = optPath(free[0].start, cent).map(c => groupBlocks(optPath(free[0].start, areas[c.i]), cl));
  }
  free.forEach((d, i) => {
    let from = d.start, fromMin = d.startMin;
    if (d.date === today){
      fromMin = Math.max(d.startMin, now);
      const last = d.stops.map(M).filter(m => m && m.visitedAt && hasGeo(m)).sort((a,b) => a.visitedAt - b.visitedAt).pop();
      if (last) from = { lat: last.lat, lng: last.lng };
    }
    const day = { date: d.date, from, fromMin, endMin: d.endMin, skip: new Set(d.skip || []), cl };
    const allowed = m => !day.skip.has(m.mid) && !(m.status === 'retry' && m.lastTryDate === d.date);
    const pins = (pinOf.get(d) || []).map(M);
    const left = free.length - i, last = left === 1;
    const remaining = queue.reduce((n, ar) => n + ar.flat().length, 0) + pins.length;
    const target = opts.balance ? Math.ceil(remaining / left) : Infinity;
    const fits = list => pathEnd(from, fromMin, optPath(from, list), opts) <= d.endMin;
    let take = pins.slice(); const deferred = [];
    while (queue.length){
      const ar = queue[0].map(bl => bl.filter(allowed)).filter(bl => bl.length);
      const no = queue[0].flat().filter(m => !allowed(m));
      const sz = ar.flat().length;
      if (!sz){ queue.shift(); if (no.length) deferred.push([no]); continue; }
      const timeOK = fits(take.concat(ar.flat()));
      const balOK = take.length === 0 || take.length + sz <= target * 1.25 || last;
      if (timeOK && balOK){ take = take.concat(ar.flat()); queue.shift(); if (no.length) deferred.push([no]); continue; }
      if (take.length >= target * 0.75) break;
      // 成區放唔落：由區嘅開頭攞，攞到時間或者數量夠為止，其餘留畀之後
      const rest = [];
      for (const bl of ar){
        if (!rest.length && (take.length === 0 || (take.length + bl.length <= Math.max(target, 1) * 1.1 && fits(take.concat(bl))))) take = take.concat(bl);
        else rest.push(bl);
      }
      queue.shift();
      if (rest.length) queue.unshift(rest);
      if (no.length) deferred.push([no]);
      break;
    }
    queue = deferred.concat(queue);
    let route = groupBlocks(optPath(from, take), cl).flat();
    const pinSet = new Set(pins.map(m => m.mid));
    while (route.length && pathEnd(from, fromMin, route, opts) > d.endMin){
      let k = route.length - 1; while (k >= 0 && pinSet.has(route[k].mid)) k--;
      if (k < 0) break;
      const c = cl.get(route[k].mid);
      const back = route.filter(m => !pinSet.has(m.mid) && cl.get(m.mid) === c);
      route = route.filter(m => !back.includes(m));
      queue.unshift([back]);
    }
    plans.push({ d, day, route: route.map(m => m.mid) });
  });
  cands = queue.flat(2);
  let placed = 0;
  for (const pl of plans){
    pl.d.stops = pl.d.stops.concat(pl.route);
    pl.d.planFrom = pl.day.from; pl.d.planFromMin = pl.day.fromMin;
    placed += pl.route.length;
  }
  P.unplaced = cands.map(m => m.mid);
  P.updatedAt = Date.now();
  save();
  return { placed, unplaced: cands.length, usable: usable.length };
}

// 打開 app 時：過咗日子仲未 tick 嘅自動排去之後
function carryOver(){
  const P = S.plan; if (!P) return;
  const today = todayStr();
  let late = 0;
  for (const d of P.days){
    if (d.date < today && !d.closed){
      late += d.stops.filter(mid => !resOf(d, mid) && isOpenTask(M(mid))).length;
      d.closed = true;
    }
  }
  if (!late) return;
  const r = replan();
  const b = $('#banner');
  b.innerHTML = r.usable
    ? `之前有 <b>${late}</b> 間未做，已自動排入之後嘅日子。` + (r.unplaced ? `仲有 ${r.unplaced} 間排唔落，可以喺「設定」加日子。` : '')
    : `之前有 <b>${late}</b> 間未做，但已經冇之後嘅日子，去「設定」排新日子就會自動放返入去。`;
  b.classList.remove('hidden');
}

/* ---------- setup: days ---------- */
function draft(){
  if (S.draft && !MODE_GMAPS[S.draft.mode]) S.draft.mode = 'walk';
  if (S.plan && !MODE_GMAPS[S.plan.settings.mode]) S.plan.settings.mode = 'walk';
  if (!S.draft) S.draft = { mode: 'walk', dwell: CFG.DEFAULT_DWELL_MIN || 5, balance: true, rows: [] };
  const D = S.draft;
  // 舊版（連續日子）轉做逐日揀
  if (D.startDate){ D.rows.forEach((r, i) => { if (!r.date) r.date = addDays(D.startDate, i); }); delete D.startDate; delete D.numDays; }
  D.rows = D.rows.filter(r => r.date);
  if (!D.rows.length) D.rows.push(newRow(nextWorkday(todayStr(), true)));
  D.rows.sort((a, b) => a.date.localeCompare(b.date));
  return D;
}
function nextWorkday(date, inclusive){
  let d = inclusive ? date : addDays(date, 1);
  while (isRestDay(d)) d = addDays(d, 1);
  return d;
}
function newRow(date, like){
  return { date, start: like ? like.start : '10:00', end: like ? like.end : '18:00', addr: '', loc: null };
}
function toggleDate(date){
  const D = draft();
  const i = D.rows.findIndex(r => r.date === date);
  if (i >= 0){
    if (D.rows.length === 1){ toast('最少要揀一日'); return; }
    const gone = D.rows.splice(i, 1)[0];
    // 如果第一日被拎走，佢個出發地址交畀下一日
    if (i === 0 && D.rows[0] && !D.rows[0].addr && gone.addr){ D.rows[0].addr = gone.addr; D.rows[0].loc = gone.loc; }
  } else {
    const prev = [...D.rows].reverse().find(r => r.date < date) || D.rows[0];
    D.rows.push(newRow(date, prev));
  }
  save(); renderSetup();
}
function renderSetup(){
  const D = draft();
  const picked = new Set(D.rows.map(r => r.date));
  const t0 = todayStr();
  const chips = Array.from({ length: 21 }, (_, i) => addDays(t0, i));
  D.rows.forEach(r => { if (!chips.includes(r.date)) chips.push(r.date); });
  chips.sort();
  $('#dateChips').innerHTML = chips.map(dt => {
    const d = parseDate(dt), rest = isRestDay(dt);
    return `<button class="chip ${picked.has(dt) ? 'on' : ''} ${rest ? 'rest' : ''}" data-date="${dt}" title="${esc(holidayOf(dt) || '')}">
      <span class="wd">${dt === t0 ? '今日' : '星期' + WEEK[d.getDay()]}</span><span class="dm">${d.getMonth()+1}/${d.getDate()}</span>${holidayOf(dt) ? '<span class="hd">假</span>' : ''}</button>`;
  }).join('');
  $('#mode').value = D.mode; $('#dwell').value = D.dwell; $('#balance').checked = D.balance;
  $('#dayRows').innerHTML = D.rows.map((r, i) => {
    const date = r.date;
    return `<div class="day-row" data-i="${i}">
      <div class="row between"><div class="t">第 ${i+1} 日 · ${dateLabel(date)}${holidayOf(date) ? ` <span class="hol">${esc(holidayOf(date))}</span>` : (wdOf(date) === 0 ? ' <span class="hol">星期日</span>' : '')}</div>
        <button class="iconbtn" data-act="rmdate" data-date="${date}" title="唔做呢日">✕</button></div>
      <div class="grid3">
        <label>開始<input type="time" data-f="start" value="${esc(r.start)}"></label>
        <label>收工<input type="time" data-f="end" value="${esc(r.end)}"></label>
      </div>
      <div class="addr">
        <input type="text" data-f="addr" placeholder="${i ? '出發地址（留空 = 同上一日）' : '出發地址，例如 荔枝角站'}" value="${esc(r.addr)}">
        <button class="btn sm" data-act="gps" data-i="${i}" title="用我而家位置">📍</button>
      </div>
      ${r.loc && r.addr ? `<div class="geo-ok">✓ 已定位</div>` : (r.addr && r.tried ? `<div class="geo-bad">搵唔到呢個地址，試吓寫詳細啲</div>` : '')}
    </div>`;
  }).join('');
  const all = allM(), looked = all.filter(m => m.lookedUp).length, geo = all.filter(hasGeo).length;
  $('#lookupInfo').innerHTML = all.length
    ? `共 ${all.length} 間：已查 ${looked}，地圖有位置 ${geo}`
    : '未有資料，請先上載 Excel。';
}
$('#dateChips').addEventListener('click', e => { const b = e.target.closest('[data-date]'); if (b) toggleDate(b.dataset.date); });
$('#btnAddDate').onclick = () => {
  const v = $('#extraDate').value; if (!v){ toast('揀一個日子先'); return; }
  if (draft().rows.some(r => r.date === v)){ toast('已經揀咗呢日'); return; }
  toggleDate(v); $('#extraDate').value = '';
};
['mode','dwell','balance'].forEach(id => {
  $('#'+id).addEventListener('change', e => {
    const D = draft();
    D[id] = e.target.type === 'checkbox' ? e.target.checked : (e.target.type === 'number' ? +e.target.value : e.target.value);
    save(); renderSetup();
  });
});
$('#dayRows').addEventListener('change', e => {
  const row = e.target.closest('.day-row'); if (!row) return;
  const r = draft().rows[+row.dataset.i], f = e.target.dataset.f;
  r[f] = e.target.value;
  if (f === 'addr'){ r.loc = null; r.tried = false; }
  save();
});

$('#btnPlan').onclick = async () => {
  const D = draft();
  const btn = $('#btnPlan'); btn.disabled = true; btn.textContent = '排緊…';
  try {
    if (!plannable().length && !allM().length){ toast('未有鋪，先上載 Excel'); return; }
    // 定位出發點
    for (let i = 0; i < D.rows.length; i++){
      const r = D.rows[i];
      if (!r.addr && i > 0){ const p = D.rows[i-1]; r.useAddr = p.useAddr || p.addr; r.loc = p.loc; continue; }
      r.useAddr = r.addr;
      if (!r.addr){ r.loc = null; continue; }
      if (!r.loc){ r.loc = await geocodeText(r.addr); r.tried = true; }
    }
    const bad = D.rows.findIndex(r => !r.loc);
    if (bad >= 0){ save(); renderSetup(); toast(`第 ${bad+1} 日出發地址未定位到`); return; }
    for (const r of D.rows){
      const s = parseHM(r.start), e = parseHM(r.end);
      if (s == null || e == null || e <= s){ toast('檢查吓開始／收工時間'); return; }
    }
    const old = S.plan;
    const keepDays = old ? old.days.filter(d => d.stops.some(mid => M(mid) && resOf(d, mid))) : [];
    const newDays = D.rows.map((r, i) => ({
      date: r.date, startMin: parseHM(r.start), endMin: parseHM(r.end),
      startText: r.useAddr, start: r.loc, stops: [], res: {}, closed: false }));
    // 同一日嘅已 tick 記錄要保留
    for (const nd of newDays){
      const k = keepDays.find(d => d.date === nd.date);
      if (k){ nd.stops = k.stops.filter(mid => M(mid) && resOf(k, mid)); nd.res = k.res; }
    }
    const history = keepDays.filter(k => !newDays.some(nd => nd.date === k.date)).map(k => ({ ...k, closed: true }));
    S.plan = { settings: { mode: D.mode, dwell: Math.max(1, +D.dwell || 5), balance: D.balance },
      days: history.concat(newDays).sort((a,b) => a.date.localeCompare(b.date)), unplaced: [], createdAt: Date.now() };
    const r = replan();
    $('#banner').classList.add('hidden');
    const nogeo = allM().filter(m => (m.status === 'pending' || m.status === 'retry') && !hasGeo(m)).length;
    toast(`排好 ${r.placed} 間` + (r.unplaced ? `，${r.unplaced} 間排唔落（時間唔夠／唔開門）` : '') + (nogeo ? `，${nogeo} 間未有地圖位置` : ''), 3500);
    routeDay = (S.plan.days.find(d => d.date >= todayStr() && !d.closed) || S.plan.days[0]).date;
    renderAll(); show('route');
  } finally { btn.disabled = false; btn.textContent = 'AI 排路線'; }
};

/* ---------- route view ---------- */
let routeDay = null;
function scheduleFor(d){
  const P = S.plan, opts = P.settings;
  const done = d.stops.filter(mid => M(mid) && resOf(d, mid));
  const todo = d.stops.filter(mid => !resOf(d, mid) && isOpenTask(M(mid)));
  const from = d.planFrom || d.start, fromMin = d.planFromMin ?? d.startMin;
  // 由規劃起點順住計時間
  let pos = from, t = fromMin; const eta = {};
  for (const mid of todo){
    const m = M(mid); if (!hasGeo(m)) continue;
    const tr = travelMin(pos, m, opts.mode);
    const s = slotFor(m, d.date, t + tr, opts.dwell, 9999) || { start: t + tr };
    eta[mid] = { travel: tr, start: s.start, wait: s.start - (t + tr) };
    t = s.start + opts.dwell; pos = m;
  }
  return { done, todo, eta, end: t };
}
function stopCard(m, idx, d, info){
  const res = resOf(d, m.mid);
  const st = res ? res.status : 'pending';
  const h = hoursText(m, d.date);
  const mode = S.plan.settings.mode;
  const prev = (m.history || []).filter(x => !res || x.at !== res.at).slice(-1)[0];
  const lastTxt = prev ? `上次（${prev.date}）：${STATUS_TEXT[prev.status]}${prev.reasonText ? '·' + prev.reasonText : ''}` : '';
  const warn = [];
  if (info && info.wait > 1) warn.push(`要等 ${Math.round(info.wait)} 分鐘先開門`);
  const at = res ? new Date(res.at) : null;
  return `<div class="stop ${st}" data-mid="${esc(m.mid)}">
    <div class="numcol"><div class="num">${st === 'pending' ? idx : (st === 'success' ? '✓' : '✗')}</div>
      ${st === 'pending' && info && !d.closed ? `<button class="mv" data-act="up" data-mid="${esc(m.mid)}" data-day="${d.date}" ${info.first ? 'disabled' : ''} aria-label="上移">▲</button><button class="mv" data-act="down" data-mid="${esc(m.mid)}" data-day="${d.date}" ${info.last ? 'disabled' : ''} aria-label="下移">▼</button>` : ''}</div>
    <div class="body">
      ${info ? `<div class="eta">約 ${fmtMin(info.start)} 到 · 行 ${Math.round(info.travel)} 分鐘</div>` : ''}
      <div class="name">${esc(m.name)}</div>
      <div class="meta">MID <b>${esc(m.mid)}</b>${m.business ? ` · ${esc(m.business)}` : ''}</div>
      <div class="meta">${esc(m.address)}</div>
      ${h || m.phone ? `<div class="meta">${h ? `營業：<b>${esc(h)}</b>` : ''}${h && m.phone ? ' · ' : ''}${m.phone ? `電話：<a href="tel:${esc(m.phone.replace(/\s/g,''))}"><b>${esc(m.phone)}</b></a>` : ''}</div>` : ''}
      ${lastTxt ? `<div class="meta">${esc(lastTxt)}</div>` : ''}
      ${warn.length ? `<div class="warn">⚠︎ ${esc(warn.join('；'))}</div>` : ''}
      ${st === 'pending' ? `<div class="actions">
          <button class="btn ok sm" data-act="ok" data-mid="${esc(m.mid)}" data-day="${d.date}">✓ 成功</button>
          <button class="btn no sm" data-act="no" data-mid="${esc(m.mid)}" data-day="${d.date}">✗ 不成功</button>
          ${hasGeo(m) ? `<a class="btn sm" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${m.lat},${m.lng}&travelmode=${MODE_GMAPS[mode]}">導航</a>` : ''}
          <button class="btn sm" data-act="later" data-mid="${esc(m.mid)}" data-day="${d.date}">下次再去</button>
          <button class="btn sm" data-act="edit" data-mid="${esc(m.mid)}">改地址</button>
        </div>`
      : `<div class="result">${STATUS_TEXT[st]}${res.reasonText ? '：' + esc(res.reasonText) : ''}${res.note ? '（' + esc(res.note) + '）' : ''} · ${fmtMin(at.getHours()*60 + at.getMinutes())}
          <button class="btn sm" data-act="undo" data-mid="${esc(m.mid)}" data-day="${d.date}" style="margin-left:6px">撤回</button></div>`}
    </div></div>`;
}
// 每日一般注意事項（唔逐間估）
function dayNotes(d, todo){
  const ms = todo.map(M).filter(Boolean), out = [];
  const hol = holidayOf(d.date), wd = wdOf(d.date);
  if (hol) out.push(`<b>${esc(hol)}（公眾假期）</b>：工廈、診所、寫字樓嘅鋪多數唔開，食肆同街鋪通常照開。`);
  else if (wd === 0) out.push('<b>星期日</b>：工廈、診所、寫字樓嘅鋪多數唔開，食肆同街鋪通常照開。');
  else if (wd === 6) out.push('<b>星期六</b>：工廈同寫字樓嘅鋪好多只開半日（大約 1 點前）。');
  const cnt = {}; ms.forEach(m => { const l = guessProfile(m).label; cnt[l] = (cnt[l] || 0) + 1; });
  const rest = isRestDay(d.date), sat = wd === 6;
  if (cnt['工廈辦公時間']) out.push(`<b>${cnt['工廈辦公時間']} 間工廈樓上</b>：` + (sat ? '星期六多數只開到 1 點左右，已經排喺上晝。' : rest ? '今日多數唔開。' : '多數 10:00–18:00 先有人，星期六日唔開，已經排喺辦公時間。') + '成日冇人喺度。');
  if (cnt['樓上鋪時間']) out.push(`<b>${cnt['樓上鋪時間']} 間樓上鋪</b>：多數中午 12 點後先開。`);
  if (cnt['診所時間']) out.push(`<b>${cnt['診所時間']} 間診所</b>：` + (sat ? '星期六多數只開上晝。' : '1–3 點多數休息，星期日唔開。'));
  if (cnt['補習社時間']) out.push(`<b>${cnt['補習社時間']} 間補習社／教育中心</b>：` + (sat || rest ? '週末大約 10 點開。' : '平日下晝 2 點後先開。'));
  if (cnt['食肆時間']) out.push(`<b>${cnt['食肆時間']} 間食肆</b>：12–2 點午市最忙，老闆未必得閒。`);
  const others = allM().filter(hasGeo);
  const far = ms.filter(m => hasGeo(m) && !others.some(o => o.mid !== m.mid && distM(o, m) <= 1500));
  if (far.length) out.push(`<b>${far.length} 間離其他鋪好遠</b>（${far.slice(0,3).map(m => esc(m.name)).join('、')}${far.length > 3 ? '…' : ''}），可能地址有錯，唔順路可以撳「下次再去」或者「改地址」。`);
  const tried = ms.filter(m => notOpenTries(m).length).length;
  if (tried) out.push(`<b>${tried} 間之前去過冇開</b>，今次已經避開上次個時段。`);
  return out;
}
function renderRoute(){
  const P = S.plan;
  if (!P || !P.days.length){
    $('#dayTabs').innerHTML = ''; $('#routeHead').innerHTML = '';
    $('#routeList').innerHTML = `<div class="empty">未排路線。去「設定」上載 Excel 再撳「AI 排路線」。</div>`;
    return;
  }
  const today = todayStr();
  if (!routeDay || !P.days.some(d => d.date === routeDay)) routeDay = (P.days.find(d => d.date >= today && !d.closed) || P.days[P.days.length-1]).date;
  $('#dayTabs').innerHTML = P.days.map(d => {
    const n = d.stops.length, ok = d.stops.filter(x => M(x) && resOf(d, x)).length;
    return `<button data-day="${d.date}" class="${d.date === routeDay ? 'active' : ''} ${d.closed ? 'past' : ''}">${d.date === today ? '今日 ' : ''}${dateLabel(d.date)} · ${ok}/${n}</button>`;
  }).join('');
  const d = P.days.find(x => x.date === routeDay);
  const sch = scheduleFor(d);
  const mode = P.settings.mode;
  const nextStops = sch.todo.map(M).filter(hasGeo).slice(0, 9);
  let gmLink = '';
  if (nextStops.length){
    const dest = nextStops[nextStops.length-1], wps = nextStops.slice(0, -1).map(m => `${m.lat},${m.lng}`).join('|');
    const origin = d.planFrom || d.start;
    gmLink = `https://www.google.com/maps/dir/?api=1&origin=${origin.lat},${origin.lng}&destination=${dest.lat},${dest.lng}${wps ? '&waypoints=' + encodeURIComponent(wps) : ''}&travelmode=${MODE_GMAPS[mode]}`;
  }
  const isActive = !d.closed && d.date >= today;
  const notes = d.closed ? [] : dayNotes(d, sch.todo);
  $('#routeHead').innerHTML = `
    <div class="big">${dateLabel(d.date)}　${fmtMin(d.startMin)}–${fmtMin(d.endMin)}</div>
    ${notes.length ? `<div class="notes"><div class="notes-t">今日注意</div><ul>${notes.map(n => `<li>${n}</li>`).join('')}</ul></div>` : ''}
    <div class="muted small">由 ${esc(d.startText || '')} 出發 · 已做 ${sch.done.length} · 未做 ${sch.todo.length}${sch.todo.length ? ` · 預計 ${fmtMin(sch.end)} 做完` : ''}${d.closed ? ' · 已收工' : ''}</div>
    ${d.locked ? `<div class="small" style="margin-top:4px;color:var(--brand);font-weight:600">✋ 次序已經手動調整過；撳「下次再去」或者收工都會保留你嘅次序</div>` : ''}
    <div class="row gap wrap" style="margin-top:8px">
      ${gmLink ? `<a class="btn sm primary" target="_blank" rel="noopener" href="${gmLink}">下 ${nextStops.length} 站開 Google Maps</a>` : ''}
      ${isActive ? `<button class="btn sm" data-act="replan">${d.locked ? '恢復 AI 排法' : '重新排程'}</button>` : ''}
      ${isActive && sch.todo.length ? `<button class="btn sm" data-act="closeday">今日收工：未做嘅排去之後</button>` : ''}
    </div>`;
  let html = '';
  const unplaced = (P.unplaced || []).map(M).filter(Boolean);
  const nogeo = allM().filter(m => (m.status === 'pending' || m.status === 'retry') && !hasGeo(m));
  if (unplaced.length) html += `<div class="unplaced">有 <b>${unplaced.length}</b> 間排唔落任何一日（時間唔夠或者嗰幾日唔開）。可以加日子、延長時間或者喺總覽睇。</div>`;
  if (nogeo.length) html += `<div class="unplaced">有 <b>${nogeo.length}</b> 間地圖搵唔到位置，未排入路線。去「總覽」揀「地圖搵唔到」改地址。</div>`;
  let idx = 0;
  html += sch.done.map(mid => stopCard(M(mid), 0, d, null)).join('');
  const nT = sch.todo.length;
  html += sch.todo.map((mid, k) => { const m = M(mid); idx++; const e = sch.eta[mid] ? { ...sch.eta[mid], first: k === 0, last: k === nT - 1 } : null; return stopCard(m, idx, d, e); }).join('');
  if (!d.stops.length) html += `<div class="empty">呢日冇排到鋪。</div>`;
  $('#routeList').innerHTML = html;
}
$('#dayTabs').addEventListener('click', e => {
  const b = e.target.closest('button[data-day]'); if (!b) return;
  routeDay = b.dataset.day; renderRoute(); if (mapObj) { $('#mapDay').value = routeDay; renderMap(); }
});

/* ---------- ticking ---------- */
// 搵返呢間鋪屬於邊一日嘅路線（未有結果嗰日）
function dayFor(mid, hint){
  const P = S.plan; if (!P) return null;
  const ok = d => d.stops.includes(mid) && !resOf(d, mid);
  if (hint){ const d = P.days.find(x => x.date === hint); if (d && ok(d)) return d; }
  const today = todayStr();
  return P.days.find(d => ok(d) && d.date === today) || P.days.find(d => ok(d) && !d.closed) || P.days.find(ok) || null;
}
function setResult(mid, status, reason, note, hint){
  const m = M(mid); if (!m) return;
  const date = todayStr(), at = Date.now();
  m.status = status;
  m.failReason = reason ? reason.k : null; m.failReasonText = reason ? reason.t : null;
  m.note = note || ''; m.visitedAt = at;
  if (status === 'retry') m.lastTryDate = date;
  const entry = { date, status, reason: m.failReason, reasonText: m.failReasonText, note: m.note, at };
  (m.history = m.history || []).push(entry);
  const d = dayFor(mid, hint);
  if (d) d.res[mid] = entry;
  save(); renderAll();
}
function undoResult(mid, dayDate){
  const m = M(mid); if (!m) return;
  const d = S.plan && S.plan.days.find(x => x.date === dayDate);
  const res = d && resOf(d, mid);
  if (res){ delete d.res[mid]; m.history = (m.history || []).filter(x => x.at !== res.at); }
  else if (m.history && m.history.length) m.history.pop();
  const last = m.history[m.history.length - 1];
  const stillOpen = last && last.status === 'retry';
  m.status = stillOpen ? 'retry' : 'pending';
  if (!stillOpen){ m.failReason = null; m.failReasonText = null; m.note = ''; m.visitedAt = null; m.lastTryDate = null; }
  else { m.failReason = last.reason; m.failReasonText = last.reasonText; m.lastTryDate = last.date; }
  save(); renderAll();
}
function addToDay(mid, date){
  const P = S.plan; if (!P) return;
  const d = P.days.find(x => x.date === date); if (!d) return;
  for (const x of P.days){
    if (x === d) continue;
    if (!resOf(x, mid)) x.stops = x.stops.filter(y => y !== mid);
    if (x.pin) x.pin = x.pin.filter(y => y !== mid);
  }
  P.unplaced = (P.unplaced || []).filter(y => y !== mid);
  d.skip = (d.skip || []).filter(y => y !== mid);
  if (d.locked){
    const done = d.stops.filter(x => resOf(d, x));
    const todo = d.stops.filter(x => !resOf(d, x) && isOpenTask(M(x)) && x !== mid);
    const day = { date: d.date, from: d.planFrom || d.start, fromMin: d.planFromMin ?? d.startMin, endMin: d.endMin };
    d.stops = done.concat(insertBest(todo, mid, day, P.settings));
  } else {
    d.pin = Array.from(new Set([...(d.pin || []), mid]));
  }
  replan();
  const sch = scheduleFor(d), k = sch.todo.indexOf(mid);
  save(); renderAll();
  toast(k >= 0 ? `已加入 ${dateLabel(d.date)} 路線（第 ${k + 1} 站）` : '加唔到入呢日');
}
function failDialog(mid, hint){
  const m = M(mid);
  let sel = null;
  openModal(`<h3>不成功：${esc(m.name)}</h3>
    <div class="choices">${FAIL_REASONS.map(r => `<button class="btn" data-r="${r.k}">${r.t}</button>`).join('')}</div>
    <label>備註（可選）<input type="text" id="failNote" placeholder="例如 老闆唔喺度"></label>
    <p class="muted small">揀「冇開」會自動排返入之後日子再去。</p>
    <div class="foot"><button class="btn" id="fdNo">取消</button><button class="btn danger" id="fdOk" disabled>確定</button></div>`);
  document.querySelectorAll('#modalBox .choices .btn').forEach(b => b.onclick = () => {
    document.querySelectorAll('#modalBox .choices .btn').forEach(x => x.classList.remove('sel'));
    b.classList.add('sel'); sel = FAIL_REASONS.find(r => r.k === b.dataset.r); $('#fdOk').disabled = false;
  });
  $('#fdNo').onclick = closeModal;
  $('#fdOk').onclick = () => {
    const note = $('#failNote').value.trim(); closeModal();
    setResult(mid, sel.k === 'not_open' ? 'retry' : 'fail', sel, note, hint);
    toast(sel.k === 'not_open' ? '已記低，下次會再排' : '已記低');
  };
}
function editDialog(mid){
  const m = M(mid);
  openModal(`<h3>改地址</h3>
    <p class="muted small">${esc(m.name)} · MID ${esc(m.mid)}</p>
    <label>地址<input id="edAddr" value="${esc(m.address)}"></label>
    <p class="muted small">改完會自動喺地圖重新落點。</p>
    <div class="foot"><button class="btn" id="edNo">取消</button><button class="btn primary" id="edOk">儲存</button></div>`);
  $('#edNo').onclick = closeModal;
  $('#edOk').onclick = async () => {
    const addr = $('#edAddr').value.trim();
    closeModal();
    if (!addr || addr === m.address) return;
    m.address = addr;
    toast('重新查緊位置…'); await lookupMerchant(m);
    toast(hasGeo(m) ? '已更新位置' : '仍然搵唔到位置，試吓寫詳細啲');
    if (hasGeo(m) && S.plan) replan();
    save(); renderAll();
  };
}

document.addEventListener('click', async e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const act = b.dataset.act, mid = b.dataset.mid, hint = b.dataset.day;
  if (act === 'ok'){ setResult(mid, 'success', null, '', hint); toast('✓ 成功'); if (mapObj) mapObj.closePopup(); }
  else if (act === 'no'){ if (mapObj) mapObj.closePopup(); failDialog(mid, hint); }
  else if (act === 'undo') undoResult(mid, hint);
  else if (act === 'edit') editDialog(mid);
  else if (act === 'add'){ if (mapObj) mapObj.closePopup(); addToDay(mid, hint); }
  else if (act === 'later'){
    const d = S.plan.days.find(x => x.date === hint); if (!d) return;
    d.pin = (d.pin || []).filter(x => x !== mid);
    d.skip = Array.from(new Set([...(d.skip || []), mid]));
    replan();
    const nd = S.plan.days.find(x => x.date !== hint && x.stops.includes(mid) && !resOf(x, mid));
    renderAll();
    toast(nd ? `已改去 ${dateLabel(nd.date)}，今日路線已重新排` : '之後冇日子排得落，去「設定」加日子');
  }
  else if (act === 'up' || act === 'down'){
    const d = S.plan.days.find(x => x.date === hint); if (!d) return;
    const done = d.stops.filter(x => resOf(d, x));
    const todo = d.stops.filter(x => !resOf(d, x) && isOpenTask(M(x)));
    const i = todo.indexOf(mid), j = act === 'up' ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= todo.length) return;
    [todo[i], todo[j]] = [todo[j], todo[i]];
    d.stops = done.concat(todo); d.locked = true;
    save(); renderRoute(); if (mapObj && curView === 'map') renderMap();
    const el = document.querySelector(`.stop[data-mid="${CSS.escape(mid)}"]`); if (el) el.scrollIntoView({ block: 'center' });
  }
  else if (act === 'replan'){ const dd = S.plan.days.find(x => x.date === routeDay); if (dd) dd.locked = false; const r = replan(); renderAll(); toast(`已重新排，${r.placed} 間` + (r.unplaced ? `，${r.unplaced} 間排唔落` : '')); }
  else if (act === 'closeday'){
    const d = S.plan.days.find(x => x.date === routeDay);
    if (!await confirmBox('今日收工？', '未做嘅鋪會自動排去之後嘅日子。', '收工', false)) return;
    d.closed = true;
    const r = replan(); save();
    routeDay = (S.plan.days.find(x => !x.closed && x.date >= todayStr()) || d).date;
    renderAll();
    toast(r.usable ? `已排去之後日子` + (r.unplaced ? `，${r.unplaced} 間排唔落` : '') : '冇之後嘅日子，去設定加日子');
  }
  else if (act === 'del'){
    const m = M(mid);
    if (!await confirmBox('刪除？', `${m.name}（${m.mid}）同佢嘅記錄會刪走。`, '刪除')) return;
    deleteMids([mid]);
  }
  else if (act === 'rmdate') toggleDate(b.dataset.date);
  else if (act === 'gps'){
    const i = +b.dataset.i;
    if (!navigator.geolocation){ toast('部機唔支援定位'); return; }
    toast('定位緊…');
    navigator.geolocation.getCurrentPosition(p => {
      const r = draft().rows[i];
      r.loc = { lat: p.coords.latitude, lng: p.coords.longitude }; r.addr = '我而家位置'; r.tried = true;
      save(); renderSetup(); toast('已用你而家位置');
    }, () => toast('攞唔到位置，請開定位權限'), { enableHighAccuracy: true, timeout: 10000 });
  }
});

/* ---------- delete ---------- */
function deleteMids(mids){
  const set = new Set(mids);
  mids.forEach(mid => delete S.merchants[mid]);
  S.order = S.order.filter(x => !set.has(x));
  if (S.plan){
    S.plan.days.forEach(d => d.stops = d.stops.filter(x => !set.has(x)));
    S.plan.unplaced = (S.plan.unplaced || []).filter(x => !set.has(x));
  }
  save(); renderAll(); toast(`已刪除 ${mids.length} 間`);
}
$('#btnDeleteDone').onclick = async () => {
  const mids = allM().filter(m => m.status === 'success' || m.status === 'fail').map(m => m.mid);
  if (!mids.length){ toast('冇已完成嘅鋪'); return; }
  if (await confirmBox('刪除已完成？', `會刪走 ${mids.length} 間成功／不成功嘅鋪（「冇開·再去」嘅會保留）。建議先匯出 Excel。`, '刪除')) deleteMids(mids);
};
$('#btnDeleteAll').onclick = async () => {
  if (!allM().length && !S.plan){ toast('已經冇資料'); return; }
  if (!await confirmBox('清除全部？', '全部鋪、路線同記錄都會刪走，冇得還原。建議先匯出 Excel。', '全部清除')) return;
  S = blankState(); save();
  $('#banner').classList.add('hidden'); routeDay = null; renderAll(); toast('已清除');
};
$('#btnExport').onclick = () => {
  const rows = allM().map(m => ({
    MID: m.mid, 舖名: m.name, 地址: m.address, 分區: m.area, 行業: m.industry, 類別: m.business, Batch: m.batch,
    狀態: STATUS_TEXT[m.status], 原因: m.failReasonText || '', 備註: m.note || '',
    到訪時間: m.visitedAt ? new Date(m.visitedAt).toLocaleString('zh-HK', { hour12: false }) : '',
    電話: m.phone || '', 營業時間: m.manualHours || '',
    嘗試次數: (m.history || []).length, 來源檔案: m.file || '',
  }));
  const ws = XLSX.utils.json_to_sheet(rows), wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '結果');
  XLSX.writeFile(wb, `外勤結果_${todayStr()}.xlsx`);
};

/* ---------- summary ---------- */
function counts(){
  const c = { total:0, pending:0, success:0, retry:0, fail:0, reasons:{} };
  for (const m of allM()){
    c.total++; c[m.status]++;
    if (m.status === 'fail' || m.status === 'retry') c.reasons[m.failReasonText || '其他'] = (c.reasons[m.failReasonText || '其他'] || 0) + 1;
  }
  return c;
}
function renderSummary(){
  const c = counts(), done = c.success + c.fail;
  const pct = x => c.total ? (x / c.total * 100) : 0;
  $('#kpis').innerHTML = `
    <div class="kpi"><div class="v">${c.total}</div><div class="l">總數</div></div>
    <div class="kpi success"><div class="v">${c.success}</div><div class="l">成功</div></div>
    <div class="kpi fail"><div class="v">${c.fail}</div><div class="l">不成功</div></div>
    <div class="kpi"><div class="v">${c.pending + c.retry}</div><div class="l">仍未做完</div></div>
    <div class="kpi kpi-wide">
      已完成 <b>${done}</b> / ${c.total}（${c.total ? Math.round(done/c.total*100) : 0}%）· 冇開·再去 <b>${c.retry}</b> · 未去 <b>${c.pending}</b>
      <div class="barwrap"><i style="width:${pct(c.success)}%;background:var(--success)"></i><i style="width:${pct(c.fail)}%;background:var(--fail)"></i><i style="width:${pct(c.retry)}%;background:var(--retry)"></i></div>
      ${Object.keys(c.reasons).length ? '不成功原因：' + Object.entries(c.reasons).map(([k,v]) => `${esc(k)} ${v}`).join('　') : ''}
    </div>`;
  const q = $('#sumSearch').value.trim().toLowerCase(), f = $('#sumFilter').value;
  let list = allM();
  if (f === 'nogeo') list = list.filter(m => !hasGeo(m));
  else if (f !== 'all') list = list.filter(m => m.status === f);
  if (q) list = list.filter(m => (m.mid + m.name + m.address).toLowerCase().includes(q));
  $('#sumList').innerHTML = list.length ? list.map(m => `
    <div class="srow">
      <div class="body">
        <div class="name">${esc(m.name)} <span class="tag ${m.status}">${STATUS_TEXT[m.status]}${m.failReasonText && m.status !== 'pending' ? '·' + esc(m.failReasonText) : ''}</span></div>
        <div class="meta">MID ${esc(m.mid)} · ${esc(m.address)}</div>
        <div class="meta">${hasGeo(m) ? '' : '<b style="color:var(--fail)">地圖搵唔到</b> · '}${m.phone ? '☎ ' + esc(m.phone) + ' · ' : ''}${(m.history||[]).length ? `去過 ${(m.history||[]).length} 次` : ''}</div>
      </div>
      <button class="iconbtn" data-act="edit" data-mid="${esc(m.mid)}" title="改地址">✎</button>
      <button class="iconbtn" data-act="del" data-mid="${esc(m.mid)}" title="刪除">🗑</button>
    </div>`).join('') : `<div class="empty">冇資料</div>`;
}
$('#sumSearch').addEventListener('input', renderSummary);
$('#sumFilter').addEventListener('change', renderSummary);

/* ---------- map ---------- */
let mapObj = null, layerAll = null, layerRoute = null;
function pinIcon(cls, label='', small=false, count=1){
  const wide = String(label).length > 2;
  return L.divIcon({ className: '', html: `<div class="pin ${cls} ${small ? 'small' : ''} ${wide ? 'wide' : ''}">${label}${count > 1 ? `<span class="cnt">${count}</span>` : ''}</div>`,
    iconSize: small ? [18,18] : [26,26], iconAnchor: small ? [9,9] : [13,13], popupAnchor: [0, -10] });
}
// 同一位置（25 米內）嘅鋪疊埋做一粒，撳落去列晒出嚟
const STACK_M = 25;
function stackItems(items){
  const groups = [];
  for (const it of items){ const g = groups.find(g => distM(g[0].m, it.m) <= STACK_M); if (g) g.push(it); else groups.push([it]); }
  return groups;
}
function stackPopup(g, one){
  if (g.length === 1) return one(g[0]);
  const k = bldKey(g[0].m.address);
  return `<div class="stack"><div class="stackhead">${k ? esc(k) + ' · ' : ''}呢個位置有 ${g.length} 間</div>${g.map(one).join('<hr>')}</div>`;
}
function numLabel(ns){
  ns = ns.slice().sort((a, b) => a - b);
  if (ns.length === 1) return String(ns[0]);
  const run = ns.every((n, i) => !i || n === ns[i - 1] + 1);
  return run ? `${ns[0]}-${ns[ns.length - 1]}` : ns.slice(0, 2).join(',') + (ns.length > 2 ? '…' : '');
}
function addTargetDay(){
  const P = S.plan; if (!P) return null;
  const sel = $('#mapDay') && $('#mapDay').value;
  const today = todayStr(), now = nowMin();
  const open = d => !d.closed && (d.date > today || (d.date === today && now < d.endMin));
  if (sel && sel !== 'all'){ const d = P.days.find(x => x.date === sel); if (d && open(d)) return d; }
  return P.days.find(x => x.date === routeDay && open(x)) || P.days.find(open) || null;
}
function popupHtml(m, date, grey){
  const dd = date || todayStr();
  const h = hoursText(m, dd);
  let addBtn = '';
  if (grey && (m.status === 'pending' || m.status === 'retry')){
    const t = addTargetDay();
    if (t){
      const inIt = t.stops.includes(m.mid) && !resOf(t, m.mid);
      addBtn = inIt ? `<div class="small muted" style="margin-top:6px">已經喺 ${dateLabel(t.date)} 路線</div>`
        : `<button class="btn primary sm" style="margin-top:6px;width:100%;justify-content:center" data-act="add" data-mid="${esc(m.mid)}" data-day="${t.date}">＋ 加入 ${dateLabel(t.date)} 路線</button>`;
    }
  }
  return `<div class="pop"><h4>${esc(m.name)}</h4>
    <div class="small">MID ${esc(m.mid)}<br>${esc(m.address)}${h ? '<br>營業：' + esc(h) : ''}${m.phone ? '<br>電話：' + `<a href="tel:${esc(m.phone.replace(/\s/g,''))}">${esc(m.phone)}</a>` : ''}<br>狀態：${STATUS_TEXT[m.status]}${m.failReasonText ? '·' + esc(m.failReasonText) : ''}</div>
    ${m.status === 'pending' || m.status === 'retry' ? `<div class="row gap" style="margin-top:6px">
      <button class="btn ok sm" data-act="ok" data-mid="${esc(m.mid)}" data-day="${date || ''}">✓ 成功</button><button class="btn no sm" data-act="no" data-mid="${esc(m.mid)}" data-day="${date || ''}">✗ 不成功</button>
      <a class="btn sm" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${m.lat},${m.lng}&travelmode=${MODE_GMAPS[(S.plan && S.plan.settings.mode) || 'walk']}">導航</a></div>` : ''}${addBtn}</div>`;
}
function initMap(){
  if (mapObj) return;
  mapObj = L.map('map', { zoomControl: true }).setView([22.3364, 114.1491], 15);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors' }).addTo(mapObj);
  layerAll = L.layerGroup().addTo(mapObj); layerRoute = L.layerGroup().addTo(mapObj);
  $('#mapDay').addEventListener('change', e => { if (e.target.value !== 'all') routeDay = e.target.value; renderMap(true); });
  $('#mapShowAll').addEventListener('change', () => renderMap());
}
function renderMap(fit=false){
  if (!mapObj) return;
  const P = S.plan;
  const sel = $('#mapDay');
  const cur = sel.value || routeDay || 'all';
  sel.innerHTML = `<option value="all">全部鋪</option>` + (P ? P.days.map(d => `<option value="${d.date}">${dateLabel(d.date)} 路線（${d.stops.length} 間）</option>`).join('') : '');
  sel.value = [...sel.options].some(o => o.value === cur) ? cur : 'all';
  layerAll.clearLayers(); layerRoute.clearLayers();
  const day = P && sel.value !== 'all' ? P.days.find(d => d.date === sel.value) : null;
  const inRoute = new Set(day ? day.stops : []);
  const pts = [];
  if ($('#mapShowAll').checked || !day){
    const items = allM().filter(m => hasGeo(m) && !inRoute.has(m.mid)).map(m => ({ m }));
    for (const g of stackItems(items)){
      const m = g[0].m, open = g.find(x => x.m.status === 'pending' || x.m.status === 'retry');
      L.marker([m.lat, m.lng], { icon: pinIcon((open ? open.m : m).status, '', !!day, g.length) })
        .bindPopup(() => stackPopup(g, x => popupHtml(x.m, null, true)), { maxWidth: 300 }).addTo(layerAll);
      if (!day) pts.push([m.lat, m.lng]);
    }
  }
  if (day){
    const sch = scheduleFor(day);
    const from = day.planFrom || day.start;
    if (from){ L.marker([from.lat, from.lng], { icon: pinIcon('start', '起') }).bindPopup(`出發：${esc(day.startText || '')}`).addTo(layerRoute); pts.push([from.lat, from.lng]); }
    const line = from ? [[from.lat, from.lng]] : [];
    const items = sch.done.map(M).filter(hasGeo).map(m => ({ m, done: true }));
    let i = 0;
    sch.todo.map(M).filter(hasGeo).forEach(m => { i++; items.push({ m, n: i }); line.push([m.lat, m.lng]); });
    for (const g of stackItems(items)){
      const m = g[0].m, todo = g.filter(x => !x.done);
      const icon = todo.length ? pinIcon('route', numLabel(todo.map(x => x.n)), false, g.length)
        : pinIcon(m.status, m.status === 'success' ? '✓' : '✗', false, g.length);
      L.marker([m.lat, m.lng], { icon, zIndexOffset: todo.length ? 1000 : 0 })
        .bindPopup(() => stackPopup(g, x => (x.n ? `<div class="small muted">第 ${x.n} 站</div>` : '') + popupHtml(x.m, day.date)), { maxWidth: 300 }).addTo(layerRoute);
      pts.push([m.lat, m.lng]);
    }
    if (line.length > 1) L.polyline(line, { color: '#0f766e', weight: 3, opacity: .8, dashArray: '6 6' }).addTo(layerRoute);
  }
  if ((fit || !renderMap._fitted) && pts.length){ mapObj.fitBounds(pts, { padding: [30, 30], maxZoom: 17 }); renderMap._fitted = true; }
}

/* ---------- nav / render ---------- */
let curView = 'setup';
function show(v){
  curView = v;
  document.querySelectorAll('.view').forEach(x => x.classList.add('hidden'));
  $('#view-' + v).classList.remove('hidden');
  document.querySelectorAll('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  if (v === 'map'){
    initMap();
    if (routeDay && S.plan) $('#mapDay').value = routeDay;
    setTimeout(() => { mapObj.invalidateSize(); renderMap(true); }, 50);
  }
  window.scrollTo(0, 0);
}
document.querySelectorAll('.tabbar button').forEach(b => b.onclick = () => show(b.dataset.view));
function renderTop(){
  const c = counts();
  $('#topStats').textContent = c.total ? `已做 ${c.success + c.fail} / ${c.total}` : '';
}
function renderAll(){
  renderTop(); renderSetup(); renderRoute(); renderSummary();
  if (mapObj && curView === 'map') renderMap();
}

carryOver();
renderAll();
if (S.plan && S.plan.days.some(d => !d.closed && d.date >= todayStr())) show('route');

// 方便測試／除錯
window.__app = { S: () => S, replan, windowsFor, travelMin, guessProfile };
})();
