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

    // ---------- 警告迴圈（FWC）的狀態 ----------
    // red：目前的紅色警告（key → { ack }），ack = 按過 MASTER WARN，連續重複鈴聲（CRC）停止
    // amber：會亮 MASTER CAUT 的琥珀色警戒（出現時響一聲單響）
    // ap／athr：AP、A/THR 斷開的警告（kind 'memo' = 用 takeover pb／instinctive pb 正常斷開，'alert' = 非正常斷開）
    const fwc = {};
    function fwcReset() {
        Object.assign(fwc, {
            red: {}, amber: {}, ap: null, athr: null, crcAt: 0, cavAt: 0, cautOffAt: 0, chime: false,
            crcOn: false, cavOn: false, raPrev: null, sayNext: null, alt: null, cchordCont: false, cchordAt: 0
        });
        mw.warn = mw.caut = false;
    }
    fwcReset();
    fault.fwc = fwc;
    function cautEdge() { mw.caut = true; fwc.chime = true; fwc.cautOffAt = 0; }
    // 按 FIRE 按鈕會停掉那個火警的鈴聲（火警燈要等火熄了才滅）
    const SILENCED_BY = { fire1: 'fire1', fire2: 'fire2', apuFire: 'fireapu' };
    const FL100 = 10100;   // 失壓：降到 FL100（含）以下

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
                // 倒數：AGENT 1 從按下 FIRE 按鈕算 10 秒，AGENT 2 從第一瓶放出算 30 秒
                const L = [
                    { t: `THR LEVER ${n} ........ IDLE`, ok: st.eng[n - 1].s !== 'run' || st.sel[mk] === 'OFF' },
                    { t: `ENG MASTER ${n} ........ OFF`, ok: st.sel[mk] === 'OFF' },
                    { t: `ENG ${n} FIRE P/B ........ PUSH`, ok: !!p[fk] },
                    { t: 'AGENT 1 AFTER 10 S ........ DISCH', ok: !!p[a1], wait: f.pushedAt === null ? 0 : 10 - (st.t - f.pushedAt) },
                    { t: 'ATC ........ NOTIFY', note: true }
                ];
                if (p[a1]) L.push({ t: 'IF FIRE AFTER 30 S: AGENT 2 ........ DISCH', ok: !!p[a2], wait: f.agent1At === null ? 0 : 30 - (st.t - f.agent1At) });
                return L;
            },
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
                const L = [
                    { t: `THR LEVER ${n} ........ IDLE`, ok: true },
                    { t: `ENG MASTER ${n} ........ OFF`, ok: st.sel[mk] === 'OFF' }
                ];
                if (inAir()) L.push({ t: 'MAX ALT ........ FL 200（只剩單發）', ok: F().alt <= 20500 });
                return L;
            },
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
                : [{ t: 'PTU ........ OFF', ok: !st.pb.ptu }, ...pumps.map((k) => ({ t: `${PUMP_T[k]} ........ OFF`, ok: !st.pb[k] }))]),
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
        lit: () => ['fireapu']
    });
    engFailDef(1); engFailDef(2);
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
        lit: () => []
    });
    hydDef('hydG', 'G', '綠', 'hydEng1', ['hydEng1'], '黃');
    hydDef('hydY', 'Y', '黃', 'hydEng2', ['hydEng2', 'hydYel'], '綠');
    leakDef(1); leakDef(2);
    bleedDef(1); bleedDef(2);
    DEFS.push({
        id: 'decomp', group: '空調與座艙', label: '座艙急速失壓', sev: 'warn', page: 'BLEED',
        desc: '機身破損，客艙高度很快爬升，超過 9550 呎出現紅色 CAB PR EXCESS CAB ALT。照 ECAM 做：戴上組員氧氣面罩（沒有感測，做完按 ECAM 的 CLR 確認）、SIGNS ON、緊急下降到 FL100。客艙高度超過 14000 呎乘客面罩會自動掉下，沒掉就按 MASK MAN ON。破洞不會自己好：到 FL100 以下、程序都做完，警告才結束，之後最高只能飛 FL100。',
        can: () => (inAir() && F().alt > 10000 ? '' : '要在空中、高度超過 10000 呎。'),
        title: () => 'CAB PR EXCESS CAB ALT',
        start: (st, d) => { d.masks = false; d.maskFail = Math.random() < 0.3; d.ack = {}; d.sb = false; d.desc = false; },
        tick: (st, d) => {
            if (!d.masks && st.cabAlt > 14000 && !d.maskFail) { d.masks = true; A.toast('客艙高度超過 14000 呎：乘客氧氣面罩自動掉下。'); }
            if (!d.masks && st.pb.maskMan) { d.masks = true; A.toast('MASK MAN ON：乘客氧氣面罩放下。'); }
            if (F().expedite) d.sb = true;
            // 緊急下降已開始：FCU 高度設在 FL100 以下、而且正在快速下降（或已經在 FL100 以下）
            if ((F().altSel <= 10000 && F().vs < -1000) || F().alt <= FL100) d.desc = true;
            // 警告不會因為降到 10000 呎以下就自己消失：要在 10000 呎以下、程序都做完才結束（破洞還在，之後只顯示限制）
            if (!d.done && inAir() && F().alt <= FL100 && byId.decomp.lines(st, d).every((l) => l.note || l.ok)) {
                d.done = true;
                A.toast('緊急下降完成，已在 FL100 以下。機身還是漏氣：最高只能飛 FL100（MAX FL 100/MEA-MORA）。');
            }
            if (d.done && F().alt > 10500) d.done = false;   // 又爬回 10000 呎以上：警告回來
            return '';
        },
        lines: (st, d) => {
            const f = F();
            const L = [
                // 組員氧氣面罩：駕駛艙裡沒有感測，做完要按 ECAM 的 CLR 確認（CREW SUPPLY 也要開著才有氧氣）
                { t: 'CREW OXY MASKS ........ USE', ok: !!d.ack.oxy && !!st.pb.oxy, manual: 'oxy' },
                { t: 'SIGNS ........ ON', ok: st.sel.seat === 'ON' && st.sel.nosmk === 'ON' },
                { t: 'EMER DESCENT ........ INITIATE', ok: d.desc },
                { t: 'SPD BRK ........ FULL（本模擬用 EXPED 代替）', ok: d.sb || f.alt <= FL100 },
                { t: 'ENG MODE SEL ........ IGN', ok: st.sel.mode === 'IGN/START' },
                { t: 'ATC NOTIFY　XPDR 7700 ........ CONSIDER', note: true },
                { t: 'MAX FL ........ 100/MEA-MORA', ok: f.alt <= FL100 }
            ];
            if (st.cabAlt > 14000 && !d.masks) L.push({ t: 'PAX OXY MASKS ........ MAN ON', ok: !!st.pb.maskMan });
            return L;
        },
        // 程序做完（警告結束）之後的限制，像 STATUS 頁一樣顯示
        status: () => ['MAX FL ........ 100/MEA-MORA'],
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
        if (!d.quiet) {
            // 紅色警告的 MASTER WARN 和鈴聲由下面的警告迴圈（fault.tick）處理；琥珀色警戒在這裡亮 MASTER CAUT、響一聲
            if (def.sev !== 'warn') cautEdge();
            if (A.ecam && A.ecam.setPage) A.ecam.setPage(def.page);
            A.toast(`故障：${def.title(st, d)}。看 ECAM 左邊的處置程序。`);
        }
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
        pending = [];
        mw.warn = mw.caut = false;
        fwc.red = {}; fwc.amber = {};
        lastActiveHtml = '';
        if (A.sys.refresh) A.sys.refresh();
    };
    fault.reset = () => { pending = []; fwcReset(); lastActiveHtml = ''; lastListHtml = ''; };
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

    // ---------- ECAM 警告區的文字 ----------
    fault.ewd = function () {
        const st = S();
        const out = [];
        const ids = Object.keys(st.flt).filter((id) => byId[id] && !st.flt[id].hidden);
        ids.sort((a, b) => (byId[a].sev === 'warn' ? 0 : 1) - (byId[b].sev === 'warn' ? 0 : 1));
        const status = [];
        const push = (title, c, lines) => {
            out.push({ t: title, c });
            let shown = 0;
            lines.forEach((l) => {
                if (l.note) { out.push({ t: l.t, c: l.amber ? 'a' : 'b' }); return; }
                if (l.ok) { out.push({ t: '✓ ' + l.t, c: 'g' }); return; }
                if (shown++ > 3) return;
                const w = l.wait > 0 ? `　（${Math.ceil(l.wait)} S）` : l.manual ? '　（做完按 CLR）' : '';
                out.push({ t: '· ' + l.t + w, c: l.amber ? 'a' : 'b' });
            });
        };
        ids.forEach((id) => {
            const d = st.flt[id], def = byId[id];
            // 有 status 的故障（失壓）：程序做完警告就結束，只留下限制
            if (d.done && def.status) { def.status(st, d).forEach((t) => status.push(t)); return; }
            if (d.done) { out.push({ t: def.title(st, d), c: def.sev === 'warn' ? 'r' : 'a' }); return; }
            push(def.title(st, d), def.sev === 'warn' ? 'r' : 'a', def.lines(st, d));
        });
        // ENG n SHUT DOWN：空中把 ENG MASTER 關掉（或按下 FIRE 按鈕）的琥珀色警戒（單響、MASTER CAUT）
        [1, 2].forEach((n) => {
            if (!engShut(st, n)) return;
            push(`ENG ${n} SHUT DOWN`, 'a', [
                { t: 'LAND ASAP', note: true, amber: true },
                { t: 'ENG MODE SEL ........ IGN', ok: st.sel.mode === 'IGN/START' }
            ]);
        });
        const both = st.flt.hydG && st.flt.hydY && st.flt.hydG.kind !== 'pump' && st.flt.hydY.kind !== 'pump';
        if (both) { out.push({ t: 'F/CTL ALTN LAW（保護消失）', c: 'a' }); out.push({ t: 'L/G GRVTY EXTN 備用', c: 'a' }); }
        if (st.rat) out.push({ t: 'RAT OUT', c: 'g' });
        status.forEach((t) => out.push({ t: 'STS  ' + t, c: 'b' }));
        return out;
    };

    // 空中 ENG MASTER 撥到 OFF，或按下 ENG FIRE 按鈕
    function engShut(st, n) {
        return !!A.fcu && inAir() && (st.sel['m' + n] === 'OFF' || !!st.pb['fire' + n]);
    }

    // ECAM 的 CLR：確認一個沒有感測的動作（例如 CREW OXY MASKS USE）。有確認到就回傳 true。
    fault.clr = function () {
        const st = S();
        if (!st) return false;
        const ids = Object.keys(st.flt).filter((id) => byId[id] && !st.flt[id].hidden && !st.flt[id].done);
        ids.sort((a, b) => (byId[a].sev === 'warn' ? 0 : 1) - (byId[b].sev === 'warn' ? 0 : 1));
        for (const id of ids) {
            const d = st.flt[id];
            const l = byId[id].lines(st, d).find((x) => x.manual && !(d.ack && d.ack[x.manual]));
            if (l) { d.ack = d.ack || {}; d.ack[l.manual] = true; lastActiveHtml = ''; return true; }
        }
        return false;
    };

    // ---------- 畫面 ----------
    function procHtml(st) {
        const ids = Object.keys(st.flt).filter((id) => byId[id] && !st.flt[id].hidden);
        if (!ids.length) return '<p class="ck-flt-none body-6">目前沒有故障。從左邊挑一個注入，或按「隨機」。</p>';
        return ids.map((id) => {
            const d = st.flt[id], def = byId[id];
            const el2 = Math.round(st.t - d.t0);
            const head = `<h4 class="title-5 ck-flt-t ${def.sev === 'warn' ? 'r' : 'a'}">${def.title(st, d)}</h4><p class="caption-5 ck-flt-s">${d.done ? '程序已完成，故障仍在' : '處置中'}　已過 ${Math.floor(el2 / 60)}:${String(el2 % 60).padStart(2, '0')}</p>`;
            if (d.done) return `<div class="ck-flt-box">${head}${def.status ? `<p class="caption-5">限制：${def.status(st, d).join('、')}</p>` : ''}</div>`;
            const lines = def.lines(st, d);
            let next = lines.findIndex((l) => !l.ok && !l.note);
            const li = lines.map((l, i) => {
                const cls = l.note ? '' : l.ok ? 'done' : i === next ? 'next' : '';
                const w = l.note ? '提醒' : !l.ok && l.wait > 0 ? `等 ${Math.ceil(l.wait)} 秒` : !l.ok && l.manual ? '做完按 ECAM 的 CLR' : '';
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
    // 紅色警告：MASTER WARN 閃、連續重複鈴聲（CRC），按 MASTER WARN 停（火警按 FIRE 按鈕也會停）。
    function redConds(st) {
        const c = {};
        for (const id in st.flt) {
            const d = st.flt[id], def = byId[id];
            if (!def || d.hidden || def.sev !== 'warn' || d.done) continue;
            c[id === 'elecEmer' ? 'emer' : id === 'decomp' ? 'cab' : id] = true;
        }
        if (A.sys.emerConfig()) c.emer = true;
        // 失壓程序做完（FL100 以下）：警告結束，破洞造成的客艙高度不再算新的警告
        if (A.sys.cabExcess() && !(st.flt.decomp && st.flt.decomp.done)) c.cab = true;
        return c;
    }
    function amberConds(st) {
        const c = {};
        [1, 2].forEach((n) => { if (engShut(st, n)) c['engShut' + n] = true; });
        return c;
    }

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
        for (const k in fwc.red) fwc.red[k].ack = true;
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

    // 高度提醒（C 和弦）：接近 FCU 選定高度 750 呎時響 1.5 秒；截獲（250 呎內）後又偏離超過 250 呎就一直響，
    // 選新高度、按 MASTER WARN 或回到 250 呎內才停。起落架放下、或進場截獲下滑道後不提醒。
    function altAlert(st, f, t) {
        if (f.phase !== 'AIR' || !st.buses.dcbat) { fwc.alt = null; fwc.cchordCont = false; return; }
        const d = Math.abs(f.alt - f.altSel);
        const zoneOf = () => (d <= 250 ? 'cap' : d <= 750 ? 'near' : 'far');
        if (!fwc.alt || fwc.alt.sel !== f.altSel) { fwc.alt = { sel: f.altSel, zone: zoneOf() }; fwc.cchordCont = false; return; }
        const z = fwc.alt;
        const inhib = f.gearDown || ['G/S*', 'G/S', 'LAND', 'FLARE', 'FINAL'].includes(f.vert) || f.lat === 'LAND';
        if (inhib) { z.zone = zoneOf(); fwc.cchordCont = false; return; }
        if (z.zone === 'far' && d <= 750) { z.zone = zoneOf(); if (A.snd && A.snd.cchord) A.snd.cchord(1.5); }
        else if (z.zone === 'near') { if (d <= 250) z.zone = 'cap'; else if (d > 750) z.zone = 'far'; }
        else if (z.zone === 'cap' && d > 250) { z.zone = 'dev'; fwc.cchordCont = true; fwc.cchordAt = 0; }
        else if (z.zone === 'dev' && d <= 250) { z.zone = 'cap'; fwc.cchordCont = false; }
        if (fwc.cchordCont && t >= fwc.cchordAt && A.snd && A.snd.cchord) { A.snd.cchord(1.5); fwc.cchordAt = t + 1500; }
    }

    root.addEventListener('a320:fcu', (e) => {
        const det = (e && e.detail) || {};
        if (!A.fcu || !S()) return;
        if (det.type === 'apOff') onApOff(det);
        else if (det.type === 'takeoverPb') apAck();
        else if (det.type === 'athrOff') onAthrOff(det);
        else if (det.type === 'athrPb') athrAck();
        else if (det.type === 'hundredAbove') sayLater('HUNDRED ABOVE', 2);
        else if (det.type === 'minimum' && !det.noDh) sayLater('MINIMUM', 2);   // NO DH（CAT 3 DUAL）沒有 MINIMUM，照報 ONE HUNDRED
    });

    function fwcTick(st, t) {
        const f = A.fcu ? F() : null;
        // 紅色警告：新出現的亮 MASTER WARN
        const rc = redConds(st);
        for (const k in rc) if (!fwc.red[k]) { fwc.red[k] = { ack: false }; mw.warn = true; }
        for (const k in fwc.red) if (!rc[k]) delete fwc.red[k];
        // 琥珀色警戒：新出現的亮 MASTER CAUT、單響
        const ac = amberConds(st);
        for (const k in ac) if (!fwc.amber[k]) { fwc.amber[k] = true; cautEdge(); }
        for (const k in fwc.amber) if (!ac[k]) delete fwc.amber[k];
        if (f) {
            // AP 重新接上：斷開警告全部消失；AP OFF 備忘太久沒確認：加上 AUTO FLT AP OFF 和連續衝鋒號
            if (fwc.ap && (f.ap1 || f.ap2)) { apAck(); f.apOffWarn = false; }
            if (fwc.ap && fwc.ap.kind === 'memo' && t - fwc.ap.t0 > AP_MEMO_MAX) { fwc.ap.kind = 'alert'; fwc.ap.cont = true; f.apOffWarn = true; mw.warn = true; }
            // A/THR 重新接上，或 A/THR OFF 備忘到 9 秒
            if (fwc.athr && f.athr) athrAck();
            if (fwc.athr && fwc.athr.kind === 'memo' && t - fwc.athr.t0 > 9000) athrAck();
        }
        if (fwc.cautOffAt && t >= fwc.cautOffAt) { fwc.cautOffAt = 0; mw.caut = false; }
        // 警告都消失了：MASTER WARN 熄滅
        if (mw.warn && !Object.keys(fwc.red).length && !fwc.ap) mw.warn = false;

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
