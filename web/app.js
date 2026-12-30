// 上单速查：对面上单 → 你拿谁。所有计算都在本地，不联网查。
// 规则（和 docs/英雄池访谈记录.md 一致）：
//   档位门槛：5 什么都敢拿 / 4 只躲被硬克 / 3 平及以上 / 2 优势才拿
//   过了门槛的英雄按对位胜率排；阵容开关打开时，合阵容的英雄排序时加分（不改门槛）
//   先选：奥恩 → 厄加特 → 4、5 档里按「对常见上单的平均胜率」排（版本强度和被克风险都在里面）；
//         开了阵容开关时先比合不合阵容，一样合的奥恩、厄加特优先（见 blindList）

// 胜率收缩：按 500 局的权重往这个对位的全球胜率拉（U.GG 全球黄金+，data/global.json）。
// 场次少的对位、冷门英雄的专精玩家（彗、龙王上单这种整体胜率虚高的）都不会被偶然结果顶到最前面，
// 而且拉向的是全球数据说的真实克制关系，不是一律拉到 50%；本服几千局的对位基本只看本服（国服、美服打法不同的会保留）。
// 全球那一份自己也按 500 局往 50% 拉，全球都没几局的对位就退回 50%。
// 2026-11-26 对照几组已知克制关系定 K = 500；2026-11-30 收缩目标从 50% 改成全球胜率。
const K = 500;
const PRIOR = 0.5;      // 全球也没数据时的收缩目标
const MIN_GAMES = 100;  // 少于这个场次的对位当没有数据
const BANDS = [         // 收缩后的胜率 → 对位档
  { min: 54, key: 'hard', label: '硬克' },
  { min: 51.5, key: 'good', label: '优势' },
  { min: 48.5, key: 'even', label: '平' },
  { min: 46, key: 'bad', label: '劣势' },
  { min: -Infinity, key: 'worse', label: '被克' },
];
const GATE = { 5: -Infinity, 4: 46, 3: 48.5, 2: 51.5 };
const GRID_SIZE = 40;   // 首页第一段放出场最多的 40 个上单，其余全部放在第二段
const SHOW = 15;        // 详情里「你拿」直接显示的个数，其余的收在「再看」里
const FEW = 8;          // 本服过门槛的不到这么多，就把按全球数据推荐的直接展开
const BLIND_POOL = 30;  // 先选备选：按出场最多的 30 个上单加权算平均胜率

// 阵容开关。合一个开关加 3 个点（Terry 选的「大」），最多加 6 个点；只影响排序，不放宽档位门槛。
// fit 返回 0～1：半前排（front = 0.5）补前排只加一半。
const BONUS = 3;
const BONUS_CAP = 6;
// 硬前排的伤害占比小，不靠它补伤害类型（Terry 11-26 定）
const isAP = (c) => (c.front !== 1 && (c.dmgTop === 'AP' || c.dmgTop === 'BOTH') ? 1 : 0);
const isAD = (c) => (c.front !== 1 && (c.dmgTop === 'AD' || c.dmgTop === 'BOTH') ? 1 : 0);
const has = (k) => (c) => c[k] || 0; // 标签值是 1 或 0.5（「半」）
const TOGGLES = [
  { key: 'noFront', side: 'ally', label: '缺前排', reason: '补前排', fit: (c) => c.front || 0 },
  { key: 'noEngage', side: 'ally', label: '缺开团', reason: '补开团', fit: (c) => c.engage || 0 },
  { key: 'noAP', side: 'ally', label: '缺魔法', reason: '补魔法', fit: isAP },
  { key: 'noAD', side: 'ally', label: '缺物理', reason: '补物理', fit: isAD },
  { key: 'enemyAD', side: 'enemy', label: '物理多', reason: '扛物理', fit: has('antiAD') },
  { key: 'enemyAP', side: 'enemy', label: '魔法多', reason: '扛魔法', fit: has('antiAP') },
  { key: 'enemyTank', side: 'enemy', label: '很肉', reason: '克坦克', fit: has('antiTank') },
  { key: 'enemyDive', side: 'enemy', label: '突进多', reason: '抗突进', fit: has('antiDive') },
  { key: 'enemyAuto', side: 'enemy', label: '普攻多', reason: '克普攻', fit: has('antiAuto') },
  // buildOnly：只影响按阵容推荐出装，不影响推荐谁
  { key: 'enemyHeal', side: 'enemy', label: '回血多', buildOnly: true },
  { key: 'enemyCC', side: 'enemy', label: '控制多', buildOnly: true },
];

const $ = (s) => document.querySelector(s);
const state = {
  server: null, champs: {}, list: [], pool: null, data: {}, base: {}, global: {},
  comp: { ally: [null, null, null, null], enemy: [null, null, null, null, null] },
  override: {},                 // 手动点过的开关：key → true/false
  auto: { on: new Set(), notes: {} },
  slot: { side: 'ally', i: 0 }, // 阵容面板里正在填的格子
  notes: null,                  // 对位笔记，页面画好后再加载（约 1MB）
  builds: null,                 // 出装，和笔记一起晚加载
  aiMore: {},                   // 补全的 101 打法：aiMore[对面][我]，点开哪个对面才下载哪个
  pick: null,                   // 我已经选了的英雄 { id, t }：点开对面时置顶展开这个对位（见 pickHtml）
  sheet: null,                  // 弹层里现在是什么：'enemy' / 'blind' / 'comp'
  openEnemy: null,              // 详情里正在看的对面英雄
  tp: (() => { try { return localStorage.getItem('tp') === '1'; } catch { return false; } })(), // 「我带传送」开关，记在手机上
};

const icon = (id) => `icons/${id}.jpg`;
const nameOf = (id) => state.champs[id]?.name || id;
const band = (wr) => BANDS.find((b) => wr >= b.min);
const fmt = (wr) => `${wr.toFixed(1)}%`;
const tierOf = (id) => state.pool.tiers[id];
const tierTag = (t) => (t ? `<span class="tier t${t}">${t}档</span>` : '');

