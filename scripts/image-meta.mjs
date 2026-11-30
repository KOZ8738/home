// 把照片原圖裡的中繼資料（EXIF 的 GPS 位置、相機序號、XMP、IPTC、註解、手機附加在檔尾的動態照片影片等）去掉。
// 不重新壓縮：只刪掉存中繼資料的區塊，影像資料一個位元組都不動，所以畫質完全不變。
//
// 用「白名單」：只留下顯示影像需要的區塊（影像資料、色彩描述檔等），其他一律刪掉，
// 所以就算以後出現沒見過的中繼資料格式，也只會被刪掉，不會被留下。
//
// JPEG 的方向（EXIF Orientation）和拍攝時間會寫回一個只有這兩個欄位的極小 EXIF：
// 瀏覽器照這個方向顯示（不用重新壓縮去轉正像素，轉正要嘛有損、要嘛得裁掉邊緣），
// 拍攝時間是相簿排序用的。
//
// C2PA 內容憑證（Content Credentials，檔案來源紀錄）保留不刪：那是來源證明，不是拍攝地點。
// 但相機寫的 C2PA 有可能把 EXIF（含 GPS、序號）也簽進去，簽過的內容改不了，
// 所以裡面看得到這類欄位時，整個檔案判定不乾淨（丟出錯誤），交給人處理。
// 另外：刪掉其他區塊後，C2PA 的雜湊會對不上，驗證工具會顯示「簽署後被修改過」，這是事實。
//
// cleanImage(buf) 回傳 { buf, changed }；認不得的格式、或清完檢查不通過，會丟出錯誤。

// C2PA 裡出現這些字樣就表示簽進了 EXIF／位置資料
const C2PA_PRIVATE = ['GPSLatitude', 'GPSLongitude', 'GPSPosition', 'GPSAltitude', 'stds.exif', 'c2pa.metadata',
    'SerialNumber', 'exif:GPS'];
function checkC2pa(seg, where) {
    const s = seg.toString('latin1');
    const hit = C2PA_PRIVATE.find((w) => s.includes(w));
    if (hit) throw new Error(`${where} 的 C2PA 內容憑證裡有 ${hit}（簽過的內容不能刪，請先在本機去掉位置資料再上傳）`);
}

// ---------- JPEG ----------
const JPEG_DROP = (m) =>
    (m >= 0xe1 && m <= 0xef && m !== 0xe2 && m !== 0xeb && m !== 0xee) || // APP1（EXIF/XMP）、APP3–APP13、APP15
    m === 0xfe;                                                            // COM 註解
// APP11 只留 C2PA 用的 JUMBF（開頭 "JP"）；同一個 JUMBF 分成好幾段時，後面幾段靠「盒子編號」(En) 對回第一段
function isC2paApp11(buf, i, end, c2paEn) {
    if (buf.toString('latin1', i + 4, i + 6) !== 'JP') return false;
    const en = buf.readUInt16BE(i + 6);
    if (buf.subarray(i, end).includes('c2pa')) c2paEn.add(en);
    return c2paEn.has(en);
}

