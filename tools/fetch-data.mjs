// 拉取对位原始数据，汇总成小文件存到 data/raw/。每个版本跑一次：node tools/fetch-data.mjs
// 来源和坑见 docs/数据来源.md。
//   - U.GG 静态对位文件：美服(1)、韩服(3)、全球(12)，黄金(5) + 铂金及以上(10) = 黄金+，上单(4)，合并最近两个版本
//   - U.GG 出装文件：美服黄金+ 上单（场次太少的英雄用全球），只用最新版本
//   - U.GG 对位出装文件：全球黄金+，打某个对手时的出装（对局多的约 2500 对）
//   - 腾讯 101：国服黄金+(itier=24) 上单榜 + 每个英雄最好/最差各 5 个对位（连同腾讯 AI 写的对位打法）
//   - Data Dragon：英雄列表和头像版本；腾讯英雄列表：中文名和搜索关键词
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RAW = join(ROOT, 'data', 'raw');
const UA = { 'User-Agent': 'Mozilla/5.0' };
// 腾讯的服务器从 GitHub（美国）偶尔连不上（2026-12-27 超时过一次）。连不上时沿用上一次存的腾讯数据，其余照常更新；
// 国服数据旧过 CN_MAX_AGE_DAYS 天才算失败（那多半是接口改了，要人看）
const CN_MAX_AGE_DAYS = 7;
const readOld = (name) => readFile(join(RAW, name), 'utf8').then(JSON.parse).catch(() => null);

async function getText(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: UA });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      return await r.text();
    } catch (e) {
      if (i === 2) throw e;
      await new Promise((s) => setTimeout(s, 1000 * (i + 1)));
    }
  }
}
const getJson = async (url) => { const t = await getText(url); return t == null ? null : JSON.parse(t); };

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

// ---------- 英雄列表 ----------
const ddVersion = (await getJson('https://ddragon.leagueoflegends.com/api/versions.json'))[0];
const dd = await getJson(`https://ddragon.leagueoflegends.com/cdn/${ddVersion}/data/zh_CN/champion.json`);
// 腾讯英雄列表只用来给搜索加关键词；拿不到就用上一次存的关键词
let tencentById;
try {
  const heroList = JSON.parse(await getText('https://game.gtimg.cn/images/lol/act/img/js/heroList/hero_list.js')).hero;
  tencentById = Object.fromEntries(heroList.map((h) => [h.heroId, h]));
} catch (e) {
  console.warn(`腾讯英雄列表没拿到（${e.cause?.code || e.message}），搜索关键词沿用上一次的`);
  tencentById = Object.fromEntries(((await readOld('champions.json'))?.champions || []).map((c) => [String(c.key), { keywords: c.keywords }]));
}
// 官方写的「对抗这个英雄的技巧」只在 championFull.json 里（147 / 173 个英雄有，新英雄没有）。拿不到就不带，不影响别的
const ddFull = await getJson(`https://ddragon.leagueoflegends.com/cdn/${ddVersion}/data/zh_CN/championFull.json`).catch(() => null);
const champions = Object.values(dd.data).map((c) => {
  const t = tencentById[c.key] || {};
  const enemytips = (ddFull?.data?.[c.id]?.enemytips || []).map((s) => s.replace(/^-\s*/, '').trim()).filter(Boolean);
  return { id: c.id, key: Number(c.key), title: c.title, name: c.name, tags: c.tags, keywords: t.keywords || '', enemytips };
});
console.log(`Data Dragon ${ddVersion}: ${champions.length} champions`);

// ---------- U.GG ----------
const versions = await getJson('https://static.bigbrain.gg/assets/lol/riot_patch_update/prod/ugg/ugg-api-versions.json');
const patches = Object.keys(versions)
  .filter((p) => /^\d+_\d+$/.test(p))
  .sort((a, b) => { const [a1, a2] = a.split('_').map(Number); const [b1, b2] = b.split('_').map(Number); return a1 - b1 || a2 - b2; })
  .slice(-2);
console.log(`U.GG patches: ${patches.join(', ')}`);

