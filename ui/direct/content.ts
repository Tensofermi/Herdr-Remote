// The terminal snapshot isn't a transcript. Preserve a raw view, and only
// reconstruct complete, uniform box-drawing tables outside fenced blocks.
function box(lines: string[], at: number): { markdown: string; end: number } | undefined {
  if (!/^[┌╭┏╔][─━═┬┳╦]+[┐╮┓╗]$/.test(lines[at].trim())) return;
  const rows: string[][] = [];
  for (let i = at + 1; i < lines.length; i++) {
    const s = lines[i].trim();
    if (/^[└╰┗╚][─━═┴┻╩]+[┘╯┛╝]$/.test(s)) {
      if (rows.length < 2) return;
      const table = rows.map(row => '| ' + row.join(' | ') + ' |');
      table.splice(1, 0, '|' + ' --- |'.repeat(rows[0].length));
      return { markdown: '\n' + table.join('\n') + '\n', end: i };
    }
    if (/^[├┣╠][─━═┼╋╬]+[┤┫╣]$/.test(s)) continue;
    if (!/^[│┃║].+[│┃║]$/.test(s)) return;
    const row = s.slice(1, -1).split(/[│┃║]/).map(cell => cell.trim().replace(/\|/g, '\\|'));
    if (row.length < 2 || (rows.length && row.length !== rows[0].length)) return;
    rows.push(row);
  }
}

export function readable(text: string) {
  const lines = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, '').split('\n');
  const out: string[] = [];
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const mark = lines[i].trimStart().match(/^(\x60{3,}|~{3,})/)?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark.startsWith(fence)) fence = '';
    }
    const table = !fence && box(lines, i);
    if (table) { out.push(table.markdown); i = table.end; }
    else out.push(lines[i]);
  }
  return out.join('\n');
}

// Avoid embedding escape sequences or control characters from the clipboard.
// Without bracketed paste, line breaks would individually run shell commands.
export function paste(text: string, bracketed: boolean) {
  const clean = text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
  if (bracketed) return '\x1b[200~' + clean + '\x1b[201~';
  if (clean.includes('\n')) throw new Error('当前终端不支持安全粘贴多行，请改成一行再发送');
  return clean;
}