function readExifKeep(seg) {
    // seg：APP1 內容（從 "Exif\0\0" 開始）；只取方向和拍攝時間
    const t = seg.subarray(6);
    if (t.length < 8) return {};
    const le = t.toString('latin1', 0, 2) === 'II';
    if (!le && t.toString('latin1', 0, 2) !== 'MM') return {};
    const u16 = (o) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
    const u32 = (o) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
    const ifd = (off, want) => {
        const found = {};
        const n = u16(off);
        for (let k = 0; k < n; k++) {
            const e = off + 2 + k * 12;
            const tag = u16(e);
            if (!want.includes(tag)) continue;
            const type = u16(e + 2), cnt = u32(e + 4);
            if (type === 2) {
                const vo = cnt > 4 ? u32(e + 8) : e + 8;
                found[tag] = t.toString('latin1', vo, vo + cnt).replace(/\0.*$/s, '');
            } else if (type === 3) found[tag] = u16(e + 8);
            else if (type === 4) found[tag] = u32(e + 8);
        }
        return found;
    };
    try {
        const ifd0 = ifd(u32(4), [0x0112, 0x0132, 0x8769]);
        let date = ifd0[0x0132];
        if (ifd0[0x8769]) {
            const sub = ifd(ifd0[0x8769], [0x9003]);
            if (sub[0x9003]) date = sub[0x9003];
        }
        const orient = ifd0[0x0112] >= 1 && ifd0[0x0112] <= 8 ? ifd0[0x0112] : 1;
        return { orient, date: /^\d{4}:\d\d:\d\d \d\d:\d\d:\d\d$/.test(date || '') ? date : null };
    } catch {
        return {};
    }
}

// 只有方向和時間（IFD0 裡的 0x0112、0x0132）的 EXIF，大端序
function minimalExif(orient, date) {
    const entries = [];
    if (orient && orient !== 1) entries.push([0x0112, 3, 1, orient]);
    if (date) entries.push([0x0132, 2, 20, null]);
    if (!entries.length) return null;
    const ifdLen = 2 + entries.length * 12 + 4;
    const tiff = Buffer.alloc(8 + ifdLen + (date ? 20 : 0));
    tiff.write('MM', 0, 'latin1');
    tiff.writeUInt16BE(42, 2);
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(entries.length, 8);
    entries.forEach(([tag, type, cnt, val], k) => {
        const e = 10 + k * 12;
        tiff.writeUInt16BE(tag, e);
        tiff.writeUInt16BE(type, e + 2);
        tiff.writeUInt32BE(cnt, e + 4);
        if (type === 3) tiff.writeUInt16BE(val, e + 8);
        else {
            tiff.writeUInt32BE(8 + ifdLen, e + 8);
            tiff.write(date + '\0', 8 + ifdLen, 'latin1');
        }
    });
    // 下一個 IFD = 0（Buffer.alloc 已經是 0）
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
    const head = Buffer.from([0xff, 0xe1, 0, 0]);
    head.writeUInt16BE(body.length + 2, 2);
    return Buffer.concat([head, body]);
}

// 壓縮資料：找下一個不是 FF00（跳脫）、不是 RSTn、也不是填充 FF 的標記
function entropyEnd(buf, i) {
    let j = i;
    while (j + 1 < buf.length) {
        if (buf[j] === 0xff) {
            const n = buf[j + 1];
            if (n !== 0x00 && !(n >= 0xd0 && n <= 0xd7) && n !== 0xff) return j;
        }
        j++;
    }
    return buf.length;
}

