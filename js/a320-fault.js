// A320 故障模擬：注入故障、ECAM 警告、MASTER WARN／CAUT、處置程序（會自動打勾）和連鎖後果。
// 故障的「後果」寫在 a320-sys.js 的物理模型裡（發電機、液壓、引氣、燃油、客艙高度），這裡負責觸發、警告和程序。
// 程序和數值是依 A320 的邏輯簡化的教學示意，不是真實的 QRH／FCOM，也不能用於訓練。
(function (root) {
    'use strict';

    const A = root.A320;
    const el = A.ui.el;
    const fault = A.fault = {};

    const S = () => A.sys.state;
    const F = () => A.fcu.state;
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

    const mw = { warn: false, caut: false };
    const ALWAYS = { always: true };   // 模擬器設定的訊息：擬真模式也顯示
    let pending = [];
    let hosts = null;
    let lastActiveHtml = '';
    let lastListHtml = '';

    const inAir = () => !!A.fcu && F().phase === 'AIR';
    const engOn = (n) => S().eng[n - 1].s === 'run';
    // 推力桿在 IDLE（或 REV）：用 LEV 的 A.fcu.tlaDetent(i)；還沒有推力桿時退回「發動機沒在運轉或 MASTER OFF」
    function thrIdle(st, n) {
        if (A.fcu && typeof A.fcu.tlaDetent === 'function') {
            const d = A.fcu.tlaDetent(n - 1);
            if (typeof d === 'string') return d === 'IDLE' || d === 'REV';
        }
        return st.eng[n - 1].s !== 'run' || st.sel['m' + n] === 'OFF';
    }

    // ---------- 警告迴圈（FWC）的狀態 ----------
    // red：目前的紅色警告（key → { ack }），ack = 按過 MASTER WARN，連續重複鈴聲（CRC）停止
    // 顯示（E/WD、CLR、STATUS）的狀態在下面的 dispReset()
    // ap／athr：AP、A/THR 斷開的警告（kind 'memo' = 用 takeover pb／instinctive pb 正常斷開，'alert' = 非正常斷開）
    const fwc = {};
    function fwcReset() {
        Object.assign(fwc, {
            red: {}, ap: null, athr: null, crcAt: 0, cavAt: 0, cautOffAt: 0, chime: false,
            crcOn: false, cavOn: false, raPrev: null, sayNext: null, alt: null, cchordCont: false, cchordAt: 0
        });
        mw.warn = mw.caut = false;
    }
    fwcReset();
    fault.fwc = fwc;
    function cautEdge() { mw.caut = true; fwc.chime = true; fwc.cautOffAt = 0; }
    // 每 5 秒重複的琥珀色警戒（AUTO FLT A/THR LIMITED、ENG THRUST LOCKED）：再響一次、MASTER CAUT 再亮、清掉的訊息再出現
    const REPEAT = ['athrLim', 'thrLk'];
    function repeatCaut(key) {
        if (fwc.canc && fwc.canc[key]) return;
        if (fwc.cleared) delete fwc.cleared[key];
        fwc.repCaut = true;
        cautEdge();
    }
    // 按 FIRE 按鈕會停掉那個火警的鈴聲（火警燈要等火熄了才滅）
    const SILENCED_BY = { fire1: 'fire1', fire2: 'fire2', apuFire: 'fireapu' };
    const FL100 = 10100;   // 失壓：降到 FL100（含）以下
    // BAR：飛行高度層看的是氣壓高度（和高度表撥定無關）；沒有 fcu.pressAlt 時用飛行模型的高度
    const flAlt = (f) => (A.fcu && typeof A.fcu.pressAlt === 'function' ? A.fcu.pressAlt() : (f && f.alt) || 0);
    // ELEC EMER CONFIG 的 STATUS（RAT 最低速度、替代法則、AP／A/THR 不能用）
    const EMER_STS = { lim: ['MIN RAT SPEED ........ 140 KT'], info: ['ALTN LAW : PROT LOST'], inop: ['GEN 1+2', 'AP 1+2', 'A/THR'] };
    // 一般的琥珀色警戒在 T.O INHIBIT（flight phase 3、4、5）和 LDG INHIBIT（7、8）時抑制（DSC-31-15 Flight Phases）
    const INH_TO_LDG = [3, 4, 5, 7, 8];

    // ---------- 故障清單 ----------
    const DEFS = [];

    function fireDef(n) {
        const fk = 'fire' + n, mk = 'm' + n, a1 = `ag${n}a`, a2 = `ag${n}b`;
        DEFS.push({
            id: fk, group: '火警', label: `發動機 ${n} 火警`, sev: 'warn', page: 'ENG',
            desc: '紅色火警、連續重複鈴聲（按下 FIRE 按鈕鈴聲就停，火警燈要等火熄了才滅）。推力收慢車、ENG MASTER OFF、按 FIRE 按鈕；按下後 10 秒放第一瓶，放出 30 秒後還有火才放第二瓶。有時第一瓶撲不滅。',
            can: () => (engOn(n) ? '' : `ENG ${n} 沒有在運轉。`),
            title: () => `ENG ${n} FIRE`,
            start: (st, d) => { d.stubborn = Math.random() < 0.4; },
            tick: (st, d) => {
                const p = st.pb;
                // 滅火劑放出約 2 秒後火熄滅（頑強的火要第二瓶）
                if (p[a1] && (!d.stubborn || p[a2])) {
                    if (d.outAt === undefined) d.outAt = st.t + 2;
                    if (st.t >= d.outAt) { A.toast(`ENG ${n} 火警熄滅。`); return 'gone'; }
                }
                if (!d.spread && st.t - d.t0 > 120) { d.spread = true; A.toast(`ENG ${n} 火勢擴大：${n === 1 ? '左' : '右'}翼油箱開始漏油。`); inject(`fuelLeak${n}`, 0, { quiet: true }); }
                return '';
            },
            lines: (st) => {
                const p = st.pb, f = st.fire[n];
                // 地面（PRO-ABN-ENG ENG FIRE ON GROUND）：推力收慢車、停住後 PARKING BRK、通知 ATC 和客艙、
                // MASTER OFF、FIRE 按鈕、兩瓶一起放、緊急撤離
                if (!inAir()) {
                    const pk = typeof F().parkBrk === 'boolean';
                    return [
                        { t: 'THR LEVERS ........ IDLE', ok: thrIdle(st, 1) && thrIdle(st, 2) },
                        { t: 'PARKING BRK ........ ON', ok: pk ? !!F().parkBrk : false, note: !pk },
                        { t: 'ATC (VHF 1) ........ NOTIFY', note: true },
                        { t: 'CABIN CREW (PA) ........ ALERT', note: true },
                        { t: `ENG MASTER ${n} ........ OFF`, ok: st.sel[mk] === 'OFF' },
                        { t: `ENG ${n} FIRE P/B ........ PUSH`, ok: !!p[fk] },
                        { t: 'AGENT 1+2 ........ DISCH', ok: !!p[a1] && !!p[a2] },
                        { t: 'EMER EVAC PROC ........ APPLY', note: true }
                    ];
                }
                // 空中：E/WD 上自動倒數（AGENT 1 從按下 FIRE 按鈕算 10 秒，AGENT 2 從第一瓶放出算 30 秒）
                const w1 = f.pushedAt === null ? 10 : 10 - (st.t - f.pushedAt);
                const L = [
                    { t: `THR LEVER ${n} ........ IDLE`, ok: thrIdle(st, n) },
                    { t: `ENG MASTER ${n} ........ OFF`, ok: st.sel[mk] === 'OFF' },
                    { t: `ENG ${n} FIRE P/B ........ PUSH`, ok: !!p[fk] },
                    { t: w1 > 0 ? `AGENT 1 AFTER ${Math.ceil(w1)} S ........ DISCH` : 'AGENT 1 ........ DISCH', ok: !!p[a1], wait: f.pushedAt === null ? 0 : w1 },
                    { t: 'ATC ........ NOTIFY', note: true }
                ];
                if (p[a1]) {
                    const w2 = f.agent1At === null ? 30 : 30 - (st.t - f.agent1At);
                    L.push({ t: w2 > 0 ? `IF FIRE AFTER ${Math.ceil(w2)} S: AGENT 2 ........ DISCH` : 'IF FIRE: AGENT 2 ........ DISCH', ok: !!p[a2], wait: f.agent1At === null ? 0 : w2 });
                }
                return L;
            },
            // 空中火警：右欄紅色 LAND ASAP
            right: () => (inAir() ? [{ t: 'LAND ASAP', c: 'r' }] : []),
            lit: () => [fk]
        });
    }

    function engFailDef(n) {
        const mk = 'm' + n;
        DEFS.push({
            id: `eng${n}fail`, group: '發動機', label: `發動機 ${n} 熄火損壞`, sev: 'caut', page: 'ENG',
            desc: '發動機損壞停車，不能再啟動。單發動機：爬升率變差，FL205 以上會慢慢飄降。',
            can: () => (engOn(n) ? '' : `ENG ${n} 沒有在運轉。`),
            title: (st, d) => (d.reason === 'fuel' ? `ENG ${n} FLAME OUT（燃油耗盡）` : `ENG ${n} FAIL`),
            start: (st, d) => { d.restartable = !!d.restartable; st.eng[n - 1].s = 'down'; },
            tick: (st, d) => {
                if (d.restartable && st.eng[n - 1].s === 'run') { A.toast(`ENG ${n} 重新啟動成功。`); return 'gone'; }
                if (!d.restartable && st.sel[mk] === 'OFF' && (!inAir() || F().alt <= 20500)) d.done = true;
                return '';
            },
            lines: (st, d) => {
                if (d.restartable) return [
                    { t: 'FUEL X FEED ........ OPEN', ok: !!st.pb.xfeed },
                    { t: `ENG MASTER ${n} ........ OFF`, ok: st.sel[mk] === 'OFF' || st.eng[n - 1].s !== 'off' },
                    { t: `ENG MODE ........ IGN/START`, ok: st.sel.mode === 'IGN/START' || st.eng[n - 1].s === 'run' },
                    { t: `ENG MASTER ${n} ........ ON（重新啟動）`, ok: st.eng[n - 1].s === 'run' }
                ];
                // PRO-ABN-ENG ENG 1(2) FAIL：空中 ENG MODE SEL IGN、推力桿 IDLE、30 秒沒有重新點火就 MASTER OFF；
                // 這個故障是發動機損壞（不能再啟動）：FIRE P/B、AGENT 1。地面只有推力桿 IDLE、MASTER OFF
                if (!inAir()) return [
                    { t: `THR LEVER ${n} ........ IDLE`, ok: thrIdle(st, n) },
                    { t: `ENG MASTER ${n} ........ OFF`, ok: st.sel[mk] === 'OFF' }
                ];
                const f = st.fire[n];
                const w = f.pushedAt === null ? 10 : 10 - (st.t - f.pushedAt);
                return [
                    { t: 'ENG MODE SEL ........ IGN', ok: st.sel.mode === 'IGN/START' },
                    { t: `THR LEVER ${n} ........ IDLE`, ok: thrIdle(st, n) },
                    { t: `ENG MASTER ${n} ........ OFF`, ok: st.sel[mk] === 'OFF' },
                    { t: `ENG ${n} FIRE P/B ........ PUSH`, ok: !!st.pb['fire' + n] },
                    { t: w > 0 ? `AGENT 1 AFTER ${Math.ceil(w)} S ........ DISCH` : 'AGENT 1 ........ DISCH', ok: !!st.pb[`ag${n}a`], wait: f.pushedAt === null ? 0 : w },
                    { t: 'MAX ALT ........ FL 200（只剩單發）', ok: F().alt <= 20500 }
                ];
            },
            // FCOM：ENG FAIL 的條件是 MASTER ON、FIRE 按鈕沒按；關掉 MASTER 或按了 FIRE 按鈕之後換成 ENG n SHUT DOWN
            hideAlert: (st, d) => !d.restartable && (st.sel[mk] === 'OFF' || !!st.pb['fire' + n]),
            lit: () => []
        });
    }

    function genDef(n) {
        const gk = 'gen' + n;
        DEFS.push({
            id: gk, group: '電力', label: `發電機 ${n} 故障`, sev: 'caut', page: 'ELEC',
            desc: 'GEN 掉線，另一側靠 BUS TIE 供電。有一半機率「關掉再開」能恢復。',
            can: () => (engOn(n) && S().pb[gk] ? '' : `GEN ${n} 現在沒在供電。`),
            title: () => `ELEC GEN ${n} FAULT`,
            start: (st, d) => { d.transient = Math.random() < 0.5; d.stage = 0; },
            tick: (st, d) => {
                const on = !!st.pb[gk];
                if (d.stage === 0 && !on) d.stage = 1;
                else if (d.stage === 1 && on) { if (d.transient) { A.toast(`GEN ${n} 恢復正常。`); return 'gone'; } d.stage = 2; A.toast(`GEN ${n} 又跳掉了，這次要關掉不再使用。`); }
                else if (d.stage === 2 && !on) d.done = true;
                return '';
            },
            lines: (st, d) => {
                const on = !!st.pb[gk];
                const L = [{ t: `GEN ${n} ........ OFF THEN ON`, ok: d.stage >= 1 }];
                if (d.stage >= 1) L.push({ t: d.stage === 2 ? `GEN ${n} ........ OFF（再次故障）` : `GEN ${n} ........ ON`, ok: d.stage === 2 ? !on : on });
                return L;
            },
            // STATUS（PRO-ABN-ELEC）：MAIN GALLEY 只有 APU GEN 沒在供電時才列
            sts: (st) => ({
                info: ['CAT 3 SINGLE ONLY'],
                inop: [`GEN ${n}`, 'CAT 3 DUAL'].concat(st.apu.s === 'run' && st.pb.apugen ? [] : ['MAIN GALLEY'])
            }),
            lit: (st) => (st.pb[gk] ? [gk] : [])
        });
    }

    // 液壓：同一個注入點隨機兩種故障（也可以用 inject(id, 0, { kind: 'leak' | 'pump' }) 指定）
    // - leak：油箱漏油（RSVR LO LVL），整個系統沒油；程序 PTU OFF、這個系統的泵全部 OFF
    // - pump：發動機泵失效（ENG n PUMP LO PR），PTU 會用另一個系統的壓力替它加壓；程序是把那具泵 OFF
    // PTU 是液壓馬達帶泵，只把一個系統的「動力」傳到另一個系統，兩邊的油不相通。
    function hydDef(key, name, sysName, engPb, pumps, colour) {
        const PUMP_T = { hydEng1: 'GREEN ENG 1 PUMP', hydEng2: 'YELLOW ENG 2 PUMP', hydYel: 'YELLOW ELEC PUMP' };
        const engN = engPb === 'hydEng1' ? 1 : 2;
        DEFS.push({
            id: key, group: '液壓', label: `${sysName}系統液壓故障`, sev: 'caut', page: 'HYD',
            desc: `隨機是兩種之一：油箱漏油（HYD ${name} RSVR LO LVL，${sysName}系統沒油、壓力掉光），或發動機泵失效（HYD ${name} ENG ${engN} PUMP LO PR，PTU 會用${colour}系統的壓力替它加壓）。PTU 只傳遞液壓動力，兩個系統的油不相通；沒油時 PTU 還開著會空轉過熱。`,
            can: () => (A.sys.enginesRunning() > 0 ? '' : '發動機要在運轉。'),
            title: (st, d) => (d.kind === 'pump' ? `HYD ${name} ENG ${engN} PUMP LO PR` : `HYD ${name} RSVR LO LVL`),
            start: (st, d) => { if (d.kind !== 'pump' && d.kind !== 'leak') d.kind = Math.random() < 0.5 ? 'pump' : 'leak'; d.ptuSince = null; },
            tick: (st, d) => {
                if (d.kind === 'pump') { d.done = !st.pb[engPb]; return ''; }
                // 漏油的系統沒有油：PTU 開著會一直空轉，25 秒後過熱失效（不會把另一個系統的油抽走）
                if (st.pb.ptu && !st.flt.ptuOvht) {
                    if (d.ptuSince === null) d.ptuSince = st.t;
                    if (st.t - d.ptuSince > 25) {
                        st.flt.ptuOvht = { t0: st.t, hidden: true };
                        A.toast(`PTU 在${sysName}系統沒油的情況下空轉過熱，已經失效。PTU 只傳遞液壓動力、不傳液壓油，所以要照程序先關 PTU。`);
                    }
                } else d.ptuSince = null;
                d.done = !st.pb.ptu && pumps.every((k) => !st.pb[k]);
                return '';
            },
            lines: (st, d) => (d.kind === 'pump'
                ? [{ t: `${PUMP_T[engPb]} ........ OFF`, ok: !st.pb[engPb] }]
                : [{ t: 'PTU ........ OFF', ok: !st.pb.ptu }, ...pumps.map((k) => ({ t: `${PUMP_T[k]} ........ OFF`, ok: !st.pb[k] }))]
                    .concat(key === 'hydY' ? [{ t: 'BRK Y ACCU PR ........ MONITOR', note: true }] : [])),
            // 標題第二行：系統壓力掉了（SYS LO PR）
            sub: (st, d) => (d.kind !== 'pump' && st.hyd[key === 'hydG' ? 'g' : 'y'] < 1500 ? [`${name} SYS LO PR`] : []),
            // 次要故障（SD 會依序叫出這些頁）：綠系統 *WHEEL、*F/CTL；黃系統 *F/CTL（PRO-ABN-HYD）
            sec: (st, d) => (d.kind === 'pump' ? [] : key === 'hydG' ? ['WHEEL', 'F/CTL'] : ['F/CTL']),
            // 油箱低油量在 flight phase 5 的前 15 秒抑制（FCOM）；發動機泵低壓用一般的 T.O／LDG 抑制
            inh: (ph, tIn, d) => (d.kind === 'pump' ? [3, 4, 5, 7, 8].includes(ph) : ph === 5 && tIn < 15),
            sts: (st, d) => {
                if (d.kind === 'pump') return { inop: [`${name} ENG ${engN} PUMP`] };
                if (key === 'hydG') return {
                    proc: ['L/G GRVTY PROC ........ APPLY', 'LDG DIST PROC ........ APPLY'],
                    info: ['FUEL CONSUMPT INCRSD', 'FMS PRED UNRELIABLE', 'ALTN Y BRK WITH A/SKID', 'SLATS/FLAPS SLOW', 'CAT 3 SINGLE ONLY'],
                    inop: ['GREEN HYD', 'SPLR 1+5', 'CAT 3 DUAL', 'N/W STRG', 'AUTO BRK', 'NORM BRK', 'L/G RETRACT', 'REVERSER 1', 'YAW DAMPER 1']
                };
                return {
                    proc: ['LDG DIST PROC ........ APPLY'],
                    info: ['FUEL CONSUMPT INCRSD', 'FMS PRED UNRELIABLE', 'FLAPS SLOW', 'CAT 3 SINGLE ONLY'],
                    inop: ['YELLOW HYD', 'SPLR 2+4', 'CAT 3 DUAL', 'REVERSER 2', 'CARGO DOOR', 'YAW DAMPER 2']
                };
            },
            lit: (st, d) => (d.kind === 'pump' ? [engPb] : pumps).filter((k) => st.pb[k])
        });
    }

    function leakDef(n) {
        const mk = 'm' + n;
        DEFS.push({
            id: `fuelLeak${n}`, group: '燃油', label: `發動機 ${n} 油管漏油`, sev: 'caut', page: 'FUEL',
            desc: '發動機運轉時一直漏油（約每分鐘 400 公斤，已加速）。要隔離漏油、關掉那具發動機。',
            can: () => (engOn(n) ? '' : `ENG ${n} 沒有在運轉。`),
            title: () => `FUEL LEAK FROM ENG ${n}`,
            start: () => {},
            tick: (st, d) => { if (st.sel[mk] === 'OFF' && !st.pb.xfeed) d.done = true; return ''; },
            lines: (st) => [
                { t: 'FUEL X FEED ........ SHUT', ok: !st.pb.xfeed },
                { t: `ENG MASTER ${n} ........ OFF`, ok: st.sel[mk] === 'OFF' }
            ],
            lit: () => []
        });
    }

    function bleedDef(n) {
        const bk = 'bleed' + n;
        DEFS.push({
            id: bk, group: '空調與座艙', label: `發動機 ${n} 引氣漏氣`, sev: 'caut', page: 'BLEED',
            desc: '這一側引氣壓力掉光，PACK 沒有氣。把 BLEED 關掉隔離。',
            can: () => (engOn(n) ? '' : `ENG ${n} 沒有在運轉。`),
            title: () => `AIR ENG ${n} BLEED LEAK`,
            start: () => {},
            tick: (st, d) => { if (!st.pb[bk]) d.done = true; return ''; },
            lines: (st) => [{ t: `ENG ${n} BLEED ........ OFF`, ok: !st.pb[bk] }],
            sts: () => ({ inop: [`ENG ${n} BLEED`] }),
            lit: (st) => (st.pb[bk] ? [bk] : [])
        });
    }

    fireDef(1); fireDef(2);
    DEFS.push({
        id: 'apuFire', group: '火警', label: 'APU 火警', sev: 'warn', page: 'APU',
        desc: '地面上 APU 會自動關機，3 秒後自動放出滅火劑；空中要自己按 APU FIRE 按鈕（APU 停機、鈴聲停），10 秒後放滅火劑，再關 APU MASTER SW。',
        can: () => (['run', 'start'].includes(S().apu.s) ? '' : 'APU 沒有在運轉。'),
        title: () => 'APU FIRE',
        start: (st, d) => {
            d.gnd = !inAir();
            if (d.gnd) { st.apu.s = 'down'; d.autoAt = st.t + 3; }
        },
        tick: (st, d) => {
            // 只有在地面：自動關機，火警出現 3 秒後自動放出滅火劑
            if (d.gnd && !st.pb.agapu && st.t >= d.autoAt) {
                st.pb.agapu = true;
                st.fire.apu.agentAt = st.t;
                A.toast('地面 APU 火警：APU 已自動關機，滅火劑自動放出。');
            }
            if (st.pb.agapu) {
                if (d.outAt === undefined) d.outAt = st.t + 2;
                if (st.t >= d.outAt) { A.toast('APU 火警熄滅。'); return 'gone'; }
            }
            return '';
        },
        lines: (st) => {
            const f = st.fire.apu;
            return [
                { t: 'APU FIRE P/B ........ PUSH', ok: !!st.pb.fireapu },
                { t: 'AGENT AFTER 10 S ........ DISCH', ok: !!st.pb.agapu, wait: f.pushedAt === null ? 0 : 10 - (st.t - f.pushedAt) },
                { t: 'MASTER SW ........ OFF', ok: !st.pb.apumaster }
            ];
        },
        sts: () => ({ inop: ['APU'] }),
        lit: () => ['fireapu']
    });
    engFailDef(1); engFailDef(2);
    // 啟動故障（ENG 的發動機模型：A.sys.injectStartFault）：下一次啟動時才發生，ECAM 的 ENG n START FAULT 由
    // sys.state.engStartFault 觸發（不是這裡的清單），這裡只負責注入和在故障頁顯示「等待中」
    function startFaultDef(n, kind, label, desc) {
        DEFS.push({
            id: `start${kind}${n}`, group: '發動機', label: `發動機 ${n} 啟動故障：${label}`, sev: 'caut', page: 'ENG', noAlert: true,
            desc,
            can: () => (typeof A.sys.injectStartFault !== 'function' ? '這個版本的發動機模型沒有啟動故障。'
                : engOn(n) ? `ENG ${n} 已經在運轉：要在啟動前注入（先關車）。` : ''),
            title: () => `ENG ${n} START FAULT`,
            start: () => { A.sys.injectStartFault(n - 1, kind); },
            // 發動機成功啟動（故障被 FADEC 處理掉）或飛行員關掉 MASTER 放棄：這個注入結束
            tick: (st, d) => {
                const f = Array.isArray(st.engStartFault) ? st.engStartFault[n - 1] : null;
                if (f) d.seen = true;
                if (st.eng[n - 1].s === 'run' || (d.seen && st.sel['m' + n] === 'OFF' && st.eng[n - 1].s !== 'start')) return 'gone';
                return '';
            },
            lines: (st, d) => [d.seen ? { t: '照 ECAM 的 ENG START FAULT 處置', note: true } : { t: `下一次啟動 ENG ${n} 時發生（ENG MODE IGN/START、MASTER ${n} ON）`, note: true }],
            lit: () => []
        });
    }
    [1, 2].forEach((n) => {
        startFaultDef(n, 'NOLIGHT', '點不著火', '下一次啟動時點不著（IGNITION FAULT）。地面自動啟動：FADEC 中止、自動乾轉 30 秒，用兩個點火器重試（NEW START IN PROGRESS），最多三次；最後失敗就要把 ENG MASTER 撥到 OFF。');
        startFaultDef(n, 'HOT', '熱啟動', '下一次啟動時 EGT 衝過 725 °C（EGT OVERLIMIT）。地面自動啟動：FADEC 分段減油重試（NEW START IN PROGRESS），救不回來就中止，ENG MASTER OFF。');
        startFaultDef(n, 'HUNG', '懸掛啟動', '下一次啟動時 N2 停住不再加速（STALL）。地面自動啟動：FADEC 分段減油重試，救不回來就中止，ENG MASTER OFF。');
    });
    genDef(1); genDef(2);
    DEFS.push({
        id: 'elecEmer', group: '電力', label: '雙發電機失效（EMER CONFIG）', sev: 'warn', page: 'ELEC',
        desc: '兩具發電機都掉了。RAT 放出，只剩 AC ESS 和部分儀表。要在空中啟動 APU 才能把電力救回來。',
        can: () => (inAir() && A.sys.enginesRunning() === 2 ? '' : '要在空中、兩具發動機都運轉。'),
        title: () => 'ELEC EMER CONFIG',
        start: (st) => {
            [1, 2].forEach((n) => { if (!st.flt['gen' + n]) st.flt['gen' + n] = { t0: st.t, hidden: true, done: true, stage: 2, transient: false }; });
        },
        tick: (st, d) => {
            if (st.apu.s === 'run' && st.pb.apugen) { A.toast('APU 發電機接手，AC BUS 1+2 恢復。'); d.done = false; return 'gone'; }
            return '';
        },
        lines: (st) => [
            { t: 'RAT ........ 已自動放出', ok: st.rat },
            { t: 'APU MASTER SW ........ ON', ok: !!st.pb.apumaster },
            { t: 'APU START ........ 等 AVAIL', ok: st.apu.s === 'run' },
            { t: 'APU GEN ........ ON', ok: st.apu.s === 'run' && !!st.pb.apugen }
        ],
        sts: () => EMER_STS,
        right: () => (inAir() ? [{ t: 'LAND ASAP', c: 'r' }] : []),
        lit: () => []
    });
    hydDef('hydG', 'G', '綠', 'hydEng1', ['hydEng1'], '黃');
    hydDef('hydY', 'Y', '黃', 'hydEng2', ['hydEng2', 'hydYel'], '綠');
    leakDef(1); leakDef(2);
    bleedDef(1); bleedDef(2);
    DEFS.push({
        id: 'decomp', group: '空調與座艙', label: '座艙急速失壓', sev: 'warn', page: 'PRESS',
        desc: '機身破損，客艙高度很快爬升，超過 9550 呎出現紅色 CAB PR EXCESS CAB ALT。照 ECAM 做：戴上組員氧氣面罩（沒有感測，做完按 ECAM 的 CLR 確認）、SIGNS ON、緊急下降到 FL100。客艙高度超過 14000 呎乘客面罩會自動掉下，沒掉就按 MASK MAN ON。破洞不會自己好：到 FL100 以下、程序都做完，警告才結束，之後最高只能飛 FL100。',
        can: () => (inAir() && flAlt(F()) > 10000 ? '' : '要在空中、高度超過 10000 呎。'),
        title: () => 'CAB PR EXCESS CAB ALT',
        start: (st, d) => { d.masks = false; d.maskFail = Math.random() < 0.3; d.ack = {}; d.sb = false; d.desc = false; },
        tick: (st, d) => {
            if (!d.masks && st.cabAlt > 14000 && !d.maskFail) { d.masks = true; A.toast('客艙高度超過 14000 呎：乘客氧氣面罩自動掉下。'); }
            if (!d.masks && st.pb.maskMan) { d.masks = true; A.toast('MASK MAN ON：乘客氧氣面罩放下。'); }
            if (F().expedite) d.sb = true;
            // 緊急下降已開始：FCU 高度設在 FL100 以下、而且正在快速下降（或已經在 FL100 以下）
            if ((F().altSel <= 10000 && F().vs < -1000) || flAlt(F()) <= FL100) d.desc = true;
            // 警告不會因為降到 10000 呎以下就自己消失：要在 10000 呎以下、程序都做完才結束（破洞還在，之後只顯示限制）
            if (!d.done && inAir() && flAlt(F()) <= FL100 && byId.decomp.lines(st, d).every((l) => l.note || l.ok)) {
                d.done = true;
                A.toast('緊急下降完成，已在 FL100 以下。機身還是漏氣：最高只能飛 FL100（MAX FL 100/MEA-MORA）。');
            }
            if (d.done && flAlt(F()) > 10500) d.done = false;   // 又爬回 10000 呎以上：警告回來
            return '';
        },
        lines: (st, d) => {
            const f = F();
            const L = [
                // 組員氧氣面罩：駕駛艙裡沒有感測，做完要按 ECAM 的 CLR 確認（CREW SUPPLY 也要開著才有氧氣）
                { t: 'CREW OXY MASKS ........ USE', ok: !!d.ack.oxy && !!st.pb.oxy, manual: 'oxy' },
                { t: 'SIGNS ........ ON', ok: st.sel.seat === 'ON' && st.sel.nosmk === 'ON' },
                { t: 'EMER DESCENT ........ INITIATE', ok: d.desc },
                { t: 'SPD BRK ........ FULL（本模擬用 EXPED 代替）', ok: d.sb || flAlt(f) <= FL100 },
                { t: 'ENG MODE SEL ........ IGN', ok: st.sel.mode === 'IGN/START' },
                { t: 'ATC NOTIFY　XPDR 7700 ........ CONSIDER', note: true },
                { t: 'MAX FL ........ 100/MEA-MORA', ok: flAlt(f) <= FL100 }
            ];
            if (st.cabAlt > 14000 && !d.masks) L.push({ t: 'PAX OXY MASKS ........ MAN ON', ok: !!st.pb.maskMan });
            return L;
        },
        // 程序做完（警告結束）之後只留下 STATUS 頁的限制
        status: () => ({ lim: ['MAX FL ........ 100/MEA-MORA'] }),
        lit: () => []
    });

    const byId = {};
    DEFS.forEach((d) => { byId[d.id] = d; });
    fault.defs = DEFS;

    // ---------- 注入 ----------
    function start(id, opts) {
        const st = S();
        const def = byId[id];
        if (!def || st.flt[id]) return;
        const d = Object.assign({ t0: st.t }, opts || {});
        st.flt[id] = d;
        def.start(st, d);
        // MASTER WARN／CAUT、鈴聲和 SD 自動換頁都由警告迴圈（fault.tick）依 flight phase 抑制規則處理
        if (!d.quiet) A.toast(`故障：${def.title(st, d)}。看 ECAM 左邊的處置程序，做完按 CLR。`);
        lastActiveHtml = '';
        if (A.sys.refresh) A.sys.refresh();
    }

    // delay 秒後注入（0 = 立刻）。回傳不能注入的原因（可以注入則回傳空字串）。
    function inject(id, delay, opts) {
        const def = byId[id];
        if (!def || !S()) return '';
        const why = def.can(S());
        if (S().flt[id]) return '這個故障已經在進行中。';
        if (why && !(opts && opts.quiet)) { A.toast(`現在不能注入：${why}`, ALWAYS); return why; }
        if (why) return why;
        if (delay > 0) {
            pending.push({ id, at: performance.now() + delay * 1000, opts });
            A.toast(`${Math.round(delay)} 秒後會發生故障（不告訴你是哪一個）。`, ALWAYS);
            return '';
        }
        start(id, opts);
        return '';
    }

    fault.inject = inject;
    fault.clear = (id) => { const st = S(); if (st && st.flt[id]) { delete st.flt[id]; lastActiveHtml = ''; } };
    fault.clearAll = () => {
        const st = S();
        if (st) st.flt = {};
        if (typeof A.sys.clearStartFault === 'function') { A.sys.clearStartFault(0); A.sys.clearStartFault(1); }
        pending = [];
        mw.warn = mw.caut = false;
        fwc.red = {};
        dispReset();
        lastActiveHtml = '';
        if (A.sys.refresh) A.sys.refresh();
    };
    fault.reset = () => { pending = []; fwcReset(); dispReset(); lastActiveHtml = ''; lastListHtml = ''; };
    fault.any = () => { const st = S(); return !!st && Object.keys(st.flt).some((k) => !st.flt[k].hidden); };
    fault.master = mw;
    fault.random = (delay) => {
        const st = S();
        const ok = DEFS.filter((d) => !st.flt[d.id] && !d.can(st));
        if (!ok.length) { A.toast('現在的狀態沒有可以注入的故障：先讓發動機運轉、飛到空中。', ALWAYS); return; }
        inject(ok[Math.floor(Math.random() * ok.length)].id, delay || 0);
    };

    // ---------- 每個模擬步驟 ----------
    fault.step = function () {
        const st = S();
        if (!st) return;
        for (const id in st.flt) {
            const d = st.flt[id];
            const def = byId[id];
            if (!def || d.hidden && id !== 'elecEmer') continue;
            if (def.tick(st, d) === 'gone') { delete st.flt[id]; lastActiveHtml = ''; }
        }
    };

    fault.lit = (pbId) => {
        const st = S();
        if (!st) return false;
        for (const id in st.flt) {
            const def = byId[id];
            if (def && !st.flt[id].hidden && def.lit(st, st.flt[id]).includes(pbId)) return true;
        }
        return false;
    };

    // ---------- FWC：flight phase（DSC-31-15 Flight Phases）----------
    // 1 電源接上（地面、發動機沒轉）、2 第一具發動機啟動、3 起飛推力、4 80 節、5 離地（到 1500 呎或 2 分鐘）、
    // 6 1500 呎（爬升、巡航、下降到 800 呎）、7 800 呎到接地、8 接地到 80 節、9 80 節到第二具發動機關車、10 關車後 5 分鐘。
    // 這些和 FMGC 的飛行階段無關。T.O INHIBIT＝3、4、5；LDG INHIBIT＝7、8。
    const fph = {};
    function fphReset() {
        const f = A.fcu ? F() : null;
        const air = !!f && f.phase === 'AIR';
        const agl = f ? f.alt - (f.elev || 0) : 0;
        Object.assign(fph, { cur: air ? (agl < 800 ? 7 : 6) : 1, since: 0, liftT: null, was6: air, ldgArm: air && agl > 2200, offT: null, landed: false });
    }
    // 起飛推力：模擬的起飛滾行（fcu phase 'TO'），或 LEV 的推力桿在 FLX／MCT／TOGA
    function toPower() {
        const f = F();
        if (f.phase === 'TO') return true;
        if (f.phase !== 'GND' || typeof A.fcu.tlaDetent !== 'function') return false;
        return [0, 1].some((i) => ['FLX', 'TOGA', 'MCT'].includes(A.fcu.tlaDetent(i)));
    }
    function phaseCalc(st) {
        if (!A.fcu) return 1;
        const f = F();
        const run = A.sys.enginesRunning();
        const agl = f.alt - (f.elev || 0);
        if (f.phase === 'AIR') {
            fph.landed = false; fph.offT = null;
            if (fph.liftT === null) fph.liftT = st.t;
            if (!fph.was6 && (agl >= 1500 || st.t - fph.liftT >= 120)) fph.was6 = true;
            if (!fph.was6) return 5;
            if (agl > 2200) fph.ldgArm = true;
            if (agl < 800 && !(f.ga && f.vs > 0)) return 7;
            return 6;
        }
        fph.liftT = null; fph.was6 = false; fph.ldgArm = false;
        // 80 節以下中止起飛：回到 phase 2（不是落地後的 phase 9）
        if (f.phase === 'ROLL' && f.rto && !fph.rto80) { if (f.ias >= 80) fph.rto80 = true; else { fph.landed = false; return run > 0 ? 2 : 1; } }
        if (f.phase === 'ROLL') { fph.landed = true; fph.offT = null; return f.ias >= 80 ? 8 : 9; }
        fph.rto80 = false;
        if (toPower()) { fph.landed = false; if (f.ias >= 80) fph.rto80 = true; return f.ias >= 80 ? 4 : 3; }
        if (fph.landed) {
            if (run > 0 && fph.offT === null) return 9;
            if (run > 0) { fph.landed = false; return 2; }      // 關車後又啟動：新的一趟
            if (fph.offT === null) fph.offT = st.t;
            if (st.t - fph.offT < 300) return 10;
            fph.landed = false;
        }
        return run > 0 ? 2 : 1;
    }
    fault.phase = () => fph.cur || 1;
    fault.phaseInfo = () => fph;

    // ---------- 警告清單 ----------
    // 每一個警告：key、lvl（3 紅色＝MASTER WARN＋CRC；2 琥珀色＝MASTER CAUT＋單響；1 琥珀色、沒有燈和聲音）、
    // title、sub（標題下的第二行）、lines（處置動作：ok＝感測到已完成，這一行就消失；note＝沒有感測，留到按 CLR）、
    // page（自動叫出的 SD 頁）、sec（次要故障，E/WD 右欄 *XXX，SD 依序叫出）、right（右欄特殊行，例如 LAND ASAP）、
    // sts（STATUS 頁：lim 限制、appr 進場程序、proc 程序、info 資訊、inop 失效系統）、inh（抑制規則）、own（燈和聲音另外處理）
    const signsOn = (st) => {
        const lit = (v) => v === 'ON' || (v === 'AUTO' && (!A.fcu || F().gearDown || F().phase !== 'AIR'));
        return lit(st.sel.seat) && lit(st.sel.nosmk);
    };
    fault.signsOn = () => !!S() && signsOn(S());
    // T.O CONFIG 檢查的項目：要有 LEV 的狀態（襟翼手柄、減速板手柄、停機剎車）才偵測得到，沒有就不偵測
    const CFG = { cfgFlaps: ['CONFIG FLAPS NOT IN T.O CONFIG', 'F/CTL'], cfgSpdBrk: ['CONFIG SPD BRK NOT RETRACTED', 'F/CTL'], cfgPark: ['CONFIG PARK BRK ON', 'WHEEL'] };
    function cfgConds() {
        const c = {};
        if (!A.fcu) return c;
        const f = F();
        if (typeof f.flapLever === 'number' && (f.flapLever < 1 || f.flapLever > 3)) c.cfgFlaps = true;
        if (typeof f.spdBrk === 'number' && f.spdBrk > 0.05) c.cfgSpdBrk = true;
        if (f.parkBrk === true) c.cfgPark = true;
        return c;
    }
    function collect(st) {
        const f = A.fcu ? F() : null;
        const ph = fph.cur || 1;
        const air = !!f && f.phase === 'AIR';
        const out = [], stsOnly = [];
        const add = (a) => out.push(Object.assign({ lvl: 2, lines: [], sub: [], sec: [], right: [], page: null, sts: null, inh: null, own: false }, a));
        const has = (id) => !!st.flt[id] && !st.flt[id].hidden;
        // 注入的故障
        for (const id in st.flt) {
            const d = st.flt[id], def = byId[id];
            if (!def || d.hidden || def.noAlert || (def.hideAlert && def.hideAlert(st, d))) continue;
            const key = id === 'elecEmer' ? 'emer' : id === 'decomp' ? 'cab' : id;
            // 失壓程序做完：警告結束，只留下 STATUS 的限制
            if (d.done && def.status) { stsOnly.push({ sts: def.status(st, d) }); continue; }
            add({
                key, lvl: def.sev === 'warn' ? 3 : (def.lvl || 2), title: def.title(st, d), page: def.page,
                sub: def.sub ? def.sub(st, d) : [], lines: d.done ? [] : def.lines(st, d),
                sec: def.sec ? def.sec(st, d) : [], right: def.right ? def.right(st, d) : [],
                sts: def.sts ? def.sts(st, d) : null, inh: def.inh ? (p, tIn) => def.inh(p, tIn, d) : null
            });
        }
        // 系統狀態觸發的警告
        if (A.sys.emerConfig() && !has('elecEmer')) {
            add({ key: 'emer', lvl: 3, title: 'ELEC EMER CONFIG', page: 'ELEC', sts: EMER_STS, right: air ? [{ t: 'LAND ASAP', c: 'r' }] : [],
                lines: [{ t: 'ENG MODE SEL ........ IGN', ok: st.sel.mode === 'IGN/START' }, { t: 'GEN 1+2 ........ OFF THEN ON', note: true }] });
        }
        if (A.sys.cabExcess() && !has('decomp')) {
            add({ key: 'cab', lvl: 3, title: 'CAB PR EXCESS CAB ALT', page: 'PRESS',
                lines: [{ t: 'CREW OXY MASKS ........ USE', note: true }, { t: 'SIGNS ........ ON', ok: signsOn(st) }, { t: 'EMER DESCENT ........ INITIATE', ok: !!f && flAlt(f) <= FL100 }] });
        }
        if (f && f.apOffWarn) add({ key: 'apOff', lvl: 3, own: true, title: 'AUTO FLT AP OFF', inh: () => false });
        if (f && f.athrOffWarn) add({ key: 'athrOff', lvl: 2, own: true, title: 'AUTO FLT A/THR OFF', inh: () => false, lines: [{ t: 'THR LEVERS ........ MOVE', note: true }] });
        if (!st.pb.fac1 && !st.pb.fac2) {
            add({ key: 'fac12', title: 'AUTO FLT FAC 1+2 FAULT', page: 'F/CTL', sts: { inop: ['FAC 1+2'] },
                lines: [{ t: 'FAC 1 ........ OFF THEN ON', ok: !!st.pb.fac1 }, { t: 'FAC 2 ........ OFF THEN ON', ok: !!st.pb.fac2 }] });
        }
        if (st.eng[0].s === 'run' && st.eng[1].s === 'run') {
            [['g', 'G', 'GREEN', 'hydG'], ['b', 'B', 'BLUE', ''], ['y', 'Y', 'YELLOW', 'hydY']].forEach(([k, n, nm, fid]) => {
                if (st.hyd[k] < 1500 && !(fid && has(fid))) add({ key: 'hydLo' + n, title: `HYD ${n} SYS LO PR`, page: 'HYD', sec: ['F/CTL'], sts: { inop: [`${nm} HYD`] } });
            });
        }
        [0, 1].forEach((i) => {
            const k = i ? 'R' : 'L';
            if (st.eng[i].s === 'run' && !st.pb[`f${k}1`] && !st.pb[`f${k}2`]) add({ key: 'fuelLo' + k, title: `FUEL ${k} TK PUMP 1+2 LO PR`, page: 'FUEL' });
        });
        // ENG n SHUT DOWN（PRO-ABN-ENG）：flight phase 3–8 把 ENG MASTER 關掉，或 1、2、5、6、7、9、10 按下 ENG FIRE 按鈕
        [1, 2].forEach((n) => {
            const mOff = st.sel['m' + n] === 'OFF', fp = !!st.pb['fire' + n];
            if (!((mOff && ph >= 3 && ph <= 8) || (fp && [1, 2, 5, 6, 7, 9, 10].includes(ph)))) return;
            const dmg = !!st.flt['eng' + n + 'fail'] && !st.flt['eng' + n + 'fail'].restartable;
            add({
                key: 'engShut' + n, title: `ENG ${n} SHUT DOWN`, page: 'ENG', inh: () => false,
                right: air ? [{ t: 'LAND ASAP', c: 'a' }] : [],
                lines: [{ t: 'ENG MODE SEL ........ IGN', ok: st.sel.mode === 'IGN/START' }, { t: 'TCAS MODE SEL ........ TA', note: true }],
                sec: air ? ['HYD', 'ELEC', 'BLEED'] : [],
                sts: {
                    lim: fp ? ['AVOID ICING CONDITIONS'] : [],
                    info: ['CAT 3 SINGLE ONLY'].concat(!fp && !dmg ? [`CONSIDER ENG ${n} RELIGHT`] : []),
                    inop: ['CAT 3 DUAL', `ENG ${n} BLEED`, `PACK ${n}`, 'MAIN GALLEY', `GEN ${n}`, n === 1 ? 'G ENG 1 PUMP' : 'Y ENG 2 PUMP']
                }
            });
        });
        // ENG n START FAULT（PRO-ABN-ENG）：ENG 的 sys.state.engStartFault[i]；第二行是原因，動作依空中／地面自動／手動啟動
        if (Array.isArray(st.engStartFault) && typeof A.sys.engStart === 'function') {
            [0, 1].forEach((i) => {
                const k = st.engStartFault[i];
                if (!k) return;
                const n = i + 1, es = A.sys.engStart(i) || {};
                const txt0 = (A.sys.START_FAULT_TEXT && A.sys.START_FAULT_TEXT[k]) || k;
                const man = es.kind === 'MAN' || !!st.pb['manStart' + n];
                const mOff = { t: `ENG MASTER ${n} ........ OFF`, ok: st.sel['m' + n] === 'OFF' };
                const msOff = { t: `MAN START ${n} ........ OFF`, ok: !st.pb['manStart' + n] };
                let L = [];
                if (k === 'NOLIGHT' || k === 'HOT' || k === 'HUNG') {
                    if (es.inFlight || air) L = [mOff];
                    else if (man) L = [mOff, msOff];
                    else if (es.newStart) L = [{ t: 'NEW START IN PROGRESS', ok: false, white: true }];
                    // 最後一次乾轉結束（FADEC 中止）才要 MASTER OFF
                    else if (es.phase === 'ABORT' || st.eng[i].s !== 'start') L = [mOff];
                } else if (k === 'STARTER') L = (man ? [msOff] : []).concat([mOff]);
                else if (k === 'LO_AIR') L = [{ t: 'BLEED AIR SUPPLY ........ CHECK', note: true }];
                else if (k === 'THR_LVR') L = [{ t: `THR LEVER ${n} ........ IDLE`, ok: thrIdle(st, n) }];
                add({
                    key: 'startFault' + n, title: `ENG ${n} START FAULT`, page: 'ENG', lines: L,
                    sub: [/^(IGNITION FAULT|STALL|EGT OVERLIMIT)$/.test(txt0) ? `ENG ${n} ${txt0}` : txt0],
                    // 只有「推力桿不在 IDLE」在 flight phase 6 抑制（FCOM）
                    inh: (p) => k === 'THR_LVR' && p === 6
                });
            });
        }
        // L/G GEAR NOT DOWN（PRO-ABN-LG）：條件由 LEV 的 A.fcu.gearNotDown() 判斷（'N1'＝推力低、'FLAPS'＝襟翼放下、不是起飛推力）；
        // 襟翼條件觸發時聲音只能用 EMER CANC 停（按 MASTER WARN 停不了）。只有機組注意，沒有處置動作
        const gnd = f && A.fcu && typeof A.fcu.gearNotDown === 'function' ? A.fcu.gearNotDown() : false;
        // 起飛階段（flight phase 3–5）抑制：單發起飛收起落架時不會誤觸發（FCOM 的抑制表是圖，這裡照一般的 T.O INHIBIT）
        if (gnd) add({ key: 'gearNotDn', lvl: 3, title: 'L/G GEAR NOT DOWN', page: 'WHEEL', inh: (p) => p >= 3 && p <= 5, noMwAck: gnd === 'FLAPS' });
        if (f) {
            // ENG THR LEVERS NOT SET（PRO-ABN-ENG）：地面推力桿在 FLX/MCT 但沒有 FLEX 溫度，3 秒後出現（LEV 的 thrLvrNotSet）
            // 自動 TOGA 之後推力桿還是不在 TOGA：FADEC 的推力模式和推力桿位置仍然不符，警戒留著，推到 TOGA 才消失
            if (f.thrLvrNotSet || (f.autoToga && (f.phase === 'GND' || f.phase === 'TO'))) add({ key: 'thrNotSet', title: 'ENG THR LEVERS NOT SET', page: 'ENG', inh: () => false, lines: [{ t: 'THR LEVERS ........ TOGA', ok: false }] });
            // AUTO FLT A/THR LIMITED（PRO-ABN-AUTO_FLT、DSC-22_30-50-30）：A/THR 作動、推力桿在 CL（單發 MCT）以下；
            // 每 5 秒重複（單響和 MASTER CAUT 由 LEV 的 lvrClb 事件觸發，見下面）
            if (f.athrLimited && air) add({ key: 'athrLim', own: true, title: 'AUTO FLT A/THR LIMITED', inh: () => false, lines: [{ t: 'THR LEVERS ........ MOVE', ok: false }] });
            // ENG THRUST LOCKED（PRO-ABN-ENG、DSC-22_30-50-40）：A/THR 非正常斷開後 5 秒內推力桿沒動，之後每 5 秒重複
            if (f.thrLk && fwc.thrLkAt !== null && st.t - fwc.thrLkAt >= 5) add({ key: 'thrLk', own: true, title: 'ENG THRUST LOCKED', page: 'ENG', inh: () => false, lines: [{ t: 'THR LEVERS ........ MOVE', ok: false }] });
        }
        lftCollect(st, f, add);   // LFT：F/CTL SPD BRK STILL OUT
        const both = has('hydG') && has('hydY') && st.flt.hydG.kind !== 'pump' && st.flt.hydY.kind !== 'pump';
        if (both) add({ key: 'altn', title: 'F/CTL ALTN LAW', sub: ['(PROT LOST)'], page: 'F/CTL', sts: { proc: ['L/G ........ GRVTY EXTN'], info: ['ALTN LAW : PROT LOST'] } });
        // T.O CONFIG 警告（DSC-31-15 Configuration Warnings）：按 T.O CONFIG（停機剎車除外）或加起飛推力時觸發
        const cfg = cfgConds();
        for (const k in CFG) {
            if (!cfg[k]) continue;
            if (ph === 3 || ph === 4 || (fwc.cfgLatch[k] && k !== 'cfgPark')) add({ key: k, lvl: 3, title: CFG[k][0], page: CFG[k][1], inh: () => false });
        }
        return { alerts: out, stsOnly };
    }

    // ---------- 顯示狀態（CLR、RCL、STS、EMER CANC）----------
    // act：已經顯示出來的警告（key → 順序）；cleared：按 CLR 清掉但還存在的（RCL 叫得回來）；
    // canc：EMER CANC 取消的警戒（整趟飛行，key → 標題）；secDone：次要故障頁已經 CLR 過
    const lft = { st: null };   // LFT：AUTO BRK OFF／SPD BRK STILL OUT 的狀態（dispReset 會清掉）
    function dispReset() {
        Object.assign(lft, { st: null, abOffAt: null, abCaut: null, sbAmberT: null });
        Object.assign(fwc, {
            list: [], stsOnly: [], act: {}, cleared: {}, canc: {}, secDone: {}, seq: 0, newAlert: false, restoring: false,
            stsShown: false, normalUntil: 0, stsNormalUntil: 0, rclPh: null, cfgLatch: {}, toMemo: false, toNormal: false,
            ir12: false, prevFlap: null, bothRunT: null, thrLkAt: null, thrLkNext: null, repCaut: false
        });
        fphReset();
    }
    const activeAlerts = () => fwc.list.filter((a) => fwc.act[a.key]);
    const shownAlerts = () => activeAlerts().filter((a) => !fwc.cleared[a.key])
        .sort((a, b) => b.lvl - a.lvl || fwc.act[a.key].seq - fwc.act[b.key].seq);
    function pendingSec() {
        const out = [];
        activeAlerts().forEach((a) => a.sec.forEach((p) => { if (!out.includes(p) && !fwc.secDone[p]) out.push(p); }));
        return out;
    }
    function statusOf() {
        const R = { lim: [], appr: [], proc: [], info: [], inop: [], canc: [] };
        const put = (arr, xs) => (xs || []).forEach((x) => { if (!arr.includes(x)) arr.push(x); });
        activeAlerts().concat(fwc.stsOnly).forEach((a) => { if (a.sts) ['lim', 'appr', 'proc', 'info', 'inop'].forEach((k) => put(R[k], a.sts[k])); });
        for (const k in fwc.canc) put(R.canc, [fwc.canc[k]]);
        // STS 提醒：STATUS 頁有「取消的警戒」以外的內容（DSC-31-20）
        R.empty = !(R.lim.length || R.appr.length || R.proc.length || R.info.length || R.inop.length);
        return R;
    }
    // 最後一個警告（和次要故障）清掉、STATUS 有內容：SD 自動叫出 STATUS
    function finishCheck() {
        if (!shownAlerts().length && !pendingSec().length && !statusOf().empty) fwc.stsShown = true;
    }

    function update(st) {
        const f = A.fcu ? F() : null;
        const ph = phaseCalc(st);
        if (ph !== fph.cur) {
            fph.cur = ph; fph.since = st.t;
            // RCL 解除的抑制只到下一個 flight phase；起飛推力之後 T.O 備忘和測試結果作廢
            if (fwc.rclPh !== null && fwc.rclPh !== ph) fwc.rclPh = null;
            if (ph >= 3) { fwc.toMemo = false; fwc.toNormal = false; fwc.cfgLatch = {}; }
        }
        // EMER CANC 取消的警戒：flight phase 1、2 時 IR 1 和 IR 2 對準完成就自動恢復（DSC-31-30）
        const ir12 = st.ir[0].p >= 1 && st.ir[1].p >= 1 && st.sel.ir1 === 'NAV' && st.sel.ir2 === 'NAV';
        if (ir12 && !fwc.ir12 && (ph === 1 || ph === 2)) fwc.canc = {};
        fwc.ir12 = ir12;
        // 第二具發動機啟動的時間（T.O 備忘在約 2 分鐘後出現）
        if (A.sys.enginesRunning() === 2) { if (fwc.bothRunT === null) fwc.bothRunT = st.t; } else fwc.bothRunT = null;
        // T.O CONFIG 測試的結果：狀態改好了，那個警告就消失；之後設定又不對，T.O 備忘再要求測試一次
        const cfg = cfgConds();
        for (const k in fwc.cfgLatch) if (!cfg[k]) delete fwc.cfgLatch[k];
        if (fwc.toNormal && (cfg.cfgFlaps || cfg.cfgSpdBrk)) fwc.toNormal = false;
        // 推力鎖（THR LK）開始的時間：5 秒後 ENG THRUST LOCKED
        if (f && f.thrLk) { if (fwc.thrLkAt === null) fwc.thrLkAt = st.t; } else fwc.thrLkAt = null;

        const c = collect(st);
        fwc.list = c.alerts; fwc.stsOnly = c.stsOnly;
        const present = {};
        c.alerts.forEach((a) => {
            present[a.key] = true;
            if (fwc.act[a.key] || fwc.canc[a.key]) return;
            // flight phase 抑制：抑制期間出現的警告，要等到抑制結束才顯示（之後一直顯示到故障消失）
            const inh = fwc.rclPh === null && (a.inh ? a.inh(ph, st.t - fph.since) : a.lvl < 3 && INH_TO_LDG.includes(ph));
            if (inh) return;
            fwc.act[a.key] = { seq: ++fwc.seq };
            if (fwc.restoring || a.own) return;
            fwc.newAlert = true;   // 新的警告：SD 換到它的系統頁（手動選的頁被取代）
            if (a.lvl === 3) { fwc.red[a.key] = { ack: false, noMwAck: !!a.noMwAck }; mw.warn = true; }
            else if (a.lvl === 2) cautEdge();
        });
        fwc.restoring = false;
        for (const k in fwc.act) if (!present[k]) { delete fwc.act[k]; delete fwc.cleared[k]; }
        c.alerts.forEach((a) => { if (fwc.red[a.key]) fwc.red[a.key].noMwAck = !!a.noMwAck; });
        // ENG THRUST LOCKED 每 5 秒重複（單響、MASTER CAUT、按 CLR 清掉的也重新顯示）
        if (fwc.act.thrLk) { if (fwc.thrLkNext === null || st.t >= fwc.thrLkNext) { repeatCaut('thrLk'); fwc.thrLkNext = st.t + 5; } }
        else fwc.thrLkNext = null;
        // 重複的警戒（A/THR LIMITED、THRUST LOCKED）都結束了：MASTER CAUT 熄滅（還有別的琥珀色警戒就留著）
        if (fwc.repCaut && !REPEAT.some((k) => fwc.act[k])) {
            fwc.repCaut = false;
            if (!fwc.athr && !shownAlerts().some((a) => a.lvl === 2 && !REPEAT.includes(a.key))) mw.caut = false;
        }
        for (const k in fwc.red) if (!fwc.act[k]) delete fwc.red[k];
        const sec = []; activeAlerts().forEach((a) => a.sec.forEach((p) => sec.push(p)));
        for (const k in fwc.secDone) if (!sec.includes(k)) delete fwc.secDone[k];
        if (fwc.stsShown && statusOf().empty && !statusOf().canc.length) fwc.stsShown = false;
        // 進場選 CONF 1（襟翼手柄從 0 到 1）且 STATUS 有內容：自動叫出 STATUS（DSC-31-20）
        if (f && typeof f.flapLever === 'number') {
            if (f.phase === 'AIR' && fwc.prevFlap === 0 && f.flapLever >= 1 && !shownAlerts().length && !statusOf().empty) fwc.stsShown = true;
            fwc.prevFlap = f.flapLever;
        }
    }

    // ECAM 控制面板（ECP）的按鈕（DSC-31-30）
    fault.ecp = {
        // CLR：清掉最上面的警告（還存在的可以用 RCL 叫回來）→ 次要故障的系統頁一頁一頁 → STATUS → 回到正常。
        // 按 CLR 也會熄掉 MASTER WARN／CAUT 燈（聲音要按 MASTER WARN 或 EMER CANC 才停）。
        clr() {
            const st = S();
            if (!st) return false;
            const shown = shownAlerts();
            if (shown.length) {
                const a = shown[0];
                fwc.cleared[a.key] = true;
                mw.warn = false; mw.caut = false; fwc.cautOffAt = 0;
                if (a.key === 'apOff' && A.fcu) F().apOffWarn = false;
                // 沒有感測的動作（例如 CREW OXY MASKS USE）：清掉警告＝組員確認做完了
                if (a.key === 'cab' && st.flt.decomp) { const d = st.flt.decomp; d.ack = d.ack || {}; d.ack.oxy = true; }
                finishCheck();
                return true;
            }
            const sec = pendingSec();
            if (sec.length) { fwc.secDone[sec[0]] = true; finishCheck(); return true; }
            if (fwc.stsShown) { fwc.stsShown = false; return true; }
            return false;
        },
        // RCL：叫回所有按 CLR 清掉、還存在的警告，並解除 flight phase 抑制到下一個 phase；
        // 按住 3 秒以上也叫回 EMER CANC 取消的。沒有可以叫回的：E/WD 顯示 NORMAL 3 秒。
        rcl(long) {
            const had = activeAlerts().some((a) => fwc.cleared[a.key]) || Object.keys(fwc.secDone).length > 0 || (long && Object.keys(fwc.canc).length > 0);
            fwc.cleared = {}; fwc.secDone = {};
            if (long) { fwc.canc = {}; fwc.restoring = true; }
            fwc.rclPh = fph.cur;
            fwc.stsShown = false;
            if (!had) fwc.normalUntil = performance.now() + 3000;
            const st = S();
            if (st) update(st);
            return had;
        },
        // STS：叫出／收起 STATUS 頁；沒有內容時顯示 NORMAL 3 秒
        sts() {
            if (fwc.stsShown) { fwc.stsShown = false; return; }
            const r = statusOf();
            if (r.empty && !r.canc.length) { fwc.stsNormalUntil = performance.now() + 3000; return; }
            fwc.stsShown = true;
        },
        // EMER CANC：紅色警告＝停掉聲音、熄掉 MASTER WARN（訊息照樣顯示）；琥珀色警戒＝整趟飛行取消（訊息、單響、燈），
        // 列在 STATUS 的 CANCELLED CAUTION
        emerCanc() {
            if (fwc.crcOn || fwc.cavOn || fwc.cchordCont || mw.warn) {
                for (const k in fwc.red) fwc.red[k].ack = true;
                if (fwc.ap) { fwc.ap.cont = false; fwc.ap.cavUntil = 0; }
                fwc.cchordCont = false; mw.warn = false;
                return 'warn';
            }
            const a = shownAlerts().find((x) => x.lvl < 3);
            if (!a) return '';
            fwc.canc[a.key] = a.title;
            delete fwc.act[a.key]; delete fwc.cleared[a.key];
            mw.caut = false; fwc.cautOffAt = 0;
            if (a.key === 'athrOff') athrAck();
            finishCheck();
            return 'caut';
        },
        // T.O CONFIG：模擬加起飛推力的測試。設定不對就觸發 CONFIG 警告；都對就在 T.O 備忘顯示 T.O CONFIG NORMAL
        toConfig() {
            const ph = fph.cur;
            if (!(ph === 1 || ph === 2 || ph === 9 || ph === 10)) return '';
            fwc.toMemo = true;
            const c = cfgConds();
            delete c.cfgPark;   // 停機剎車只在加起飛推力時檢查
            fwc.cfgLatch = Object.assign({}, c);
            fwc.toNormal = !Object.keys(c).length;
            const st = S();
            if (st) update(st);
            return fwc.toNormal ? 'normal' : 'config';
        },
        // 新的警告出現過一次（給 SD：取代手動選的頁）
        takeNew() { const n = fwc.newAlert; fwc.newAlert = false; return n; },
        view() {
            const shown = shownAlerts();
            const sec = pendingSec();
            const right = [];
            // 同一行（例如 LAND ASAP）只顯示一次：有紅色的就用紅色
            activeAlerts().forEach((a) => a.right.forEach((r) => {
                const j = right.findIndex((x) => x.t === r.t);
                if (j < 0) right.push(r); else if (r.c === 'r') right[j] = r;
            }));
            right.sort((a, b) => (a.c === 'r' ? 0 : 1) - (b.c === 'r' ? 0 : 1));
            const status = statusOf();
            const now = performance.now();
            return {
                alerts: shown, sec, right, status, stsShown: fwc.stsShown, phase: fph.cur || 1,
                failPage: shown.length ? shown[0].page : sec.length ? sec[0] : null,
                clrLit: shown.length > 0 || sec.length > 0 || fwc.stsShown,
                normal: now < fwc.normalUntil, stsNormal: now < fwc.stsNormalUntil,
                toMemo: fwc.toMemo, toNormal: fwc.toNormal, bothRunT: fwc.bothRunT, ldgArm: fph.ldgArm, cancelled: Object.keys(fwc.canc).length
            };
        }
    };
    fault.clr = () => fault.ecp.clr();

    dispReset();

    // ---------- 畫面 ----------
    function procHtml(st) {
        const ids = Object.keys(st.flt).filter((id) => byId[id] && !st.flt[id].hidden);
        if (!ids.length) return '<p class="ck-flt-none body-6">目前沒有故障。從左邊挑一個注入，或按「隨機」。</p>';
        return ids.map((id) => {
            const d = st.flt[id], def = byId[id];
            const el2 = Math.round(st.t - d.t0);
            const head = `<h4 class="title-5 ck-flt-t ${def.sev === 'warn' ? 'r' : 'a'}">${def.title(st, d)}</h4><p class="caption-5 ck-flt-s">${d.done ? '程序已完成，故障仍在' : '處置中'}　已過 ${Math.floor(el2 / 60)}:${String(el2 % 60).padStart(2, '0')}</p>`;
            if (d.done) return `<div class="ck-flt-box">${head}${def.status ? `<p class="caption-5">限制：${(def.status(st, d).lim || []).join('、')}</p>` : ''}</div>`;
            const lines = def.lines(st, d);
            let next = lines.findIndex((l) => !l.ok && !l.note);
            const li = lines.map((l, i) => {
                const cls = l.note ? '' : l.ok ? 'done' : i === next ? 'next' : '';
                const w = l.note ? '沒有感測：做完按 ECAM 的 CLR' : !l.ok && l.wait > 0 ? `等 ${Math.ceil(l.wait)} 秒` : !l.ok && l.manual ? '沒有感測：做完按 ECAM 的 CLR' : '';
                return `<li class="${cls}"><span class="ck-mark" aria-hidden="true"></span><span class="ck-step-t">${l.t}</span><span class="ck-step-w caption-5">${w}</span></li>`;
            }).join('');
            return `<div class="ck-flt-box">${head}<ol class="ck-steps">${li}</ol></div>`;
        }).join('');
    }

    fault.build = function (host) {
        hosts = {};
        host.textContent = '';
        const top = el('div', 'ck-flt-top');
        top.append(el('p', 'caption-5 muted', '挑一個故障注入，在 ECAM 或下面照程序處置。故障的後果會真的連鎖發生：停車、掉電、液壓壓力、漏油、客艙高度都會變。'));
        const ctl = el('div', 'ck-flt-ctl');
        const seg = el('fieldset', 'filter-seg');
        seg.append(el('legend', 'caption-1', '發生時間'));
        const row = el('div', 'seg-row');
        [['0', '立刻'], ['10', '10 秒後'], ['r', '隨機 30–120 秒']].forEach(([v, t], i) => {
            const lab = el('label', 'seg-opt');
            const inp = el('input');
            inp.type = 'radio'; inp.name = 'fdelay'; inp.value = v; inp.checked = i === 0;
            lab.append(inp, el('span', 'chip caption-1', t));
            row.append(lab);
        });
        seg.append(row);
        const delay = () => {
            const v = (document.querySelector('input[name="fdelay"]:checked') || {}).value;
            return v === 'r' ? 30 + Math.random() * 90 : Number(v || 0);
        };
        const rnd = el('button', 'btn btn-on-light caption-1', '隨機一個故障');
        rnd.type = 'button';
        rnd.addEventListener('click', () => fault.random(delay()));
        const clr = el('button', 'btn btn-on-light caption-1', '清除全部故障');
        clr.type = 'button';
        clr.addEventListener('click', () => { fault.clearAll(); A.toast('故障已全部清除。已經停掉的發動機、關掉的設備要自己重新開。', ALWAYS); });
        ctl.append(seg, rnd, clr);
        top.append(ctl);

        const grid = el('div', 'ck-flt-grid');
        const list = el('div', 'ck-flt-list');
        const groups = [];
        DEFS.forEach((d) => { if (!groups.includes(d.group)) groups.push(d.group); });
        hosts.badges = {};
        groups.forEach((g) => {
            const sec = el('section', 'ck-card ck-flt-group');
            sec.append(el('h3', 'title-5', g));
            DEFS.filter((d) => d.group === g).forEach((d) => {
                const r = el('div', 'ck-flt-item');
                const txt = el('div', 'ck-flt-txt');
                const nm = el('b', 'caption-1', d.label);
                const badge = el('span', 'ck-flt-badge caption-5');
                hosts.badges[d.id] = badge;
                const head = el('div', 'ck-flt-head');
                head.append(nm, badge);
                txt.append(head, el('p', 'caption-5 muted', d.desc));
                const b = el('button', 'btn btn-on-light caption-1', '注入');
                b.type = 'button';
                b.setAttribute('aria-label', `注入故障：${d.label}`);
                b.addEventListener('click', () => inject(d.id, delay()));
                r.append(txt, b);
                sec.append(r);
            });
            list.append(sec);
        });
        const side = el('div', 'ck-flt-side');
        const card = el('div', 'ck-card');
        card.append(el('h3', 'title-4', '目前的故障'));
        hosts.active = el('div', 'ck-flt-active');
        hosts.active.setAttribute('aria-live', 'off');
        card.append(hosts.active);
        side.append(card);
        grid.append(list, side);
        host.append(top, grid);

        // MASTER WARN / CAUT
        const w = document.getElementById('mwWarn');
        const c = document.getElementById('mwCaut');
        if (w) w.addEventListener('click', () => { fault.mwPush(); fault.tick(); });
        if (c) c.addEventListener('click', () => { fault.mcPush(); fault.tick(); });
    };

    // ---------- 警告迴圈（FWC）----------
    // 紅色警告：MASTER WARN 閃、連續重複鈴聲（CRC），按 MASTER WARN 停（火警按 FIRE 按鈕也會停）；
    // 琥珀色警戒（level 2）：MASTER CAUT 常亮、單響。哪些警告存在由上面的 collect()／update() 決定。

    // AP 斷開（a320-fcu.js 的 'a320:fcu' 事件）
    // - takeover pb（正常）：紅色 AP OFF 備忘、衝鋒號 1.5 秒、MASTER WARN；再按一次 takeover pb 或 MASTER WARN 全部清除。
    //   太久沒按（9 秒）就加上 AUTO FLT AP OFF 警告和連續的衝鋒號。
    // - 其他方式（FCU 的 AP 鈕、失去電源或姿態……）：AUTO FLT AP OFF、衝鋒號一直響、MASTER WARN；
    //   按 MASTER WARN 或 takeover pb 停止聲音和燈，AUTO FLT AP OFF 留在 E/WD 上，按 ECAM 的 CLR 清除。
    const AP_MEMO_MAX = 9000;
    function onApOff(det) {
        const f = F(), t = performance.now();
        mw.warn = true;
        fwc.cavAt = 0;
        if (det.takeover) { fwc.ap = { kind: 'memo', t0: t, cavUntil: t + 1500 }; f.apOffMemo = true; }
        else { fwc.ap = { kind: 'alert', t0: t, cont: true }; f.apOffWarn = true; f.apOffMemo = false; }
    }
    function apAck() {
        if (!fwc.ap) return;
        F().apOffMemo = false;
        fwc.ap = null;
    }
    // A/THR 斷開：instinctive pb（正常）＝ 琥珀色 A/THR OFF 備忘（最多 9 秒）、MASTER CAUT（最多 3 秒）、單響；
    // FCU 的 A/THR 鈕或失效（非正常）＝ AUTO FLT A/THR OFF 警戒、MASTER CAUT、單響，按 MASTER CAUT／instinctive pb 或重新接上才消失。
    function onAthrOff(det) {
        const f = F(), t = performance.now();
        mw.caut = true; fwc.chime = true;
        if (det.voluntary) { fwc.athr = { kind: 'memo', t0: t }; f.athrOffMemo = true; f.athrOffWarn = false; fwc.cautOffAt = t + 3000; }
        else { fwc.athr = { kind: 'alert', t0: t }; f.athrOffWarn = true; f.athrOffMemo = false; fwc.cautOffAt = 0; }
    }
    function athrAck() {
        if (!fwc.athr) return;
        F().athrOffMemo = F().athrOffWarn = false;
        fwc.athr = null;
    }
    fault.mwPush = () => {
        mw.warn = false;
        for (const k in fwc.red) if (!fwc.red[k].noMwAck) fwc.red[k].ack = true;
        apAck();
        fwc.cchordCont = false;   // 按 MASTER WARN 也會停掉連續的 C 和弦（高度偏離）
    };
    fault.mcPush = () => { mw.caut = false; fwc.cautOffAt = 0; athrAck(); };

    // 語音報讀（無線電高度、RETARD、HUNDRED ABOVE、MINIMUM）：只在進場下降時，起飛和重飛爬升不報
    const CALLS = [[2500, 'TWO THOUSAND FIVE HUNDRED'], [1000, 'ONE THOUSAND'], [500, 'FIVE HUNDRED'], [400, 'FOUR HUNDRED'],
        [300, 'THREE HUNDRED'], [200, 'TWO HUNDRED'], [100, 'ONE HUNDRED'], [50, 'FIFTY'], [40, 'FORTY'], [30, 'THIRTY'], [20, 'TWENTY'], [10, 'TEN']];
    function sayLater(text, prio) { if (!fwc.sayNext || prio >= fwc.sayNext.prio) fwc.sayNext = { text, prio }; }
    function callouts(st, f) {
        const air = f.phase === 'AIR';
        const ra = f.alt - (f.elev || 0);
        const prev = fwc.raPrev;
        fwc.raPrev = air ? ra : null;
        if (!air || prev === null || !st.buses.dcbat) return;
        const desc = ra < prev && f.vs < 0 && !f.ga && f.vert !== 'SRS' && !f.toThr;
        if (!desc) return;
        // 最低高度和它上面 100 呎報的是 MINIMUM／HUNDRED ABOVE（fcu 的事件），那兩個高度不報數字
        const cap = A.fcu.capability ? A.fcu.capability() : '';
        const m = cap && !(cap === 'CAT 3 DUAL' && typeof f.dh !== 'number') ? A.fcu.minimum() : null;
        CALLS.forEach(([h, txt]) => {
            if (m !== null && (Math.abs(h - m) < 1 || Math.abs(h - m - 100) < 1)) return;
            if (prev > h && ra <= h) sayLater(txt, 1);
        });
        // RETARD：20 呎；A/THR 接著且 AP 在 LAND 模式（自動降落）時是 10 呎
        const autoland = f.athr && (f.ap1 || f.ap2) && (f.lat === 'LAND' || f.vert === 'LAND' || f.vert === 'FLARE');
        const rh = autoland ? 10 : 20;
        if (prev > rh && ra <= rh) sayLater('RETARD', 3);
    }

    /* BAR：高度提醒 */
    // 高度提醒（DSC-31-40 ALTITUDE ALERT、DSC-31-10 C CHORD）：FWC 比的是 ADIRS 的高度（機長的指示高度 f.altInd，
    // 照目前的氣壓撥定）和 FCU 選定高度。接近選定高度到 750 呎內：C 和弦 1.5 秒、PFD 高度窗黃色脈動（還在接近時），
    // 到 250 呎內停；截獲後又偏離超過 250 呎：C 和弦一直響、高度窗琥珀色閃爍，選新高度才都停，
    // 按 MASTER WARN 或 EMER CANC 只停聲音，回到 250 呎內也停。
    // 不提醒：縫翼放出而且起落架手柄放下、進場截獲下滑道之後、起落架放下鎖住。f.altAlert 給 PFD：'near'|'dev'|''
    function altAlert(st, f, t) {
        if (f.phase !== 'AIR' || !st.buses.dcbat) { fwc.alt = null; fwc.cchordCont = false; f.altAlert = ''; return; }
        const h = typeof f.altInd === 'number' ? f.altInd : f.alt;
        const d = Math.abs(h - f.altSel);
        const zoneOf = () => (d <= 250 ? 'cap' : d <= 750 ? 'near' : 'far');
        if (!fwc.alt || fwc.alt.sel !== f.altSel) { fwc.alt = { sel: f.altSel, zone: zoneOf(), d }; fwc.cchordCont = false; f.altAlert = ''; return; }
        const z = fwc.alt;
        const closing = d < z.d - 0.01;
        const opening = d > z.d + 0.01;
        z.d = d;
        const slatsOut = (f.slatPos || 0) > 1;
        const inhib = f.gearDown || (slatsOut && f.gearLever === 'DOWN') || ['G/S*', 'G/S', 'LAND', 'FLARE', 'FINAL'].includes(f.vert) || f.lat === 'LAND';
        if (inhib) { z.zone = zoneOf(); z.dir = ''; fwc.cchordCont = false; f.altAlert = ''; return; }
        if (z.zone === 'far' && d <= 750) { z.zone = zoneOf(); if (z.zone === 'near') { z.dir = 'in'; if (A.snd && A.snd.cchord) A.snd.cchord(1.5); } }
        else if (z.zone === 'near') { if (d <= 250) z.zone = 'cap'; else if (d > 750) z.zone = 'far'; }
        else if (z.zone === 'cap' && d > 250) { z.zone = 'dev'; fwc.cchordCont = true; fwc.cchordAt = 0; }
        else if (z.zone === 'dev' && d <= 250) { z.zone = 'cap'; fwc.cchordCont = false; }
        // 黃色脈動只在接近中（距離在縮小）；停住或往外走就停
        if (z.zone === 'near') { if (closing) z.dir = 'in'; else if (opening || Math.abs(f.vs || 0) < 30) z.dir = 'out'; }
        f.altAlert = z.zone === 'dev' ? 'dev' : z.zone === 'near' && z.dir === 'in' ? 'near' : '';
        if (fwc.cchordCont && t >= fwc.cchordAt && A.snd && A.snd.cchord) { A.snd.cchord(1.5); fwc.cchordAt = t + 1500; }
    }
    /* /BAR */

    root.addEventListener('a320:fcu', (e) => {
        const det = (e && e.detail) || {};
        if (!A.fcu || !S()) return;
        if (det.type === 'apOff') onApOff(det);
        else if (det.type === 'takeoverPb') apAck();
        else if (det.type === 'athrOff') onAthrOff(det);
        else if (det.type === 'athrPb') athrAck();
        // LVR CLB／LVR MCT 每 5 秒的提醒：推力桿在 CL（MCT）以下＝AUTO FLT A/THR LIMITED，單響和 MASTER CAUT 由 FWC 負責
        // （preventDefault，LEV 就不自己響）；推力桿在 CL 以上只有 LEV 的單響
        else if (det.type === 'lvrClb' && det.caut && S().buses.dcbat) { e.preventDefault(); repeatCaut('athrLim'); }
        else if (det.type === 'hundredAbove') sayLater('HUNDRED ABOVE', 2);
        else if (det.type === 'minimum' && !det.noDh) sayLater('MINIMUM', 2);   // NO DH（CAT 3 DUAL）沒有 MINIMUM，照報 ONE HUNDRED
    });

    function fwcTick(st, t) {
        const f = A.fcu ? F() : null;
        update(st);
        if (f) {
            // AP 重新接上：斷開警告全部消失；AP OFF 備忘太久沒確認：加上 AUTO FLT AP OFF 和連續衝鋒號
            if (fwc.ap && (f.ap1 || f.ap2)) { apAck(); f.apOffWarn = false; }
            if (fwc.ap && fwc.ap.kind === 'memo' && t - fwc.ap.t0 > AP_MEMO_MAX) { fwc.ap.kind = 'alert'; fwc.ap.cont = true; f.apOffWarn = true; mw.warn = true; }
            // A/THR 重新接上，或 A/THR OFF 備忘到 9 秒
            if (fwc.athr && f.athr) athrAck();
            if (fwc.athr && fwc.athr.kind === 'memo' && t - fwc.athr.t0 > 9000) athrAck();
        }
        if (fwc.cautOffAt && t >= fwc.cautOffAt) { fwc.cautOffAt = 0; mw.caut = false; }
        // 警告都消失了：MASTER WARN 熄滅；琥珀色警戒的情況都結束了：MASTER CAUT 熄滅（DSC-31-30 ATTENTION GETTERS）
        if (mw.warn && !Object.keys(fwc.red).length && !fwc.ap) mw.warn = false;
        if (mw.caut && !fwc.athr && !(f && f.lvrCaut) && !fwc.list.some((a) => a.lvl === 2 && fwc.act[a.key])) mw.caut = false;
        if (f) lftTick(st, f);   // LFT：AUTO BRK OFF（語音、單響、MASTER CAUT）

        // 聲音（要有直流電）
        fwc.crcOn = Object.keys(fwc.red).some((k) => !fwc.red[k].ack && !(SILENCED_BY[k] && st.pb[SILENCED_BY[k]]));
        fwc.cavOn = !!fwc.ap && (fwc.ap.cont || t < fwc.ap.cavUntil);
        const snd = A.snd && st.buses.dcbat ? A.snd : null;
        if (!fwc.crcOn) fwc.crcAt = 0;
        else if (t >= fwc.crcAt) { if (snd) snd.crc(); fwc.crcAt = t + ((snd && snd.CRC_S) || 1.1) * 1000; }
        if (!fwc.cavOn) fwc.cavAt = 0;
        else if (t >= fwc.cavAt) { if (snd) snd.cavalry(); fwc.cavAt = t + ((snd && snd.CAVALRY_S) || 1.5) * 1000; }
        if (fwc.chime) { if (snd) snd.chime(1); fwc.chime = false; }
        if (f) {
            callouts(st, f);
            altAlert(st, f, t);
            if (fwc.sayNext) { if (snd && snd.say) snd.say(fwc.sayNext.text); fwc.lastSay = fwc.sayNext.text; fwc.sayNext = null; }
        }
    }

    /* LFT */
    // ---------- AUTO BRK OFF 備忘、F/CTL SPD BRK STILL OUT ----------
    // AUTO BRK OFF（DSC-32-30-20 MEMO DISPLAY／AUDIO INDICATORS）：落地接地後或中止起飛時，機組解除自動煞車
    // （按 AUTO BRK 鈕、踩煞車）或自動煞車失效（失去綠系統液壓或電源）。機組解除且速度大於 33 節：語音
    // AUTO BRAKE OFF 一次、單響、MASTER CAUT 亮 3 秒；失效：語音兩次、單響、MASTER CAUT 亮著（按 MASTER CAUT 熄）。
    // 備忘的顯示時間 FCOM 沒有寫：照 WHEEL 頁 AUTO BRK 字樣在解除後閃 10 秒，備忘也顯示 10 秒（琥珀色）。
    // 起飛離地時的自動解除不算（不是機組解除也不是失效）。
    // F/CTL SPD BRK STILL OUT（PRO-ABN-F_CTL）：琥珀色 SPEED BRK 備忘（減速板該收回了）顯示超過 30 秒，level 2
    // （單響、MASTER CAUT），只有機組注意、沒有處置動作；抑制照一般的琥珀色警戒（flight phase 3、4、5、7、8）。
    const AB_MEMO_S = 10, SB_CAUT_S = 30;
    function lftRun(st) {
        if (lft.st === st) return;
        const f = F();
        Object.assign(lft, { st, abPrev: f.autoBrk || 'OFF', phPrev: f.phase, iasPrev: f.ias || 0, abOffAt: null, abCaut: null, sbAmberT: null });
    }
    // 減速板該收回（SPEED BRK 備忘琥珀色，DSC-27-20-30）：空中減速板手柄不在 RET，而且
    // 有發動機推力大於慢車（N1 比慢車高 3% 以上，或手動推力時推力桿在 IDLE 以上），或減速板被抑制（CONF FULL、
    // 推力桿超過 MCT、A.FLOOR、α PROT：手柄要先收回 RET）
    function spdBrkAmber() {
        const f = F(), st = S();
        if (!st || f.phase !== 'AIR' || !(typeof f.spdBrk === 'number' && f.spdBrk > 0.05)) return false;
        if (f.sbLatch) return true;
        const idle = typeof A.fcu.idleN1 === 'function' ? A.fcu.idleN1() : 19.5;
        return st.eng.some((e, i) => e.s === 'run' && (e.n1 > idle + 3 || (!f.athrActive && Array.isArray(f.tla) && f.tla[i] > 0.6)));
    }
    fault.spdBrkAmber = () => !!A.fcu && !!S() && spdBrkAmber();
    function lftCollect(st, f, add) {
        if (!f) return;
        lftRun(st);
        if (spdBrkAmber()) { if (lft.sbAmberT === null) lft.sbAmberT = st.t; } else lft.sbAmberT = null;
        if (lft.sbAmberT !== null && st.t - lft.sbAmberT > SB_CAUT_S) add({ key: 'spdBrkOut', title: 'F/CTL SPD BRK STILL OUT', page: 'F/CTL' });
    }
    function lftTick(st, f) {
        lftRun(st);
        const ab = f.autoBrk || 'OFF';
        if (lft.abPrev !== 'OFF' && ab === 'OFF' && (f.phase === 'ROLL' || lft.phPrev === 'ROLL')) {
            lft.abOffAt = st.t;
            const fail = !f.power || st.hyd.g < 1500;
            if (fail) { lft.abCaut = { fail: true }; sayLater('AUTO BRAKE OFF, AUTO BRAKE OFF', 2); fwc.chime = true; }
            else if (Math.max(f.ias || 0, lft.iasPrev) > 33) { lft.abCaut = { until: st.t + 3, cautWas: mw.caut }; sayLater('AUTO BRAKE OFF', 2); fwc.chime = true; }
        }
        if (ab !== 'OFF') { lft.abOffAt = null; lft.abCaut = null; }
        if (lft.abCaut) {
            const on = lft.abCaut.fail ? fault.autoBrkOffMemo() : st.t < lft.abCaut.until;
            if (on) mw.caut = true; else { if (!lft.abCaut.fail) mw.caut = !!lft.abCaut.cautWas; lft.abCaut = null; }
        }
        lft.abPrev = ab; lft.phPrev = f.phase; lft.iasPrev = f.ias || 0;
    }
    fault.autoBrkOffMemo = () => !!S() && lft.st === S() && lft.abOffAt !== null && S().t - lft.abOffAt < AB_MEMO_S;
    const lftMcPush = fault.mcPush;
    fault.mcPush = () => { lftMcPush(); lft.abCaut = null; };
    /* /LFT */

    // ---------- 每 0.1 秒 ----------
    fault.tick = function () {
        const st = S();
        if (!st) return;
        const now = performance.now();
        // 排程中的故障
        pending = pending.filter((p) => {
            if (now < p.at) return true;
            const def = byId[p.id];
            if (def && !st.flt[p.id]) {
                const why = def.can(st);
                if (why) A.toast(`排定的故障「${def.label}」沒有發生：${why}`, ALWAYS);
                else start(p.id, p.opts);
            }
            return false;
        });

        // 警告迴圈，然後 MASTER 燈
        fwcTick(st, now);
        const w = document.getElementById('mwWarn');
        const c = document.getElementById('mwCaut');
        const pw = !!st.buses.dcbat;
        if (w) { w.classList.toggle('on', mw.warn && pw); w.setAttribute('aria-pressed', String(mw.warn && pw)); }
        if (c) { c.classList.toggle('on', mw.caut && pw); c.setAttribute('aria-pressed', String(mw.caut && pw)); }

        if (!hosts) return;
        const act = procHtml(st);
        if (act !== lastActiveHtml) { hosts.active.innerHTML = act; lastActiveHtml = act; }
        const state = DEFS.map((d) => {
            const x = st.flt[d.id];
            const pend = pending.some((p) => p.id === d.id);
            return x && !x.hidden ? (x.done ? 'done' : 'on') : pend ? 'pend' : '';
        }).join(',');
        if (state !== lastListHtml) {
            lastListHtml = state;
            DEFS.forEach((d) => {
                const x = st.flt[d.id];
                const pend = pending.some((p) => p.id === d.id);
                const b = hosts.badges[d.id];
                b.textContent = x && !x.hidden ? (x.done ? '已處置' : '進行中') : pend ? '排程中' : '';
                b.dataset.s = x && !x.hidden ? (x.done ? 'done' : 'on') : pend ? 'pend' : '';
            });
        }
    };
})(window);
