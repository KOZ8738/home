// ECAM：E/WD（發動機儀表、襟翼、FOB、警告和備忘）、SD（系統頁、STATUS、下方的 TAT／SAT／UTC／GW）、
// ECAM 控制面板（ECP）。程序和檢查表在 a320-sop.js。
// 警告清單、flight phase 和 CLR／RCL／STS／EMER CANC／T.O CONFIG 的邏輯在 a320-fault.js（FWC），這裡只負責顯示。
// 參考 FCOM DSC-31-15（E/WD）、DSC-31-20（SD）、DSC-31-25（ECAM 處置順序）、DSC-31-30（ECP）、DSC-70-90-40（發動機顯示）。
(function (root) {
    'use strict';

    const A = root.A320;
    const el = A.ui.el;
    const ecam = A.ecam = {};

    // ECP 上的系統頁按鈕（DSC-31-20 的 12 頁裡，CRUISE 頁不能手動叫）
    const KEYS = ['ENG', 'BLEED', 'PRESS', 'ELEC', 'HYD', 'FUEL', 'APU', 'COND', 'DOOR', 'WHEEL', 'F/CTL'];
    // 只做了一部分的頁（按鈕上的提示）
    const PARTIAL = { COND: 1, DOOR: 1, WHEEL: 1 };
    const IDLE_N1 = 19.5, MAX_N1 = 93;   // 和 a320-sys.js 的發動機模型一樣（CFM56-5B）
    const EGT_RED = 950, N1_RED = 104;     // 紅線（DSC-70-90-40、LIM-ENG）
    const ZFW = 58000;                     // MCDU INIT B 的 ZFW（58.0 噸）

    let hosts = null;
    const keyBtn = {};
    let ecp = {};
    let manual = null;          // 手動選的 SD 頁（null＝自動）
    let allIdx = null;          // 按住 ALL：每 3 秒換一頁
    let allTimer = 0;
    let lastSd = '', lastEwd = '';
    // 給顯示用的小狀態：F.USED、AVAIL（沒有 ENG 的 sys.engAvail 時自己算）、CABIN READY、連續點火、APU／ENG 頁自動出現的計時
    const freshMem = () => ({ simT: 0, fused: [0, 0], runAt: [null, null], prevS: ['off', 'off'], signsAt: null, ignGnd: false, prevMode: 'NORM',
        apuRunAt: null, modeNormAt: null, prevFlap: null, prevSlat: null, flapMoveAt: -99, cabAltPrev: null, cabVs: 0, idleAt: null,
        egtX: [null, null], n1X: [null, null], gndStart: [false, false] });   // LFT：EGT／N1 超限記號
    const mem = freshMem();
    let memSt = null;   // 這些小狀態屬於哪一個 sys.state（換情境＝新的物件）

    const S = () => A.sys.state;
    const Fs = () => (A.fcu && A.fcu.state) || {};
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const bar = (v, max, c) => `<span class="ec-bar"><span class="${c || 'g'}" style="transform:scaleX(${clamp(v / max, 0, 1).toFixed(3)})"></span></span>`;
    const row = (label, val, unit, c) => `<div class="ec-row"><span class="ec-l">${label}</span><b class="${c || 'g'}">${val}</b><i>${unit || ''}</i></div>`;
    const lamp = (text, c) => `<span class="ec-lamp ${c}">${text}</span>`;
    const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    // 擬真模式：拿掉行內的中文說明（全形括號裡的字）
    const txt = (t) => (A.realistic && t ? t.replace(/（[^）]*）/g, '') : t);
    // LEV／其他代理人的欄位：先找 fcu.state，再找 sys.state，沒有就是 undefined（呼叫端要有退路）
    function field(names) {
        const f = Fs(), s = S() || {};
        for (const n of names) {
            if (f[n] !== undefined) return f[n];
            if (s[n] !== undefined) return s[n];
            if (s.pb && s.pb[n] !== undefined) return s.pb[n];
        }
        return undefined;
    }
    const num = (v) => typeof v === 'number' && isFinite(v);

    // ---------- 從其他模組讀的資料（都有退路）----------
    // 推力限制（LEV 的 A.fcu.thrLimit()）；沒有就照情況算：地面 TOGA／FLX、空中 CLB、單發 MCT、重飛 TOGA
    function thrLimit() {
        const f = Fs();
        if (A.fcu && typeof A.fcu.thrLimit === 'function') {
            try {
                const r = A.fcu.thrLimit();
                if (r && num(r.n1)) return { mode: r.mode === 'CL' || r.mode === 'IDLE' ? 'CLB' : r.mode, n1: r.n1, flexT: r.flexT, src: 'lev' };
            } catch (e) { /* 退回自己算 */ }
        }
        const lim = { TOGA: MAX_N1, MCT: MAX_N1 - 2.5, CLB: MAX_N1 - 4 + 2 * clamp((f.alt || 0) / 35000, 0, 1) };
        const flex = num(f.flex) ? f.flex : null;
        let mode;
        if (f.phase !== 'AIR') mode = flex !== null && f.toThr !== 'TOGA' ? 'FLX' : 'TOGA';
        else if (f.ga || f.toThr === 'TOGA') mode = 'TOGA';
        else if (f.toThr === 'FLX') mode = 'FLX';
        else mode = A.sys.enginesRunning() < 2 ? 'MCT' : 'CLB';
        const n1 = mode === 'FLX' ? clamp(MAX_N1 - 0.15 * Math.max(0, flex - 30), 75, MAX_N1) : lim[mode];
        return { mode, n1, flexT: mode === 'FLX' ? flex : undefined, src: 'calc' };
    }
    // 推力桿位置對應的 N1（藍色圓圈）：LEV 的 tla[i]（度）；沒有就用 A/THR／起飛推力推算
    function tlaN1(i, lim) {
        if (A.fcu && typeof A.fcu.tlaN1 === 'function') { const v = A.fcu.tlaN1(i); if (num(v)) return v; }
        const f = Fs();
        const tla = f.tla && num(f.tla[i]) ? f.tla[i] : null;
        const clb = MAX_N1 - 4 + 2 * clamp((f.alt || 0) / 35000, 0, 1), mct = lim.mode === 'FLX' ? lim.n1 : MAX_N1 - 2.5;
        if (tla !== null) {
            if (tla <= 0) return IDLE_N1;
            if (tla <= 25) return IDLE_N1 + (clb - IDLE_N1) * tla / 25;
            if (tla <= 35) return clb + (mct - clb) * (tla - 25) / 10;
            return mct + (MAX_N1 - mct) * clamp((tla - 35) / 10, 0, 1);
        }
        if (f.phase === 'TO' || f.toThr) return lim.n1;
        if (f.athr && f.phase === 'AIR') return clb;
        return IDLE_N1 + (MAX_N1 - IDLE_N1) * Math.sqrt(clamp(f.thrust || 0, 0, 1));
    }
    // N1 指令（A/THR 接著時）：LEV 的 A.fcu.n1Cmd(i)；沒有就用 FCU 的推力目標
    function n1Cmd(i) {
        if (A.fcu && typeof A.fcu.n1Cmd === 'function') { const v = A.fcu.n1Cmd(i); if (num(v)) return v; }
        return IDLE_N1 + (MAX_N1 - IDLE_N1) * Math.sqrt(clamp(Fs().thrust || 0, 0, 1));
    }
    function engAvail(i) {
        if (typeof A.sys.engAvail === 'function') return !!A.sys.engAvail(i);
        const s = S();
        return s.eng[i].s === 'run' && mem.runAt[i] !== null && s.t - mem.runAt[i] < 10 && Fs().phase !== 'AIR';
    }
    // ENG 的啟動細節（A.sys.engStart(i)：點火器、啟動閥、N2 灰底…）；沒有就 null
    const engStartInfo = (i) => (typeof A.sys.engStart === 'function' ? A.sys.engStart(i) || null : null);
    // N2 灰底：啟動程序或乾轉中（中止之後不算）
    function engStarting(i) {
        const es = engStartInfo(i);
        if (es && typeof es.n2Grey === 'boolean') return es.n2Grey;
        if (typeof A.sys.engStartPhase === 'function') { const p = A.sys.engStartPhase(i); if (typeof p === 'string') return p !== '' && p !== 'AVAIL' && p !== 'ABORT'; }
        return S().eng[i].s === 'start';
    }
    const availPulse = (i) => typeof A.sys.engAvailPulse === 'function' && !!A.sys.engAvailPulse(i);
    // 目前的慢車 N1（LEV 的 A.fcu.idleN1：空中比地面高）；兩具都在慢車＝E/WD 的 IDLE
    const idleN1 = () => (A.fcu && typeof A.fcu.idleN1 === 'function' ? A.fcu.idleN1() : IDLE_N1);
    function engIdle() {
        if (Fs().phase !== 'AIR') return false;
        const lim = idleN1() + 1;
        return S().eng.every((e) => e.s === 'run' && e.n1 < lim);
    }
    // 有發動機推力大於慢車（減速板伸出時 SPEED BRK 備忘變琥珀色＝應該收回）
    const aboveIdle = () => S().eng.some((e) => e.s === 'run' && e.n1 > idleN1() + 3);
    // 襟翼／縫翼（LEV 的 flapLever、flapPos、slatPos）；位置可以是 0..1 或角度
    function flaps() {
        const f = Fs();
        const lever = num(f.flapLever) ? f.flapLever : null;
        const fp = num(f.flapPos) ? (f.flapPos > 1 ? f.flapPos / 40 : f.flapPos) : null;
        const sp = num(f.slatPos) ? (f.slatPos > 1 ? f.slatPos / 27 : f.slatPos) : null;
        return { lever, fp, sp, ok: lever !== null };
    }
    function gearDown() {
        const f = Fs();
        if (typeof f.gearLever === 'string') return f.gearLever === 'DOWN' && (!num(f.gearPos) || f.gearPos >= 0.99);
        // 沒有 LEV 的起落架：用 fcu.state.gearDown（地面一定是放下的）
        return !!f.gearDown || f.phase !== 'AIR';
    }
    const splrArm = () => { const v = field(['spdBrkArm', 'spdBrkArmed', 'gndSplrArm', 'gndSplrArmed', 'splrArm', 'splrArmed']); return typeof v === 'boolean' ? v : null; };
    const autoBrk = () => { const v = field(['autoBrk', 'autobrk', 'autoBrake']); return typeof v === 'string' ? v : null; };
    const parkBrk = () => { const v = field(['parkBrk', 'parkBrake']); return typeof v === 'boolean' ? v : null; };

    // ---------- 每次更新的小狀態 ----------
    // 換情境（sys.state 是新的物件）：手動選的 SD 頁、ALL 輪播和所有小狀態都重來
    function newRun() {
        const s = S();
        if (memSt === s) return;
        if (memSt) { manual = null; allIdx = null; clearInterval(allTimer); Object.assign(mem, freshMem()); }
        memSt = s;
    }
    function track() {
        const s = S(), f = Fs();
        newRun();
        const dt = s.t - mem.simT;
        if (dt < 0 || s.t < 0.05) { mem.fused = [0, 0]; mem.runAt = [null, null]; mem.signsAt = null; mem.apuRunAt = null; mem.cabAltPrev = null; mem.idleAt = null; }
        else if (dt > 0 && dt < 5) {
            s.eng.forEach((e, i) => { mem.fused[i] += (e.ff / 3600) * dt; });
            const ca = A.sys.cabAlt();
            if (mem.cabAltPrev !== null) mem.cabVs = mem.cabVs + (((ca - mem.cabAltPrev) / dt) * 60 - mem.cabVs) * Math.min(1, dt);
            mem.cabAltPrev = ca;
        }
        mem.simT = s.t;
        s.eng.forEach((e, i) => { if (e.s === 'run' && mem.prevS[i] !== 'run') mem.runAt[i] = s.t; mem.prevS[i] = e.s; });
        // 客艙組員按 FAP 的 CABIN READY：本模擬用「安全帶燈亮了 30 秒」代替（沒有 FAP）
        const signs = A.fault && A.fault.signsOn ? A.fault.signsOn() : false;
        if (signs) { if (mem.signsAt === null) mem.signsAt = s.t; } else mem.signsAt = null;
        // 地面上發動機已經在轉，ENG MODE 從 NORM 撥到 IGN/START 才是連續點火（DSC-70-80-30）
        if (s.sel.mode === 'IGN/START' && mem.prevMode !== 'IGN/START' && A.sys.enginesRunning() > 0) mem.ignGnd = true;
        if (s.sel.mode !== 'IGN/START') mem.ignGnd = false;
        if (s.sel.mode === 'NORM' && mem.prevMode !== 'NORM') mem.modeNormAt = s.t;
        mem.prevMode = s.sel.mode;
        if (s.apu.s === 'run') { if (mem.apuRunAt === null) mem.apuRunAt = s.t; } else mem.apuRunAt = null;
        const fl = flaps();
        if (fl.fp !== null && (fl.fp !== mem.prevFlap || fl.sp !== mem.prevSlat)) mem.flapMoveAt = s.t;
        mem.prevFlap = fl.fp; mem.prevSlat = fl.sp;
        // LFT：EGT／N1 超限（DSC-70-90-40 EGT EXCEEDANCE、N1 EXCEEDANCE）：超過紅線就記住達到的最高值（紅色記號），
        // 降回紅線以下也留著，到下一次地面啟動程序開始才消失
        s.eng.forEach((e, i) => {
            const gs = engStarting(i) && f.phase !== 'AIR';
            if (gs && !mem.gndStart[i]) { mem.egtX[i] = null; mem.n1X[i] = null; }
            mem.gndStart[i] = gs;
            if (e.egt > EGT_RED) mem.egtX[i] = Math.max(mem.egtX[i] || 0, e.egt);
            if (e.n1 > N1_RED) mem.n1X[i] = Math.max(mem.n1X[i] || 0, e.n1);
        });
    }
    const cabinReady = () => mem.signsAt !== null && S().t - mem.signsAt >= 30;

    // ---------- E/WD 上半部：發動機儀表（SVG）----------
    const P = (cx, cy, r, deg) => [cx + r * Math.cos(deg * Math.PI / 180), cy - r * Math.sin(deg * Math.PI / 180)];
    const f1 = (v) => v.toFixed(1);
    function arc(cx, cy, r, a0, a1, cls, w) {
        const [x0, y0] = P(cx, cy, r, a0), [x1, y1] = P(cx, cy, r, a1);
        const large = Math.abs(a0 - a1) > 180 ? 1 : 0;
        return `<path class="${cls}" d="M${f1(x0)} ${f1(y0)}A${r} ${r} 0 ${large} 1 ${f1(x1)} ${f1(y1)}"${w ? ` stroke-width="${w}"` : ''}/>`;
    }
    const tick = (cx, cy, r0, r1, deg, cls, w) => { const [a, b] = P(cx, cy, r0, deg), [c, d] = P(cx, cy, r1, deg); return `<line class="${cls}" x1="${f1(a)}" y1="${f1(b)}" x2="${f1(c)}" y2="${f1(d)}"${w ? ` stroke-width="${w}"` : ''}/>`; };
    const T = (x, y, t, cls, anchor, extra) => `<text x="${f1(x)}" y="${f1(y)}" class="${cls}"${anchor ? ` text-anchor="${anchor}"` : ''}${extra || ''}>${t}</text>`;
    // 閃爍（ew-pulse）的相位跟著時間走：E/WD 每 0.1 秒重畫也不會讓動畫一直從頭開始（看起來就不會閃）
    const pulseAt = () => ` style="animation-delay:-${((performance.now() / 1000) % 1).toFixed(1)}s"`;

    // N1：0–110 %，從左下（210°）順時針到右邊（0°）；紅線 104 %（DSC-70-90-40）
    const n1Deg = (v) => 210 - clamp(v, 0, 110) / 110 * 210;
    // EGT：0–1000 °C 畫成半圓（180° → 0°）
    const egtDeg = (v) => 180 - clamp(v, 0, 1000) / 1000 * 180;

    function n1Gauge(i, cx, cy, lim) {
        const s = S(), f = Fs(), e = s.eng[i];
        const r = 40;
        let g = arc(cx, cy, r, n1Deg(0), n1Deg(N1_RED), 'ew-scale') + arc(cx, cy, r, n1Deg(N1_RED), n1Deg(110), 'ew-red', 3);
        for (let v = 0; v <= 100; v += 10) g += tick(cx, cy, r - (v % 50 ? 4 : 7), r, n1Deg(v), 'ew-scale');
        g += T(...P(cx, cy, r - 15, n1Deg(50)), '5', 'ew-tk', 'middle') + T(...P(cx, cy, r - 15, n1Deg(100)).map((v, k) => v + (k ? 4 : 0)), '10', 'ew-tk', 'middle');
        // 琥珀色 N1 限制（推力桿在 TOGA 的最大 N1）
        g += tick(cx, cy, r - 2, r + 6, n1Deg(lim.togaN1), 'ew-amb', 2.5);
        const colour = e.n1 > N1_RED ? 'r' : e.n1 > lim.togaN1 + 0.5 ? 'a' : 'g';
        // LFT：N1 超限記號（紅色，達到的最高 N1）
        if (mem.n1X[i] !== null) g += tick(cx, cy, r - 5, r + 5, n1Deg(mem.n1X[i]), 'ew-xmark', 2.5);
        // A/THR 作動時（DSC-70-90-40 N1 COMMAND、TRANSIENT N1、N1 TREND；武裝時推力照推力桿，沒有 N1 指令）：
        // N1 指令（綠色記號）、指令和目前 N1 之間的四段綠弧（transient N1）、綠色三角形指出 N1 往哪邊變（N1 trend）
        const athrAct = typeof f.athrActive === 'boolean' ? f.athrActive : !!f.athr;
        if (athrAct && e.s === 'run') {
            const c = n1Cmd(i);
            if (Math.abs(c - e.n1) > 0.3) g += transientN1(cx, cy, r + 4, e.n1, c) + trendTri(cx, cy, r + 4, e.n1, c > e.n1);
            g += tick(cx, cy, r + 1, r + 9, n1Deg(c), 'ew-cmd', 2.5);
        }
        // 藍色圓圈（THRUST LEVER POSITION）：手動推力＝發動機穩定後的 N1（N1 指令）；A/THR 作動＝推力桿位置對應的 N1
        if (e.s === 'run' || e.s === 'start') {
            const v = athrAct || e.s !== 'run' ? tlaN1(i, lim) : n1Cmd(i);
            const [x, y] = P(cx, cy, r + 5, n1Deg(v)); g += `<circle class="ew-tla" cx="${f1(x)}" cy="${f1(y)}" r="3.6"/>`;
        }
        // 指針和數字
        g += tick(cx, cy, 6, r - 1, n1Deg(e.n1), 'ew-ndl ' + colour, 2.6);
        g += `<rect class="ew-box" x="${cx + 3}" y="${cy + 5}" width="42" height="17" rx="1.5"/>` + T(cx + 41, cy + 18.5, e.n1.toFixed(1), 'ew-dig ' + colour, 'end');
        // REV：反推完全展開綠色、移動中（解鎖）琥珀色（LEV 的 fcu.state.rev[i]，DSC-70-90-40）
        const rv = f.rev && num(f.rev[i]) ? f.rev[i] : 0;
        if (rv > 0.05) g += `<rect class="ew-box" x="${cx - 13}" y="${cy - 17}" width="26" height="13" rx="1.5"/>` + T(cx, cy - 6.5, 'REV', 'ew-dig ' + (rv >= 0.95 ? 'g' : 'a'), 'middle', ' font-size="10"');
        // AVAIL：地面啟動成功後 10 秒；空中重新點火後閃 1 分鐘（ENG 的 sys.engAvailPulse）
        if (engAvail(i)) g += `<g class="${availPulse(i) ? 'ew-pulse' : ''}"${availPulse(i) ? pulseAt() : ''}><rect class="ew-avb" x="${cx - 30}" y="${cy + 24}" width="34" height="13"/>` + T(cx - 13, cy + 34.5, 'AVAIL', 'ew-av', 'middle') + '</g>';
        return g;
    }
    // LFT：transient N1 的四段綠弧（DSC-70-90-40 TRANSIENT N1）：從目前 N1 到 N1 指令；差太小時畫一段
    function transientN1(cx, cy, r, n1, cmd) {
        const a = n1Deg(Math.min(n1, cmd)), b = n1Deg(Math.max(n1, cmd)), span = a - b;
        if (span < 3) return arc(cx, cy, r, a, b, 'ew-trans4', 2);
        const gap = Math.min(1.5, span * 0.1), seg = (span - 3 * gap) / 4;
        let g = '';
        for (let k = 0; k < 4; k++) { const s0 = a - k * (seg + gap); g += arc(cx, cy, r, s0, s0 - seg, 'ew-trans4', 2); }
        return g;
    }
    // LFT：N1 trend 的綠色三角形：在目前 N1 的位置，沿著刻度指向 N1 指令那一邊（up＝N1 增加）
    function trendTri(cx, cy, r, n1, up) {
        const d = n1Deg(n1) * Math.PI / 180;
        const dir = up ? [Math.sin(d), Math.cos(d)] : [-Math.sin(d), -Math.cos(d)];   // 螢幕座標：沿刻度往 N1 指令
        const nr = [Math.cos(d), -Math.sin(d)];                                          // 徑向
        const [px, py] = P(cx, cy, r, n1Deg(n1));
        const pt = (u, v) => `${f1(px + dir[0] * u + nr[0] * v)},${f1(py + dir[1] * u + nr[1] * v)}`;
        return `<polygon class="ew-trend" points="${pt(7, 0)} ${pt(0, 4)} ${pt(0, -4)}"/>`;
    }
    function egtGauge(i, cx, cy, hideAmber) {
        const e = S().eng[i];
        const r = 28;
        // 琥珀色限制線：啟動中 725 °C、其他 915 °C，起飛／重飛模式不顯示；紅線 950 °C（DSC-70-90-40）
        const amberLim = (engStarting(i) || e.s === 'start') && Fs().phase !== 'AIR' ? 725 : 915;
        const c = e.egt > EGT_RED ? 'r' : !hideAmber && e.egt > amberLim ? 'a' : 'g';
        let g = arc(cx, cy, r, egtDeg(0), egtDeg(EGT_RED), 'ew-scale') + arc(cx, cy, r, egtDeg(EGT_RED), egtDeg(1000), 'ew-red', 3);
        if (!hideAmber) g += tick(cx, cy, r - 3, r + 6, egtDeg(amberLim), 'ew-amb', 2.5);
        // LFT：EGT 超限記號（紅色，達到的最高 EGT；DSC-70-90-40 EGT EXCEEDANCE）
        if (mem.egtX[i] !== null) g += tick(cx, cy, r - 5, r + 5, egtDeg(mem.egtX[i]), 'ew-xmark', 2.5);
        g += tick(cx, cy, 5, r - 1, egtDeg(e.egt), 'ew-ndl ' + c, 2.4);
        g += T(cx, cy + 15, String(Math.round(e.egt)), 'ew-dig ' + c, 'middle');
        return g;
    }
    function engSvg() {
        const s = S(), f = Fs();
        const lim = thrLimit();
        // 琥珀色 N1 上限＝目前的 TOGA N1（LEV 的 A.fcu.n1Max，隨高度變）
        lim.togaN1 = A.fcu && typeof A.fcu.n1Max === 'function' ? A.fcu.n1Max()
            : A.fcu && typeof A.fcu.thrLimit === 'function' && lim.mode === 'TOGA' ? lim.n1 : MAX_N1;
        // EGT 琥珀線不顯示：起飛／重飛模式、反推、A.FLOOR（DSC-70-90-40）
        // LFT：「選了起飛／重飛模式」＝推力桿真的在 TOGA 或 FLX（LEV 的 fcu.state.toThr），不是地面上一直顯示的
        // TOGA／FLX 推力限制（不然地面啟動時 725 °C 的線永遠不會出現）
        const revSel = A.fcu && typeof A.fcu.tlaDetent === 'function' && [0, 1].some((i) => A.fcu.tlaDetent(i) === 'REV');
        const toGa = typeof f.toThr === 'string' ? !!f.toThr || f.phase === 'TO' : lim.mode === 'TOGA' || lim.mode === 'FLX';
        const hideAmber = toGa || lim.mode === 'MREV' || revSel || !!f.aFloor;
        let g = '';
        const X = [66, 194], CX = 130;
        X.forEach((x, i) => { g += n1Gauge(i, x, 52, lim) + egtGauge(i, x, 124, hideAmber); });
        g += T(CX, 46, 'N1', 'ew-lab', 'middle') + T(CX, 60, '%', 'ew-unit', 'middle');
        g += T(CX, 118, 'EGT', 'ew-lab', 'middle') + T(CX, 132, '°C', 'ew-unit', 'middle');
        // N2（啟動中灰底）和燃油流量：數字
        X.forEach((x, i) => {
            const e = s.eng[i];
            const st = engStarting(i);
            if (st) g += `<rect class="ew-grey" x="${x - 24}" y="${148}" width="48" height="15"/>`;
            g += T(x, 160, e.n2 > 105 ? 'XX' : e.n2.toFixed(1), 'ew-dig ' + (e.n2 > 105 ? 'r' : 'g'), 'middle');
            g += T(x, 180, String(Math.round(e.ff / 10) * 10), 'ew-dig g', 'middle');
        });
        g += T(CX, 155, 'N2', 'ew-lab', 'middle') + T(CX, 164, '%', 'ew-unit', 'middle');
        g += T(CX, 175, 'F.F', 'ew-lab', 'middle') + T(CX, 184, 'KG/H', 'ew-unit', 'middle');
        // IDLE：空中兩具發動機都在慢車（綠色，先閃 10 秒再常亮，DSC-70-90-40）；空中慢車隨高度和襟翼變（LEV 的 A.fcu.idleN1）
        if (engIdle()) {
            if (mem.idleAt === null) mem.idleAt = s.t;
            const pl = s.t - mem.idleAt < 10;
            g += T(CX, 94, 'IDLE', 'ew-dig g' + (pl ? ' ew-pulse' : ''), 'middle', pl ? pulseAt() : '');
        } else mem.idleAt = null;
        // 推力限制模式和數值（右上），FLX 溫度藍色
        g += T(318, 22, lim.mode, 'ew-mode', 'middle') + T(372, 22, lim.n1.toFixed(1), 'ew-dig g', 'end') + T(386, 22, '%', 'ew-unit', 'end');
        if (lim.mode === 'FLX' && num(lim.flexT)) g += T(372, 40, `${lim.flexT > 0 ? '+' : ''}${Math.round(lim.flexT)}°C`, 'ew-flex', 'end');
        // 襟翼／縫翼
        g += flapSvg();
        // FOB
        const fob = Math.round((s.fuel.L + s.fuel.C + s.fuel.R) / 10) * 10;
        g += T(264, 182, 'FOB :', 'ew-lab') + T(358, 182, String(fob), 'ew-dig g', 'end') + T(362, 182, 'KG', 'ew-unit');
        return `<svg class="ew-eng" viewBox="0 0 400 192" role="img" aria-label="發動機儀表：N1 ${s.eng.map((e) => e.n1.toFixed(1)).join('、')}，EGT ${s.eng.map((e) => Math.round(e.egt)).join('、')}">${g}</svg>`;
    }
    // 襟翼／縫翼指示：S 在左、F 在右，綠色是目前位置，下面是設定（1、1+F、2、3、FULL），移動中藍色
    function flapSvg() {
        const fl = flaps();
        const cx = 330, cy = 94;
        let g = `<rect class="ew-wing" x="${cx - 9}" y="${cy - 4}" width="18" height="7"/>`;
        const pts = (dir, n, len) => Array.from({ length: n }, (_, k) => [cx + dir * (12 + (k + 1) * len / n), cy + 4 + (k + 1) * len / n * 0.42]);
        const sp = pts(-1, 3, 42), fp = pts(1, 4, 48);
        if (!fl.ok) {
            // 還沒有 LEV 的襟翼狀態：只畫灰色的 S／F
            g += T(cx - 52, cy + 8, 'S', 'ew-dim', 'middle') + T(cx + 58, cy + 8, 'F', 'ew-dim', 'middle');
            return g;
        }
        sp.forEach(([x, y]) => { g += `<circle class="ew-dot" cx="${f1(x)}" cy="${f1(y)}" r="1.8"/>`; });
        fp.forEach(([x, y]) => { g += `<circle class="ew-dot" cx="${f1(x)}" cy="${f1(y)}" r="1.8"/>`; });
        const sFrac = fl.sp === null ? 0 : clamp(fl.sp, 0, 1), fFrac = fl.fp === null ? 0 : clamp(fl.fp, 0, 1);
        const line = (dir, frac, len) => { const x = cx + dir * (12 + frac * len), y = cy + 4 + frac * len * 0.42; return `<line class="ew-flap" x1="${cx + dir * 10}" y1="${cy + 1}" x2="${f1(x)}" y2="${f1(y)}"/>`; };
        if (sFrac > 0.01) g += line(-1, sFrac, 42);
        if (fFrac > 0.01) g += line(1, fFrac, 48);
        const extended = sFrac > 0.01 || fFrac > 0.01 || fl.lever > 0;
        g += T(cx - 52, cy + 8, 'S', extended ? 'ew-lab' : 'ew-dim', 'middle') + T(cx + 58, cy + 8, 'F', extended ? 'ew-lab' : 'ew-dim', 'middle');
        const conf = fl.lever === 1 ? (fFrac > 0.05 ? '1+F' : '1') : fl.lever === 4 ? 'FULL' : fl.lever > 0 ? String(fl.lever) : '';
        const moving = S().t - mem.flapMoveAt < 0.4;
        if (conf) g += T(cx, cy + 42, conf, 'ew-conf ' + (moving ? 'b' : 'g'), 'middle');
        return g;
    }

    // ---------- E/WD 下半部：警告、備忘（左右兩欄，各 7 行）----------
    const MAX_LINES = 7;
    const dots = (a, b, w) => `${a} ${'.'.repeat(Math.max(2, (w || 20) - a.length - b.length))} ${b}`;
    // 標題：第一個字（系統名稱）加底線；主要故障（有次要故障）加框
    function titleLine(a) {
        const sp = a.title.indexOf(' ');
        const sys = sp > 0 ? a.title.slice(0, sp) : a.title, rest = sp > 0 ? a.title.slice(sp) : '';
        return { h: `<u>${esc(sys)}</u>${esc(txt(rest))}`, c: a.lvl === 3 ? 'r' : 'a', box: a.sec.length > 0 };
    }
    function alertLines(v) {
        const L = [];
        v.alerts.forEach((a) => {
            L.push(titleLine(a));
            a.sub.forEach((t) => L.push({ t, c: a.lvl === 3 ? 'r' : 'a' }));
            // 感測到已完成的動作直接消失；沒有感測的留到按 CLR
            a.lines.forEach((l) => { if (l.note || l.manual || !l.ok) L.push({ t: l.t, c: l.amber ? 'a' : l.white ? 'w' : 'b' }); });
        });
        return L;
    }
    // T.O 備忘（flight phase 2，第二具發動機啟動約 2 分鐘後或按 T.O CONFIG）／LDG 備忘（phase 6 低於 2000 呎、7、8）
    function toLdgMemo(v) {
        const s = S(), f = Fs();
        const ph = v.phase;
        const fl = flaps(), sa = splrArm(), ab = autoBrk();
        const signs = A.fault.signsOn();
        const item = (pre, a, b, done, doneTxt) => (done
            ? { h: `${pre ? `<span class="w">${pre}</span> ` : '<span class="ew-ind"></span>'}<span class="g">${esc(doneTxt)}</span>` }
            : { h: `${pre ? `<span class="w">${pre}</span> ` : '<span class="ew-ind"></span>'}<span class="b">${esc(dots(a, b, 16))}</span>` });
        const toShow = ph === 2 && (v.toMemo || (v.bothRunT !== null && s.t - v.bothRunT >= 120));
        if (toShow) {
            return [
                item('T.O', 'AUTO BRK', 'MAX', ab === 'MAX', 'AUTO BRK MAX'),
                item('', 'SIGNS', 'ON', signs, 'SIGNS ON'),
                item('', 'CABIN', 'CHECK', cabinReady(), 'CABIN READY'),
                item('', 'SPLRS', 'ARM', sa === true, 'SPLRS ARM'),
                item('', 'FLAPS', 'T.O', fl.ok && fl.lever >= 1 && fl.lever <= 3, 'FLAPS T.O'),
                item('', 'T.O CONFIG', 'TEST', v.toNormal, 'T.O CONFIG NORMAL')
            ];
        }
        const agl = (f.alt || 0) - (f.elev || 0);
        const ldgShow = (ph === 6 && agl < 2000 && v.ldgArm) || ph === 7 || ph === 8;
        if (ldgShow) {
            // FLAPS 3：GPWS LDG FLAP 3 pb ON，或替代／直接法則（DSC-31-15）
            const f3 = !!s.pb.gpwsLdg || (typeof A.sys.flightCtlOK === 'function' && !A.sys.flightCtlOK());
            return [
                item('LDG', 'LDG GEAR', 'DN', gearDown(), 'LDG GEAR DN'),
                item('', 'SIGNS', 'ON', signs, 'SIGNS ON'),
                item('', 'CABIN', 'CHECK', cabinReady(), 'CABIN READY'),
                item('', 'SPLRS', 'ARM', sa === true, 'SPLRS ARM'),
                f3 ? item('', 'FLAPS', '3', fl.ok && fl.lever === 3, 'FLAPS 3') : item('', 'FLAPS', 'FULL', fl.ok && fl.lever === 4, 'FLAPS FULL')
            ];
        }
        return null;
    }
    // 給 a320-sop.js（程序和檢查表）：T.O／LDG 備忘每一項做到了沒有、現在有沒有顯示，還有 SD 正在顯示哪一頁
    ecam.memoCheck = function () {
        const s = S(), f = Fs();
        if (!s || !A.fault || !A.fault.ecp) return null;
        const v = A.fault.ecp.view();
        const fl = flaps(), sa = splrArm(), ab = autoBrk();
        const signs = A.fault.signsOn();
        const f3 = !!s.pb.gpwsLdg || (typeof A.sys.flightCtlOK === 'function' && !A.sys.flightCtlOK());
        const agl = (f.alt || 0) - (f.elev || 0);
        return {
            toShown: v.phase === 2 && (v.toMemo || (v.bothRunT !== null && s.t - v.bothRunT >= 120)),
            ldgShown: (v.phase === 6 && agl < 2000 && v.ldgArm) || v.phase === 7 || v.phase === 8,
            to: { autoBrk: ab === 'MAX', signs, cabin: cabinReady(), splrs: sa === true, flaps: fl.ok && fl.lever >= 1 && fl.lever <= 3, toConfig: !!v.toNormal },
            ldg: { gear: gearDown(), signs, cabin: cabinReady(), splrs: sa === true, flaps: f3 ? fl.ok && fl.lever === 3 : fl.ok && fl.lever === 4, flapsTxt: f3 ? 'FLAPS 3' : 'FLAPS FULL' },
            cabin: cabinReady(), memos: memos(v), view: v
        };
    };
    // 其他備忘（各系統章節的 MEMO DISPLAY）：左欄放 IRS、標誌燈、地面擾流板；其他放右欄
    function memos(v) {
        const s = S(), f = Fs();
        const ph = v.phase;
        const air = f.phase === 'AIR';
        const left = [], right = [];
        const run = A.sys.enginesRunning();
        const aligning = s.ir.map((r, i) => ({ r, m: s.sel['ir' + (i + 1)] })).filter((x) => x.m === 'NAV' && x.r.p < 1);
        if (aligning.length) {
            // 對準時間是壓縮過的（25 秒），備忘照實機約 10 分鐘換算成剩幾分鐘（無條件進位）
            // X 只在 1 < X < 10 時顯示（DSC-34-NAV-10-20）；有發動機在運轉時變琥珀色
            const left_ = Math.ceil((1 - Math.min(...aligning.map((x) => x.r.p))) * 10);
            const engRun = s.eng.some((e) => e.s === 'run' || e.s === 'start');
            left.push({ t: left_ > 1 && left_ < 10 ? `IRS IN ALIGN ${left_} MN` : 'IRS IN ALIGN', c: engRun ? 'a' : 'g' });
        }
        const lit = (x) => x === 'ON' || (x === 'AUTO' && (!air || f.gearDown));
        if (lit(s.sel.seat)) left.push({ t: 'SEAT BELTS', c: 'g' });
        if (lit(s.sel.nosmk)) left.push({ t: 'NO SMOKING', c: 'g' });
        if (air && s.sel.strobe === 'OFF') left.push({ t: 'STROBE LT OFF', c: 'g' });
        if (splrArm() === true) left.push({ t: 'GND SPLRS ARMED', c: 'g' });

        const pk = parkBrk();
        if (pk === true && [1, 2, 9, 10].includes(ph)) right.push({ t: 'PARK BRK', c: 'g' });
        const sb = field(['spdBrk']);
        // 琥珀色＝該收回（LFT：和 F/CTL SPD BRK STILL OUT 同一個條件，在 a320-fault.js）
        if (air && num(sb) && sb > 0.05) right.push({ t: 'SPEED BRK', c: (typeof A.fault.spdBrkAmber === 'function' ? A.fault.spdBrkAmber() : aboveIdle()) ? 'a' : 'g' });
        // HYD PTU：PTU 在轉（一邊沒壓力、另一邊有）
        const pG = s.eng[0].n2 >= 50 && s.pb.hydEng1 && !s.pb.fire1 && !s.flt.hydG;
        const pY = (s.eng[1].n2 >= 50 && s.pb.hydEng2 && !s.pb.fire2 && !s.flt.hydY) || (s.pb.hydYel && s.buses.ac2);
        const leak = (k) => !!s.flt[k] && s.flt[k].kind !== 'pump';
        const ptu = typeof A.sys.ptuRunning === 'function' ? A.sys.ptuRunning()
            : s.pb.ptu && !s.flt.ptuOvht && s.buses.dcbat && ((!pG && pY && !leak('hydG')) || (!pY && pG && !leak('hydY')));
        if (ptu) right.push({ t: 'HYD PTU', c: 'g' });
        if (s.rat) right.push({ t: 'RAT OUT', c: ph === 1 || ph === 2 ? 'a' : 'g' });
        if (s.emerGen) right.push({ t: 'EMER GEN', c: 'g' });
        if (s.pb.ram) right.push({ t: 'RAM AIR ON', c: 'g' });
        if (s.sel.ldgElev && s.sel.ldgElev !== 'AUTO') right.push({ t: 'MAN LDG ELEV', c: 'g' });
        // IGNITION：連續點火（空中 ENG MODE 在 IGN/START、發動機在轉；地面要先回 NORM 再撥 IGN/START）
        if (s.sel.mode === 'IGN/START' && run > 0 && (air || mem.ignGnd)) right.push({ t: 'IGNITION', c: 'g' });
        if (s.pb.galy === false || galleyShed(s, air)) right.push({ t: 'GALLEY SHED', c: 'g' });
        if (s.pb.eai1 || s.pb.eai2) right.push({ t: 'ENG A.ICE', c: 'g' });
        if (s.pb.wai) right.push({ t: 'WING A.ICE', c: 'g' });
        if (s.apu.s === 'run') right.push({ t: 'APU AVAIL', c: 'g' });
        if (s.apu.s === 'run' && s.pb.apubleed) right.push({ t: 'APU BLEED', c: 'g' });
        if (s.sel.landl !== 'RETR' || s.sel.landr !== 'RETR') right.push({ t: 'LDG LT', c: 'g' });
        if (s.pb.xfeed) right.push({ t: 'FUEL X FEED', c: [3, 4, 5].includes(ph) ? 'a' : 'g' });
        if ((s.pb.fC1 || s.pb.fC2) && A.sys.anyAC() && s.fuel.C > 0 && run > 0) right.push({ t: 'CTR TK FEEDG', c: 'g' });
        const ab = autoBrk();
        if (ab && ab !== 'OFF') right.push({ t: `AUTO BRK ${ab}`, c: 'g' });
        // LFT：落地／中止起飛時解除或失效後 10 秒（a320-fault.js 的 AUTO BRK OFF，DSC-32-30-20）
        else if (typeof A.fault.autoBrkOffMemo === 'function' && A.fault.autoBrkOffMemo()) right.push({ t: 'AUTO BRK OFF', c: 'a' });
        if (s.pb.gpwsFlap === false) right.push({ t: 'GPWS FLAP MODE OFF', c: 'g' });
        if (s.pb.gpwsLdg) right.push({ t: 'GPWS FLAP 3', c: 'g' });
        if (s.pb.gpwsTerr === false) right.push({ t: 'TERR OFF', c: (ph === 2 && !v.toNormal && !v.toMemo) || ph === 6 ? 'g' : 'a' });
        return { left, right };
    }
    // 主廚房卸載：空中只剩一具發電機，或地面只靠一具發動機發電機（DSC-24）
    function galleyShed(s, air) {
        const gen = [0, 1].filter((i) => s.pb['gen' + (i + 1)] && !s.idgDisc[i] && !s.pb['fire' + (i + 1)] && !s.flt['gen' + (i + 1)] && s.eng[i].n2 >= 50).length;
        const ground = (s.pb.ext && A.sys.extAvailNow()) || (s.apu.s === 'run' && s.pb.apugen);
        return air ? gen === 1 : gen === 1 && !ground;
    }

    function colHtml(lines) {
        const shown = lines.slice(0, MAX_LINES);
        const more = lines.length > MAX_LINES;
        return shown.map((l) => `<p class="ew-ln ${l.c || ''}${l.box ? ' ew-boxed' : ''}">${l.h !== undefined ? l.h : esc(txt(l.t)) || '&nbsp;'}</p>`).join('') +
            (more ? '<p class="ew-more" aria-label="還有更多訊息，按 CLR 往下">&#9660;</p>' : '');
    }
    function ewdHtml() {
        const f = Fs();
        const v = A.fault.ecp.view();
        let left, right = [];
        // 右欄：特殊行（AP OFF、A/THR OFF、LAND ASAP）、T.O／LDG INHIBIT、次要故障、備忘
        if (f.apOffMemo) right.push({ t: 'AP OFF', c: 'r' });
        if (f.athrOffMemo) right.push({ t: 'A/THR OFF', c: 'a' });
        v.right.forEach((r) => right.push(r));
        if ([3, 4, 5].includes(v.phase)) right.push({ t: 'T.O INHIBIT', c: 'm' });
        if (v.phase === 7 || v.phase === 8) right.push({ t: 'LDG INHIBIT', c: 'm' });
        v.sec.forEach((p) => right.push({ h: `<span class="a">*${esc(p === 'BLEED' ? 'AIR BLEED' : p)}</span>` }));
        const m = memos(v);
        if (v.normal && !v.alerts.length) left = [{ t: 'NORMAL', c: 'g' }];
        else if (v.alerts.length) left = alertLines(v);
        else left = toLdgMemo(v) || m.left;
        right = right.concat(m.right);
        // STS 提醒：警告、次要故障頁和 STATUS 都清完之後（DSC-31-25 第 6 步）
        const sts = !v.status.empty && !v.stsShown && !v.alerts.length && !v.sec.length;
        return engSvg() +
            `<div class="ew-memo"><div class="ew-col ew-l">${colHtml(left)}</div><div class="ew-col ew-r">${colHtml(right)}</div>` +
            (sts ? '<p class="ew-sts">STS</p>' : '') + '</div>';
    }

    // ---------- SD：系統頁 ----------
    function sdAuto(v) {
        const s = S(), f = Fs();
        const ph = v.phase;
        // APU MASTER SW ON：APU 頁，到 APU 轉速穩定 10 秒後（DSC-31-20）
        if (s.pb.apumaster && (s.apu.s !== 'run' || (mem.apuRunAt !== null && s.t - mem.apuRunAt < 10))) return 'APU';
        // 發動機啟動（或 CRANK）：ENG 頁，啟動完、ENG MODE 回 NORM 10 秒後消失
        const ground = f.phase !== 'AIR';
        if (s.eng.some((e) => e.s === 'start') || (ground && s.sel.mode !== 'NORM') || (ground && mem.modeNormAt !== null && s.t - mem.modeNormAt < 10 && s.t > 10)) return 'ENG';
        if (ph === 1 || ph === 10) return 'DOOR';
        if (ph === 2 || ph === 7 || ph === 8 || ph === 9) return 'WHEEL';
        if (ph >= 3 && ph <= 5) return 'ENG';
        return gearDown() && (f.alt || 0) < 16000 ? 'WHEEL' : 'CRUISE';
    }
    function sdPage(v) {
        if (allIdx !== null) return KEYS[allIdx];
        if (v.stsShown || v.stsNormal) return 'STS';
        if (manual) return manual;
        if (v.failPage) return v.failPage;
        return sdAuto(v);
    }
    const head = (t) => `<h4 class="sd-t">${t}</h4>`;
    const nsNote = (t) => (A.realistic ? '' : `<p class="ec-note">${t}</p>`);
    function pageHtml(page, v) {
        const s = S(), f = Fs();
        const ac = (x) => (x ? 'g' : 'a');
        if (page === 'STS') return stsHtml(v);
        if (page === 'ENG') {
            // SD 的 ENG 頁放次要參數：F.USED、N2、引氣壓力、點火、啟動中（主要參數在 E/WD）
            return head('ENGINE') + '<div class="ec-eng">' + [0, 1].map((i) => {
                const e = s.eng[i];
                const st = e.s === 'start' ? lamp('START', 'w') : engAvail(i) ? lamp('AVAIL', 'g') : e.s === 'run' ? lamp('RUN', 'g') : e.s === 'down' ? lamp('SHUTDOWN', 'a') : lamp('OFF', 'w');
                const es = engStartInfo(i);
                // 點火器：ENG 的 engStart(i).ign（'A'｜'B'｜'AB'）；沒有就用 ENG MODE 推算
                const ignOn = es ? es.ign || '' : (e.s === 'start' || (s.sel.mode === 'IGN/START' && e.s === 'run' && (f.phase === 'AIR' || mem.ignGnd)) ? 'A' : '');
                const contIgn = !ignOn && s.sel.mode === 'IGN/START' && e.s === 'run' && (f.phase === 'AIR' || mem.ignGnd);
                const ign = ignOn || (contIgn ? 'A' : '');
                const bp = i ? s.air.R : s.air.L;
                const sv = es ? es.startValve : e.s === 'start';
                const lim = es && es.starterLimit ? `<p class="ec-note a">${es.starterLimit === 'COOL' ? 'STARTER COOLING' : 'STARTER PAUSE'}</p>` : '';
                return `<div class="ec-col"><h4>ENG ${i + 1} ${st}${es && es.faultLight ? lamp('FAULT', 'a') : ''}</h4>` +
                    row('F.USED', Math.round(mem.fused[i] / 10) * 10, 'KG') +
                    row('N2', e.n2.toFixed(1), '%') + bar(e.n2, 100) +
                    row('BLEED', Math.round(bp), 'PSI', bp >= 15 ? 'g' : 'a') +
                    row('IGN', ign ? ign.split('').join(' ') : '—', '', ign ? 'g' : 'w') +
                    row('START VLV', sv ? 'OPEN' : 'SHUT', '', sv ? 'g' : 'w') +
                    (es && es.phase && es.phase !== 'AVAIL' ? row('SEQ', es.phase + (es.attempt > 1 ? ' #' + es.attempt : ''), '', es.phase === 'ABORT' ? 'a' : 'g') : '') + lim + '</div>';
            }).join('') + '</div>' + nsNote('滑油量、滑油壓力、震動沒有模擬。');
        }
        if (page === 'APU') {
            const a = s.apu;
            const st = a.s === 'run' ? lamp('AVAIL', 'g') : a.s === 'start' ? lamp('STARTING', 'w') : a.s === 'down' ? lamp('SHUTDOWN', 'a') : lamp('OFF', 'w');
            return head('APU') + `<div class="ec-one"><h4>APU ${st}</h4>` +
                row('N', Math.round(a.n), '%') + bar(a.n, 100) +
                row('EGT', Math.round(a.egt), '°C') + bar(a.egt, 700) +
                row('GEN', a.s === 'run' && s.pb.apugen ? 'ON' : 'OFF', '', a.s === 'run' && s.pb.apugen ? 'g' : 'w') +
                row('BLEED', a.s === 'run' && s.pb.apubleed ? '35' : '0', 'PSI', a.s === 'run' && s.pb.apubleed ? 'g' : 'w') + '</div>';
        }
        if (page === 'BLEED') {
            // PACK：有流量綠色；按鈕 ON 卻沒有流量琥珀色；按鈕 OFF 白色
            const pk = (n) => lamp(`PACK ${n}`, s.packFlow[n - 1] ? 'g' : s.pb['pack' + n] ? 'a' : 'w');
            const side = (n, val) => `<div class="ec-col"><h4>ENG ${n} BLEED</h4>` + row('PRESS', Math.round(val), 'PSI', val >= 15 ? 'g' : 'a') + bar(val, 50, val >= 15 ? 'g' : 'a') + pk(n) + '</div>';
            return head('BLEED') + '<div class="ec-eng">' + side(1, s.air.L) + side(2, s.air.R) + '</div>' +
                `<p class="ec-note">X BLEED ${s.xbleedOpen ? 'OPEN' : 'SHUT'}（${s.sel.xbleed}）　APU BLEED ${s.pb.apubleed && s.apu.s === 'run' ? 'OPEN' : 'SHUT'}</p>`;
        }
        if (page === 'PRESS' || page === 'CRUISE') {
            const ca = A.sys.cabAlt();
            const psi = (h) => 14.7 * Math.pow(1 - 6.8756e-6 * Math.max(-1000, h), 5.2559);
            const dp = Math.max(0, psi(ca) - psi(f.alt || 0));
            const caC = ca > 9550 ? 'r' : 'g';
            const air = row('ΔP', dp.toFixed(1), 'PSI') + row('CAB V/S', Math.round(mem.cabVs / 50) * 50, 'FT/MIN') +
                row('CAB ALT', Math.round(ca / 50) * 50, 'FT', caC) + row('LDG ELEV', s.sel.ldgElev === 'AUTO' ? 'AUTO' : 'MAN', '', s.sel.ldgElev === 'AUTO' ? 'g' : 'b');
            if (page === 'PRESS') return head('CAB PRESS') + `<div class="ec-one">${air}<div class="ec-pumps">${lamp('PACK 1', s.packFlow[0] ? 'g' : 'a')}${lamp('PACK 2', s.packFlow[1] ? 'g' : 'a')}</div></div>`;
            return head('CRUISE') + '<div class="ec-eng">' +
                `<div class="ec-col"><h4>ENG</h4>${row('F.USED 1', Math.round(mem.fused[0] / 10) * 10, 'KG')}${row('F.USED 2', Math.round(mem.fused[1] / 10) * 10, 'KG')}${row('F.USED', Math.round((mem.fused[0] + mem.fused[1]) / 10) * 10, 'KG')}</div>` +
                `<div class="ec-col"><h4>AIR</h4>${air}</div></div>`;
        }
        if (page === 'ELEC') {
            const b = s.buses;
            const src = b.src ? { GEN: '發電機', EXT: '地面電源', APU: 'APU 發電機', EMER: 'EMER GEN（RAT）' }[b.src] : b.batOnly ? '僅電池' : '無';
            const bv = (i) => A.sys.batVolts(i);
            return head('ELEC') + '<div class="ec-grid">' +
                `<div class="ec-card ${ac(b.ac1)}">AC BUS 1<b>${b.ac1 ? '115 V' : '無電'}</b></div>` +
                `<div class="ec-card ${ac(b.ac2)}">AC BUS 2<b>${b.ac2 ? '115 V' : '無電'}</b></div>` +
                `<div class="ec-card ${ac(b.dc1)}">DC 1<b>${b.dc1 ? '28 V' : '無電'}</b></div>` +
                `<div class="ec-card ${ac(b.dc2)}">DC 2<b>${b.dc2 ? '28 V' : '無電'}</b></div>` +
                `<div class="ec-card ${s.pb.bat1 ? (bv(0) < 25 || bv(0) > 31 ? 'a' : 'g') : 'w'}">BAT 1<b>${s.pb.bat1 ? bv(0).toFixed(1) + ' V' : 'OFF'}</b></div>` +
                `<div class="ec-card ${s.pb.bat2 ? (bv(1) < 25 || bv(1) > 31 ? 'a' : 'g') : 'w'}">BAT 2<b>${s.pb.bat2 ? bv(1).toFixed(1) + ' V' : 'OFF'}</b></div>` +
                '</div>' + `<p class="ec-note">${txt(`電源：${src}　DC ESS：${b.dcess ? '有電' : '無電'}`)}${s.pb.galy === false || galleyShed(s, f.phase === 'AIR') ? '　<span class="a">GALLEY SHED</span>' : ''}</p>`;
        }
        if (page === 'HYD') {
            const h = s.hyd;
            const c = (x) => (x >= 1450 ? 'g' : x > 200 ? 'a' : 'a');
            return head('HYD') + '<div class="ec-eng3">' + [['GREEN', h.g], ['BLUE', h.b], ['YELLOW', h.y]].map(([n, x]) =>
                `<div class="ec-col"><h4>${n}</h4>${row('', Math.round(x / 10) * 10, 'PSI', c(x))}${bar(x, 3500, c(x))}</div>`).join('') + '</div>' +
                `<p class="ec-note">PTU：${s.pb.ptu ? 'AUTO' : 'OFF'}${s.flt.ptuOvht ? '（OVHT）' : ''}</p>`;
        }
        if (page === 'FUEL') {
            const fu = s.fuel;
            const total = fu.L + fu.C + fu.R;
            const pump = (ids) => ids.map((id) => `<span class="ec-pump ${s.pb[id] && A.sys.anyAC() ? 'g' : 'w'}"></span>`).join('');
            return head('FUEL') + '<div class="ec-eng3">' +
                `<div class="ec-col"><h4>L</h4>${row('', Math.round(fu.L), 'KG')}${bar(fu.L, 6900)}<div class="ec-pumps">${pump(['fL1', 'fL2'])}</div></div>` +
                `<div class="ec-col"><h4>CTR</h4>${row('', Math.round(fu.C), 'KG', fu.C > 0 ? 'g' : 'w')}${bar(fu.C, 6200)}<div class="ec-pumps">${pump(['fC1', 'fC2'])}</div></div>` +
                `<div class="ec-col"><h4>R</h4>${row('', Math.round(fu.R), 'KG')}${bar(fu.R, 6900)}<div class="ec-pumps">${pump(['fR1', 'fR2'])}</div></div>` +
                `</div><p class="ec-note">FOB ${Math.round(total)} KG　X FEED ${s.pb.xfeed ? 'OPEN' : 'SHUT'}　F.USED ${Math.round((mem.fused[0] + mem.fused[1]) / 10) * 10} KG</p>`;
        }
        if (page === 'F/CTL') {
            const h = s.hyd;
            const hy = (n, x) => `<span class="ec-lamp ${x >= 1450 ? 'g' : 'a'}">${n}</span>`;
            const fl = flaps();
            const sb = field(['spdBrk']);
            return head('F/CTL') + '<div class="ec-eng">' +
                `<div class="ec-col"><h4>HYD</h4><div class="ec-pumps">${hy('G', h.g)}${hy('B', h.b)}${hy('Y', h.y)}</div>` +
                row('SPD BRK', num(sb) ? (sb > 0.05 ? Math.round(sb * 100) + '%' : 'RET') : '—', '', num(sb) && sb > 0.05 ? 'g' : 'w') +
                row('FLAPS', fl.ok ? (fl.lever === 4 ? 'FULL' : String(fl.lever)) : '—', '') + '</div>' +
                `<div class="ec-col"><h4>COMPUTERS</h4><div class="ec-pumps">${['elac1', 'elac2'].map((k, i) => lamp('ELAC ' + (i + 1), s.pb[k] ? 'g' : 'a')).join('')}</div>` +
                `<div class="ec-pumps">${['sec1', 'sec2', 'sec3'].map((k, i) => lamp('SEC ' + (i + 1), s.pb[k] ? 'g' : 'a')).join('')}</div></div></div>` +
                nsNote('舵面位置和配平沒有模擬。');
        }
        if (page === 'WHEEL') {
            const gd = gearDown();
            const pk = parkBrk(), ab = autoBrk(), sa = splrArm();
            return head('WHEEL') + '<div class="ec-one">' +
                row('L/G', gd ? '▼ ▼ ▼' : 'UP', '', gd ? 'g' : 'w') +
                row('AUTO BRK', ab === null ? '—' : ab, '', ab && ab !== 'OFF' ? 'g' : 'w') +
                row('PARK BRK', pk === null ? '—' : pk ? 'ON' : 'OFF', '', pk ? 'a' : 'w') +
                row('GND SPLR', sa === null ? '—' : sa ? 'ARMED' : '—', '', sa ? 'g' : 'w') + '</div>' +
                nsNote('剎車溫度、輪胎壓力、前輪轉向沒有模擬（not simulated）。');
        }
        if (page === 'DOOR') {
            return head('DOOR/OXY') + '<div class="ec-one">' + row('CKPT OXY', s.pb.oxy ? '1850' : '—', 'PSI', s.pb.oxy ? 'g' : 'a') + '</div>' +
                nsNote('艙門和滑梯狀態沒有模擬（not simulated）。');
        }
        if (page === 'COND') {
            return head('COND') + '<div class="ec-one">' +
                row('CKPT', s.sel.tempC, '') + row('FWD', s.sel.tempF, '') + row('AFT', s.sel.tempA, '') +
                `<div class="ec-pumps">${lamp('PACK 1', s.packFlow[0] ? 'g' : 'a')}${lamp('PACK 2', s.packFlow[1] ? 'g' : 'a')}${lamp('HOT AIR', s.pb.hotAir ? 'g' : 'a')}</div></div>` +
                nsNote('各區溫度和風門位置沒有模擬（not simulated），只顯示選擇器位置。');
        }
        return '';
    }
    // STATUS 頁（DSC-31-20）：限制（藍）、進場程序（白）、程序（藍）、資訊（綠）、取消的警戒（白）｜失效系統（琥珀）
    function stsHtml(v) {
        const r = v.status;
        if (v.stsNormal || (r.empty && !r.canc.length)) return head('STATUS') + '<p class="sd-normal">NORMAL</p>';
        const L = [];
        const blk = (arr, c) => { if (!arr.length) return; if (L.length) L.push('<p class="sts-gap"></p>'); arr.forEach((t) => L.push(`<p class="${c}">${esc(t)}</p>`)); };
        blk(r.lim, 'b');
        if (r.appr.length) { if (L.length) L.push('<p class="sts-gap"></p>'); L.push('<p class="w"><u>APPR PROC</u></p>'); r.appr.forEach((t) => L.push(`<p class="w">${esc(t)}</p>`)); }
        blk(r.proc, 'b');
        blk(r.info, 'g');
        if (r.canc.length) { if (L.length) L.push('<p class="sts-gap"></p>'); L.push('<p class="w"><u>CANCELLED CAUTION</u></p>'); r.canc.forEach((t) => L.push(`<p class="w">${esc(t)}</p>`)); }
        const R = r.inop.length ? ['<p class="w"><u>INOP SYS</u></p>'].concat(r.inop.map((t) => `<p class="a">${esc(t)}</p>`)) : [];
        return head('STATUS') + `<div class="sts-cols"><div class="sts-l">${L.join('')}</div><div class="sts-r">${R.join('')}</div></div>`;
    }
    // SD 下方固定資料（DSC-31-20 Permanent Data）：TAT、SAT、ISA（標準氣壓時）、UTC、GW
    function bottomHtml() {
        const s = S(), f = Fs();
        // BAR：標準大氣溫度和馬赫數看的是氣壓高度（和高度表撥定無關）；沒有 fcu.pressAlt 時照舊
        const alt = A.fcu && typeof A.fcu.pressAlt === 'function' ? A.fcu.pressAlt() : f.phase === 'AIR' ? (f.alt || 0) : (f.elev || 0);
        const sat = Math.max(-56.5, 15 - 1.98 * alt / 1000);   // 本模擬沒有天氣溫度：用標準大氣（ISA +0）
        const m = f.phase === 'AIR' && A.fcu && A.fcu.machOf ? A.fcu.machOf(f.ias || 0, alt) : 0;
        const tat = (sat + 273.15) * (1 + 0.2 * m * m) - 273.15;
        const sg = (x) => (Math.round(x) > 0 ? '+' : '') + Math.round(x);
        const d = new Date();
        const utc = `${String(d.getUTCHours()).padStart(2, '0')} <i>H</i> ${String(d.getUTCMinutes()).padStart(2, '0')}`;
        const started = s.eng.some((e) => e.s === 'run' || e.s === 'start' || e.n2 > 1) || f.phase === 'AIR';
        // 毛重：MCDU INIT B 的 ZFW（LEV 的 fcu.state.zfw，噸）＋油量；沒輸入時用 58.0 噸
        const zfw = num(f.zfw) ? f.zfw * 1000 : ZFW;
        const gw = started ? `<b class="g">${Math.round((zfw + s.fuel.L + s.fuel.C + s.fuel.R) / 100) * 100}</b> <i>KG</i>` : '<b class="b">-----</b> <i>KG</i>';
        return '<div class="sd-bot">' +
            `<div><span>TAT</span> <b class="g">${sg(tat)}</b> <i>°C</i><br><span>SAT</span> <b class="g">${sg(sat)}</b> <i>°C</i>${f.baroStd ? '<br><span>ISA</span> <b class="g">+0</b> <i>°C</i>' : ''}</div>` +
            `<div class="sd-utc"><span>UTC</span><br><b class="g">${utc}</b></div>` +
            `<div class="sd-gw"><span>GW</span> ${gw}</div></div>`;
    }
    function sdHtml(v, page) {
        const s = S();
        // 擬真模式：沒電的螢幕就是黑的，不放說明
        if (A.realistic && (!s.buses.dcbat || !A.sys.dispPower('sd'))) return '<p class="ec-off"></p>';
        if (!s.buses.dcbat) return '<p class="ec-off">ECAM 沒有電。先到頂板打開 BAT 1 和 BAT 2。</p>';
        // 顯示器要交流電：只有電池時不亮；SD 在 AC BUS 2（ELEC EMER CONFIG 時也不亮）
        if (!A.sys.dispPower('sd')) return '<p class="ec-off">SD 沒有交流電，顯示器不亮（電池只供直流）。接上 EXT PWR，或啟動 APU 再開 APU GEN。</p>';
        return `<div class="sd-page">${pageHtml(page, v)}</div>` + bottomHtml();
    }

    // ---------- ECAM 控制面板（ECP）----------
    function btn(label, cls, aria, onClick) {
        const b = el('button', 'ecp-b ' + (cls || ''));
        b.type = 'button';
        b.innerHTML = `<span class="ecp-lt" aria-hidden="true"></span><span class="ecp-tx">${label}</span>`;
        if (aria) b.setAttribute('aria-label', aria);
        b.addEventListener('click', onClick);
        return b;
    }
    const act = (fn) => () => { fn(); if (A.fault.tick) A.fault.tick(); ecam.render(true); };
    function buildEcp(host) {
        host.textContent = '';
        host.classList.add('ecp');
        host.setAttribute('aria-label', 'ECAM 控制面板');
        const r1 = el('div', 'ecp-row'), r2 = el('div', 'ecp-row'), r3 = el('div', 'ecp-row ecp-row3');
        ecp.toCfg = btn('T.O<br>CONFIG', 'ecp-wide', 'T.O CONFIG 測試', act(() => {
            const r = A.fault.ecp.toConfig();
            if (r === '') A.toast('T.O CONFIG 只在地面（還沒加起飛推力）時有用。');
        }));
        r1.append(ecp.toCfg);
        KEYS.forEach((k, i) => {
            const b = btn(k, 'ecp-key', `SD 系統頁 ${k}`, act(() => { manual = manual === k ? null : k; }));
            if (PARTIAL[k]) b.title = '部分未模擬（not simulated）';
            b.setAttribute('aria-pressed', 'false');
            keyBtn[k] = b;
            (i < 6 ? r1 : r2).append(b);
        });
        // ALL：按住時每 3 秒換一頁，放開就停在那一頁（鍵盤：按一下換一頁）
        ecp.all = btn('ALL', 'ecp-key', '依序顯示全部系統頁（按住）', () => {
            if (ecp.allHeld) { ecp.allHeld = false; return; }
            const cur = KEYS.indexOf(manual);
            manual = KEYS[(cur + 1) % KEYS.length];
            ecam.render(true);
        });
        const stopAll = () => {
            if (allIdx === null) return;
            clearInterval(allTimer);
            manual = KEYS[allIdx]; allIdx = null;
            ecam.render(true);
        };
        ecp.all.addEventListener('pointerdown', () => {
            ecp.allHeld = true;
            const cur = KEYS.indexOf(manual);
            allIdx = (cur + 1) % KEYS.length;
            clearInterval(allTimer);
            allTimer = setInterval(() => { allIdx = (allIdx + 1) % KEYS.length; ecam.render(true); }, 3000);
            ecam.render(true);
        });
        ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => ecp.all.addEventListener(ev, stopAll));
        r2.append(ecp.all);
        ecp.clr1 = btn('CLR', 'ecp-clr', 'CLR：清除 ECAM 訊息', act(() => A.fault.ecp.clr()));
        ecp.sts = btn('STS', 'ecp-key', 'STS：STATUS 頁', act(() => { manual = null; A.fault.ecp.sts(); }));
        // RCL：按住 3 秒以上也叫回 EMER CANC 取消的警戒
        ecp.rcl = btn('RCL', 'ecp-key', 'RCL：叫回清除的警告（按住 3 秒叫回取消的警戒）', act(() => {
            const long = ecp.rclDown && performance.now() - ecp.rclDown >= 3000;
            ecp.rclDown = 0;
            manual = null;
            A.fault.ecp.rcl(long);
        }));
        ecp.rcl.addEventListener('pointerdown', () => { ecp.rclDown = performance.now(); });
        ecp.clr2 = btn('CLR', 'ecp-clr', 'CLR：清除 ECAM 訊息', act(() => A.fault.ecp.clr()));
        ecp.emer = btn('EMER<br>CANC', 'ecp-wide ecp-emer', 'EMER CANC：取消聲音或警戒', act(() => {
            const r = A.fault.ecp.emerCanc();
            if (r === 'caut') A.toast('EMER CANC：這個琥珀色警戒在這趟飛行都不再顯示，列在 STATUS 的 CANCELLED CAUTION。按住 RCL 3 秒可以叫回。');
        }));
        r3.append(ecp.clr1, ecp.sts, ecp.rcl, ecp.clr2, ecp.emer);
        host.append(r1, r2, r3);
    }

    // ---------- 建立和更新 ----------
    ecam.build = function (h) {
        hosts = h;
        buildEcp(h.pages);
    };
    // 手動叫出一頁（例如其他模組要顯示某一頁）
    ecam.setPage = (p) => { if (KEYS.includes(p) && S()) { newRun(); manual = p; ecam.render(true); } };
    ecam.page = () => { if (!S() || !A.fault) return ''; newRun(); return sdPage(A.fault.ecp.view()); };

    ecam.render = function (force) {
        if (!hosts || !S() || !A.fault || !A.fault.ecp) return;
        track();
        // 新的警告出現：手動選的 SD 頁被那個系統頁取代
        if (A.fault.ecp.takeNew()) manual = null;
        const v = A.fault.ecp.view();
        const page = sdPage(v);
        const pw = !!S().buses.dcbat;
        for (const k in keyBtn) {
            const on = pw && (manual === k || allIdx === KEYS.indexOf(k));
            keyBtn[k].classList.toggle('lit', on);
            keyBtn[k].setAttribute('aria-pressed', String(on));
        }
        ecp.clr1.classList.toggle('lit', pw && v.clrLit);
        ecp.clr2.classList.toggle('lit', pw && v.clrLit);
        ecp.sts.classList.toggle('lit', pw && page === 'STS');

        const sd = sdHtml(v, page);
        if (force || sd !== lastSd) { hosts.sd.innerHTML = sd; lastSd = sd; }
        if (A.sys.dispPower('ewd')) {
            const eh = ewdHtml();
            if (force || eh !== lastEwd) { hosts.ewd.innerHTML = eh; lastEwd = eh; }
        } else if (lastEwd !== 'off') { hosts.ewd.innerHTML = ''; lastEwd = 'off'; }
        // 程序與檢查表（a320-sop.js）跟著 ECAM 每 0.1 秒更新
        if (A.sop && typeof A.sop.tick === 'function') A.sop.tick(!!force);
    };
})(window);