// global = 全球合计，网页里拿它当收缩目标（场次少的对位往全球胜率拉，而不是往 50% 拉）
const REGIONS = { na: '1', kr: '3', global: '12' };
const RANKS = ['5', '10'];
const TOP = '4';
const ugg = { patches, na: {}, kr: {}, global: {} }; // ugg[region][champKey][oppKey] = [oppWins, games]
let done = 0;
await pool(champions, 6, async (c) => {
  for (const p of patches) {
    const ver = versions[p]?.matchups || '1.5.0';
    const j = await getJson(`https://stats2.u.gg/lol/1.5/matchups/${p}/ranked_solo_5x5/${c.key}/${ver}.json`);
    if (!j) continue;
    for (const [reg, code] of Object.entries(REGIONS)) {
      const agg = (ugg[reg][c.key] ||= {});
      for (const rk of RANKS) {
        const rows = j?.[code]?.[rk]?.[TOP]?.[0];
        if (!Array.isArray(rows)) continue;
        for (const e of rows) {
          const a = (agg[e[0]] ||= [0, 0]);
          a[0] += e[1]; a[1] += e[2];
        }
      }
    }
  }
  if (++done % 20 === 0) console.log(`  U.GG ${done}/${champions.length}`);
});

// ---------- U.GG 出装（上单，只用最新版本） ----------
// overview 文件：[地区][段位][分路] = [[符文, 召唤师技能, 出门装, 核心三件, 加点, 第4/5/6件备选, [胜场, 场次], ...], 时间戳]
//   注意：对位文件里最后那个 [胜场, 场次] 的胜场是对手的（2026-12-29 和 matchups 文件核对，453 / 453 对一致）
//   符文 [场次, 胜场, 主系, 副系, [6 颗]]；召唤师技能/出门装/核心 [场次, 胜场, [ID...]]；加点 [场次, 胜场, [每级加哪个], "WEQ"]
//   第4/5/6件 [[装备, 胜场, 场次], ...]
// 黄金+ = 黄金(5)、铂金+(10) 两份里每一项取场次多的那份；美服核心三件不到 100 局的英雄整套用全球
const latest = patches[patches.length - 1];
const BUILD_REGIONS = { na: '1', global: '12' };
const builds = {}; // builds[champKey] = { region, games, runes, spells, start, core, skills, later }
// 通用出装和对位出装（matchups/我_对手）是同一种 overview 文件，用同一个解析
const parseOverview = (j, code) => {
  const rows = RANKS.map((rk) => j?.[code]?.[rk]?.[TOP]?.[0]).filter(Array.isArray);
  if (!rows.length) return null;
  const games = rows.reduce((s, r) => s + (r[6]?.[1] || 0), 0);
  const best = (i) => rows.map((r) => r[i]).filter((x) => x && x[0] > 0).sort((a, b) => b[0] - a[0])[0] || null;
  const runes = best(0), spells = best(1), start = best(2), core = best(3), skills = best(4), shards = best(8);
  // 第4/5/6件：两个段位按装备合并场次，每格留前 3
  const later = [0, 1, 2].map((slot) => {
    const agg = {};
    for (const r of rows) for (const [item, w, g] of r[5]?.[slot] || []) { const a = (agg[item] ||= [0, 0]); a[0] += w; a[1] += g; }
    return Object.entries(agg).sort((a, b) => b[1][1] - a[1][1]).slice(0, 3).map(([item, [w, g]]) => [Number(item), w, g]);
  });
  return {
    games,
    runes: runes && { games: runes[0], wins: runes[1], primary: runes[2], sub: runes[3], perks: runes[4] },
    spells: spells && { games: spells[0], wins: spells[1], ids: spells[2] },
    start: start && { games: start[0], wins: start[1], ids: start[2] },
    core: core && { games: core[0], wins: core[1], ids: core[2] },
    skills: skills && { games: skills[0], wins: skills[1], order: skills[2], priority: skills[3] },
    shards: shards && { games: shards[0], wins: shards[1], ids: shards[2].map(Number) }, // 进攻、灵活、防御三行
    later,
  };
};
// 新版本刚出那几天最新版本场次少：核心三件不到 100 局时，看上一个版本，哪个局数多用哪个
const buildFor = async (c, patch) => {
  const ver = versions[patch]?.overview || '1.5.0';
  const j = await getJson(`https://stats2.u.gg/lol/1.5/overview/${patch}/ranked_solo_5x5/${c.key}/${ver}.json`);
  if (!j) return null;
  const na = parseOverview(j, BUILD_REGIONS.na), gl = parseOverview(j, BUILD_REGIONS.global);
  // 用美服的时候也留一份全球的（ref）：对位出装是全球的，要跟全球通用出装比才知道哪些是「打这个对手才换」，
  // 跟美服比的话美服和全球本来的习惯差别（比如奥拉夫美服带虚弱、全球带幽灵）会被当成对位差别
  const b = na && (na.core?.games || 0) >= 100 ? { region: 'na', ...na, ref: gl && slim(gl) } : gl && { region: 'global', ...gl };
  return b && { patch, ...b };
};
const slim = (b) => b && {
  games: b.games,
  runes: b.runes && { games: b.runes.games, primary: b.runes.primary, sub: b.runes.sub, perks: b.runes.perks },
  spells: b.spells && { games: b.spells.games, ids: b.spells.ids },
  start: b.start && { games: b.start.games, ids: b.start.ids },
  core: b.core && { games: b.core.games, ids: b.core.ids },
  skills: b.skills && { games: b.skills.games, order: b.skills.order, priority: b.skills.priority },
  shards: b.shards && { games: b.shards.games, ids: b.shards.ids },
  later: b.later.map((slot) => slot.map(([item, , g]) => [item, g])),
};
const coreGames = (b) => b?.core?.games || 0;
await pool(champions, 6, async (c) => {
  let b = await buildFor(c, latest);
  if (coreGames(b) < 100 && patches.length > 1) {
    const prev = await buildFor(c, patches[patches.length - 2]);
    if (coreGames(prev) > coreGames(b)) b = prev;
  }
  if (b) builds[c.key] = b;
});
const fromPrev = Object.values(builds).filter((b) => b.patch !== latest).length;
console.log(`U.GG builds ${latest}: ${Object.keys(builds).length} champions (${Object.values(builds).filter((b) => b.region === 'global').length} 用全球，${fromPrev} 用上一个版本)`);

