import { assertNoSecretsInExportText } from './usOptionsIntelligenceExport.js';
import type { UsOptionsIntelligenceSnapshotV1 } from './usOptionsIntelligenceExportTypes.js';

// A3 landscape. Standard PDF fonts and ASCII streams with octal WinAnsi escapes
// keep offsets byte-exact across platforms, without a network font or canvas.
const symbols: Readonly<Record<string,string>> = {
  'σ': 'sigma', 'Δ': 'Delta', 'Θ': 'Theta', 'Γ': 'Gamma', '→': '->', '≥': '>=',
  '≤': '<=', '−': '-', '–': '-', '—': '-', '√': 'sqrt', '•': '*', '…': '...',
  '‘': "'", '’': "'", '“': '"', '”': '"', '≈': '~', '↗': '->',
};
const paper = 1190, margin = 38, width = paper - 2 * margin;
const ink = '0.07 0.14 0.23', muted = '0.26 0.33 0.41', teal = '0.00 0.37 0.39';
const latin = (s: string) => s.replace(/\*\*|`/g, '').replace(/[^\x20-\x7e\xa0-\xff]/gu, ch =>
  symbols[ch] ?? 'U+' + (ch.codePointAt(0)?.toString(16) ?? '?'));
const literal = (s: string) => s.replace(/[()\\\x80-\xff]/g, ch =>
  '\\' + ch.charCodeAt(0).toString(8).padStart(3, '0'));

function wrap(s: string, limit: number): string[] {
  const result: string[] = [];
  let part = '';
  for (let word of s.split(/\s+/)) {
    if (part && part.length + 1 + word.length > limit) { result.push(part); part = ''; }
    while (word.length > limit) { result.push(word.slice(0, limit)); word = word.slice(limit); }
    part += (part ? ' ' : '') + word;
  }
  return [...result, part];
}

export function renderSnapshotPdf(s: UsOptionsIntelligenceSnapshotV1, markdown: string): Uint8Array<ArrayBuffer> {
  const stamp = s.meta.capturedAt;
  const spot = Number.isFinite(s.technical.valuationSpot) ? s.technical.valuationSpot.toFixed(2) : 'N/D';
  const title = `${s.meta.ticker}    /    OPCIONES US      ·      SPOT ${spot} USD`;
  const clock = `${stamp.etFormatted}    /    ${stamp.artFormatted}    /    ${stamp.isoUtc}`;
  const content = [title, clock, s.snapshotId, markdown].join('\n');
  assertNoSecretsInExportText(content);
  assertNoSecretsInExportText(latin(content));
  const lines = markdown.split(/\r?\n/).map(latin);
  const pages: string[][] = [];
  let page: string[] = [], y = 0;
  const rect = (x: number, top: number, w: number, height: number, color: string) =>
    page.push(`${color} rg ${String(x)} ${String(top-height)} ${String(w)} ${String(height)} re f`);
  const text = (x: number, baseline: number, value: string, size: number, color = ink, font = 'F1') =>
    page.push(`BT /${font} ${String(size)} Tf ${color} rg ${String(x)} ${String(baseline)} Td (${literal(value)}) Tj ET`);
  const next = () => {
    page = [];
    pages.push(page);
    rect(0,842,paper,76,ink);
    rect(0,766,paper,3,teal);
    text(margin,809,latin(title),19,'1 1 1','F2');
    text(margin,784,latin(clock),11,'0.79 0.89 0.92');
    text(745,809,'QUANT OPTIONS TERMINAL     /     SNAPSHOT',12,'0.57 0.88 0.86','F2');
    text(745,784,latin(s.snapshotId),10,'1 1 1');
    y = 744;
  };
  next();
  let section = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.startsWith('# ')) continue;
    if (line.startsWith('|') && /^\|[:| -]+$/.test(lines[i+1] ?? '')) {
      const cells = (row: string) => row.slice(1,-1).split(/(?<!\\)\|/).map(v => v.trim().replace(/\\\|/g,'|'));
      const header = cells(line);
      const rows: string[][] = [];
      i++;
      while (lines[i+1]?.startsWith('|')) rows.push(cells(lines[++i] ?? ''));
      // Allocate padding separately. Numeric cells must fit in a single line.
      const weights = header.map((h,k) => rows.reduce((n,r) =>
        Math.max(n, Math.min(32, r[k]?.length ?? 0)), Math.max(5, ...h.split(' ').map(word => word.length))));
      const sum = weights.reduce((a,b) => a+b,0);
      const available = width - 10 * weights.length;
      const font = Math.min(10, Math.floor(available / (sum * 0.6) * 100) / 100);
      const widths = weights.map(w => 10 + w * available / sum);
      const layout = (r: string[]) => widths.map((w,k) => wrap(r[k] ?? '', Math.max(3, Math.floor((w-10)/(font*0.6)))));
      const height = (r: string[][]) => 8 + 12 * Math.max(...r.map(v => v.length));
      const paint = (r: string[][], head: boolean, even: boolean) => {
        const h = height(r);
        rect(margin,y,width,h,head ? teal : even ? '0.93 0.96 0.97' : '0.98 0.99 1');
        let x = margin;
        r.forEach((values,k) => {
          const column = widths[k];
          if (column === undefined) throw new RangeError("Columna PDF inválida");
          for (const [j,value] of values.entries()) {
            const right = !head && /^[+0-9.-]/.test(value) && !/^\d{4}-/.test(value);
            text(right ? x + column - 5 - value.length * font * 0.6 : x+5,
              y-13-12*j,value,font,head ? '1 1 1' : ink);
          }
          x += column;
        });
        y -= h;
      };
      const hd = layout(header);
      const resume = () => {
        next();
        text(margin,y,section.slice(0,130),11,teal,'F2');
        y -= 16;
      };
      const firstRows = rows.slice(0,3).reduce((acc,r) => acc + height(layout(r)),0);
      if (y < 48 + height(hd) + firstRows) resume();
      paint(hd,true,false);
      for (const [j,row] of rows.entries()) {
        const data = layout(row);
        if (y - height(data) < 46) {
          resume();
          paint(hd,true,false);
        }
        paint(data,false,j%2 === 0);
      }
      y -= 10;
      continue;
    }
    const heading = line.startsWith('##');
    const major = line.startsWith('## ');
    if (heading) section = line.replace(/^#+ /,'');
    const size = major ? 16 : heading ? 13 : 10;
    if (heading && y < 225) next();
    if (heading) y -= 9;
    for (const chunk of wrap(heading ? section : line, Math.floor(width / (size * (heading ? 0.85 : 0.61))))) {
      if (y < 60) next();
      text(margin,y-size,chunk,size,heading ? teal : ink,heading ? 'F2' : 'F1');
      y -= size+5;
    }
    y -= 4;
  }
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'];
  const kids: string[] = [];
  for (const [i,current] of pages.entries()) {
    page = current;
    rect(margin,37,width,1,'0.80 0.85 0.88');
    text(margin,19,'QOT   /   ANALISIS DE OPCIONES     ·     DATOS AL MOMENTO DE CAPTURA',9,muted);
    text(1040,19,`Pagina ${String(i+1)} / ${String(pages.length)}`,10,muted);
    const data = page.join('\n') + '\n';
    const id = objects.length + 1;
    kids.push(`${String(id)} 0 R`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1190 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${String(id+1)} 0 R >>`,
      `<< /Length ${String(data.length)} >>\nstream\n${data}endstream`);
  }
  objects[1] = `<< /Type /Pages /Count ${String(pages.length)} /Kids [${kids.join(' ')}] >>`;
  let pdf = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f '];
  for (const [i,obj] of objects.entries()) {
    offsets.push(`${String(pdf.length).padStart(10,'0')} 00000 n `);
    pdf += `${String(i+1)} 0 obj\n${obj}\nendobj\n`;
  }
  const start = pdf.length;
  pdf += `xref\n0 ${String(offsets.length)}\n${offsets.join('\n')}\ntrailer\n<< /Size ${String(offsets.length)} /Root 1 0 R >>\nstartxref\n${String(start)}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}
