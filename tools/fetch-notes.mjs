// 101 对位打法补全：把各个段位、各个版本的「最好 / 最差各 5 个对位」的打法文字攒起来。
// 起因（2026-12-07）：101 每个英雄每个段位只给 10 个对位的打法，黄金+ 一共才 520 对，
// 不在推荐里的英雄点开基本没有打法可看。但不同段位、不同版本给的 10 个对位不一样，
// 12 个段位 × 几个版本并起来，一个常见上单能从 10 个对手变成 60 个左右。
//
//   node tools/fetch-notes.mjs              # 每天自动更新跑这个：当前版本，12 个段位里轮流拉 3 个（4 天一轮，约 170 个请求、5 分钟）
//   node tools/fetch-notes.mjs 16.22 16.23  # 指定版本，12 个段位全拉（补旧版本用，一个版本约 700 个请求、半小时）
//
// 存在 data/raw/cn101_all/{英雄数字ID}.json，一个英雄一个文件：{ 对手ID: { v, t, wr, games, summary, laning, … } }。
// 只增不减：同一个对位，有分等级对线的优先；再看版本，留最新的；版本一样留段位最接近黄金+ 的；都一样就不动
// （文件不变，git 里不会每天多一份）。网页里黄金+ 当前版本那几百对仍然用 fetch-data.mjs 拉的 data/raw/cn101_notes.json。
//
// 要慢慢拉：2026-12-07 第一次试，6 个并发连着拉了几百个，被腾讯的防火墙封了 IP（所有请求返回 501 网页），
// 连 fetch-data.mjs 也跟着拉不到 101。所以这里一个一个拉、每个请求后歇 1 秒；一看到被拦就停，已经拿到的照样存。
// 宗师、王者、大师、峡谷之巅不拉：对局太少，而且有的会返回几 MB 的怪数据。
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RAW = join(ROOT, 'data', 'raw');
const DIR = join(RAW, 'cn101_all');
const ODP = 'https://mlol.qt.qq.com/go/battle_info/odp_proxy';
// 段位代码在 101 页面 JS 里。顺序 = 优先级：离黄金+ 越近越靠前
// 24 黄金+ 4 黄金 25 铂金+ 5 铂金 26 翡翠+ 3 白银 6 翡翠 255 所有段位 27 钻石+ 7 钻石 2 黄铜 1 黑铁
const TIERS = [24, 4, 25, 5, 26, 3, 6, 255, 27, 7, 2, 1];
const PER_DAY = 3, CONCURRENCY = 1, PAUSE_MS = 1000;
const NOTE_FIELDS = ['summary', 'counter_items', 'key_runes', 'summoner_spells', 'laning', 'skill_responses', 'teamfight_plan'];

const readJson = async (p) => JSON.parse(await readFile(p, 'utf8'));
const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
let blocked = false, requests = 0, failed = 0;
// 返回 null = 没拿到（失败或被拦）。被拦（防火墙的 501 网页）之后不再发请求
async function getJson(url) {
  for (let i = 0; i < 2 && !blocked; i++) {
    requests++;
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      const text = await r.text();
      await sleep(PAUSE_MS);
      if (r.status === 501 || text.startsWith('<')) { blocked = true; return null; }
      if (r.ok) return JSON.parse(text);
    } catch {}
    await sleep(2000);
  }
  failed++;
  return null;
}
const firstField = (j) => { const fv = j?.data?._fieldValues; const v = fv && Object.values(fv)[0]; return v ? JSON.parse(v) : null; };
const vNum = (v) => { const [a, b] = String(v).split('.').map(Number); return a * 1000 + b; };
const rank = (n) => [n.laning ? 1 : 0, vNum(n.v), -TIERS.indexOf(n.t)];
const better = (n, old) => { if (!old) return true; const a = rank(n), b = rank(old); for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]; return false; };

const args = process.argv.slice(2);
const versions = args.length ? args : [(await readJson(join(RAW, 'cn101.json'))).version];
const day = Math.floor(Date.now() / 86400000) % Math.ceil(TIERS.length / PER_DAY);
const tiers = args.length ? TIERS : TIERS.slice(day * PER_DAY, day * PER_DAY + PER_DAY);
const { champions } = await readJson(join(RAW, 'champions.json'));
const known = new Set(champions.map((c) => c.key));
await mkdir(DIR, { recursive: true });

// 先看每个版本、每个段位的上单榜上有谁，只拉榜上的英雄（一个段位 50 多个）
const jobs = {}; // jobs[英雄ID] = [[版本, 段位], …]
for (const v of versions) for (const t of tiers) {
  const tl = firstField(await getJson(`${ODP}/lol_101strategy?itier=${t}&version_id=${v}&lane=TOP&sort_metric=1&sort_order=2`));
  const keys = (tl?.datadetails || '').split('#').filter(Boolean).map((r) => Number(r.split('_')[1])).filter((k) => known.has(k));
  for (const k of keys) (jobs[k] ||= []).push([v, t]);
}
const todo = Object.keys(jobs).length, planned = Object.values(jobs).reduce((s, l) => s + l.length, 0);
console.log(`101 打法补全：版本 ${versions.join('、')}，段位 ${tiers.join('、')}；${todo} 个英雄，${planned} 个请求`);

let added = 0, replaced = 0, changedFiles = 0;
const queue = Object.keys(jobs);
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  for (let key; (key = queue.shift()) && !blocked;) {
    const file = join(DIR, `${key}.json`);
    let notes = {}, before = '';
    try { before = await readFile(file, 'utf8'); notes = JSON.parse(before); } catch {}
    for (const [v, t] of jobs[key]) {
      const j = firstField(await getJson(`${ODP}/lol_101strategy_ai_opponent?itier=${t}&version_id=${v}&lane=TOP&championid=${key}`));
      if (!j?.data_details) continue;
      let d; try { d = JSON.parse(j.data_details); } catch { continue; }
      for (const x of [...(d.bad || []), ...(d.good || [])]) {
        const text = Object.fromEntries(NOTE_FIELDS.filter((k) => x[k]).map((k) => [k, x[k]]));
        if (!known.has(Number(x.op_championid)) || (!text.laning && !text.summary)) continue;
        const n = { v, t, wr: Number(x.winrate) || 0, games: Number(x.total_games) || 0, ...text };
        const old = notes[x.op_championid];
        if (!better(n, old)) continue;
        if (old) replaced++; else added++;
        notes[x.op_championid] = n;
      }
    }
    const after = JSON.stringify(Object.fromEntries(Object.keys(notes).sort((a, b) => a - b).map((k) => [k, notes[k]])));
    if (after !== before && after !== '{}') { await writeFile(file, after); changedFiles++; }
  }
}));
console.log(`发了 ${requests} 个请求，失败 ${failed} 个；新增 ${added} 对，换成更好的 ${replaced} 对，改了 ${changedFiles} 个文件`);
if (blocked) console.log('被腾讯防火墙拦了（501），这次到此为止，已经拿到的存好了。过几个小时再跑，别马上重试');
// 不报错退出：这是锦上添花的数据，拉不到不该让每天的自动更新失败
