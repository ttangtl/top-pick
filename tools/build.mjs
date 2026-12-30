// 把 data/raw/ 的原始数据整理成网页用的文件，写到 web/。改了英雄池或拉了新数据后跑：node tools/build.mjs
//   web/data/champions.json  英雄名字、外号、搜索关键词
//   web/data/pool.json       档位（来自 data/英雄池.json）
//   web/data/na.json         美服：上单出场顺序 + 对位表
//   web/data/cn.json         国服：上单出场顺序 + 对位表（韩服打底，101 的两头各 5 个覆盖）
//   web/data/global.json     全球对位表（网页里当收缩目标：场次少的对位往全球胜率拉）
//   web/data/builds.json     出装：每个英雄上单的通用出装（符文、召唤师技能、出门装、加点、核心装备）+ 打各个对手时和通用不一样的地方（网页打开后再加载）
//   web/data/notes.json      对位笔记：Terry 自己的 + 101 腾讯 AI 写的对位打法（网页打开后再加载）
//   web/icons/*.jpg          英雄头像（原图在 data/raw/icons/，没有才下载；压成 JPEG）
//   web/sw.js                离线缓存（文件清单每次重新生成）
import { readFile, writeFile, mkdir, access, readdir, unlink, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WEB = join(ROOT, 'web');
const readJson = async (p) => JSON.parse(await readFile(join(ROOT, p), 'utf8'));

const { ddVersion, champions } = await readJson('data/raw/champions.json');
const ugg = await readJson('data/raw/ugg.json');
const cn101 = await readJson('data/raw/cn101.json');
const poolSrc = await readJson('data/英雄池.json');
const nick = await readJson('data/外号.json');
const { 说明: _aliasNote, ...aliases } = await readJson('data/别名.json'); // 搜索用的别名（女枪这类）
for (const id of Object.keys(aliases)) if (!champions.some((c) => c.id === id)) console.warn(`别名.json 里有不认识的 ID：${id}`);

const idByKey = Object.fromEntries(champions.map((c) => [c.key, c.id]));

// 阵容开关用的英雄标签：伤害类型来自数据（data/raw/attrs.json），其余来自 data/英雄标签.json
// 前排分两档：硬前排 front=1，半前排 front=0.5
let attrs = {};
try { attrs = (await readJson('data/raw/attrs.json')).attrs; } catch { console.warn('没有 data/raw/attrs.json，先跑 node tools/fetch-attrs.mjs'); }
const tagSrc = await readJson('data/英雄标签.json');
const tagSet = (k) => new Set(tagSrc[k] || []);
const TAGS = {
  engage: tagSet('开团'), engageSemi: tagSet('开团_半'), dive: tagSet('突进'), antiTank: tagSet('克坦克'),
  antiAD: tagSet('扛物理'), antiAP: tagSet('扛魔法'), antiDive: tagSet('抗突进'),
  frontHard: tagSet('前排_硬'), frontSemi: tagSet('前排_半'),
  antiAuto: tagSet('克普攻'), auto: tagSet('普攻型'),
};
function guessDmg(a) {
  if (!a?.info) return 'AD';
  return a.info.magic > a.info.attack + 1 ? 'AP' : a.info.attack > a.info.magic + 1 ? 'AD' : 'BOTH';
}
// 每个标签都可以有「_半」名单：在主名单里算 1，在「_半」名单里算 0.5
const level = (name, id) => (tagSet(name).has(id) ? 1 : tagSet(`${name}_半`).has(id) ? 0.5 : 0);
function traitsOf(id) {
  const a = attrs[id];
  const dmg = a?.dmgMain || guessDmg(a);
  const t = { dmg, dmgTop: a?.dmgTop || dmg };
  const set = (k, v) => { if (v) t[k] = v; };
  set('front', level('前排_硬', id) || (TAGS.frontSemi.has(id) ? 0.5 : 0));
  set('engage', level('开团', id));
  set('dive', level('突进', id));
  set('antiTank', level('克坦克', id));
  set('antiAD', level('扛物理', id)); // 只看技能，硬前排不自动算（11-26 Terry 定）
  set('antiAP', level('扛魔法', id));
  set('antiDive', level('抗突进', id));
  set('antiAuto', level('克普攻', id));
  set('auto', level('普攻型', id));
  set('heal', level('回血', id)); // 这两个只用在按阵容推荐出装，不影响推荐谁
  set('cc', level('控制', id));
  // 下面两个只在详情里标出来，不加分
  set('shred', level('破甲', id)); // 技能能削抗性，帮队友打坦克
  set('wall', level('挡飞行道具', id)); // 风墙这类，挡远程普攻和技能弹道
  set('global', level('全图支援', id));
  set('split', level('分带', id));
  return t;
}
for (const k of ['engage', 'engageSemi', 'dive', 'antiTank', 'antiAD', 'antiAP', 'antiDive', 'frontHard', 'frontSemi', 'antiAuto', 'auto']) {
  for (const id of TAGS[k]) if (!champions.some((c) => c.id === id)) console.warn(`英雄标签里有不认识的 ID：${id}（${k}）`);
}

// 对位表 m[A][B] = [A 的胜场, 场次]（A 打 B，上单）
function matrixFromUgg(region) {
  const m = {};
  for (const [aKey, opps] of Object.entries(ugg[region])) {
    const a = idByKey[aKey]; if (!a) continue;
    for (const [bKey, [oppWins, games]] of Object.entries(opps)) {
      const b = idByKey[bKey]; if (!b || games <= 0) continue;
      (m[a] ||= {})[b] = [games - oppWins, games];
    }
  }
  // 只有一方有记录时，用另一方补上
  for (const a of Object.keys(m)) for (const [b, [w, g]] of Object.entries(m[a])) {
    if (!m[b]?.[a]) (m[b] ||= {})[a] = [g - w, g];
  }
  return m;
}

function gamesByChampion(m) {
  return Object.fromEntries(Object.entries(m).map(([a, opps]) => [a, Object.values(opps).reduce((s, [, g]) => s + g, 0)]));
}

// ---------- 美服 ----------
const na = matrixFromUgg('na');
const naGames = gamesByChampion(na);
const naOrder = Object.keys(naGames).sort((x, y) => naGames[y] - naGames[x]);

// ---------- 国服：韩服打底，101 覆盖两头 ----------
const cn = matrixFromUgg('kr');
let overrides = 0;
for (const [aKey, { bad, good }] of Object.entries(cn101.matchups)) {
  const a = idByKey[aKey]; if (!a) continue;
  for (const [bKey, wr, games] of [...bad, ...good]) {
    const b = idByKey[bKey]; if (!b || !games) continue;
    const w = Math.round((wr * games) / 100);
    (cn[a] ||= {})[b] = [w, games];
    (cn[b] ||= {})[a] = [games - w, games];
    overrides++;
  }
}
const cnTop = cn101.top.map((t) => idByKey[t.key]).filter(Boolean);
const krGames = gamesByChampion(cn);
const cnOrder = [...cnTop, ...Object.keys(krGames).filter((c) => !cnTop.includes(c)).sort((x, y) => krGames[y] - krGames[x])];

// ---------- 全球：两个服的收缩目标 ----------
// 场次少的对位往全球胜率拉（网页里 app.js 的 prior），两个服共用一份
if (!ugg.global) console.warn('data/raw/ugg.json 里没有全球数据，先跑 node tools/fetch-data.mjs；这次收缩目标退回 50%');
const glob = ugg.global ? matrixFromUgg('global') : {};

// ---------- 出装（U.GG 上单：通用 + 按对手） ----------
// 把 ID 换成中文名，网页直接显示。每个英雄：符文、召唤师技能、出门装、加点、核心三件、第 4/5/6 件常见选择
let buildSrc = null;
try { buildSrc = await readJson('data/raw/builds.json'); } catch { console.warn('没有 data/raw/builds.json，先跑 node tools/fetch-data.mjs；这次不带出装'); }
const buildsOut = {};
const compOut = {}; // compOut[我] = 按对面阵容换出装用的数据，见下面「按阵容」
let fxOut = {};     // 装备中文名 → 效果标签（fetch-data.mjs 的 itemFx）
const mBuildsOut = {}; // mBuildsOut[我][对手] = { g: 核心局数, patch, 和通用不一样的字段…, d: '明显不同的字段' }
let mPairs = 0, mChanged = 0;
if (buildSrc) {
  const { items, styles, runes, spells, shards = {}, runeSlot = {} } = buildSrc.names;
  // U.GG 的 6 个符文只有基石固定在最前，其余乱序、主系副系混着（2026-12-07 查：2889 套里 2215 套主副系混了）。
  // 排成游戏里的顺序：主系 4 个按行，再副系 2 个按行。网页按「前 4 个主系、后 2 个副系」显示
  const sortPerks = (r) => {
    const rank = (id) => { const [style, row] = runeSlot[id] || []; return (style === r.primary ? 0 : style === r.sub ? 10 : 20) + (row ?? 9); };
    return r.perks.every((id) => runeSlot[id]) ? [...r.perks].sort((x, y) => rank(x) - rank(y)) : r.perks;
  };
  const nm = (dict, id) => dict[id] || String(id);
  const patchOf = (p) => (p || buildSrc.patch).replace(/_/g, '.');
  // 核心三件不给胜率：能做出三件装的局本来就打得久、没被打崩，胜率普遍 54% 上下，看了会误会。改给「占这个英雄多少局」：
  // 占比低（奥恩只有 3%）说明大家出法很散，这一套只是最常见的一种
  const toWeb = (b) => ({
    runes: b.runes && { primary: nm(styles, b.runes.primary), sub: nm(styles, b.runes.sub), perks: sortPerks(b.runes).map((r) => nm(runes, r)) },
    spells: b.spells?.ids.map((s) => nm(spells, s)),
    start: b.start?.ids.map((i) => nm(items, i)),
    core: b.core && { items: b.core.ids.map((i) => nm(items, i)), games: b.core.games, share: b.games ? Math.round((1000 * b.core.games) / b.games) / 10 : null },
    skills: b.skills && { first: b.skills.order.slice(0, 3), priority: b.skills.priority },
    // 碎片：名字全有才给，免得显示一串数字
    shards: b.shards?.ids.every((s) => shards[s]) ? b.shards.ids.map((s) => shards[s]) : undefined,
    later: b.later.map((slot) => slot.map(([i]) => nm(items, i))),
  });
  for (const [key, b] of Object.entries(buildSrc.builds)) {
    const id = idByKey[key]; if (!id) continue;
    buildsOut[id] = { region: b.region, games: b.games, patch: patchOf(b.patch), ...toWeb(b) };
  }

  // 对位出装（全球黄金+）。在某个对手的详情里，整套换成打这个对手的出装，跟「平时」不一样的项标出来。
  // 「平时」= 这个英雄打各个对手时最常见的那个选择（每项单独取众数），不拿通用出装比：
  //   - 通用出装有的用美服，美服和全球习惯不同（奥拉夫美服带虚弱、全球带幽灵），比出来全是假差别；
  //   - 通用出装文件和对位文件选法也对不上（弗拉基米尔通用写引燃，28 个对位全是幽灵）。
  // 同一套对位文件内部比，差别才是「打这个对手才换」。对位不到 MIN_PAIRS 个的英雄，平时就用全球通用出装（ref）。
  // 某一项场次不到 FIELD_MIN 就用平时的。d 记明显不同的项（核心装备换了、基石换了、出门 / 召唤师换了），网页标出来；
  // 只是顺序、小符文、后面几件不同的，照样换成对位的，但不标
  // 输出 mBuildsOut[我] = { base: 平时那套, o: { 对手: { g: 核心局数, patch, 跟平时不一样的项…, d } } }
  // 第 4～6 件不在这里比：对位文件里那一项其实是不分对手的通用数据（2026-12-19 查，局数比对位总局数还多）
  const FIELD_MIN = 100, MIN_PAIRS = 5;
  fxOut = Object.fromEntries(Object.entries(buildSrc.names.itemFx || {}).filter(([i]) => Number(i) < 10000).map(([i, fx]) => [items[i], fx])); // 五位以上的 ID 是别的模式的同名装备
  let mSrc = null;
  try { mSrc = await readJson('data/raw/matchup_builds.json'); } catch { console.warn('没有 data/raw/matchup_builds.json，这次不带对位出装'); }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const sameSet = (a = [], b = []) => same([...a].sort(), [...b].sort());
  // 每项：games 用哪一项的场次判断够不够；big 判断算不算「明显不同」
  const FIELDS = {
    core: { big: (a, b) => !sameSet(a?.items, b?.items) },
    runes: { big: (a, b) => a?.perks[0] !== b?.perks[0] },
    shards: {},
    start: { big: (a, b) => !sameSet(a, b) },
    spells: { big: (a, b) => !sameSet(a, b) },
    skills: {},
  };
  const key = (f, v) => JSON.stringify(f === 'core' ? v?.items : f === 'spells' ? v && [...v].sort() : v);
  for (const [meKey, opps] of Object.entries(mSrc?.b || {})) {
    const me = idByKey[meKey], raw = buildSrc.builds[meKey]; if (!buildsOut[me]) continue;
    const ref = toWeb(raw.ref || raw);
    const rows = Object.entries(opps).filter(([oppKey, mb]) => idByKey[oppKey] && (mb.core?.games || 0) >= FIELD_MIN)
      .map(([oppKey, mb]) => [idByKey[oppKey], mb, toWeb(mb)]);
    mPairs += Object.keys(opps).length;
    if (!rows.length) continue;
    const enough = (mb, f) => (mb[FIELDS[f].games || f]?.games || 0) >= FIELD_MIN && mb[f] != null;
    // 按阵容：从这个英雄打各个上单的对位出装里归纳。伤害类型按对面上单算，是真实出装，不是推的
    //   ad / ap：打物理 / 魔法上单时最常出的核心三件，n/of = 多少个对位里有多少个这么出。
    //     里面要真有护甲 / 魔抗才算（石头人打魔法上单常出全法强，那是打脆皮，不是因为对面魔法多）
    //   tank：打硬前排时换了基石的话，最常带的整套符文
    const group = (f, test, attr) => {
      const hit = rows.filter(([opp, mb]) => enough(mb, f) && test(traitsOf(opp))), votes = {};
      for (const [, , w] of hit) { const k = JSON.stringify(f === 'core' ? w.core.items : w.runes); (votes[k] ||= [0, f === 'core' ? w.core.items : w.runes])[0]++; }
      const t = Object.values(votes).filter(([, v]) => !attr || v.some((i) => (fxOut[i] || '').split(' ').includes(attr))).sort((x, y) => y[0] - x[0])[0];
      return t && hit.length >= 4 && t[0] / hit.length >= (attr ? 0.3 : 0.75) ? { v: t[1], n: t[0], of: hit.length } : undefined;
    };
    const seen = {}; // 这个英雄真实会出的成装：各个对位的核心 + 通用第 4～6 件，按出现多少排
    for (const [, mb, w] of rows) for (const i of w.core?.items || []) seen[i] = (seen[i] || 0) + 1;
    for (const src of [raw, raw.ref]) (src ? toWeb(src).later.flat() : []).forEach((i) => { seen[i] = (seen[i] || 0) + 1; });
    compOut[me] = {
      ad: group('core', (t) => t.dmg === 'AD', 'armor'), ap: group('core', (t) => t.dmg === 'AP', 'mr'), tank: group('runes', (t) => t.front === 1),
      pool: Object.entries(seen).sort((x, y) => y[1] - x[1]).map(([i]) => i),
    };
    const base = {};
    for (const f of Object.keys(FIELDS)) {
      const votes = {};
      for (const [, mb, w] of rows) if (enough(mb, f) && w[f] != null) { const k = key(f, w[f]); (votes[k] ||= [0, w[f]])[0]++; }
      const top = Object.values(votes).sort((x, y) => y[0] - x[0])[0];
      base[f] = rows.length >= MIN_PAIRS && top ? top[1] : ref[f];
    }
    if (base.core) delete base.core.share; // 平时这套是众数，没有「占多少局」
    const o = {};
    for (const [opp, mb, w] of rows) {
      const out = {}, d = [];
      for (const [f, { big }] of Object.entries(FIELDS)) {
        if (!enough(mb, f) || key(f, w[f]) === key(f, base[f])) continue;
        out[f] = w[f];
        if (big && big(w[f], base[f])) d.push(f);
      }
      if (out.core) delete out.core.share;
      if (d.length) mChanged++;
      o[opp] = { g: mb.core.games, patch: patchOf(mb.patch), ...out, ...(d.length ? { d: d.join(',') } : {}) };
    }
    mBuildsOut[me] = { base, o };
  }
}

// ---------- 对位笔记 ----------
// Terry 自己的（data/对位笔记.json，他口头说、用 tools/note.mjs 加）+ 101 腾讯 AI 写的对位打法（data/raw/cn101_notes.json）
// 101 的文字用 # 分段，分等级打法写成「1_……」「3-4_……」，技能应对写成「Q_……」，这里拆好给网页
const myNotes = await readJson('data/对位笔记.json');
let aiSrc = { notes: {} };
try { aiSrc = await readJson('data/raw/cn101_notes.json'); } catch { console.warn('没有 data/raw/cn101_notes.json，先跑 node tools/fetch-data.mjs'); }
const parts = (s) => (s || '').split('#').map((x) => x.trim()).filter(Boolean);
const tagged = (s) => parts(s).map((x) => { const i = x.indexOf('_'); return i > 0 && i <= 4 ? [x.slice(0, i), x.slice(i + 1).trim()] : ['', x]; });
const noteOut = (n) => ({
  wr: n.wr, games: n.games, summary: n.summary || '', laning: tagged(n.laning), skills: tagged(n.skill_responses),
  items: parts(n.counter_items), runes: parts(n.key_runes), spells: n.summoner_spells || '', team: n.teamfight_plan || '',
});
const aiNotes = {};
let aiCount = 0;
for (const [aKey, opps] of Object.entries(aiSrc.notes)) {
  const a = idByKey[aKey]; if (!a) continue;
  for (const [bKey, n] of Object.entries(opps)) {
    const b = idByKey[bKey]; if (!b) continue;
    (aiNotes[a] ||= {})[b] = noteOut(n);
    aiCount++;
  }
}
// 补全的打法（tools/fetch-notes.mjs 攒的：各段位、各版本的两头对位）。黄金+ 当前版本已经有的不重复放。
// 量大（几千对、十几 MB），不进离线缓存清单：按对面英雄拆成 web/data/ai/{对面}.json，点开详情时才下载
const TIER_NAME = { 255: '所有段位', 88: '峡谷之巅', 10: '王者', 9: '宗师', 28: '大师+', 8: '大师', 27: '钻石+', 7: '钻石', 26: '翡翠+', 6: '翡翠', 25: '铂金+', 5: '铂金', 24: '黄金+', 4: '黄金', 3: '白银', 2: '黄铜', 1: '黑铁' };
const aiMore = {}; // aiMore[对面][我] = 打法
let moreCount = 0;
for (const f of await readdir(join(ROOT, 'data', 'raw', 'cn101_all')).catch(() => [])) {
  const a = idByKey[f.replace('.json', '')]; if (!a) continue;
  for (const [bKey, n] of Object.entries(await readJson(`data/raw/cn101_all/${f}`))) {
    const b = idByKey[bKey]; if (!b || aiNotes[a]?.[b]) continue;
    (aiMore[b] ||= {})[a] = { v: n.v, tier: TIER_NAME[n.t] || '', ...noteOut(n) };
    moreCount++;
  }
}
const ids = new Set(champions.map((c) => c.id));
for (const id of [...Object.keys(myNotes['通用']), ...Object.keys(myNotes['对位']), ...Object.values(myNotes['对位']).flatMap(Object.keys)]) {
  if (!ids.has(id)) console.warn(`对位笔记里有不认识的 ID：${id}`);
}
const myCount = Object.values(myNotes['通用']).length + Object.values(myNotes['对位']).reduce((s, o) => s + Object.keys(o).length, 0);

// 没有专门打法的对位用来垫底的两样（都按对面英雄，不分我拿谁）：
//   tips：官方「对抗这个英雄的技巧」（Data Dragon）
//   vs：从别的英雄打它的 101 打法里摘一份「技能应对」（讲对面每个技能怎么躲、什么时候反打，大半通用）。
//       挑版本最新、段位最接近黄金+ 的那份，网页上写明摘自谁
const tipsOut = Object.fromEntries(champions.filter((c) => c.enemytips?.length).map((c) => [c.id, c.enemytips]));
const TIER_PREF = ['黄金+', '黄金', '铂金+', '铂金', '翡翠+', '白银', '翡翠', '所有段位', '钻石+', '钻石', '黄铜', '黑铁'];
const vNum = (v) => { const [a, b] = String(v || '0.0').split('.').map(Number); return a * 1000 + b; };
const vsOut = {};
const offer = (enemy, from, n, v, tier) => {
  if (!n.skills.length) return;
  const cand = { from, v, tier, skills: n.skills }, old = vsOut[enemy];
  const score = (x) => vNum(x.v) * 100 - (TIER_PREF.indexOf(x.tier) + 1 || 99);
  if (!old || score(cand) > score(old)) vsOut[enemy] = cand;
};
for (const [a, opps] of Object.entries(aiNotes)) for (const [b, n] of Object.entries(opps)) offer(b, a, n, aiSrc.version, '黄金+');
for (const [b, mes] of Object.entries(aiMore)) for (const [a, n] of Object.entries(mes)) offer(b, a, n, n.v, n.tier);

// ---------- 写文件 ----------
await mkdir(join(WEB, 'data'), { recursive: true });
await mkdir(join(WEB, 'icons'), { recursive: true });

// ---------- 胜率比较（lolalytics，tools/fetch-lola.mjs） ----------
// U.GG 每格只有最常见的一种。这里对每个英雄（不分对手）比：网页上显示的那种 vs 胜率最高的那种，
// 两边都够 ALT_MIN 局、差至少 ALT_GAP 个百分点才给。只比召唤师、基石、出门、第 1/2 件、加点主次；
// 鞋不比：铁板靴 / 水银是对面物理 / 控制多、对线难打才出的，胜率低是因为局面，不是鞋（2026-12-29 查，几乎每个英雄都是轻灵 / 明朗「更高」）；
// 第 3 件以后不比：做得出第 3 件的局本来就打得久、没崩，胜率反映的是局势，不是装备。
// 第 1/2 件也只跟平均做出时间差不到 ALT_MIN_T 分钟的比（升级过的鞋、晚出的装备都是在打得久的局里，胜率虚高）
// 输出 lolaOut[英雄] = { sp: [[召唤师, 胜率, 局数]…] 给「我带传送」用, alt: [{ f: 项, cur: [名, 胜率, 局数], best: [...] }] }
const ALT_MIN = 10000, ALT_GAP = 1.5, ALT_MIN_T = 2;
const lolaOut = {};
// 带传送的人碰到的对手是不是更难打：每个对位有「最常见那对召唤师」的占比，其余的就是没带那对的。
// 两拨人各自按碰到的对手算平均对位胜率（对位胜率用全体的），差值就是对手难易造成的那部分，从原始差距里扣掉。
// 最常见的是引燃这类时，其余的人不全是带传送的，按带传送占的比例 q 放大（假设剩下那些人碰到的对手和平均差不多）；q 不到一半不算
// 扣不掉的：选传送的人本身水平、熟练度、队友阵容不同
const TP_ID = '12', TP_MIN = 5000;
function tpAdjust(key, L) {
  const has = (o) => o[0].split('_').includes(TP_ID);
  const tp = (L.spells || []).find(has), other = (L.spells || []).find((o) => !has(o));
  if (!tp || !other || tp[2] < TP_MIN || other[2] < TP_MIN) return null;
  const cells = Object.entries(mSrcAll?.b?.[key] || {}).flatMap(([opp, m]) => {
    const u = ugg.global[key]?.[opp];
    return u ? (m.sh || []).map(([ids, g, G]) => ({ tp: ids.map(String).includes(TP_ID), g, r: G - g, p: 1 - u[0] / u[1] })) : [];
  });
  const share = (t) => L.spells.filter((o) => has(o) === t).reduce((s, o) => s + o[2], 0) / L.n;
  // 分「主流带传送」和「主流不带」两组对位，各自算，再按局数合
  let sum = 0, weight = 0;
  for (const t of [true, false]) {
    const c = cells.filter((x) => x.tp === t), g = c.reduce((s, x) => s + x.g, 0), r = c.reduce((s, x) => s + x.r, 0);
    if (r < TP_MIN) continue;
    const topShare = g / (g + r), q = Math.min(1, share(!t) / (1 - topShare));
    if (q < 0.5) continue;
    const mean = (k, n) => c.reduce((s, x) => s + x[k] * x.p, 0) / n;
    sum += r * (t ? 1 : -1) * (mean('g', g) - mean('r', r)) / q; weight += r;
  }
  if (!weight) return null;
  const r1 = (x) => Math.round(x * 10) / 10, shift = (100 * sum) / weight;
  return { o: other, raw: r1(tp[1] - other[1]), adj: r1(tp[1] - other[1] - shift) };
}
let mSrcAll = null;
try { mSrcAll = await readJson('data/raw/matchup_builds.json'); } catch {}
let lolaSrc = null;
try { lolaSrc = await readJson('data/raw/lolalytics.json'); } catch { console.warn('没有 data/raw/lolalytics.json（node tools/fetch-lola.mjs），这次不带胜率比较'); }
if (lolaSrc && buildSrc) {
  const { items, runes, spells, runeSlot = {}, itemFx = {} } = buildSrc.names;
  const isBoots = (i) => (itemFx[i] || '').split(' ').includes('boots');
  const nmItems = (ids) => String(ids).split('_').map((i) => items[i] || i).join(' + ');
  const nmSpells = (ids) => String(ids).split('_').map((i) => spells[i] || i).join(' + ');
  const PRI_NM = (p) => `主${p[0]} 副${p[1]}`;
  let nAlt = 0;
  for (const [key, L] of Object.entries(lolaSrc.champs)) {
    const id = idByKey[key], raw = buildSrc.builds[key]; if (!id || !raw) continue;
    const coreIds = raw.core?.ids || [], big = coreIds.filter((i) => !isBoots(i));
    const keystones = (L.perks || []).filter(([p]) => runeSlot[p]?.[1] === 0).sort((a, b) => b[2] - a[2]);
    // 每项：lolalytics 的选项、网页上显示的那种（找不到就用 lolalytics 最常见的）、名字
    const F = [
      ['召唤师', L.spells, raw.spells && [...raw.spells.ids].sort((a, b) => a - b).join('_'), nmSpells],
      ['基石', keystones, raw.runes?.perks[0], (p) => runes[p] || p],
      ['出门', L.start, raw.start && [...raw.start.ids].sort((a, b) => a - b).join('_'), nmItems],
      ['第 1 件', L.item1, big[0], nmItems],
      ['第 2 件', L.item2, big[1], nmItems],
      ['加点', L.skill, raw.skills?.priority, PRI_NM],
    ];
    const norm = (f, v) => (f === '召唤师' || f === '出门' ? String(v).split('_').map(Number).sort((a, b) => a - b).join('_') : String(v));
    const alt = [];
    for (const [f, opts = [], shown, nm] of F) {
      const ok = opts.filter((o) => o[2] >= ALT_MIN && o[0] !== '1001' && o[0] !== '9999'); // 1001 普通鞋子、9999 不出鞋
      const cur = ok.find((o) => shown != null && norm(f, o[0]) === norm(f, shown)) || ok[0];
      const best = ok.filter((o) => !cur || cur[3] == null || o[3] == null || Math.abs(o[3] - cur[3]) <= ALT_MIN_T).sort((a, b) => b[1] - a[1])[0];
      if (cur && best && best !== cur && best[1] - cur[1] >= ALT_GAP) alt.push({ f, cur: [nm(cur[0]), cur[1], cur[2]], best: [nm(best[0]), best[1], best[2]] });
    }
    nAlt += alt.length;
    const t = tpAdjust(key, L);
    lolaOut[id] = { n: L.n, tp: t ? { o: [nmSpells(t.o[0]), t.o[1], t.o[2]], raw: t.raw, adj: t.adj } : undefined, sp: (L.spells || []).slice(0, 6).map(([ids, wr, n]) => [nmSpells(ids), wr, n]), alt };
  }
  console.log(`胜率比较：${Object.keys(lolaOut).length} 个英雄，${nAlt} 处有胜率明显更高的选择`);
}

const champOut = champions.map((c) => ({
  id: c.id, name: nick[c.id] || c.title, title: c.title, epithet: c.name,
  keywords: [c.keywords, ...(aliases[c.id] || [])].join(','), ...traitsOf(c.id),
}));
await writeFile(join(WEB, 'data', 'champions.json'), JSON.stringify(champOut));
await writeFile(join(WEB, 'data', 'pool.json'), JSON.stringify({ blindOrder: poolSrc.blind_order, tiers: poolSrc.tiers }));
await writeFile(join(WEB, 'data', 'na.json'), JSON.stringify({
  label: '美服', source: `U.GG 美服黄金+，${ugg.patches.join(' + ').replace(/_/g, '.')}`, fetched: ugg.fetched,
  order: naOrder, games: naGames, m: na,
}));
await writeFile(join(WEB, 'data', 'cn.json'), JSON.stringify({
  label: '国服', source: `101 国服黄金+ ${cn101.version}（两头）+ U.GG 韩服黄金+ ${ugg.patches.join(' + ').replace(/_/g, '.')}（其余）`, fetched: cn101.fetched,
  order: cnOrder, cnListed: cnTop.length, games: krGames, m: cn,
}));
await writeFile(join(WEB, 'data', 'global.json'), JSON.stringify({
  source: `U.GG 全球黄金+，${ugg.patches.join(' + ').replace(/_/g, '.')}`, m: glob,
}));
await writeFile(join(WEB, 'data', 'builds.json'), JSON.stringify({
  source: buildSrc ? 'U.GG 上单黄金+' : '', fetched: buildSrc?.fetched || '', b: buildsOut, m: mBuildsOut, c: compOut, fx: fxOut,
  l: lolaOut, lsrc: lolaSrc ? `lolalytics ${lolaSrc.tier} ${lolaSrc.period}（${lolaSrc.fetched} 拉取）` : '',
}));
await writeFile(join(WEB, 'data', 'notes.json'), JSON.stringify({
  general: myNotes['通用'], pair: myNotes['对位'], ai: aiNotes,
  more: Object.keys(aiMore), // 哪些对面有补全的打法文件（data/ai/），没有的不去下载
  tips: tipsOut, vs: vsOut,
  aiSource: `101 国服黄金+ ${aiSrc.version || ''}，${aiSrc.fetched || ''} 拉取`,
}));

// 补全的打法：一个对面一个文件，内容没变就不重写；没有打法的对面不留文件
await mkdir(join(WEB, 'data', 'ai'), { recursive: true });
let aiBytes = 0;
for (const c of champions) {
  const file = join(WEB, 'data', 'ai', `${c.id}.json`);
  if (!aiMore[c.id]) { await unlink(file).catch(() => {}); continue; }
  const text = JSON.stringify(aiMore[c.id]);
  aiBytes += Buffer.byteLength(text);
  if ((await readFile(file, 'utf8').catch(() => '')) !== text) await writeFile(file, text);
}

// 头像：原图（Data Dragon 128×128 PNG，约 28KB）存 data/raw/icons/，没有才下载；
// 网页用的压成 JPEG（质量 85，约 5.6KB），放大 3 倍看和原图几乎没差别（11-26 对比过）。
// 用 Windows 自带的编码器（PowerShell 调 WPF），不用装东西。改了 ICON_QUALITY 要先删掉 web/icons/ 再跑。
const ICON_QUALITY = 85;
const RAW_ICONS = join(ROOT, 'data', 'raw', 'icons');
const exists = (p) => access(p).then(() => true, () => false);
await mkdir(RAW_ICONS, { recursive: true });
let downloaded = 0;
const toEncode = [];
for (const c of champions) {
  const src = join(RAW_ICONS, `${c.id}.png`);
  if (!(await exists(src))) {
    const r = await fetch(`https://ddragon.leagueoflegends.com/cdn/${ddVersion}/img/champion/${c.id}.png`);
    if (!r.ok) { console.warn(`头像下载失败：${c.id}（${r.status}）`); continue; }
    await writeFile(src, Buffer.from(await r.arrayBuffer()));
    downloaded++;
  }
  if (!(await exists(join(WEB, 'icons', `${c.id}.jpg`)))) toEncode.push(c.id);
}
if (toEncode.length) encodeIcons(toEncode);
// web/icons/ 里只留当前英雄的 JPEG（离线缓存会把这个目录整个列进去）
const keepIcons = new Set(champions.map((c) => `${c.id}.jpg`));
for (const f of await readdir(join(WEB, 'icons'))) {
  if (!keepIcons.has(f)) { await unlink(join(WEB, 'icons', f)); console.log(`删掉多余的头像：${f}`); }
}

function encodeIcons(ids) {
  if (process.platform !== 'win32') throw new Error('压缩头像用的是 Windows 自带的编码器，要在 Windows 上跑 build');
  // 路径都是相对项目根目录的英文路径，避开 PowerShell 5.1 对中文路径的编码问题
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore
foreach ($id in $env:ICON_IDS.Split(',')) {
  $in = [IO.File]::OpenRead("data/raw/icons/$id.png")
  $frame = [Windows.Media.Imaging.BitmapDecoder]::Create($in, 'PreservePixelFormat', 'OnLoad').Frames[0]
  $in.Close()
  $enc = New-Object Windows.Media.Imaging.JpegBitmapEncoder
  $enc.QualityLevel = [int]$env:ICON_QUALITY
  $enc.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($frame))
  $out = [IO.File]::Create("web/icons/$id.jpg"); $enc.Save($out); $out.Close()
}`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    cwd: ROOT, encoding: 'utf8',
    env: { ...process.env, ICON_IDS: ids.join(','), ICON_QUALITY: String(ICON_QUALITY) },
  });
  if (r.status !== 0) throw new Error(`压缩头像失败：${r.error || r.stderr}`);
}

// 离线缓存：把所有文件列进 sw.js，内容一变缓存名就变
const files = ['./', 'index.html', 'app.js', 'style.css', 'manifest.webmanifest', 'icon.svg', 'icon-180.png', 'icon-192.png', 'icon-512.png',
  'data/champions.json', 'data/pool.json', 'data/na.json', 'data/cn.json', 'data/global.json', 'data/builds.json', 'data/notes.json',
  ...(await readdir(join(WEB, 'icons'))).map((f) => `icons/${f}`)];
const hash = createHash('sha1');
for (const f of files) { if (f === './') continue; try { hash.update(await readFile(join(WEB, f))); } catch {} }
// data/ai/ 不在清单里（用到才下载、下载了才缓存），但内容变了缓存版本也要变，不然手机上一直是旧的
for (const id of Object.keys(aiMore).sort()) hash.update(JSON.stringify(aiMore[id]));
const version = hash.digest('hex').slice(0, 10);
const template = await readFile(join(ROOT, 'tools', 'sw.template.js'), 'utf8');
await writeFile(join(WEB, 'sw.js'), template.replace('__VERSION__', version).replace('__FILES__', JSON.stringify(files)));

console.log(`美服：${naOrder.length} 个英雄有上单数据；国服：101 上单榜 ${cnTop.length} 个，覆盖 ${overrides} 个对位`);
console.log(`对位笔记：Terry 的 ${myCount} 条，101 AI 打法 ${aiCount} 对（黄金+ 当前版本，进离线缓存）+ 补全 ${moreCount} 对（其他段位 / 版本，web/data/ai/ 共 ${(aiBytes / 1048576).toFixed(1)}MB，点开才下载）`);
console.log(`垫底的通用应对：官方提示 ${Object.keys(tipsOut).length} 个英雄，摘来的技能应对 ${Object.keys(vsOut).length} 个英雄`);
console.log(`出装：${Object.keys(buildsOut).length} 个英雄（${Object.values(buildsOut).filter((b) => b.region === 'global').length} 个美服场次太少，用全球）`);
console.log(`对位出装：${mPairs} 对里 ${Object.values(mBuildsOut).reduce((s, x) => s + Object.keys(x.o).length, 0)} 对够局数，其中 ${mChanged} 对核心装备 / 基石 / 出门 / 召唤师和这个英雄平时明显不同`);
let iconBytes = 0;
for (const f of keepIcons) iconBytes += (await stat(join(WEB, 'icons', f)).catch(() => ({ size: 0 }))).size;
console.log(`头像：新下载 ${downloaded} 个，新压缩 ${toEncode.length} 个，web/icons/ 共 ${Math.round(iconBytes / 1024)}KB`);
console.log(`离线缓存版本 ${version}，${files.length} 个文件`);