// ---------- U.GG 对位出装（打某个对手时的出装） ----------
// 文件 overview/{版本}/ranked_solo_5x5/matchups/{我}_{对手}/ 和通用出装格式一样。美服单个对位只有几十到几百局，
// 不够，所以只用全球黄金+；只拉全球两个版本合计 ≥ MATCHUP_MIN 局的对位（约 2500 对）。
// 最新版本核心三件不到 100 局时看上一个版本。拉不到的对位网页就显示通用出装，所以这里失败不算数据不全
const MATCHUP_MIN = 2000;
const pairs = Object.entries(ugg.global).flatMap(([me, opps]) =>
  Object.entries(opps).filter(([opp, [, g]]) => g >= MATCHUP_MIN && opp !== me).map(([opp]) => [me, opp]));
const matchupFor = async (me, opp, patch) => {
  const ver = versions[patch]?.overview || '1.5.0';
  const j = await getJson(`https://stats2.u.gg/lol/1.5/overview/${patch}/ranked_solo_5x5/matchups/${me}_${opp}/${ver}.json`);
  const b = j && parseOverview(j, BUILD_REGIONS.global);
  // sh：这个对位里最常见的那对召唤师带了多少局、总共多少局（每个段位一行）。build.mjs 用来算带传送的人是不是碰到的对手更难打
  const sh = b && RANKS.map((rk) => j[BUILD_REGIONS.global]?.[rk]?.[TOP]?.[0]).filter((r) => r?.[1]?.[0] && r[6]?.[1]).map((r) => [r[1][2], r[1][0], r[6][1]]);
  return b && { patch, ...slim(b), sh };
};
const mBuilds = {}; // mBuilds[我][对手] = { patch, games, runes, spells, start, core, skills, shards, later }
let mFail = 0;
await pool(pairs, 6, async ([me, opp]) => {
  try {
    let b = await matchupFor(me, opp, latest);
    if (coreGames(b) < 100 && patches.length > 1) {
      const prev = await matchupFor(me, opp, patches[patches.length - 2]);
      if (coreGames(prev) > coreGames(b)) b = prev;
    }
    if (b) (mBuilds[me] ||= {})[opp] = b;
  } catch { mFail++; }
});
const mCount = Object.values(mBuilds).reduce((s, o) => s + Object.keys(o).length, 0);
console.log(`U.GG 对位出装：${mCount}/${pairs.length} 对${mFail ? `（${mFail} 对没拉到）` : ''}`);

