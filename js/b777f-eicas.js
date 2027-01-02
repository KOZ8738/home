// 777F 的 EICAS 和冷艙流程。讀系統狀態來畫，不另外記一份。
(function (root) {
    'use strict';

    const B = root.B777F;
    const el = B.ui.el;
    const eicas = B.eicas = {};

    const PAGES = ['ELEC', 'HYD', 'FUEL', 'AIR'];
    const STEPS = [
        { t: '電池 ON', ok: (s) => s.pb.bat },
        { t: '主外部電源 ON，或 APU 可用並接上發電機', ok: (s) => s.buses.extPri || (s.apu.s === 'run' && s.buses.apu) },
        { t: 'ADIRU 對準完成', ok: (s) => B.sys.aligned() },
        { t: '四個主油箱泵 ON', ok: (s) => s.pb.pumpLFwd && s.pb.pumpLAft && s.pb.pumpRFwd && s.pb.pumpRAft },
        { t: '液壓泵在正常位', ok: () => B.sys.hydNormal() },
        { t: '防撞燈（BEACON）ON', ok: (s) => s.pb.beacon },
        { t: '左發動機到慢車', ok: (s) => s.eng[0].s === 'run' },
        { t: '右發動機到慢車', ok: (s) => s.eng[1].s === 'run' },
        { t: '兩邊啟動選擇回到 AUTO', ok: (s) => s.eng[0].s === 'run' && s.eng[1].s === 'run' && s.sel.startL === 'AUTO' && s.sel.startR === 'AUTO' && !s.eng[0].startValve && !s.eng[1].startValve }
    ];

    let page = 'ELEC';
    let hosts = null;
    let cells = null;
    let msgBox = null;
    let synBox = null;
    let stepEls = null;

    const n1 = (v) => v.toFixed(1);
    const n0 = (v) => String(Math.round(v));
    const qty = (v) => (v / 1000).toFixed(1);

    function row(label) {
        const r = el('div', 'b7-er');
        r.append(el('span', 'b7-ek', label), el('b', 'b7-ev'), el('b', 'b7-ev'));
        return r;
    }

    function fillPair(pair, a, b) {
        pair[0].textContent = a;
        pair[1].textContent = b;
    }

    function line(text, kind) {
        const d = el('div', 'b7-ml ' + kind, text);
        return d;
    }

    function pill(name, on, bad) {
        const d = el('div', 'b7-pill' + (bad ? ' bad' : (on ? ' on' : '')));
        d.append(el('span', '', name), el('b', '', bad ? 'FAULT' : (on ? 'ON' : 'OFF')));
        return d;
    }

    function synElec(s) {
        const box = el('div', 'b7-syn-g');
        box.append(
            pill('BAT', s.pb.bat, false),
            pill('L GEN', s.buses.genL, false),
            pill('R GEN', s.buses.genR, false),
            pill('APU GEN', s.buses.apu, false),
            pill('EXT PRI', s.buses.extPri, false),
            pill('EXT SEC', s.buses.extSec, false),
            pill('AC L', s.buses.acL, false),
            pill('AC R', s.buses.acR, false)
        );
        const note = el('p', 'b7-syn-note', s.buses.batOnly ? 'BATTERY ONLY' : (s.buses.main ? 'MAIN AC' : 'NO MAIN AC'));
        box.append(note);
        return box;
    }

    function synHyd(s) {
        const box = el('div', 'b7-syn-g');
        [['L', s.hyd.L], ['C', s.hyd.C], ['R', s.hyd.R]].forEach((pair) => {
            const d = el('div', 'b7-psi' + (pair[1] >= 2800 ? ' on' : (pair[1] > 200 ? ' bad' : '')));
            d.append(el('span', '', pair[0]), el('b', '', n0(pair[1])));
            box.append(d);
        });
        const note = el('p', 'b7-syn-note', s.ratOut ? 'RAT OUT' : 'RAT STOWED');
        box.append(note);
        return box;
    }

    function synFuel(s) {
        const box = el('div', 'b7-syn-g');
        [['L', s.fuel.L], ['C', s.fuel.C], ['R', s.fuel.R]].forEach((pair) => {
            const d = el('div', 'b7-psi on');
            d.append(el('span', '', pair[0]), el('b', '', qty(pair[1])));
            box.append(d);
        });
        const note = el('p', 'b7-syn-note', (s.pb.xfeed1 || s.pb.xfeed2 ? 'CROSSFEED OPEN' : 'CROSSFEED CLOSED') + (s.pb.jettL || s.pb.jettR ? '  JETTISON' : ''));
        box.append(note);
        return box;
    }

    function synAir(s) {
        const box = el('div', 'b7-syn-g');
        box.append(
            pill('L PACK', s.pb.packL, false),
            pill('R PACK', s.pb.packR, false),
            pill('L BLEED', s.bleed.L >= 25, false),
            pill('R BLEED', s.bleed.R >= 25, false),
            pill('APU BLEED', s.pb.apuBleed && s.apu.s === 'run', false),
            pill('PRESS', s.pb.pressAuto, false)
        );
        const note = el('p', 'b7-syn-note', 'LDG ALT ' + s.ldgAlt + '   CARGO ' + s.sel.cargoMain + ' / ' + s.sel.cargoFwd + ' / ' + s.sel.cargoAft);
        box.append(note);
        return box;
    }

    const draw = { ELEC: synElec, HYD: synHyd, FUEL: synFuel, AIR: synAir };

    function render() {
        const s = B.sys.state;
        if (!s || !hosts) return;
        const pw = B.sys.power();
        hosts.screen.classList.toggle('off', !pw);
        hosts.screen.setAttribute('aria-hidden', String(!pw));
        if (pw) {
            fillPair(cells.n1, n1(s.eng[0].n1), n1(s.eng[1].n1));
            fillPair(cells.egt, n0(s.eng[0].egt), n0(s.eng[1].egt));
            fillPair(cells.n2, n1(s.eng[0].n2), n1(s.eng[1].n2));
            fillPair(cells.ff, n0(s.eng[0].ff), n0(s.eng[1].ff));
            msgBox.textContent = '';
            const m = s.msg;
            if (!m.warn.length && !m.caut.length && !m.memo.length) msgBox.append(line('', 'b7-blank'));
            m.warn.forEach((x) => msgBox.append(line(x.t, 'warn')));
            m.caut.forEach((x) => msgBox.append(line(x.t, 'caut')));
            m.memo.forEach((x) => msgBox.append(line(x.t, 'memo')));
            synBox.textContent = '';
            synBox.append(el('div', 'b7-syn-h', page), draw[page](s));
            synBox.setAttribute('aria-label', page + ' 簡圖，點一下換下一頁');
        }
        hosts.pages.querySelectorAll('.b7-pg').forEach((b) => {
            const on = b.dataset.page === page;
            b.setAttribute('aria-pressed', String(on));
        });
        const done = STEPS.map((step) => step.ok(s));
        const next = done.indexOf(false);
        stepEls.forEach((li, i) => {
            li.classList.toggle('done', done[i]);
            li.classList.toggle('next', i === next);
            li.firstChild.textContent = done[i] ? '✓' : (i === next ? '→' : '');
        });
        const warnOn = pw && s.mwWarn;
        const cautOn = pw && s.mwCaut;
        hosts.warn.classList.toggle('lit', warnOn);
        hosts.caut.classList.toggle('lit', cautOn);
        hosts.warn.setAttribute('aria-pressed', String(warnOn));
        hosts.caut.setAttribute('aria-pressed', String(cautOn));
    }

    eicas.build = function (h) {
        hosts = h;
        h.eng.textContent = '';
        const head = el('div', 'b7-er b7-er-h');
        head.append(el('span', 'b7-ek', ''), el('span', 'b7-side', 'L'), el('span', 'b7-side', 'R'));
        h.eng.append(head);
        const n1r = row('N1');
        const egtr = row('EGT');
        const n2r = row('N2');
        const ffr = row('FF');
        n1r.classList.add('b7-n1');
        h.eng.append(n1r, egtr, n2r, ffr);
        const vals = (r) => [r.children[1], r.children[2]];
        cells = { n1: vals(n1r), egt: vals(egtr), n2: vals(n2r), ff: vals(ffr) };
        msgBox = h.msg;
        synBox = h.syn;
        h.pages.textContent = '';
        PAGES.forEach((name) => {
            const b = el('button', 'b7-pg', name);
            b.type = 'button';
            b.dataset.page = name;
            b.addEventListener('click', () => {
                page = name;
                if (B.ui.snd) B.ui.snd.click();
                render();
            });
            h.pages.append(b);
        });
        h.syn.addEventListener('click', () => {
            page = PAGES[(PAGES.indexOf(page) + 1) % PAGES.length];
            render();
        });
        h.syn.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); h.syn.click(); }
        });
        h.syn.tabIndex = 0;
        h.syn.setAttribute('role', 'button');
        const ack = (kind) => {
            if (B.ui.snd) B.ui.snd.click();
            B.sys.ack(kind);
            render();
        };
        h.warn.addEventListener('click', () => ack('warn'));
        h.caut.addEventListener('click', () => ack('caut'));
        h.steps.textContent = '';
        stepEls = STEPS.map((step) => {
            const li = el('li');
            li.append(el('span', 'b7-tick', ''), el('span', '', step.t));
            h.steps.append(li);
            return li;
        });
        render();
    };

    eicas.render = render;
})(window);
