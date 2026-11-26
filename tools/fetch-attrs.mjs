// 拉英雄属性到 data/raw/attrs.json：官方定位标签（Data Dragon）+ 真实伤害类型（OP.GG 官方 MCP，按伤害统计分 AD / AP / BOTH）。
// 阵容开关用：判断队友、对手是物理还是魔法，以及谁算前排。英雄改版后再跑：node tools/fetch-attrs.mjs
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MCP = 'https://mcp-api.op.gg/mcp';
const POSITIONS = ['top', 'jungle', 'mid', 'adc', 'support'];

const ddVersion = (await (await fetch('https://ddragon.leagueoflegends.com/api/versions.json')).json())[0];
const dd = (await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${ddVersion}/data/en_US/champion.json`)).json()).data;

const headers = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
const init = await fetch(MCP, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'pick-helper', version: '0.1' } } }) });
headers['mcp-session-id'] = init.headers.get('mcp-session-id');
await fetch(MCP, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
let rid = 10;
async function call(name, args) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(MCP, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: rid++, method: 'tools/call', params: { name, arguments: { client_app: 'PickHelper/0.1', ...args } } }) });
      return (await r.json()).result?.content?.[0]?.text || '';
    } catch (e) { if (i === 2) throw e; await new Promise((s) => setTimeout(s, 1500)); }
  }
}

// 每个英雄最常走的位置
const names = await call('lol_list_champions', { desired_output_fields: ['data.champions[].{key,name}'] });
const idByName = {};
for (const m of names.matchAll(/Champion\("([^"]+)","([^"]+)"\)/g)) idByName[m[2]] = m[1];
const meta = await call('lol_list_lane_meta_champions', { position: 'all', desired_output_fields: POSITIONS.map((p) => `data.positions.${p}[].{champion,play}`) });
const plays = {};
for (const m of meta.matchAll(/(Top|Jungle|Mid|Adc|Support)\("([^"]+)",(\d+)\)/g)) {
  const id = idByName[m[2]]; if (!id) continue;
  (plays[id] ||= {})[m[1].toLowerCase()] = Number(m[3]);
}

async function damageType(id, position) {
  const t = await call('lol_get_champion_analysis', { champion: id.toUpperCase(), position, game_mode: 'ranked', desired_output_fields: ['data.damage_type'] });
  return t.match(/Data\("(AD|AP|BOTH)"\)/)?.[1] || null;
}

const ids = Object.keys(dd);
const attrs = {};
let next = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  while (next < ids.length) {
    const id = ids[next++];
    const p = plays[id] || {};
    const order = Object.keys(p).sort((a, b) => p[b] - p[a]);
    const main = order[0] || null;
    let dmgMain = null;
    for (const pos of [...order, ...POSITIONS.filter((x) => !order.includes(x))]) { dmgMain = await damageType(id, pos); if (dmgMain) break; }
    const dmgTop = main === 'top' ? dmgMain : await damageType(id, 'top');
    attrs[id] = { tags: dd[id].tags, info: dd[id].info, main, plays: p, dmgMain, dmgTop };
  }
}));

await writeFile(join(ROOT, 'data', 'raw', 'attrs.json'), JSON.stringify({ ddVersion, fetched: new Date().toISOString().slice(0, 10), attrs }));
const missing = ids.filter((id) => !attrs[id].dmgMain);
console.log(`属性：${ids.length} 个英雄；伤害类型缺失 ${missing.length} 个 ${missing.join(' ')}`);