async function getJson(path) {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${r.status} ${path}`);
  return r.json();
}

// ---------- 对位计算 ----------
const shrink = (w, g, prior = PRIOR) => ((w + K * prior) / (g + K)) * 100;

// A 打 B 的全球胜率（0～1，同样收缩过），当本服数据的收缩目标
function priorOf(a, b) {
  const e = state.global?.[a]?.[b];
  return e ? shrink(e[0], e[1]) / 100 : PRIOR;
}

// 每个英雄上单的整体胜率（同样收缩），先选时碰到没数据的对位用它代替
function computeBase(d) {
  const base = {};
  for (const [a, opps] of Object.entries(d.m)) {
    let w = 0, g = 0;
    for (const [ww, gg] of Object.values(opps)) { w += ww; g += gg; }
    base[a] = shrink(w, g);
  }
  return base;
}

function wrOf(a, b) {
  const e = state.data[state.server].m[a]?.[b];
  if (!e || e[1] < MIN_GAMES) return null;
  return { wr: shrink(e[0], e[1], priorOf(a, b)), games: e[1] };
}
// 本服不够场次时退到全球黄金+（glob: true，界面上写「全球」）。先选排序和本服推荐不用它，免得冷门英雄混进去
function wrAny(a, b) {
  const r = wrOf(a, b);
  if (r) return r;
  const e = state.global?.[a]?.[b];
  return e && e[1] >= MIN_GAMES ? { wr: shrink(e[0], e[1]), games: e[1], glob: true } : null;
}

// ---------- 阵容 ----------
const isOn = (key) => (key in state.override ? state.override[key] : state.auto.on.has(key));
const anyOn = () => TOGGLES.some((t) => !t.buildOnly && isOn(t.key));

function bonusOf(id) {
  const c = state.champs[id];
  let total = 0; const reasons = [];
  for (const t of TOGGLES) {
    if (t.buildOnly || !isOn(t.key)) continue;
    const w = t.fit(c);
    if (w > 0) { total += w * BONUS; reasons.push(w < 1 ? `${t.reason}（半）` : t.reason); }
  }
  return { bonus: Math.min(total, BONUS_CAP), reasons };
}

// 按填进来的阵容自动判断开关。我方至少填 2 个、对面至少填 3 个才判断，免得填了一个就下结论。
function analyze() {
  const on = new Set(); const notes = {};
  const count = (list, f) => list.reduce((s, id) => s + f(state.champs[id]), 0);
  // 统计伤害比例：混合伤害各算半个；硬前排伤害占比小，再打对折
  const tankW = (c) => (c.front === 1 ? 0.5 : 1);
  const ad = (c) => tankW(c) * (c.dmg === 'AD' ? 1 : c.dmg === 'BOTH' ? 0.5 : 0);
  const ap = (c) => tankW(c) * (c.dmg === 'AP' ? 1 : c.dmg === 'BOTH' ? 0.5 : 0);

  const allies = state.comp.ally.filter(Boolean);
  if (allies.length >= 2) {
    const n = allies.length, front = count(allies, (c) => c.front || 0), engage = count(allies, (c) => c.engage || 0);
    const a = count(allies, ad), p = count(allies, ap), dmg = a + p;
    notes.ally = `我方 ${n} 人：前排 ${front}（半前排算 0.5），开团 ${engage}，伤害里物理占 ${dmg ? Math.round((100 * a) / dmg) : 0}%`;
    if (front < 1) on.add('noFront');
    if (engage < 1) on.add('noEngage');
    if (dmg > 0 && p / dmg <= 0.2) on.add('noAP');
    if (dmg > 0 && a / dmg <= 0.2) on.add('noAD');
  }
  const enemies = state.comp.enemy.filter(Boolean);
  if (enemies.length >= 3) {
    const n = enemies.length, a = count(enemies, ad), p = count(enemies, ap), dmg = a + p;
    const front = count(enemies, (c) => c.front || 0), dive = count(enemies, (c) => c.dive || 0);
    const autos = count(enemies, (c) => c.auto || 0);
    const heal = count(enemies, (c) => c.heal || 0), cc = count(enemies, (c) => c.cc || 0);
    notes.enemy = `对面 ${n} 人：伤害里物理占 ${dmg ? Math.round((100 * a) / dmg) : 0}%，前排 ${front}，突进 ${dive}，靠普攻 ${autos}，回血 ${heal}，控制 ${cc}`;
    if (autos >= 3) on.add('enemyAuto');
    if (dmg > 0 && a / dmg >= 0.75) on.add('enemyAD');
    if (dmg > 0 && p / dmg >= 0.6) on.add('enemyAP');
    if (front >= 2) on.add('enemyTank');
    if (dive >= 2) on.add('enemyDive');
    if (heal >= 2) on.add('enemyHeal');
    if (cc >= 3) on.add('enemyCC');
  }
  state.auto = { on, notes };
}

function saveComp() {
  try { sessionStorage.setItem('comp', JSON.stringify({ comp: state.comp, override: state.override })); } catch {}
}
function loadComp() {
  try {
    const s = JSON.parse(sessionStorage.getItem('comp') || 'null');
    if (s?.comp?.ally?.length === 4 && s.comp.enemy?.length === 5) { state.comp = s.comp; state.override = s.override || {}; }
  } catch {}
}

function compChanged() {
  analyze();
  saveComp();
  renderComp();
  renderBlind();
  renderGrid();
}

// ---------- 推荐 ----------
function myPicks(enemy, useComp = true) {
  const out = [];
  for (const [id, tier] of Object.entries(state.pool.tiers)) {
    if (id === enemy || !(tier in GATE)) continue;
    const r = wrOf(id, enemy);
    if (!r || r.wr < GATE[tier]) continue;
    const b = useComp ? bonusOf(id) : { bonus: 0, reasons: [] };
    out.push({ id, tier, ...r, ...b, score: r.wr + b.bonus });
  }
  return out.sort((x, y) => y.score - x.score || y.tier - x.tier);
}

// 本服这个对位不够场次、只能看全球数据的。本服推荐已经够多时只要占优势的，不够多时过门槛的都要
function globalPicks(enemy, few, useComp = true) {
  const out = [];
  for (const [id, tier] of Object.entries(state.pool.tiers)) {
    if (id === enemy || !(tier in GATE)) continue;
    const r = wrAny(id, enemy);
    if (!r?.glob || r.wr < (few ? GATE[tier] : BANDS[1].min)) continue;
    const b = useComp ? bonusOf(id) : { bonus: 0, reasons: [] };
    out.push({ id, tier, ...r, ...b, score: r.wr + b.bonus });
  }
  return out.sort((x, y) => y.score - x.score || y.tier - x.tier);
}
// 首页格子里写的那一个：本服有就用本服的，没有才用全球的
const topPick = (enemy, useComp = true) => myPicks(enemy, useComp)[0] || globalPicks(enemy, true, useComp)[0];

function blindList() {
  const d = state.data[state.server];
  const enemies = d.order.slice(0, BLIND_POOL);
  const weight = Object.fromEntries(enemies.map((e) => [e, d.games[e] || 1]));
  const total = enemies.reduce((s, e) => s + weight[e], 0);
  const rows = [];
  for (const [id, tier] of Object.entries(state.pool.tiers)) {
    if (tier < 4) continue;
    let sum = 0, known = 0;
    for (const e of enemies) {
      if (e === id) continue;
      const r = wrOf(id, e);
      sum += weight[e] * (r ? r.wr : (state.base[id] ?? 50));
      if (r) known += weight[e];
    }
    if (known / total < 0.3) continue; // 对常见上单几乎没数据的不排
    const b = bonusOf(id);
    rows.push({ id, tier, wr: sum / total, ...b, score: sum / total + b.bonus });
  }
  const order = state.pool.blindOrder.filter((id) => tierOf(id));
  for (const id of order) if (!rows.some((r) => r.id === id)) rows.push({ id, tier: tierOf(id), wr: null, ...bonusOf(id) });
  // 没开阵容开关：奥恩 → 厄加特 → 其余按平均胜率。
  // 开了（Terry 11-26 选的 B）：先比合不合阵容（加分多的在前），一样合的里奥恩、厄加特优先，再比平均胜率。
  // 平均胜率都挤在 49%～51%，所以不直接相加，不然缺前排时波比会排到奥恩前面。
  const pref = (id) => (order.includes(id) ? order.indexOf(id) : order.length);
  const comp = anyOn();
  return rows.sort((x, y) => (comp ? y.bonus - x.bonus : 0) || pref(x.id) - pref(y.id) || (y.wr ?? 0) - (x.wr ?? 0));
}

// ---------- 画界面 ----------
function renderGrid() {
  const d = state.data[state.server];
  const comp = anyOn();
  const cell = (e) => {
    const top = topPick(e);
    const changed = comp && top && topPick(e, false)?.id !== top.id;
    const pick = top ? `<span class="pick c-${band(top.wr).key}${top.glob ? ' glob' : ''}">${nameOf(top.id)}</span>` : '<span class="pick c-none">—</span>';
    return `<button class="cell${changed ? ' changed' : ''}" data-id="${e}" type="button"><img src="${icon(e)}" alt="" loading="lazy"><span class="en">${nameOf(e)}</span>${pick}</button>`;
  };
  // 第一段是常见的，选人时扫一眼；第二段是其余全部，也按出场次数排
  const rest = d.order.slice(GRID_SIZE);
  $('#grid').innerHTML = d.order.slice(0, GRID_SIZE).map(cell).join('') +
    `<h3 class="gridh">其余 ${rest.length} 个 <small>越往下越少见，斜体的推荐来自全球数据</small></h3>` + rest.map(cell).join('');
}

function renderBlind() {
  const list = blindList();
  const [first, second] = list;
  $('#blind').innerHTML = `先选：<b>${nameOf(first.id)}</b>${second ? `　没了就 ${nameOf(second.id)}` : ''}<span class="more">备选 ›</span>`;
}

function renderComp() {
  const chip = (t) => {
    const on = isOn(t.key);
    const manual = t.key in state.override;
    return `<button type="button" class="chip${on ? ' on' : ''}${on && !manual ? ' auto' : ''}" data-key="${t.key}">${t.label}</button>`;
  };
  const filled = [...state.comp.ally, ...state.comp.enemy].filter(Boolean).length;
  $('#comp').innerHTML =
    `<div class="chips"><span class="side">我方</span>${TOGGLES.filter((t) => t.side === 'ally').map(chip).join('')}</div>` +
    `<div class="chips"><span class="side">对面</span>${TOGGLES.filter((t) => t.side === 'enemy').map(chip).join('')}</div>` +
    `<div class="comp-actions"><button type="button" id="compOpen">填阵容${filled ? `（${filled}）` : ''} ›</button>` +
    (filled || Object.keys(state.override).length ? '<button type="button" id="compClear">清空</button>' : '') + '</div>';
}

// ---------- 对位笔记 ----------
// Terry 自己的笔记放最上面；101 是腾讯 AI 写的，质量参差，只当参考
const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const pairNotes = (mine, enemy) => state.notes?.pair?.[mine]?.[enemy] || [];
// 101 打法两份：notes.json 里的（黄金+ 当前版本，离线也有）和补全的（其他段位 / 版本，点开某个对面时才下载，见 loadMore）
const aiNote = (mine, enemy) => state.notes?.ai?.[mine]?.[enemy] || state.aiMore[enemy]?.[mine] || null;
const hasNote = (mine, enemy) => pairNotes(mine, enemy).length > 0 || !!aiNote(mine, enemy);
// 「其他有笔记的对位」只收自己的笔记和黄金+ 当前版本的 101；补全的太多（一个对面几十个），要看就在「我拿别的」里搜
const hasMainNote = (mine, enemy) => pairNotes(mine, enemy).length > 0 || !!state.notes?.ai?.[mine]?.[enemy];
const myNotesHtml = (list) => list.map((n) => `<p class="mynote"><small>${esc(n.date)}</small>${esc(n.text)}</p>`).join('');

function aiHtml(n, mine, enemy) {
  const sec = (title, body) => (body ? `<details class="sub"><summary>${title}</summary>${body}</details>` : '');
  const lines = (arr, label) => arr.map(([t, s]) => `<p>${t ? `<b>${esc(label(t))}</b>` : ''}${esc(s)}</p>`).join('');
  const plain = (arr) => arr.map((s) => `<p>${esc(s)}</p>`).join('');
  const head = mine ? `<div class="src">101 腾讯 AI · ${n.v ? `${n.v} ${n.tier} · ` : ''}${nameOf(mine)}打${nameOf(enemy)}国服胜率 ${n.wr}%（${n.games} 局）</div>` : '';
  return `<div class="ai">${head}` +
    (n.summary ? `<p class="sum">${esc(n.summary)}</p>` : '') +
    sec('对线', lines(n.laning, (t) => `${t} 级`)) +
    sec('技能应对', lines(n.skills, (t) => t)) +
    sec('出装', plain(n.items)) +
    sec('符文', plain(n.runes)) +
    sec('召唤师技能', n.spells ? `<p>${esc(n.spells)}</p>` : '') +
    sec('团战', n.team ? `<p>${esc(n.team)}</p>` : '') + '</div>';
}

// 出装（U.GG 上单）：点开一行时放在笔记上面。传了 enemy 且有这个对位的出装，就整套用对位的（全球黄金+）：
// 这个英雄「平时」那套（打各个对手最常见的，mb.base）盖上这个对位不一样的项（mb.o[enemy]）。
// 明显不同的项（d）标「换了」，后面小字写平时出什么。没有对位出装就是不分对手的通用出装
const PRI = (p) => (p ? `主${p[0]} 副${p[1]}` : '');
function buildHtml(id, enemy) {
  const gen = state.builds?.b?.[id];
  if (!gen) return '';
  const mb = enemy ? state.builds.m?.[id] : null, m = mb?.o[enemy];
  const usual = m ? mb.base : gen;
  const b = m ? { ...gen, ...mb.base, ...m } : gen;
  const changed = new Set((m?.d || '').split(',').filter(Boolean));
  const line = (label, body, key, was) => (body
    ? `<p${changed.has(key) ? ' class="chg"' : ''}><b>${label}</b>${esc(body)}` +
      (changed.has(key) ? `<span class="tag">换了</span>${was ? `<small>打多数对手是 ${esc(was)}</small>` : ''}` : '') + '</p>'
    : '');
  const later = b.later.map((slot, i) => (slot.length ? `第${i + 4}件 ${slot.join(' / ')}` : '')).filter(Boolean).join('；');
  const runeTxt = (r) => r && `${r.primary}：${r.perks.slice(0, 4).join('、')}　${r.sub}：${r.perks.slice(4).join('、')}`;
  const src = m
    ? `打${nameOf(enemy)}的出装 · U.GG 全球${state.builds.source.replace('U.GG 上单', '')} ${m.patch} · 这个对位核心三件 ${m.g.toLocaleString()} 局`
    : `出装 · ${gen.region === 'global' ? '全球' : '美服'}${state.builds.source.replace('U.GG ', '')} ${gen.patch}，不分对手` +
      (gen.core?.games ? ` · 核心三件 ${gen.core.games.toLocaleString()} 局${gen.core.share != null ? `（占 ${gen.core.share}%）` : ''}` : '');
  return `<div class="build" data-bid="${id}" data-be="${enemy || ''}"><div class="src">${src}</div>` +
    line('符文', runeTxt(b.runes), 'runes', usual.runes?.perks[0]) +
    line('碎片', b.shards?.join(' / ')) +
    line('技能', b.skills && `${PRI(b.skills.priority)}　前三级 ${b.skills.first.join(' ')}`) +
    (state.tp ? tpLine(id, enemy, b, m) : line('召唤师', b.spells?.join(' + '), 'spells', usual.spells?.join(' + ')).replace('</p>', `${TP_BTN()}</p>`)) +
    line('出门', b.start?.join(' + '), 'start', usual.start?.join(' + ')) +
    line('核心', b.core?.items.join(' → '), 'core', usual.core?.items.join(' → ')) +
    line(m ? '后面*' : '后面', later) + (m ? '<div class="src">* 第 4～6 件没有分对手的数据，是通用的</div>' : '') +
    altHtml(id, b) + compBuildHtml(id, enemy, b) + '</div>';
}

// ---------- 胜率比较 / 我带传送（lolalytics 黄金+ 近 30 天，不分对手；builds.json 的 l，build.mjs 算） ----------
const wan = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)} 万局` : `${n.toLocaleString()} 局`);
const TP_BTN = () => `<button class="tpb${state.tp ? ' on' : ''}" data-tp>${state.tp ? '✓ ' : ''}我带传送</button>`;
// 开了「我带传送」：召唤师写这个英雄最常见的带传送的那一对（蒙多是疾步 + 传送），下面小字给胜率，让人自己权衡
function tpLine(id, enemy, b, m) {
  const sp = state.builds?.l?.[id]?.sp || [];
  const tp = sp.find(([n]) => n.includes('传送')), top = sp[0];
  const notes = [];
  if (tp) notes.push(`带 ${tp[0]}：胜率 ${tp[1].toFixed(1)}%（${wan(tp[2])}）`);
  if (top && top !== tp) notes.push(`多数人带 ${top[0]}：${top[1].toFixed(1)}%（${wan(top[2])}）`);
  // 扣掉「带传送的人碰到的对手更难打」以后的差距（build.mjs 的 tpAdjust）
  const t = state.builds?.l?.[id]?.tp;
  if (t) {
    if (t.o[0] !== top?.[0]) notes.push(`带 ${t.o[0]}：${t.o[1].toFixed(1)}%（${wan(t.o[2])}）`);
    const say = (x) => (Math.abs(x) < 0.5 ? '差不多' : `${x < 0 ? '低' : '高'} ${Math.abs(x).toFixed(1)}%`);
    notes.push(`扣掉对手难易：带传送比 ${t.o[0]} 约${say(t.adj)}（没扣前${say(t.raw)}）`);
  }
  if (m && b.spells) notes.push(b.spells.includes('传送') ? `打${nameOf(enemy)}多数人也带传送` : `打${nameOf(enemy)}多数人带 ${b.spells.join(' + ')}`);
  return `<p><b>召唤师</b>${esc(tp?.[0] || '闪现 + 传送')}${TP_BTN()}${notes.map((x) => `<small class="tpn">${esc(x)}</small>`).join('')}</p>`;
}
// 胜率明显更高的选择：两边都够 1 万局、差 1.5 个百分点以上才列。第 3 件以后不比（胜率反映局势，不是装备）
// 上面这套（对位出装）已经是这么出的，就不列
function altHtml(id, b) {
  const shown = [...(b.core?.items || []), ...(b.start || []), b.spells?.join(' + '), b.runes?.perks[0], PRI(b.skills?.priority)];
  const alt = (state.builds?.l?.[id]?.alt || []).filter(({ best }) => !shown.includes(best[0]));
  if (!alt.length) return '';
  const rows = alt.map(({ f, cur, best }) => `<p><b>${f}</b>${esc(best[0])} ${best[1].toFixed(1)}%<i>${wan(best[2])}</i><small>常见的 ${esc(cur[0])} ${cur[1].toFixed(1)}%（${wan(cur[2])}）</small></p>`).join('');
  return `<div class="cb alt"><div class="cbh">胜率更高的选择（不分对手）</div>${rows}<div class="src">${esc(state.builds.lsrc || '')}。选这一项的人、选它的对局本来就不一样，胜率高不全是因为它更好，所以只列差 1.5% 以上、局数够多的。</div></div>`;
}

