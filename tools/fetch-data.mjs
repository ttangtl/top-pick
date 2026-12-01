// 拉取对位原始数据，汇总成小文件存到 data/raw/。每个版本跑一次：node tools/fetch-data.mjs
// 来源和坑见 docs/数据来源.md。
//   - U.GG 静态对位文件：美服(1)、韩服(3)、全球(12)，黄金(5) + 铂金及以上(10) = 黄金+，上单(4)，合并最近两个版本
//   - 腾讯 101：国服黄金+(itier=24) 上单榜 + 每个英雄最好/最差各 5 个对位（连同腾讯 AI 写的对位打法）
//   - Data Dragon：英雄列表和头像版本；腾讯英雄列表：中文名和搜索关键词
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RAW = join(ROOT, 'data', 'raw');
const UA = { 'User-Agent': 'Mozilla/5.0' };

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
const heroList = JSON.parse(await getText('https://game.gtimg.cn/images/lol/act/img/js/heroList/hero_list.js')).hero;
const tencentById = Object.fromEntries(heroList.map((h) => [h.heroId, h]));
const champions = Object.values(dd.data).map((c) => {
  const t = tencentById[c.key] || {};
  return { id: c.id, key: Number(c.key), title: c.title, name: c.name, tags: c.tags, keywords: t.keywords || '' };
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

// ---------- 腾讯 101（国服） ----------
const cnVersion = ddVersion.split('.').slice(0, 2).join('.');
const ODP = 'https://mlol.qt.qq.com/go/battle_info/odp_proxy';
const firstField = (j) => { const fv = j?.data?._fieldValues; const v = fv && Object.values(fv)[0]; return v ? JSON.parse(v) : null; };

const tl = firstField(await getJson(`${ODP}/lol_101strategy?itier=24&version_id=${cnVersion}&lane=TOP&sort_metric=1&sort_order=2`));
const cnTop = (tl?.datadetails || '').split('#').filter(Boolean).map((r) => {
  const f = r.split('_');
  return { key: Number(f[1]), tier: f[2], wr: Number(f[4]), pick: Number(f[5]), ban: Number(f[6]) };
});
console.log(`101 ${cnVersion}: ${cnTop.length} champions on CN top list`);

const cnMatchups = {}; // cnMatchups[champKey] = { bad: [[oppKey, wr, games]], good: [...] }
// 101 同一个接口还带腾讯 AI 写的对位打法（这个英雄打这个对手怎么玩），存下来给对位笔记用
// cnNotes[champKey][oppKey] = { wr, games, summary, counter_items, key_runes, summoner_spells, laning, skill_responses, teamfight_plan }
const NOTE_FIELDS = ['summary', 'counter_items', 'key_runes', 'summoner_spells', 'laning', 'skill_responses', 'teamfight_plan'];
const cnNotes = {};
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

await mkdir(RAW, { recursive: true });
const stamp = new Date().toISOString().slice(0, 10);
await writeFile(join(RAW, 'champions.json'), JSON.stringify({ ddVersion, fetched: stamp, champions }));
await writeFile(join(RAW, 'ugg.json'), JSON.stringify({ fetched: stamp, ...ugg }));
await writeFile(join(RAW, 'cn101.json'), JSON.stringify({ fetched: stamp, version: cnVersion, itier: 24, top: cnTop, matchups: cnMatchups }));
await writeFile(join(RAW, 'cn101_notes.json'), JSON.stringify({ fetched: stamp, version: cnVersion, itier: 24, notes: cnNotes }));
console.log('wrote data/raw/{champions,ugg,cn101,cn101_notes}.json');
