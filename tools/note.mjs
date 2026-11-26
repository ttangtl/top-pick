// 往 data/对位笔记.json 里加一条 Terry 的笔记（日期自动填今天），加完跑 node tools/build.mjs。
//   通用（对面是 B，不管拿谁）： node tools/note.mjs 诺手 "别在他 E 的范围里换血"
//   对位（我拿 A 打对面 B）：    node tools/note.mjs 奥恩 诺手 "一级别和他换血"
// 英雄可以写外号、中文名、英文 ID，认不出或有歧义会报错。改已有的笔记直接编辑 JSON。
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FILE = join(ROOT, 'data', '对位笔记.json');
const readJson = async (p) => JSON.parse(await readFile(join(ROOT, p), 'utf8'));

const { champions } = await readJson('data/raw/champions.json');
const nick = await readJson('data/外号.json');
const aliases = await readJson('data/别名.json');

function resolve(q) {
  const s = q.trim().toLowerCase();
  const names = (c) => [c.id, nick[c.id], c.title, c.name].filter(Boolean).map((x) => x.toLowerCase());
  let hits = champions.filter((c) => names(c).includes(s));
  if (!hits.length) hits = champions.filter((c) => [...c.keywords.split(','), ...(aliases[c.id] || [])].map((x) => x.toLowerCase()).includes(s));
  if (hits.length !== 1) {
    const maybe = champions.filter((c) => [...names(c), c.keywords.toLowerCase()].some((x) => x.includes(s)));
    console.error(`认不出「${q}」${maybe.length ? `，可能是：${maybe.map((c) => `${nick[c.id] || c.title}(${c.id})`).join('、')}` : ''}`);
    process.exit(1);
  }
  return hits[0].id;
}

const args = process.argv.slice(2);
if (args.length !== 2 && args.length !== 3) {
  console.log('用法：node tools/note.mjs [我拿的英雄] 对面英雄 "笔记内容"');
  process.exit(1);
}
const text = args.at(-1).trim();
const enemy = resolve(args.at(-2));
const mine = args.length === 3 ? resolve(args[0]) : null;
if (!text) { console.error('笔记内容是空的'); process.exit(1); }

const notes = JSON.parse(await readFile(FILE, 'utf8'));
const entry = { date: new Date().toLocaleDateString('sv-SE'), text };
if (mine) ((notes['对位'][mine] ||= {})[enemy] ||= []).push(entry);
else (notes['通用'][enemy] ||= []).push(entry);
await writeFile(FILE, JSON.stringify(notes, null, 2) + '\n');
console.log(`已加：${mine ? `${nick[mine]} 打 ${nick[enemy]}` : `对面 ${nick[enemy]}（通用）`} —— ${text}`);
