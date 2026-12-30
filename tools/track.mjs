#!/usr/bin/env node
// 项目追踪命令行：检查 .track 文件，或输出 JSON。
//   node tools/track.mjs check plan.track    概况和问题；有错误时退出码为 1
//   node tools/track.mjs json  plan.track    步骤和箭头的 JSON
//   node tools/track.mjs spec                给 agent 的读写说明（docs/projects.md）
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse, summary, toJSON } from '../ui/direct/track/model.mjs';

const [cmd, file] = process.argv.slice(2);
if (cmd === 'spec') {
  process.stdout.write(readFileSync(fileURLToPath(new URL('../docs/projects.md', import.meta.url)), 'utf8'));
  process.exit(0);
}
if (!['check', 'json'].includes(cmd) || !file) {
  console.error('用法：node tools/track.mjs check|json <file.track>   （用 - 表示从标准输入读）\n      node tools/track.mjs spec');
  process.exit(2);
}
const doc = parse(readFileSync(file === '-' ? 0 : file, 'utf8'));
if (doc.limit) { console.error(doc.limit); process.exit(1); }
const bad = doc.errors.some(e => !e.warn);
if (cmd === 'json') {
  process.stdout.write(JSON.stringify(toJSON(doc), null, 2) + '\n');
  process.exit(bad ? 1 : 0);
}
const { count, live, pct } = summary(doc);
console.log(`${doc.title || '（未命名）'}：${doc.nodes.length} 个步骤，${doc.edges.length} 条箭头`);
console.log(`完成 ${count.done}/${live}（${pct}%），进行中 ${count.doing}，卡住 ${count.blocked}，待办 ${count.todo}，放弃 ${count.dropped}`);
for (const n of doc.nodes) if (n.status === 'doing' || n.status === 'blocked') console.log(`${n.status === 'doing' ? '进行中' : '卡住'}：${n.id}「${n.title}」${n.note.length ? '（' + n.note.join(' ') + '）' : ''}`);
for (const e of doc.errors) console.log(`${file}:${e.line + 1}: ${e.warn ? '提醒' : '错误'}：${e.msg}`);
process.exit(bad ? 1 : 0);
