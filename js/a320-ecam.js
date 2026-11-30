// ECAM 精簡版（警告區 + 系統頁）和冷艙啟動流程表。
(function (root) {
    'use strict';

    const A = root.A320;
    const el = A.ui.el;
    const ecam = A.ecam = {};

    const PAGES = ['ENG', 'APU', 'BLEED', 'ELEC', 'HYD', 'FUEL'];
    let page = 'ENG';
    let hosts = null;
    let btns = {};
    let lastSd = '', lastEwd = '', lastList = '';
    const prev = { e0: 'off', e1: 'off', apu: 'off' };

    const S = () => A.sys.state;
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const bar = (v, max, c) => `<span class="ec-bar"><span class="${c || 'g'}" style="transform:scaleX(${clamp(v / max, 0, 1).toFixed(3)})"></span></span>`;
    const row = (label, val, unit, c) => `<div class="ec-row"><span class="ec-l">${label}</span><b class="${c || 'g'}">${val}</b><i>${unit || ''}</i></div>`;
    const lamp = (text, c) => `<span class="ec-lamp ${c}">${text}</span>`;

    // ---------- 警告區 ----------
    function ewdLines() {
        const s = S();
        const f = A.fcu && A.fcu.state;
        const L = [];
        const inAir = f && f.phase === 'AIR';
        const shown = (id) => !!s.flt[id] && !s.flt[id].hidden;   // 故障清單已經顯示這個標題
        // 紅色警告（MASTER WARN）排最上面
        if (f && f.apOffWarn) L.push({ t: 'AUTO FLT AP OFF', c: 'r' });
        if (A.sys.emerConfig() && !shown('elecEmer')) L.push({ t: 'ELEC EMER CONFIG', c: 'r' });
        // ELEC EMER CONFIG 的狀態（STATUS）：RAT 最低速度、替代法則、AP 1+2 和 A/THR 不能用
        const emerSts = A.sys.emerConfig() ? ['MIN RAT SPEED ........ 140 KT', 'ALTN LAW: PROT LOST', 'INOP: AP 1+2, A/THR'] : [];
        if (A.sys.cabExcess() && !shown('decomp')) L.push({ t: 'CAB PR EXCESS CAB ALT', c: 'r' });
        if (A.fault) A.fault.ewd().forEach((x) => L.push(x));
        // 非正常斷開 A/THR（FCU 鈕、失效）：琥珀色警戒，按 MASTER CAUT 清除（a320-fault.js 設定）
        if (f && f.athrOffWarn) L.push({ t: 'AUTO FLT A/THR OFF', c: 'a' });
        if (!s.pb.fac1 && !s.pb.fac2) L.push({ t: 'AUTO FLT FAC 1+2 FAULT', c: 'a' });
        if (s.eng[0].s === 'run' && s.eng[1].s === 'run') {
            if (s.hyd.g < 1500 && !shown('hydG')) L.push({ t: 'HYD G SYS LO PR', c: 'a' });
            if (s.hyd.b < 1500) L.push({ t: 'HYD B SYS LO PR', c: 'a' });
            if (s.hyd.y < 1500 && !shown('hydY')) L.push({ t: 'HYD Y SYS LO PR', c: 'a' });
        }
        [0, 1].forEach((i) => {
            const k = i ? 'R' : 'L';
            if (s.eng[i].s === 'run' && !s.pb[`f${k}1`] && !s.pb[`f${k}2`]) L.push({ t: `FUEL ${k} TK PUMP 1+2 LO PR`, c: 'a' });
        });
        emerSts.forEach((t) => L.push({ t: 'STS  ' + t, c: 'b' }));
        if (L.length) L.push({ t: '', c: '' });
        // 備忘區（特殊備忘排最前面）：takeover pb 斷開 AP 的紅色 AP OFF、instinctive pb 斷開 A/THR 的琥珀色 A/THR OFF
        if (f && f.apOffMemo) L.push({ t: 'AP OFF', c: 'r' });
        if (f && f.athrOffMemo) L.push({ t: 'A/THR OFF', c: 'a' });
        const aligning = s.ir.map((r, i) => ({ r, m: s.sel['ir' + (i + 1)] })).filter((x) => x.m === 'NAV' && x.r.p < 1);
        if (aligning.length) {
            // 對準時間是壓縮過的（25 秒），備忘照實機約 10 分鐘換算成剩幾分鐘（無條件進位）
            // X 只在 1 < X < 10 時顯示（DSC-34-NAV-10-20）；有發動機在運轉時變琥珀色
            const left = Math.ceil((1 - Math.min(...aligning.map((x) => x.r.p))) * 10);
            const engRun = s.eng.some((e) => e.s === 'run' || e.s === 'start');
            L.push({ t: left > 1 && left < 10 ? `IRS IN ALIGN ${left} MN` : 'IRS IN ALIGN', c: engRun ? 'a' : 'g' });
        }
        if (s.pb.ext && A.sys.extAvailNow()) L.push({ t: 'EXT PWR', c: 'g' });
        if (s.apu.s === 'run') L.push({ t: s.pb.apubleed ? 'APU AVAIL  APU BLEED' : 'APU AVAIL', c: 'g' });
        if (s.sel.seat === 'ON') L.push({ t: 'SEAT BELTS', c: 'g' });
        if (s.sel.nosmk === 'ON') L.push({ t: 'NO SMOKING', c: 'g' });
        if (s.pb.eai1 || s.pb.eai2) L.push({ t: 'ENG A.ICE', c: 'g' });
        if (s.pb.wai) L.push({ t: 'WING A.ICE', c: 'g' });
        if (inAir && s.sel.strobe === 'OFF') L.push({ t: 'STROBE LT OFF', c: 'g' });
        if (f && f.gearDown) L.push({ t: 'LDG GEAR DN', c: 'g' });
        if (!L.length) L.push({ t: '', c: '' });
        return L;
    }

    // ---------- 系統頁 ----------
    function sdHtml() {
        const s = S();
        // 擬真模式：沒電的螢幕就是黑的，不放說明
        if (A.realistic && (!s.buses.dcbat || !A.sys.dispPower('sd'))) return '<p class="ec-off"></p>';
        if (!s.buses.dcbat) return '<p class="ec-off">ECAM 沒有電。先到頂板打開 BAT 1 和 BAT 2。</p>';
        // 顯示器要交流電：只有電池時不亮；SD 在 AC BUS 2（ELEC EMER CONFIG 時也不亮）
        if (!A.sys.dispPower('sd')) return '<p class="ec-off">SD 沒有交流電，顯示器不亮（電池只供直流）。接上 EXT PWR，或啟動 APU 再開 APU GEN。</p>';
        const ac = (v) => (v ? 'g' : 'a');
        if (page === 'ENG') {
            return '<div class="ec-eng">' + [0, 1].map((i) => {
                const e = s.eng[i];
                const st = e.s === 'start' ? lamp('START', 'w') : e.s === 'run' ? lamp('AVAIL', 'g') : e.s === 'down' ? lamp('SHUTDOWN', 'a') : lamp('OFF', 'w');
                // CFM56-5B（DSC-70-90-40、LIM-ENG）：紅色 950 °C 以上；琥珀色是 EGT 限制線——啟動中 725 °C、
                // 其他時候 915 °C（MCT），起飛／重飛模式（推力桿 TOGA、FLX）時不顯示這條限制
                const fs = A.fcu && A.fcu.state;
                const togaMode = !!fs && (!!fs.toThr || fs.phase === 'TO');
                const amberLim = e.s === 'start' ? 725 : togaMode ? Infinity : 915;
                const egtC = e.egt > 950 ? 'r' : e.egt > amberLim ? 'a' : 'g';
                return `<div class="ec-col"><h4>ENG ${i + 1} ${st}</h4>` +
                    row('N1', e.n1.toFixed(1), '%') + bar(e.n1, 100) +
                    row('EGT', Math.round(e.egt), '°C', egtC) + bar(e.egt, 1000, egtC) +
                    row('N2', e.n2.toFixed(1), '%') + bar(e.n2, 100) +
                    row('FF', Math.round(e.ff), 'KG/H') + '</div>';
            }).join('') + '</div>';
        }
        if (page === 'APU') {
            const a = s.apu;
            const st = a.s === 'run' ? lamp('AVAIL', 'g') : a.s === 'start' ? lamp('STARTING', 'w') : a.s === 'down' ? lamp('SHUTDOWN', 'a') : lamp('OFF', 'w');
            return `<div class="ec-one"><h4>APU ${st}</h4>` +
                row('N', Math.round(a.n), '%') + bar(a.n, 100) +
                row('EGT', Math.round(a.egt), '°C') + bar(a.egt, 700) +
                row('GEN', a.s === 'run' && s.pb.apugen ? 'ON' : 'OFF', '', a.s === 'run' && s.pb.apugen ? 'g' : 'w') +
                row('BLEED', a.s === 'run' && s.pb.apubleed ? '35' : '0', 'PSI', a.s === 'run' && s.pb.apubleed ? 'g' : 'w') + '</div>';
        }
        if (page === 'BLEED') {
            // PACK：有流量綠色；按鈕 ON 卻沒有流量琥珀色；按鈕 OFF 白色
            const pk = (n) => lamp(`PACK ${n}`, s.packFlow[n - 1] ? 'g' : s.pb['pack' + n] ? 'a' : 'w');
            const side = (n, v) => `<div class="ec-col"><h4>ENG ${n} BLEED</h4>` + row('PRESS', Math.round(v), 'PSI', v >= 15 ? 'g' : 'a') + bar(v, 50, v >= 15 ? 'g' : 'a') + pk(n) + '</div>';
            return '<div class="ec-eng">' + side(1, s.air.L) + side(2, s.air.R) + '</div>' +
                `<p class="ec-note">X BLEED ${s.xbleedOpen ? 'OPEN' : 'SHUT'}（${s.sel.xbleed}）　APU BLEED ${s.pb.apubleed && s.apu.s === 'run' ? 'OPEN' : 'SHUT'}</p>`;
        }
        if (page === 'ELEC') {
            const b = s.buses;
            const src = b.src ? { GEN: '發電機', EXT: '地面電源', APU: 'APU 發電機', EMER: 'EMER GEN（RAT）' }[b.src] : b.batOnly ? '僅電池' : '無';
            const bv = (i) => A.sys.batVolts(i);
            return '<div class="ec-grid">' +
                `<div class="ec-card ${ac(b.ac1)}">AC BUS 1<b>${b.ac1 ? '115 V' : '無電'}</b></div>` +
                `<div class="ec-card ${ac(b.ac2)}">AC BUS 2<b>${b.ac2 ? '115 V' : '無電'}</b></div>` +
                `<div class="ec-card ${ac(b.dc1)}">DC 1<b>${b.dc1 ? '28 V' : '無電'}</b></div>` +
                `<div class="ec-card ${ac(b.dc2)}">DC 2<b>${b.dc2 ? '28 V' : '無電'}</b></div>` +
                `<div class="ec-card ${s.pb.bat1 ? (bv(0) < 25 || bv(0) > 31 ? 'a' : 'g') : 'w'}">BAT 1<b>${s.pb.bat1 ? bv(0).toFixed(1) + ' V' : 'OFF'}</b></div>` +
                `<div class="ec-card ${s.pb.bat2 ? (bv(1) < 25 || bv(1) > 31 ? 'a' : 'g') : 'w'}">BAT 2<b>${s.pb.bat2 ? bv(1).toFixed(1) + ' V' : 'OFF'}</b></div>` +
                '</div>' + `<p class="ec-note">電源：${src}　DC ESS：${b.dcess ? '有電' : '無電'}</p>`;
        }
        if (page === 'HYD') {
            const h = s.hyd;
            const c = (v) => (v >= 2000 ? 'g' : v > 200 ? 'a' : 'w');
            return '<div class="ec-eng3">' + [['GREEN', h.g], ['BLUE', h.b], ['YELLOW', h.y]].map(([n, v]) =>
                `<div class="ec-col"><h4>${n}</h4>${row('', Math.round(v / 10) * 10, 'PSI', c(v))}${bar(v, 3500, c(v))}</div>`).join('') + '</div>' +
                `<p class="ec-note">PTU：${s.pb.ptu ? 'AUTO' : 'OFF'}</p>`;
        }
        // FUEL
        const f = s.fuel;
        const total = f.L + f.C + f.R;
        const pump = (ids) => ids.map((id) => `<span class="ec-pump ${s.pb[id] && A.sys.anyAC() ? 'g' : 'w'}"></span>`).join('');
        return '<div class="ec-eng3">' +
            `<div class="ec-col"><h4>左</h4>${row('', Math.round(f.L), 'KG')}${bar(f.L, 6900)}<div class="ec-pumps">${pump(['fL1', 'fL2'])}</div></div>` +
            `<div class="ec-col"><h4>中央</h4>${row('', Math.round(f.C), 'KG', f.C > 0 ? 'g' : 'w')}${bar(f.C, 6200)}<div class="ec-pumps">${pump(['fC1', 'fC2'])}</div></div>` +
            `<div class="ec-col"><h4>右</h4>${row('', Math.round(f.R), 'KG')}${bar(f.R, 6900)}<div class="ec-pumps">${pump(['fR1', 'fR2'])}</div></div>` +
            `</div><p class="ec-note">合計 ${Math.round(total)} KG　X FEED：${s.pb.xfeed ? 'OPEN' : 'SHUT'}</p>`;
    }

    // ---------- 冷艙啟動流程 ----------
    const STEPS = [
        ['電池：BAT 1、BAT 2 按下（ON）', (s) => s.pb.bat1 && s.pb.bat2, '頂板 ELEC'],
        ['接上地面電源：EXT PWR 按下', (s) => s.buses.ac1 && s.buses.ac2, '頂板 ELEC'],
        ['ADIRS：IR 1、2、3 撥到 NAV，等 ALIGN 燈熄滅', (s) => A.sys.navAligned() === 3, '頂板 ADIRS'],
        ['燃油泵：六個全部打開（OFF 燈熄滅）', (s) => ['fL1', 'fL2', 'fC1', 'fC2', 'fR1', 'fR2'].every((k) => s.pb[k]), '頂板 FUEL'],
        ['APU：MASTER SW 按下，再按 START，等 AVAIL', (s) => s.apu.s === 'run' || s.eng.every((e) => e.s === 'run'), '頂板 APU'],
        ['APU BLEED 按下（供發動機啟動用的引氣）', (s) => s.pb.apubleed || s.eng.every((e) => e.s === 'run'), '頂板 AIR COND'],
        ['BEACON 開、SEAT BELTS 撥到 ON', (s) => s.sel.beacon === 'ON' && s.sel.seat === 'ON' || s.sel.seat === 'AUTO' && s.sel.beacon === 'ON', '頂板 EXT LT／SIGNS'],
        ['ENG MODE 撥到 IGN/START，MASTER 2 撥到 ON，等到 AVAIL', (s) => s.eng[1].s === 'run', '頂板 ENGINE'],
        ['MASTER 1 撥到 ON，等到 AVAIL', (s) => s.eng[0].s === 'run', '頂板 ENGINE'],
        ['ENG MODE 回 NORM，關掉 APU MASTER SW 和 APU BLEED', (s) => s.sel.mode === 'NORM' && !s.pb.apubleed && !s.pb.apumaster, '頂板 ENGINE／APU'],
        ['確認 GEN 1、GEN 2、ENG 1/2 BLEED、PACK 1/2 都在正常位置', (s) => s.pb.gen1 && s.pb.gen2 && s.pb.bleed1 && s.pb.bleed2 && s.pb.pack1 && s.pb.pack2 && s.buses.src === 'GEN', '頂板'],
        ['切到 FCU 頁，在 MCDU PERF TAKE OFF 輸入 V1／VR／V2（沒有 V2 就沒有 SRS），設定 SPD／HDG／ALT，按「起飛」', () => A.fcu && A.fcu.state.phase !== 'GND', 'FCU']
    ];

    function listHtml() {
        const s = S();
        const done = STEPS.map((x) => !!x[1](s));
        // 往前的步驟被後面的完成（例如發動機已經跑了）也算完成
        let last = -1;
        done.forEach((d, i) => { if (d) last = i; });
        let next = -1;
        for (let i = 0; i < STEPS.length; i++) { if (!done[i]) { next = i; break; } }
        let html = '';
        STEPS.forEach((x, i) => {
            const cls = done[i] ? 'done' : i === next ? 'next' : '';
            html += `<li class="${cls}"${i === next ? ' aria-current="step"' : ''}><span class="ck-mark" aria-hidden="true"></span><span class="ck-step-t">${x[0]}</span><span class="ck-step-w caption-5">${x[2]}</span></li>`;
        });
        void last;
        return html;
    }

    // ---------- 建立和更新 ----------
    ecam.build = function (h) {
        hosts = h;
        h.pages.textContent = '';
        PAGES.forEach((p) => {
            const b = el('button', 'ec-btn', p);
            b.type = 'button';
            b.addEventListener('click', () => { page = p; ecam.render(true); });
            h.pages.append(b);
            btns[p] = b;
        });
        const clr = el('button', 'ec-btn ec-clr', 'CLR');
        clr.type = 'button';
        clr.setAttribute('aria-label', '清除警告訊息');
        // CLR：先確認沒有感測的程序動作（例如 CREW OXY MASKS USE），沒有的話清掉 AUTO FLT AP OFF
        clr.addEventListener('click', () => {
            if (!(A.fault && A.fault.clr && A.fault.clr()) && A.fcu) A.fcu.state.apOffWarn = false;
            ecam.render(true);
        });
        h.pages.append(clr);
    };

    ecam.setPage = (p) => { if (PAGES.includes(p)) { page = p; ecam.render(true); } };

    ecam.render = function (force) {
        if (!hosts || !S()) return;
        const s = S();
        // 自動換頁：有新的啟動動作就切過去
        if (s.eng[0].s === 'start' && prev.e0 !== 'start') page = 'ENG';
        if (s.eng[1].s === 'start' && prev.e1 !== 'start') page = 'ENG';
        if (s.apu.s === 'start' && prev.apu !== 'start') page = 'APU';
        prev.e0 = s.eng[0].s; prev.e1 = s.eng[1].s; prev.apu = s.apu.s;
        for (const p in btns) { btns[p].classList.toggle('on', p === page); btns[p].setAttribute('aria-pressed', String(p === page)); }

        const sd = sdHtml();
        if (force || sd !== lastSd) { hosts.sd.innerHTML = sd; lastSd = sd; }
        if (A.sys.dispPower('ewd')) {
            const lines = ewdLines();
            // 擬真模式：拿掉行內的中文說明（全形括號裡的字）
            const txt = (t) => (A.realistic && t ? t.replace(/（[^）]*）/g, '') : t);
            const eh = `<p class="ec-fob">FOB ${Math.round(s.fuel.L + s.fuel.C + s.fuel.R)} KG</p>` + lines.map((l) => `<p class="ec-line ${l.c}">${txt(l.t) || '&nbsp;'}</p>`).join('');
            if (force || eh !== lastEwd) { hosts.ewd.innerHTML = eh; lastEwd = eh; }
        } else if (lastEwd !== 'off') { hosts.ewd.innerHTML = ''; lastEwd = 'off'; }
        const li = listHtml();
        if (force || li !== lastList) { hosts.list.innerHTML = li; lastList = li; }
    };
})(window);