// JPEG 的區塊：SOI，一串「FF xx 長度 內容」，SOS 之後是壓縮資料，直到 EOI。
// 漸進式 JPEG 會有好幾段 SOS，中間夾著 DHT 等區塊；EOI 之後的東西（動態照片的影片、MPF 附圖）全部丟掉。
function cleanJpeg(buf) {
    const out = [buf.subarray(0, 2)];
    let keep = {};
    let wroteExif = false;
    let i = 2;
    let sawEoi = false;
    const c2paEn = new Set();
    const insertExif = () => {
        if (wroteExif) return;
        wroteExif = true;
        const ex = minimalExif(keep.orient, keep.date);
        if (ex) out.push(ex);
    };
    while (i + 1 < buf.length) {
        if (buf[i] !== 0xff) throw new Error(`JPEG 結構不對（位置 ${i}）`);
        const m = buf[i + 1];
        if (m === 0xff) { i++; continue; }                       // 填充用的 FF
        if (m === 0xd9) { insertExif(); out.push(buf.subarray(i, i + 2)); sawEoi = true; break; }
        if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { out.push(buf.subarray(i, i + 2)); i += 2; continue; }
        if (i + 4 > buf.length) throw new Error('JPEG 區塊被截斷');
        const len = buf.readUInt16BE(i + 2);
        const end = i + 2 + len;
        if (len < 2 || end > buf.length) throw new Error('JPEG 區塊長度不對');
        const seg = buf.subarray(i, end);
        if (m === 0xe1 && buf.toString('latin1', i + 4, i + 10) === 'Exif\0\0' && keep.orient === undefined) {
            keep = readExifKeep(buf.subarray(i + 4, end));
        }
        const app2Icc = m === 0xe2 && buf.toString('latin1', i + 4, i + 16) === 'ICC_PROFILE\0';
        const drop = JPEG_DROP(m) ||
            (m === 0xe2 && !app2Icc) ||                         // APP2 只留 ICC 色彩描述檔（MPF 附圖索引刪掉）
            (m === 0xeb && !isC2paApp11(buf, i, end, c2paEn));  // APP11 只留 C2PA
        // 極小 EXIF 放在 APP0（JFIF）後面、其他區塊前面
        if (m !== 0xe0 && !(m >= 0xe1 && m <= 0xef)) insertExif();
        if (m === 0xe0) {
            // APP0 只留 JFIF 本身（解析度欄位），裡面附的縮圖和 JFXX 縮圖都不要（縮圖可能是裁切前的樣子）
            if (len >= 16 && buf.toString('latin1', i + 4, i + 9) === 'JFIF\0') {
                const j = Buffer.from(buf.subarray(i, i + 18));
                j.writeUInt16BE(16, 2);
                j[16] = 0; j[17] = 0;
                out.push(j);
            }
        } else if (!drop) out.push(seg);
        i = end;
        if (m === 0xda) {
            const j = entropyEnd(buf, i);
            out.push(buf.subarray(i, j));
            i = j;
        }
    }
    if (!sawEoi) throw new Error('JPEG 沒有結尾標記（檔案可能不完整）');
    return Buffer.concat(out);
}

function checkJpeg(buf) {
    let i = 2;
    const c2paEn = new Set();
    while (i + 1 < buf.length) {
        if (buf[i] !== 0xff) throw new Error('JPEG 結構不對');
        const m = buf[i + 1];
        if (m === 0xd9) {
            if (i + 2 !== buf.length) throw new Error('JPEG 結尾後面還有資料');
            return;
        }
        if (m === 0xff) { i++; continue; }
        if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        if (m === 0xfe || (m >= 0xe3 && m <= 0xef && m !== 0xeb && m !== 0xee)) throw new Error('JPEG 還有中繼資料區塊');
        if (m === 0xeb) {
            if (!isC2paApp11(buf, i, i + 2 + len, c2paEn)) throw new Error('JPEG 還有 APP11 區塊');
            checkC2pa(buf.subarray(i, i + 2 + len), 'JPEG');
        }
        if (m === 0xe0 && (len !== 16 || buf.toString('latin1', i + 4, i + 9) !== 'JFIF\0' || buf[i + 16] || buf[i + 17])) {
            throw new Error('JPEG 的 APP0 還有縮圖');
        }
        if (m === 0xe2 && buf.toString('latin1', i + 4, i + 16) !== 'ICC_PROFILE\0') throw new Error('JPEG 還有 APP2 區塊');
        if (m === 0xe1) {
            // 只允許上面寫的那種極小 EXIF：IFD0 裡只有方向和時間，沒有子 IFD（GPS、相機資訊都在子 IFD）
            const t = buf.subarray(i + 10, i + 2 + len);
            if (buf.toString('latin1', i + 4, i + 10) !== 'Exif\0\0') throw new Error('JPEG 還有 XMP 之類的 APP1');
            const le = t.toString('latin1', 0, 2) === 'II';
            const u16 = (o) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
            const u32 = (o) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
            const off = u32(4), n = u16(off);
            for (let k = 0; k < n; k++) {
                const tag = u16(off + 2 + k * 12);
                if (tag !== 0x0112 && tag !== 0x0132) throw new Error(`JPEG 的 EXIF 還有欄位 0x${tag.toString(16)}`);
            }
            if (u32(off + 2 + n * 12) !== 0) throw new Error('JPEG 的 EXIF 還有第二個 IFD（內嵌縮圖）');
        }
        i += 2 + len;
        if (m === 0xda) i = entropyEnd(buf, i);
    }
    throw new Error('JPEG 沒有結尾標記');
}