// ---------- 按对面阵容调整出装 ----------
// 依据阵容开关（填了对面 3 人以上自动判断，也可以手点）。两种来源，界面上分开写：
//   真实出装：这个英雄打物理 / 魔法上单时最常出的核心、打坦克上单时最常带的符文（builds.json 的 c，build.mjs 归纳）
//   按效果推的：重伤、克普攻、穿透、韧性，按装备效果标签（builds.json 的 fx）从他平时会出的装备里挑，没有才给同类型的
// 天赋主要看对线，不看另外四个人，所以只在「很肉」和「控制多」时提
function compAdvice(id, enemy, b) {
  const FX = state.builds?.fx || {}, c = state.builds?.c?.[id] || {}, core = b.core?.items || [];
  const on = (k) => isOn(k), fx = (i) => (FX[i] || '').split(' '), is = (i, k) => fx(i).includes(k);
  const groups = (i) => fx(i).filter((x) => x.startsWith('g:'));
  const clash = (i, list) => list.includes(i) || list.some((j) => (is(i, 'boots') && is(j, 'boots')) || groups(i).some((g) => is(j, g)));
  if (!TOGGLES.some((t) => t.side === 'enemy' && isOn(t.key)) || !core.length) return null;
  const out = { core: null, coreWhy: '', add: [], have: [], runes: [] };

  // 核心：阵容偏物理 / 魔法时，第一件大件照对线出，其余换成打这种伤害时的真实核心。
  // 对线第一件是纯输出、换过去又是另一种打法的（石头人法强 ↔ 坦克），就整套换，不混着出
  const side = on('enemyAD') !== on('enemyAP') ? (on('enemyAD') ? 'ad' : 'ap') : null, want = side && c[side];
  let now = [...core];
  if (want) {
    const lane1 = enemy && core.find((i) => !is(i, 'boots'));
    const first = lane1 && (want.v.includes(lane1) || is(lane1, 'armor') || is(lane1, 'mr')) ? lane1 : null, next = first ? [first] : [];
    for (const i of [...want.v, ...core]) if (next.length < 3 && !clash(i, next)) next.push(i);
    if (next.length === 3 && [...next].sort().join() !== [...core].sort().join()) {
      now = next; out.core = next;
      out.coreWhy = `对面${side === 'ad' ? '物理' : '魔法'}多：${first ? '第一件照对线出，后面' : '整套'}换成打${side === 'ad' ? '物理' : '魔法'}上单时的出法（${want.of} 个对位里 ${want.n} 个这么出）`;
    }
  }
  const pool = [...new Set([...(c.pool || []), ...(b.later || []).flat()])];
  // 控制多、对面又不是物理多：平时也会出水银之靴的就换鞋
  if (on('enemyCC') && side !== 'ad') {
    const boots = pool.find((i) => is(i, 'boots') && is(i, 'tenacity')), k = now.findIndex((i) => is(i, 'boots'));
    if (boots && k >= 0 && now[k] !== boots) { now[k] = boots; out.core = [...now]; out.coreWhy += `${out.coreWhy ? '；' : ''}控制多：鞋换成${boots}`; }
  }

  // 后面几件：每个威胁最多补一件，已经有了就不重复，同组的不凑一起
  const all = [...now, ...pool.filter((i) => !is(i, 'boots'))];
  const num = (k) => core.filter((i) => is(i, k)).length;
  const style = num('crit') >= 2 ? 'crit' : num('ad') + num('ap') === 0 ? 'armor' : num('ap') > num('ad') ? 'ap' : 'ad';
  const tanky = core.filter((i) => (is(i, 'armor') || is(i, 'mr')) && !is(i, 'ad') && !is(i, 'ap') && !is(i, 'boots')).length >= 2;
  const type = tanky ? 'armor' : style;
  const need = (key, effect, why, { fallback = false } = {}) => {
    if (!on(key)) return;
    const have = [...now, ...out.add.map((x) => x.item)];
    const got = have.find((i) => is(i, effect) && !is(i, 'boots'));
    if (got) { const a = out.add.find((x) => x.item === got); if (a) a.why += `、${why}`; else out.have.push({ item: got, why }); return; }
    let item = all.find((i) => is(i, effect) && !is(i, 'boots') && !clash(i, have)), usual = true;
    if (!item && fallback) {
      const fits = (i) => is(i, effect) && !is(i, 'boots') && !clash(i, have) && is(i, type) && (type === 'crit' || !is(i, 'crit')) && (type !== 'armor' || !is(i, 'ad'));
      item = Object.keys(FX).find(fits); usual = false;
    }
    if (item) out.add.push({ item, why, usual });
  };
  need('enemyHeal', 'wound', '重伤压回血', { fallback: true });
  if (type !== 'armor') need('enemyTank', 'antiTank', '打前排', { fallback: true });
  need('enemyAuto', 'antiAuto', '克普攻', { fallback: type === 'armor' });
  if (side) need(side === 'ad' ? 'enemyAD' : 'enemyAP', side === 'ad' ? 'armor' : 'mr', side === 'ad' ? '护甲' : '魔抗');

  if (on('enemyTank') && c.tank && c.tank.v.perks[0] !== b.runes?.perks[0]) out.runes.push(`对面前排多：可以换成打坦克上单时的 ${c.tank.v.primary}：${c.tank.v.perks.slice(0, 4).join('、')}　${c.tank.v.sub}：${c.tank.v.perks.slice(4).join('、')}（${c.tank.of} 个对位里 ${c.tank.n} 个这么带）。对线难打就别换`);
  if (on('enemyCC') && !(b.shards || [])[2]?.includes('韧性')) out.runes.push('控制多：最后一格碎片可以换成韧性和减速抗性');
  return out;
}
function compBuildHtml(id, enemy, b) {
  const a = compAdvice(id, enemy, b);
  if (!a) return state.comp.enemy.filter(Boolean).length >= 3 ? '<div class="src">对面阵容没有特别偏的地方，照上面的出。</div>' : '';
  const tags = TOGGLES.filter((t) => t.side === 'enemy' && isOn(t.key) && t.key !== 'enemyDive').map((t) => t.label);
  if (!tags.length) return '';
  const rows = (a.core ? `<p><b>核心</b>${esc(a.core.join(' → '))}<small>${esc(a.coreWhy)}</small></p>` : '<p><b>核心</b>不用改，照上面的出</p>') +
    (a.add.length ? `<p><b>后面补</b>${a.add.map((x) => `${esc(x.item)}<i>${esc(x.why)}${x.usual ? '' : '，平时不常出'}</i>`).join('　')}</p>` : '') +
    (a.have.length ? `<p><b>已经有</b>${a.have.map((x) => `${esc(x.item)}<i>${esc(x.why)}</i>`).join('　')}</p>` : '') +
    `<p><b>天赋</b>${a.runes.length ? esc(a.runes.join('；')) : '照对线的带，不用因为阵容改'}</p>`;
  return `<div class="cb"><div class="cbh">按对面阵容：${tags.join('、')}</div>${rows}</div>`;
}