// 装备、符文、召唤师技能的中文名（Data Dragon）
const DD = `https://ddragon.leagueoflegends.com/cdn/${ddVersion}/data/zh_CN`;
const ddItems = (await getJson(`${DD}/item.json`)).data;
const ddRunes = await getJson(`${DD}/runesReforged.json`);
const ddSpells = (await getJson(`${DD}/summoner.json`)).data;
// 按对面阵容推荐出装用的装备标签（只标召唤师峡谷能买的成装和鞋），从属性和中文描述里认，换版本自动跟着变。
// 属性：ad ap crit armor mr；效果：wound 重伤、antiAuto 克普攻、antiTank 打坦克、tenacity 韧性；
// g:xxx = 同组只能出一件（日炎和璀璨回响都是「献祭」，等等），推荐时不能凑在一起
function itemFx(it) {
  const boots = (it.tags || []).includes('Boots');
  if (!it.maps?.['11'] || !it.gold?.purchasable || (it.gold.total < 2000 && !(boots && it.gold.total >= 900)) || (!boots && it.into?.length)) return null;
  const d = it.description.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '), st = it.stats || {}, has = (re) => re.test(d);
  const fx = [];
  if (boots) fx.push('boots');
  if (st.FlatPhysicalDamageMod) fx.push('ad');
  if (st.FlatMagicDamageMod) fx.push('ap');
  if (st.FlatCritChanceMod || has(/\d+% 暴击几率/)) fx.push('crit');
  if (st.FlatArmorMod) fx.push('armor');
  if (st.FlatSpellBlockMod) fx.push('mr');
  if (has(/重伤/)) fx.push('wound');
  if (has(/暴击的伤害降低|敌方英雄的 攻击速度 降低|被一次攻击命中后|攻击伤害降低/)) fx.push('antiAuto');
  const armorPen = has(/\d+% 护甲穿透|护甲降低/), magicPen = has(/[34]0% 法术穿透|魔法抗性削减/);
  if (armorPen || magicPen || has(/敌人当前生命值|当前生命值的 ?额外物理伤害|最大生命值的魔法伤害/)) fx.push('antiTank');
  if (has(/\d+% 韧性/)) fx.push('tenacity');
  if (armorPen) fx.push('g:lastwhisper');
  if (magicPen) fx.push('g:blight');
  for (const [k, re] of [['immolate', /献祭/], ['lifeline', /救主灵刃/], ['spellblade', /咒刃/], ['hydra', /顺劈/], ['annul', /废除/], ['mana', /法力流/]]) if (has(re)) fx.push(`g:${k}`);
  return fx.join(' ') || null;
}
const names = {
  items: Object.fromEntries(Object.entries(ddItems).map(([id, it]) => [id, it.name])),
  itemFx: Object.fromEntries(Object.entries(ddItems).filter(([id]) => Number(id) < 10000).map(([id, it]) => [id, itemFx(it)]).filter(([, fx]) => fx)),
  styles: Object.fromEntries(ddRunes.map((s) => [s.id, s.name])),
  runes: Object.fromEntries(ddRunes.flatMap((s) => s.slots.flatMap((sl) => sl.runes.map((r) => [r.id, r.name])))),
  // 每个符文在哪个系、第几行。U.GG 给的 6 个符文除了基石在最前，其余是乱序的（主系副系混着），build 时靠这个排回游戏里的顺序
  runeSlot: Object.fromEntries(ddRunes.flatMap((s) => s.slots.flatMap((sl, row) => sl.runes.map((r) => [r.id, [s.id, row]])))),
  spells: Object.fromEntries(Object.values(ddSpells).map((s) => [s.key, s.name])),
  shards: {},
};
// 符文碎片（5001 成长生命值这类）Data Dragon 里没有，用 CommunityDragon（游戏客户端自带的数据）。拿不到就不显示碎片，不影响别的
try {
  const perks = await getJson('https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/zh_cn/v1/perks.json');
  for (const p of perks || []) if (p.id >= 5000 && p.id < 5100) names.shards[p.id] = p.name;
} catch (e) { console.warn(`符文碎片名字没拿到：${e.message}`); }

