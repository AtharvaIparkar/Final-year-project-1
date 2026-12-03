interface StyledLine {
  text: string;
  font: "F1" | "F2";
  fontSize: number;
  leading: number;
}

function toPdfAscii(input: string): string {
  return input
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u00b6/g, "para. ")
    .replace(/\u00a7/g, "Sec. ")
    .replace(/\u2022/g, "* ")
    .replace(/[^\x20-\x7e]/g, " ");
}

function escapePdfLiteral(text: string): string {
  return toPdfAscii(text)
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

function wrapText(text: string, maxChars: number): string[] {
  const normalized = toPdfAscii(text).trim();
  if (!normalized) {
    return [""];
  }
  const words = normalized.split(/\s+/);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (word.length > maxChars) {
      if (current) {
        lines.push(current);
        current = "";
      }
      for (let i = 0; i < word.length; i += maxChars) {
        lines.push(word.slice(i, i + maxChars));
      }
      continue;
    }
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) {
    lines.push(current);
  }
  return lines;
}

function markdownToStyledLines(markdown: string, title: string): StyledLine[] {
  const result: StyledLine[] = [];
  for (const wrapped of wrapText(title, 66)) {
    result.push({ text: wrapped, font: "F2", fontSize: 15, leading: 20 });
  }
  result.push({ text: "", font: "F1", fontSize: 10, leading: 10 });

  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      result.push({ text: "", font: "F1", fontSize: 10, leading: 8 });
      continue;
    }
    if (trimmed.startsWith("### ")) {
      for (const line of wrapText(trimmed.slice(4), 76)) {
        result.push({ text: line, font: "F2", fontSize: 11, leading: 15 });
      }
      continue;
    }
    if (trimmed.startsWith("## ")) {
      result.push({ text: "", font: "F1", fontSize: 10, leading: 6 });
      for (const line of wrapText(trimmed.slice(3), 72)) {
        result.push({ text: line, font: "F2", fontSize: 12, leading: 16 });
      }
      continue;
    }
    if (trimmed.startsWith("# ")) {
      for (const line of wrapText(trimmed.slice(2), 68)) {
        result.push({ text: line, font: "F2", fontSize: 14, leading: 18 });
      }
      continue;
    }
    if (trimmed.startsWith("---")) {
      result.push({ text: "-".repeat(78), font: "F1", fontSize: 9, leading: 12 });
      continue;
    }

    const cleaned = trimmed.replace(/\*\*/g, "").replace(/`/g, "");
    for (const line of wrapText(cleaned, 88)) {
      result.push({ text: line, font: "F1", fontSize: 10, leading: 14 });
    }
  }
  return result;
}

function paginateLines(lines: StyledLine[]): StyledLine[][] {
  const pages: StyledLine[][] = [];
  let current: StyledLine[] = [];
  let y = 744;
  const bottomMargin = 64;

  for (const line of lines) {
    if (y - line.leading < bottomMargin && current.length > 0) {
      pages.push(current);
      current = [];
      y = 744;
    }
    current.push(line);
    y -= line.leading;
  }
  if (current.length > 0 || pages.length === 0) {
    pages.push(current);
  }
  return pages;
}

/** Render UTF-8 Markdown into an A4 multi-page PDF 1.4 Buffer using built-in Helvetica fonts. */
export function renderMarkdownToPdfBuffer(markdown: string, title: string): Buffer {
  const styledLines = markdownToStyledLines(markdown, title);
  const pages = paginateLines(styledLines);
  const pageCount = pages.length;

  // Objects: 1=Catalog, 2=Pages, 3=Font Helvetica, 4=Font Helvetica-Bold,
  // then for page i (0..pageCount-1): pageObjId = 5 + 2*i, streamObjId = 6 + 2*i.
  const objects: string[] = [];
  const pageObjIds = pages.map((_, idx) => 5 + idx * 2);

  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageCount} >>\nendobj\n`,
  );
  objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");
  objects.push("4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n");

  for (let i = 0; i < pages.length; i += 1) {
    const pageObjId = 5 + i * 2;
    const contentObjId = pageObjId + 1;
    const ops: string[] = ["BT"];
    let y = 744;

    for (const line of pages[i] ?? []) {
      if (line.text) {
        ops.push(`/${line.font} ${line.fontSize} Tf`);
        ops.push(`1 0 0 1 54 ${y} Tm`);
        ops.push(`(${escapePdfLiteral(line.text)}) Tj`);
      }
      y -= line.leading;
    }

    ops.push("/F1 8 Tf");
    ops.push("1 0 0 1 54 34 Tm");
    ops.push(`(Page ${i + 1} of ${pageCount} - Legal Research Report) Tj`);
    ops.push("ET");

    const streamBody = ops.join("\n");
    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`,
    );
    objects.push(
      `${contentObjId} 0 obj\n<< /Length ${Buffer.byteLength(streamBody, "utf8")} >>\nstream\n${streamBody}\nendstream\nendobj\n`,
    );
  }

  let pdfBody = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdfBody, "utf8"));
    pdfBody += obj;
  }

  const xrefOffset = Buffer.byteLength(pdfBody, "utf8");
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdfBody + xref + trailer, "utf8");
}