// 一行英雄；有出装或（传了 enemy 且）这对有笔记，就做成能点开的
function rowHtml(r, enemy, pin = false) {
  const b = r.wr != null ? band(r.wr) : null;
  // 信息标签：只标出来，不加分
  const c = state.champs[r.id] || {};
  const infos = [['shred', '破甲'], ['wall', '挡飞行道具'], ['global', '全图支援'], ['split', '分带']].filter(([k]) => c[k]).map(([, l]) => `<span class="info">${l}</span>`).join('');
  const plus = (r.reasons?.length ? `<span class="plus">+${r.reasons.join(' +')}</span>` : '') + infos;
  const mine = enemy ? pairNotes(r.id, enemy) : [];
  const ai = enemy ? aiNote(r.id, enemy) : null;
  const mark = mine.length ? '<span class="nt mine">笔记</span>' : ai ? '<span class="nt">101</span>' : '';
  const row = `<div class="row"><img src="${icon(r.id)}" alt=""><span class="nm">${nameOf(r.id)}${tierTag(r.tier)}${mark}${plus}</span>` +
    `<span class="wr ${b ? `c-${b.key}` : 'c-none'}">${r.wr != null ? fmt(r.wr) : '—'}</span>` +
    `<span class="g">${r.games != null && b ? `${r.glob ? '全球 ' : ''}${r.games} 局 · ${b.label}` : ''}</span></div>`;
  const notes = pin ? openFirst(notesHtml(r.id, enemy)) : notesHtml(r.id, enemy);
  if (!notes) return row;
  return `<details class="nrow${pin ? ' pin' : ''}" data-id="${r.id}"${pin ? ' open' : ''}><summary>${row}</summary><div class="notes">${notes}</div></details>`;
}