// ---------- 腾讯 101（国服） ----------
const ODP = 'https://mlol.qt.qq.com/go/battle_info/odp_proxy';
const firstField = (j) => { const fv = j?.data?._fieldValues; const v = fv && Object.values(fv)[0]; return v ? JSON.parse(v) : null; };
const topList = async (v) => {
  const tl = firstField(await getJson(`${ODP}/lol_101strategy?itier=24&version_id=${v}&lane=TOP&sort_metric=1&sort_order=2`));
  return (tl?.datadetails || '').split('#').filter(Boolean).map((r) => {
    const f = r.split('_');
    return { key: Number(f[1]), tier: f[2], wr: Number(f[4]), pick: Number(f[5]), ban: Number(f[6]) };
  });
};
let cnVersion, cnTop, cnMatchups, cnNotes;
let cnOld = null; // 腾讯连不上时沿用的上一次 cn101.json
try {
  // 新版本刚出那几天 101 还没数据（或者很少），先用上一个版本
  const [major, minor] = ddVersion.split('.').map(Number);
  cnVersion = `${major}.${minor}`;
  cnTop = await topList(cnVersion);
  if (cnTop.length < 30 && minor > 1) {
    const prev = `${major}.${minor - 1}`;
    const prevTop = await topList(prev);
    if (prevTop.length > cnTop.length) { console.log(`101 ${cnVersion} 只有 ${cnTop.length} 个上单，改用 ${prev}`); cnVersion = prev; cnTop = prevTop; }
  }
  if (cnTop.length < 30) throw new Error(`101 上单榜只有 ${cnTop.length} 个英雄`);
  console.log(`101 ${cnVersion}: ${cnTop.length} champions on CN top list`);

  cnMatchups = {}; // cnMatchups[champKey] = { bad: [[oppKey, wr, games]], good: [...] }
  // 101 同一个接口还带腾讯 AI 写的对位打法（这个英雄打这个对手怎么玩），存下来给对位笔记用
  // cnNotes[champKey][oppKey] = { wr, games, summary, counter_items, key_runes, summoner_spells, laning, skill_responses, teamfight_plan }
  const NOTE_FIELDS = ['summary', 'counter_items', 'key_runes', 'summoner_spells', 'laning', 'skill_responses', 'teamfight_plan'];
  cnNotes = {};
  await pool(champions, 6, async (c) => {
    const j = firstField(await getJson(`${ODP}/lol_101strategy_ai_opponent?itier=24&version_id=${cnVersion}&lane=TOP&championid=${c.key}`));
    if (!j?.data_details) return;
    const dd2 = JSON.parse(j.data_details);
    const pick = (arr) => (arr || []).map((x) => [Number(x.op_championid), Number(x.winrate), Number(x.total_games)]);
    cnMatchups[c.key] = { bad: pick(dd2.bad), good: pick(dd2.good) };
    for (const x of [...(dd2.bad || []), ...(dd2.good || [])]) {
      const text = Object.fromEntries(NOTE_FIELDS.filter((k) => x[k]).map((k) => [k, x[k]]));
      if (Object.keys(text).length) (cnNotes[c.key] ||= {})[Number(x.op_championid)] = { wr: Number(x.winrate), games: Number(x.total_games), ...text };
    }
  });
  console.log(`101 matchups for ${Object.keys(cnMatchups).length} champions, AI notes for ${Object.keys(cnNotes).length}`);
} catch (e) {
  const cn101 = await readOld('cn101.json');
  if (!cn101) throw e;
  const age = (Date.now() - Date.parse(cn101.fetched)) / 86400000;
  console.warn(`腾讯 101 没拉到（${e.cause?.code || e.message}），沿用 ${cn101.fetched} 的国服数据`);
  if (age > CN_MAX_AGE_DAYS) { console.error(`国服数据已经 ${Math.floor(age)} 天没更新，超过 ${CN_MAX_AGE_DAYS} 天，算这次失败`); process.exit(1); }
  cnOld = cn101;
  ({ version: cnVersion, top: cnTop, matchups: cnMatchups } = cn101);
}

// 自动更新时没人看着：数据明显不全就报错退出，一个文件都不写（网站保持上一次的数据）
const problems = [];
for (const r of Object.keys(REGIONS)) if (Object.keys(ugg[r]).length < 150) problems.push(`U.GG ${r} 只有 ${Object.keys(ugg[r]).length} 个英雄有对位数据`);
if (cnTop.length < 30) problems.push(`101 上单榜只有 ${cnTop.length} 个英雄`);
if (Object.keys(builds).length < 150) problems.push(`出装只有 ${Object.keys(builds).length} 个英雄`);
if (problems.length) { console.error(`数据不全，没写文件：\n  ${problems.join('\n  ')}`); process.exit(1); }

await mkdir(RAW, { recursive: true });
const stamp = new Date().toISOString().slice(0, 10);
await writeFile(join(RAW, 'champions.json'), JSON.stringify({ ddVersion, fetched: stamp, champions }));
await writeFile(join(RAW, 'ugg.json'), JSON.stringify({ fetched: stamp, ...ugg }));
if (!cnOld) { // 沿用旧数据时这两个文件不动，网页上国服的日期仍然是旧的
  await writeFile(join(RAW, 'cn101.json'), JSON.stringify({ fetched: stamp, version: cnVersion, itier: 24, top: cnTop, matchups: cnMatchups }));
  await writeFile(join(RAW, 'cn101_notes.json'), JSON.stringify({ fetched: stamp, version: cnVersion, itier: 24, notes: cnNotes }));
}
await writeFile(join(RAW, 'builds.json'), JSON.stringify({ fetched: stamp, patch: latest, builds, names }));
await writeFile(join(RAW, 'matchup_builds.json'), JSON.stringify({ fetched: stamp, patch: latest, min: MATCHUP_MIN, b: mBuilds }));
console.log('wrote data/raw/{champions,ugg,cn101,cn101_notes,builds,matchup_builds}.json');