// ---------- PNG ----------
const CRC_TABLE = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c;
    }
    return t;
})();
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB',
    'cICP', 'mDCV', 'cLLI', 'pHYs', 'bKGD', 'acTL', 'fcTL', 'fdAT', 'caBX']);   // caBX = C2PA

function pngChunks(buf) {
    if (buf.toString('latin1', 1, 4) !== 'PNG') throw new Error('不是 PNG');
    const out = [];
    let i = 8;
    while (i + 12 <= buf.length) {
        const len = buf.readUInt32BE(i);
        const type = buf.toString('latin1', i + 4, i + 8);
        const end = i + 12 + len;
        if (end > buf.length) throw new Error('PNG 區塊被截斷');
        out.push({ type, seg: buf.subarray(i, end) });
        i = end;
        if (type === 'IEND') return out;
    }
    throw new Error('PNG 沒有 IEND');
}

// PNG 的 eXIf 通常只有螢幕截圖工具會寫，而且沒有瀏覽器一致地照它轉向，所以整塊刪掉
function cleanPng(buf) {
    const parts = [buf.subarray(0, 8)];
    for (const c of pngChunks(buf)) if (PNG_KEEP.has(c.type)) parts.push(c.seg);
    return Buffer.concat(parts);
}
function checkPng(buf) {
    const chunks = pngChunks(buf);
    for (const c of chunks) {
        if (!PNG_KEEP.has(c.type)) throw new Error(`PNG 還有 ${c.type} 區塊`);
        if (c.type === 'caBX') checkC2pa(c.seg, 'PNG');
    }
    if (chunks.reduce((n, c) => n + c.seg.length, 8) !== buf.length) throw new Error('PNG 結尾後面還有資料');
}

// ---------- WebP（RIFF）----------
const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP', 'C2PA']);
function webpChunks(buf) {
    if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') throw new Error('不是 WebP');
    const end = 8 + buf.readUInt32LE(4);
    if (end > buf.length) throw new Error('WebP 被截斷');
    const out = [];
    let i = 12;
    while (i + 8 <= end) {
        const type = buf.toString('latin1', i, i + 4);
        const len = buf.readUInt32LE(i + 4);
        const next = i + 8 + len + (len & 1);
        if (next > end) throw new Error('WebP 區塊被截斷');
        out.push({ type, seg: buf.subarray(i, next) });
        i = next;
    }
    return { out, end };
}
function cleanWebp(buf) {
    const { out } = webpChunks(buf);
    const parts = out.filter((c) => WEBP_KEEP.has(c.type)).map((c) => {
        if (c.type !== 'VP8X') return c.seg;
        const s = Buffer.from(c.seg);
        s[8] &= ~0x0c;                      // 清掉「有 EXIF」「有 XMP」旗標
        return s;
    });
    const body = Buffer.concat(parts);
    const head = Buffer.alloc(12);
    head.write('RIFF', 0, 'latin1');
    head.writeUInt32LE(body.length + 4, 4);
    head.write('WEBP', 8, 'latin1');
    return Buffer.concat([head, body]);
}
function checkWebp(buf) {
    const { out, end } = webpChunks(buf);
    for (const c of out) {
        if (!WEBP_KEEP.has(c.type)) throw new Error(`WebP 還有 ${c.type} 區塊`);
        if (c.type === 'VP8X' && (c.seg[8] & 0x0c)) throw new Error('WebP 還標著有 EXIF/XMP');
        if (c.type === 'C2PA') checkC2pa(c.seg, 'WebP');
    }
    if (end !== buf.length) throw new Error('WebP 結尾後面還有資料');
}