// 置顶的那一行：第一段（对线，或垫底的第一样）直接展开，少点一下
const openFirst = (html) => html.replace('<details class="sub">', '<details class="sub" open>');
// 一行点开后的内容：出装 → 自己的笔记 → 101 打法；没有专门打法就用垫底的（fallbackHtml）
function notesHtml(id, enemy) {
  const mine = enemy ? pairNotes(id, enemy) : [];
  const ai = enemy ? aiNote(id, enemy) : null;
  // 先选里（还没有对面）给个「我选了它」：之后点开对面，这个对位直接置顶
  const set = !enemy && id !== getPick() ? `<button type="button" class="setpick" data-id="${id}">我选了${nameOf(id)}：之后点对面直接看这个对位</button>` : '';
  return buildHtml(id, enemy) + myNotesHtml(mine) + (ai ? aiHtml(ai, id, enemy) : enemy ? fallbackHtml(id, enemy) : '') + set;
}

// 101 没有专门写「我打对面」时垫底，按接近程度排：
//   1. 对面视角：101 写给对面的「对面打我」，反过来看他想怎么打我
//   2. 对面的技能怎么应对：从别的英雄打它的打法里摘的（notes.vs），不分我拿谁
//   3. 官方提示：对抗这个英雄的技巧（notes.tips）
const revNote = (mine, enemy) => state.notes?.ai?.[enemy]?.[mine] || state.aiMore[mine]?.[enemy] || null;
function fallbackHtml(mine, enemy) {
  const rev = revNote(mine, enemy), vs = state.notes?.vs?.[enemy], tips = state.notes?.tips?.[enemy] || [];
  if (!rev && !vs && !tips.length) return '';
  const me = nameOf(mine), en = nameOf(enemy);
  return `<div class="ai fb"><div class="src">101 没有专门写${me}打${en}。下面是能找到的最接近的，点开看：</div>` +
    (rev ? `<details class="sub"><summary>对面视角：${en}打${me}</summary><p class="hint">101 写给对面的${rev.v ? `（${rev.v} ${rev.tier}）` : ''}。文字里的「你」是${en}，「对方」是你，反过来看他想怎么打你。</p>${aiHtml(rev)}</details>` : '') +
    (vs ? `<details class="sub"><summary>${en}的技能怎么应对</summary><p class="hint">摘自 101「${nameOf(vs.from)}打${en}」（${vs.v} ${vs.tier}）。讲${en}技能的部分通用，提到的己方技能是${nameOf(vs.from)}的。</p>` +
      vs.skills.map(([t, s]) => `<p>${t ? `<b>${esc(t)}</b>` : ''}${esc(s)}</p>`).join('') + '</details>' : '') +
    (tips.length ? `<details class="sub"><summary>官方提示：对抗${en}</summary>${tips.map((s) => `<p>${esc(s)}</p>`).join('')}</details>` : '') + '</div>';
}

