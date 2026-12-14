// JPEG 解析与极简 PDF 组装（把多页 JPEG 合成单个 PDF，无外部依赖）

function jpegInfo(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.length < 4 || dv.getUint16(0) !== 0xffd8) return null;
  let pos = 2;
  while (pos + 9 < buf.length) {
    if (buf[pos] !== 0xff) { pos += 1; continue; }
    const marker = buf[pos + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    if (marker === 0xda) break;
    const len = dv.getUint16(pos + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return {
        progressive: marker === 0xc2 || marker === 0xc6 || marker === 0xca || marker === 0xce,
        height: dv.getUint16(pos + 5),
        width: dv.getUint16(pos + 7),
        components: buf[pos + 9],
      };
    }
    pos += 2 + len;
  }
  return null;
}

function colorSpaceFor(components) {
  if (components === 1) return "/DeviceGray";
  if (components === 4) return "/DeviceCMYK";
  return "/DeviceRGB";
}

function buildPdf(pages) {
  const te = new TextEncoder();
  const parts = [];
  let offset = 0;
  const offs = [];
  const n = pages.length;
  const totalObjs = 2 + n * 3;

  function write(data) {
    const b = typeof data === "string" ? te.encode(data) : data;
    parts.push(b);
    offset += b.length;
  }

  write("%PDF-1.4\n");

  const objs = [];
  objs.push([1, "<< /Type /Catalog /Pages 2 0 R >>"]);
  const kids = [];
  for (let i = 0; i < n; i++) kids.push(`${3 + i * 3} 0 R`);
  objs.push([2, `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${n} >>`]);

  for (let i = 0; i < n; i++) {
    const p = pages[i];
    const pageNum = 3 + i * 3;
    const imgNum = 4 + i * 3;
    const contNum = 5 + i * 3;
    objs.push([pageNum,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${p.w} ${p.h}] ` +
      `/Resources << /XObject << /Im0 ${imgNum} 0 R >> >> /Contents ${contNum} 0 R >>`]);
    const content = `q ${p.w} 0 0 ${p.h} 0 0 cm /Im0 Do Q`;
    const cLen = te.encode(content).length;
    objs.push([contNum, `<< /Length ${cLen} >>\nstream\n${content}\nendstream`]);
    const cs = colorSpaceFor(p.components);
    const decode = p.components === 4 ? " /Decode [1 0 1 0 1 0 1 0]" : "";
    const imgDict =
      `<< /Type /XObject /Subtype /Image /Width ${p.w} /Height ${p.h} ` +
      `/ColorSpace ${cs} /BitsPerComponent 8 /Filter /DCTDecode${decode} /Length ${p.data.length} >>`;
    objs.push([imgNum, { dict: imgDict, data: p.data }]);
  }

  objs.sort((a, b) => a[0] - b[0]);
  for (const [num, body] of objs) {
    offs[num] = offset;
    if (typeof body === "string") {
      write(`${num} 0 obj\n${body}\nendobj\n`);
    } else {
      write(`${num} 0 obj\n${body.dict}\nstream\n`);
      write(body.data);
      write("\nendstream\nendobj\n");
    }
  }

  const xrefPos = offset;
  let xref = `xref\n0 ${totalObjs + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= totalObjs; i++) {
    xref += String(offs[i]).padStart(10, "0") + " 00000 n \n";
  }
  write(xref);
  write(`trailer\n<< /Size ${totalObjs + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

  const out = new Uint8Array(offset);
  let pos = 0;
  for (const b of parts) {
    out.set(b, pos);
    pos += b.length;
  }
  return out;
}

// 浏览器环境：把任意 JPEG 规范成基线 RGB JPEG（用于渐进式/非 RGB 的兼容处理）
async function normalizeJpeg(bytes) {
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 });
  const data = new Uint8Array(await blob.arrayBuffer());
  return { data, w: canvas.width, h: canvas.height, components: 3 };
}

async function toPdfPage(bytes) {
  const info = jpegInfo(bytes);
  if (info && !info.progressive && info.components === 3 && info.width > 0) {
    return { data: bytes, w: info.width, h: info.height, components: 3 };
  }
  try {
    return await normalizeJpeg(bytes);
  } catch (e) {
    if (info && info.width > 0) {
      return { data: bytes, w: info.width, h: info.height, components: info.components };
    }
    throw new Error("无法解析页面图片");
  }
}
