// 拉 lolalytics 的「每种选择的胜率」：召唤师技能、基石、出门装、鞋、第 1/2 件、加点主次，每种都有局数和胜率。
// U.GG 每一格只给最常见的一种，比不出哪种更好；这里补上「胜率明显更高的选择」和「带传送 vs 带引燃」。
// 只拉上单、黄金+、最近 30 天，不分对手（分对手时少数选择只有几百局，太少）。
// 接口没有公开文档（网页自己用的 a1.lolalytics.com/mega/?ep=build-full），robots.txt 允许，只是不许拿去训练 AI。
// 一秒一个英雄，约 3 分钟。拉不到不算失败：不写文件，网页沿用上一次的（见 .github/workflows/update-data.yml）
// 用法：node tools/fetch-lola.mjs
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RAW = join(ROOT, 'data', 'raw');
const API = 'https://a1.lolalytics.com/mega/?ep=build-full&v=1&patch=30&lane=top&tier=gold_plus&queue=ranked&region=all';
const SLUG = { MonkeyKing: 'wukong' }; // 其余是英文 ID 小写
const MIN_LANE = 2000; // 上单不到这么多局的英雄（基本不打上单）不存
const KEEP = 1000;     // 每项只留至少这么多局的选择

const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
async function get(slug) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`${API}&c=${slug}`, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://lolalytics.com/' } });
      if (!r.ok) throw new Error(`${r.status}`);
      const t = await r.text();
      if (!t.startsWith('{')) return null; // 不认识的英雄返回一段 PHP 打印的 "invalid"
      return JSON.parse(t);
    } catch (e) {
      if (i === 2) throw e;
      await sleep(3000 * (i + 1));
    }
  }
}

const { champions } = JSON.parse(await readFile(join(RAW, 'champions.json'), 'utf8'));
// 每项存成 [选择, 胜率, 局数]，按局数从多到少；装备和鞋多一个「平均第几分钟做出来」（第 5 列），比胜率时只比时间差不多的
const rows = (arr) => (arr || [])
  .map((x) => (x.length > 4 ? [String(x[0]), x[1], x[3], x[4]] : [String(x[0]), x[1], x[3]])).filter((x) => x[2] >= KEEP).sort((a, b) => b[2] - a[2]).slice(0, 8);
const out = {};
let fail = 0;
for (const [i, c] of champions.entries()) {
  try {
    const j = await get(SLUG[c.id] || c.id.toLowerCase());
    if (j?.n >= MIN_LANE) {
      // runes.stats[符文ID] = [[选取率, 胜率, 局数], …]，第一组是放在主系的；基石只会在主系
      const perks = Object.entries(j.runes?.stats || {}).map(([id, v]) => [id, v?.[0]?.[1], v?.[0]?.[2]]);
      out[c.key] = {
        n: j.n, wr: j.header?.wr,
        spells: rows(j.spells), start: rows(j.startSet), boots: rows(j.boots), item1: rows(j.item1), item2: rows(j.item2),
        skill: rows(j.skillOrder), perks: perks.filter((x) => x[2] >= KEEP),
      };
    }
  } catch (e) { fail++; console.warn(`${c.id} 没拉到：${e.message}`); }
  if ((i + 1) % 40 === 0) console.log(`  lolalytics ${i + 1}/${champions.length}`);
  await sleep(1000);
}
const got = Object.keys(out).length;
console.log(`lolalytics：${got} 个英雄有上单数据${fail ? `，${fail} 个没拉到` : ''}`);
// 上单常见英雄大约 100 个，少太多说明接口变了，保留上一次的文件
if (got < 60) { console.error('lolalytics 数据太少，没写文件（网页沿用上一次的）'); process.exit(1); }
await writeFile(join(RAW, 'lolalytics.json'), JSON.stringify({ fetched: new Date().toISOString().slice(0, 10), period: '近 30 天', tier: '黄金+', champs: out }));
console.log('wrote data/raw/lolalytics.json');