function compNote() {
  const on = TOGGLES.filter((t) => !t.buildOnly && isOn(t.key)).map((t) => t.label);
  return on.length ? `<div class="note">阵容开关：${on.join('、')}。合阵容的英雄（标了 + 的）排序时每合一项加 ${BONUS} 个点（半前排补前排加一半），最多加 ${BONUS_CAP} 个点；档位门槛不变，显示的胜率也不含加分。</div>` : '';
}

// ---------- 我选的英雄 ----------
// 先选了英雄、对面后出：记住「我选了谁」，点开对面时把这个对位置顶展开（胜率、出装、打法），不用在列表里找。
// 在详情顶上搜、点快选，或者在先选里点「我选了它」。记 45 分钟（一局选人到进游戏），过了自动不再置顶
const PICK_TTL = 45 * 60 * 1000;
const getPick = () => (state.pick && Date.now() - state.pick.t < PICK_TTL && state.champs[state.pick.id] ? state.pick.id : null);
function setPick(id) {
  state.pick = id ? { id, t: Date.now() } : null;
  try { if (id) localStorage.setItem('pick', JSON.stringify(state.pick)); else localStorage.removeItem('pick'); } catch {}
}
function pickHtml(enemy) {
  const id = getPick();
  const pinned = id && id !== enemy
    ? `<h3>你选的 <small>${enemy ? `${nameOf(id)}打${nameOf(enemy)}` : '出装'}</small><button type="button" class="unpick">清掉</button></h3>` +
      rowHtml({ id, tier: tierOf(id), ...((enemy && wrAny(id, enemy)) || { wr: null, games: null }) }, enemy, true)
    : '';
  // 快选：先选顺序最前面的几个，一点就置顶，不用打字
  const quick = id || !enemy ? '' : `<div class="quick">${blindList().filter((r) => r.id !== enemy).slice(0, 4)
    .map((r) => `<button type="button" class="setpick" data-id="${r.id}"><img src="${icon(r.id)}" alt="">${nameOf(r.id)}</button>`).join('')}</div>`;
  return `<div class="mypick">${pinned}` +
    `<input id="pq" class="cq" type="search" placeholder="${id ? '换一个：搜你选的英雄' : enemy ? '已经选好了？搜你选的英雄，置顶看这个对位' : '搜别的英雄看出装'}" autocomplete="off">` +
    `<div id="pres" class="results static"></div>${quick}</div>`;
}
const renderPickSearch = (q) => { $('#pres').innerHTML = resultsHtml(search(q).filter((c) => c.id !== state.openEnemy).slice(0, 6)); };
const rerenderSheet = () => { if (state.sheet === 'enemy' && state.openEnemy) openEnemy(state.openEnemy, true); else if (state.sheet === 'blind') openBlind(); };

function openEnemy(enemy, refresh = false) {
  const d = state.data[state.server];
  const minePicks = myPicks(enemy);
  const few = minePicks.length < FEW;
  const mine = minePicks.slice(0, SHOW), moreMine = minePicks.slice(SHOW);
  const glob = globalPicks(enemy, few);
  const good = (list) => list.filter((r) => r.wr >= BANDS[1].min).length;
  const games = d.games[enemy] || 0;
  // 上面没列到（没过门槛）、但有笔记的对位，收在最下面
  const listed = new Set([...minePicks, ...glob].map((r) => r.id));
  const others = state.notes ? state.list.filter((id) => id !== enemy && !listed.has(id) && hasMainNote(id, enemy))
    .map((id) => ({ id, tier: tierOf(id), mine: pairNotes(id, enemy).length, ...(wrAny(id, enemy) || { wr: null, games: null }) }))
    .sort((x, y) => y.mine - x.mine || (y.wr ?? 0) - (x.wr ?? 0)) : [];
  const general = state.notes?.general?.[enemy] || [];
  const anyNotes = general.length || others.length || [...minePicks, ...glob].some((r) => hasNote(r.id, enemy));
  state.openEnemy = enemy; state.sheet = 'enemy';
  $('#sheetBody').innerHTML =
    `<div class="head"><img src="${icon(enemy)}" alt=""><div><h2>对面 ${nameOf(enemy)}</h2><small>${d.label} · 这个英雄上单共 ${games.toLocaleString()} 局</small></div></div>` +
    (general.length ? `<h3>你的笔记 <small>对面${nameOf(enemy)}，拿谁都要注意</small></h3>${myNotesHtml(general)}` : '') +
    pickHtml(enemy) +
    `<h3>你拿 <small>${minePicks.length ? `过了档位门槛的 ${minePicks.length} 个，其中占优势的 ${good(minePicks)} 个，` : ''}按对位胜率排${anyOn() ? '（含阵容加分）' : ''}</small></h3>` +
    (mine.length ? mine.map((r) => rowHtml(r, enemy)).join('') : `<div class="empty">${d.label}这个对面的局数不够。${glob.length ? '先看下面按全球数据推荐的。' : '全球也没有，按先选来：奥恩、厄加特。'}</div>`) +
    (moreMine.length ? `<details class="others"><summary>再看 ${moreMine.length} 个${good(moreMine) ? `（还有 ${good(moreMine)} 个占优势）` : '（五五开上下）'}</summary>${moreMine.map((r) => rowHtml(r, enemy)).join('')}</details>` : '') +
    (glob.length ? `<details class="others"${few ? ' open data-auto' : ''}><summary>${d.label}局数不够，按全球数据${few ? '推荐' : '占优势'}的（${glob.length}）</summary>${glob.map((r) => rowHtml(r, enemy)).join('')}</details>` : '') +
    (others.length ? `<details class="others"><summary>其他有笔记的对位（${others.length}）</summary>${others.map((r) => rowHtml(r, enemy)).join('')}</details>` : '') +
    compNote() +
    (state.builds ? `<div class="note">点任意一行看出装。有打${nameOf(enemy)}的对位出装（全球黄金+）就用对位的，跟平时不一样的地方标「换了」；没有就是不分对手的通用出装。填了对面阵容（3 人以上）或点了「对面」的开关，出装下面会多一块按阵容怎么改。</div>` : '') +
    (anyNotes ? `<div class="note">标了「笔记」「101」的点开看对位打法。「笔记」是你自己的；「101」是腾讯 AI 写的（${state.notes.aiSource}），质量参差，只当参考。没标的点开也有垫底的：对面视角的打法、对面技能怎么应对、官方提示。</div>` : '') +
    `<div class="note">胜率是你的英雄打 ${nameOf(enemy)} 的胜率。${d.label}少于 ${MIN_GAMES} 局的对位改看全球数据（标「全球」），全球也不够的不列；其余按 ${K} 局的权重往全球胜率拉，场次少的不会因为偶然结果排到前面，主要看全球数据。</div>`;
  if (!$('#sheet').open) $('#sheet').showModal();
  if (!refresh) $('#sheet .sheet').scrollTop = 0;
  loadMore(enemy);
}