// ---------- GIF ----------
// 只留影像、調色盤、畫面控制，和動畫循環用的 NETSCAPE2.0 / ANIMEXTS1.0；註解和其他應用程式區塊（例如 XMP）刪掉
function gifWalk(buf, keepAll) {
    const sig = buf.toString('latin1', 0, 6);
    if (sig !== 'GIF87a' && sig !== 'GIF89a') throw new Error('不是 GIF');
    const parts = [];
    const flags = buf[10];
    let i = 13 + (flags & 0x80 ? 3 * (2 << (flags & 7)) : 0);
    parts.push(buf.subarray(0, i));
    const subBlocks = (j) => {
        while (true) {
            if (j >= buf.length) throw new Error('GIF 被截斷');
            const n = buf[j];
            j += 1 + n;
            if (n === 0) return j;
        }
    };
    while (i < buf.length) {
        const b = buf[i];
        if (b === 0x3b) {
            parts.push(buf.subarray(i, i + 1));
            return { parts, tail: buf.length - (i + 1) };
        }
        if (b === 0x2c) {
            const f = buf[i + 9];
            let j = i + 10 + (f & 0x80 ? 3 * (2 << (f & 7)) : 0) + 1;   // 區域調色盤 + LZW 最小碼長
            j = subBlocks(j);
            parts.push(buf.subarray(i, j));
            i = j;
        } else if (b === 0x21) {
            const label = buf[i + 1];
            const j = subBlocks(i + 2);
            let ok = label === 0xf9 || label === 0x01;                    // 畫面控制、純文字
            if (label === 0xff) {
                const app = buf.toString('latin1', i + 3, i + 3 + 11);
                ok = buf[i + 2] === 11 && (app === 'NETSCAPE2.0' || app === 'ANIMEXTS1.0');
            }
            if (!ok && !keepAll) { i = j; continue; }
            if (!ok) throw new Error(`GIF 還有中繼資料區塊（0x${label.toString(16)}）`);
            parts.push(buf.subarray(i, j));
            i = j;
        } else throw new Error('GIF 結構不對');
    }
    throw new Error('GIF 沒有結尾');
}
const cleanGif = (buf) => Buffer.concat(gifWalk(buf, false).parts);
function checkGif(buf) {
    if (gifWalk(buf, true).tail) throw new Error('GIF 結尾後面還有資料');
}

// ---------- 主程式 ----------
export function imageKind(buf) {
    if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpeg';
    if (buf.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n') return 'png';
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
    if (buf.toString('latin1', 0, 3) === 'GIF') return 'gif';
    if (buf.toString('latin1', 4, 8) === 'ftyp') return 'isobmff';   // AVIF / HEIC
    return null;
}

const CLEAN = { jpeg: cleanJpeg, png: cleanPng, webp: cleanWebp, gif: cleanGif };
const CHECK = { jpeg: checkJpeg, png: checkPng, webp: checkWebp, gif: checkGif };

// 檢查一個檔案已經沒有中繼資料；不是乾淨的就丟出錯誤
export function checkClean(buf) {
    const kind = imageKind(buf);
    if (!CHECK[kind]) throw new Error('不支援的格式（只能清 JPEG、PNG、WebP、GIF）');
    CHECK[kind](buf);
}

export function cleanImage(buf) {
    const kind = imageKind(buf);
    if (!CLEAN[kind]) throw new Error('不支援的格式（只能清 JPEG、PNG、WebP、GIF；AVIF/HEIC 請先轉成 JPEG）');
    const out = CLEAN[kind](buf);
    checkClean(out);
    return { buf: out, changed: !out.equals(buf) };
}