// 补全的 101 打法：一个英雄一个文件（data/ai/X.json = 别人打 X 的打法），用到才下载。没有文件或断网就算了，下次再试
const aiLoads = {};
function loadAi(id) {
  if (!state.notes?.more?.includes(id)) return Promise.resolve(false); // 笔记还没到就先不拉，到了会再刷新一次
  return (aiLoads[id] ||= getJson(`data/ai/${id}.json`).then((j) => { state.aiMore[id] = j; return true; }, () => { delete aiLoads[id]; return false; }));
}
// 点开对面时：拉「别人打对面」（我方各行的打法）和「别人打我选的英雄」（对面视角要用）。
// 到了以后原地刷新；已经自己展开了某一行、或者正在搜，就只更新置顶那一行，免得把展开的收起来
async function loadMore(enemy) {
  const need = [enemy, getPick()].filter((id) => id && !(id in state.aiMore) && state.notes?.more?.includes(id));
  if (!need.length) return;
  await Promise.all(need.map(loadAi));
  if (!need.some((id) => id in state.aiMore) || !$('#sheet').open || state.openEnemy !== enemy) return;
  if ($('#sheetBody details[open]:not(.pin):not([data-auto])') || $('#pq')?.value) {
    const p = $('#sheetBody details.pin');
    if (p) p.querySelector('.notes').innerHTML = openFirst(notesHtml(p.dataset.id, enemy));
  } else openEnemy(enemy, true);
}
// 展开一行时：这个对位没有专门打法，就去拉「别人打这个英雄」，看有没有对面视角的
async function fillRow(d) {
  const id = d.dataset.id, enemy = state.openEnemy;
  if (!enemy || aiNote(id, enemy) || revNote(id, enemy) || id in state.aiMore) return;
  if (!(await loadAi(id))) return;
  if (d.isConnected && state.openEnemy === enemy && revNote(id, enemy)) d.querySelector('.notes').innerHTML = notesHtml(id, enemy);
}

// 笔记晚到：正在看详情的话，原地刷新（已展开的会收起，所以只在没展开时刷新）
async function loadNotes() {
  const [notes, builds] = await Promise.all([getJson('data/notes.json').catch(() => null), getJson('data/builds.json').catch(() => null)]);
  if (builds && Object.keys(builds.b).length) state.builds = builds;
  if (notes) state.notes = notes;
  if (!notes && !builds) return;
  if ($('#sheet').open && state.openEnemy && !$('#sheetBody details[open]:not(.pin):not([data-auto])') && !$('#pq')?.value) openEnemy(state.openEnemy, true);
}

function openBlind() {
  state.openEnemy = null; state.sheet = 'blind';
  const list = blindList().slice(0, 10);
  $('#sheetBody').innerHTML =
    `<div class="head"><div><h2>先选</h2><small>${state.data[state.server].label} · 对面上单还没出</small></div></div>` +
    `<h3>顺序 <small>${anyOn() ? '先看合不合阵容，一样合的奥恩、厄加特优先，再按平均胜率' : '奥恩 → 厄加特 → 其余 4、5 档按平均胜率'}</small></h3>` +
    list.map((r) => rowHtml({ ...r, games: null })).join('') +
    (getPick() ? '' : '<h3>别的英雄</h3>') + pickHtml(null) +
    compNote() +
    `<div class="note">平均胜率 = 对出场最多的 ${BLIND_POOL} 个上单的胜率，按它们的出场次数加权。版本强不强、被克多不多都算在里面。</div>` +
    '<div class="note">选好了就点开那一行，点「我选了它」：之后对面出了上单，点开对面，你这个对位会置顶展开（记 45 分钟）。</div>';
  if (!$('#sheet').open) $('#sheet').showModal();
}

// ---------- 阵容面板 ----------
function slotHtml(side, i) {
  const id = state.comp[side][i];
  const sel = state.slot.side === side && state.slot.i === i;
  return `<button type="button" class="slot${sel ? ' sel' : ''}${id ? ' filled' : ''}" data-side="${side}" data-i="${i}">` +
    (id ? `<img src="${icon(id)}" alt=""><span>${nameOf(id)}</span>` : '<b>+</b>') + '</button>';
}

function renderCompSheet() {
  const notes = state.auto.notes;
  const auto = TOGGLES.filter((t) => state.auto.on.has(t.key)).map((t) => t.label);
  $('#slots').innerHTML =
    `<h3>我方队友 <small>不算你自己</small></h3><div class="slots">${[0, 1, 2, 3].map((i) => slotHtml('ally', i)).join('')}</div>` +
    `<h3>对面</h3><div class="slots">${[0, 1, 2, 3, 4].map((i) => slotHtml('enemy', i)).join('')}</div>`;
  $('#compSummary').innerHTML =
    [notes.ally || '我方填满 2 个以上开始判断', notes.enemy || '对面填满 3 个以上开始判断'].map((s) => `<div>${s}</div>`).join('') +
    `<div class="auto-on">自动打开：${auto.length ? auto.join('、') : '无'}</div>` +
    '<div class="hint">点已填的格子可以清掉重填。判断不对就在页面上直接点开关改，手动的优先。</div>';
}

function openComp() {
  state.openEnemy = null; state.sheet = 'comp';
  const firstEmpty = ['ally', 'enemy'].flatMap((s) => state.comp[s].map((v, i) => (v ? null : { side: s, i }))).find(Boolean);
  state.slot = firstEmpty || { side: 'ally', i: 0 };
  $('#sheetBody').innerHTML =
    '<div class="head"><div><h2>填阵容</h2><small>选人空闲时填，开关会自动算好</small></div></div>' +
    '<div id="slots"></div>' +
    '<input id="cq" class="cq" type="search" placeholder="搜英雄，填进选中的格子" autocomplete="off">' +
    '<div id="cres" class="results static"></div>' +
    '<div id="compSummary" class="summary"></div>';
  renderCompSheet();
  $('#sheet').showModal();
}

function nextEmptySlot(after) {
  const order = ['ally', 'enemy'].flatMap((s) => state.comp[s].map((_, i) => ({ side: s, i })));
  const start = order.findIndex((x) => x.side === after.side && x.i === after.i);
  for (let k = 1; k <= order.length; k++) {
    const x = order[(start + k) % order.length];
    if (!state.comp[x.side][x.i]) return x;
  }
  return after;
}

// ---------- 搜索 ----------
function search(q) {
  q = q.trim().toLowerCase();
  if (!q) return [];
  return state.list
    .map((id) => state.champs[id])
    .filter((c) => [c.name, c.title, c.epithet, c.id, c.keywords].join(',').toLowerCase().includes(q))
    .slice(0, 12);
}

const resultsHtml = (hits) => hits.map((c) => `<button type="button" data-id="${c.id}"><img src="${icon(c.id)}" alt=""><span>${c.name} <small>${c.title}</small></span></button>`).join('');

function renderResults() {
  const hits = search($('#q').value);
  const box = $('#results');
  box.hidden = hits.length === 0;
  box.innerHTML = resultsHtml(hits);
}

function renderFoot() {
  const d = state.data[state.server];
  $('#foot').innerHTML = `数据：${d.source}，${d.fetched} 拉取。<br>第一段是这个服上单出场最多的 ${GRID_SIZE} 个，第二段是其余全部英雄，都按出场次数排。写「—」的是本服和全球都没有够场次的数据。格子带亮边的，是阵容开关把推荐换了人。`;
}

// ---------- 切服 ----------
async function setServer(server) {
  if (!state.data[server]) state.data[server] = await getJson(`data/${server}.json`);
  state.server = server;
  state.base = computeBase(state.data[server]);
  try { localStorage.setItem('server', server); } catch {}
  document.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.server === server)));
  renderBlind();
  renderGrid();
  renderFoot();
}

// ---------- 屏幕常亮 ----------
let wakeLock = null;
async function keepAwake() {
  try { if (!wakeLock && document.visibilityState === 'visible') { wakeLock = await navigator.wakeLock?.request('screen'); wakeLock?.addEventListener('release', () => { wakeLock = null; }); } } catch {}
}

// ---------- 启动 ----------
async function main() {
  const [champs, pool, global] = await Promise.all([
    getJson('data/champions.json'), getJson('data/pool.json'),
    getJson('data/global.json').catch(() => ({ m: {} })), // 拿不到就退回往 50% 拉
  ]);
  state.global = global.m;
  for (const c of champs) state.champs[c.id] = c;
  state.list = champs.map((c) => c.id);
  state.pool = pool;
  try { state.pick = JSON.parse(localStorage.getItem('pick')); } catch {}
  loadComp();
  analyze();
  renderComp();

  let saved = null;
  try { saved = localStorage.getItem('server'); } catch {}
  await setServer(saved === 'na' ? 'na' : 'cn');

  document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => setServer(b.dataset.server)));
  $('#grid').addEventListener('click', (e) => { const c = e.target.closest('.cell'); if (c) openEnemy(c.dataset.id); });
  $('#blind').addEventListener('click', openBlind);
  $('#q').addEventListener('input', renderResults);
  $('#results').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    $('#q').value = ''; renderResults(); $('#q').blur(); openEnemy(b.dataset.id);
  });

  // 阵容开关：点一下切换，和自动判断一致时回到自动
  $('#comp').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (chip) {
      const key = chip.dataset.key;
      const next = !isOn(key);
      if (next === state.auto.on.has(key)) delete state.override[key]; else state.override[key] = next;
      compChanged();
      return;
    }
    if (e.target.closest('#compOpen')) openComp();
    if (e.target.closest('#compClear')) {
      state.comp = { ally: [null, null, null, null], enemy: [null, null, null, null, null] };
      state.override = {};
      compChanged();
    }
  });

  // 阵容面板（和详情共用一个弹层）
  $('#sheetBody').addEventListener('click', (e) => {
    const slot = e.target.closest('.slot');
    if (slot) {
      const side = slot.dataset.side, i = Number(slot.dataset.i);
      if (state.comp[side][i]) { state.comp[side][i] = null; compChanged(); }
      state.slot = { side, i };
      renderCompSheet();
      $('#cq')?.focus();
      return;
    }
    if (e.target.closest('[data-tp]')) {
      state.tp = !state.tp;
      try { localStorage.setItem('tp', state.tp ? '1' : '0'); } catch {}
      document.querySelectorAll('.build[data-bid]').forEach((el) => { el.outerHTML = buildHtml(el.dataset.bid, el.dataset.be || null); });
      return;
    }
    const sp = e.target.closest('.setpick, #pres button');
    if (sp) { setPick(sp.dataset.id); rerenderSheet(); if (state.sheet === 'enemy') $('#sheet .sheet').scrollTop = 0; return; }
    if (e.target.closest('.unpick')) { setPick(null); rerenderSheet(); return; }
    const hit = e.target.closest('#cres button');
    if (hit) {
      state.comp[state.slot.side][state.slot.i] = hit.dataset.id;
      state.slot = nextEmptySlot(state.slot);
      $('#cq').value = ''; $('#cres').innerHTML = '';
      compChanged();
      renderCompSheet();
      $('#cq').focus();
    }
  });
  $('#sheetBody').addEventListener('input', (e) => {
    if (e.target.id === 'cq') $('#cres').innerHTML = resultsHtml(search(e.target.value).slice(0, 8));
    if (e.target.id === 'pq') renderPickSearch(e.target.value);
  });
  // toggle 不冒泡，用捕获
  $('#sheetBody').addEventListener('toggle', (e) => { if (e.target.matches?.('details.nrow') && e.target.open) fillRow(e.target); }, true);

  $('#sheet .close').addEventListener('click', () => $('#sheet').close());
  $('#sheet').addEventListener('close', () => { if (!$('#sheet').open) state.openEnemy = null; }); // 关闭事件是延后来的，这时可能已经又打开了
  $('#sheet').addEventListener('click', (e) => { if (e.target === $('#sheet')) $('#sheet').close(); });

  loadNotes(); // 不等它：速查表先能用，笔记是选完人才看的

  keepAwake();
  document.addEventListener('click', keepAwake);
  document.addEventListener('visibilitychange', keepAwake);
  // 离线缓存只在正式网址开；本地预览（localhost）不开，免得改了代码还看到旧的
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  if ('serviceWorker' in navigator && !local && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
}

main().catch((e) => { document.body.insertAdjacentHTML('beforeend', `<p style="padding:12px;color:#ef6b6b">加载失败：${e.message}</p>`); });
