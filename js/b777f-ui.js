// 777F 模擬頁的畫面零件：燈帽、旋鈕、撥桿、護蓋、油門台燃油開關、提示和兩種聲音。
// 這個檔案只管長相和操作手感。系統邏輯在 b777f-sys.js，EICAS 在 b777f-eicas.js。
(function (root) {
    'use strict';

    const B = root.B777F = root.B777F || {};
    const NS = 'http://www.w3.org/2000/svg';

    const el = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n;
    };
    const svgEl = (tag, attrs, parent) => {
        const n = document.createElementNS(NS, tag);
        for (const k in attrs) n.setAttribute(k, attrs[k]);
        if (parent) parent.appendChild(n);
        return n;
    };

    let toastTimer = 0;
    function toast(text) {
        const doc = root.document;
        if (!doc || !doc.getElementById) return;
        const box = doc.getElementById('b7Toast');
        if (!box) return;
        box.textContent = text;
        box.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => box.classList.remove('show'), 4600);
    }

    // 燈帽上的字：暗的一層永遠在，亮的一層用透明度開關。777 用琥珀色和白色。
    function ann(label, color) {
        const a = el('span', 'b7-ann');
        a.dataset.c = color || 'white';
        a.append(el('span', 'b7-ann-dim', label), el('span', 'b7-ann-lit', label));
        a.firstChild.setAttribute('aria-hidden', 'true');
        a.lastChild.setAttribute('aria-hidden', 'true');
        if (!label) a.classList.add('b7-ann-blank');
        a.set = (on, blink) => {
            a.classList.toggle('on', !!on);
            a.classList.toggle('blink', !!on && !!blink);
        };
        return a;
    }

    // 按下去的燈帽：上面一顆燈、下面一顆燈，名稱刻在上方。
    function cap(def, onPress) {
        const wrap = el('div', 'b7-cap');
        const btn = el('button', 'b7-cap-btn');
        btn.type = 'button';
        btn.dataset.id = def.id;
        const top = ann(def.top ? def.top[0] : '', def.top ? def.top[1] : 'white');
        const bot = ann(def.bot ? def.bot[0] : '', def.bot ? def.bot[1] : 'white');
        btn.append(top, bot);
        btn.addEventListener('click', () => onPress(def.id));
        wrap.append(btn);
        if (def.label) wrap.append(el('span', 'b7-engr', def.label));
        return { el: wrap, btn, top, bot };
    }

    // 護蓋：先掀開才按得到底下的燈帽。metal 用金屬蓋，否則是紅色蓋。
    function guard(widget, label, metal, refuseClose, swing) {
        const g = el('div', 'b7-guard' + (metal ? ' metal' : '') + (swing ? ' b7-swing-' + swing : ''));
        const cover = el('button', 'b7-cover');
        cover.type = 'button';
        const setOpen = (o) => {
            g.classList.toggle('open', !!o);
            cover.setAttribute('aria-expanded', String(!!o));
            cover.setAttribute('aria-label', `${label} 護蓋，${o ? '掀開，點一下蓋上' : '蓋著，點一下掀開'}`);
            widget.btn.tabIndex = o ? 0 : -1;
            widget.el.classList.toggle('b7-guard-open', !!o);
        };
        cover.addEventListener('click', () => {
            const opening = !g.classList.contains('open');
            if (!opening && refuseClose && refuseClose()) {
                toast('這個開關還在作動位置，先復位才能蓋上護蓋。');
                return;
            }
            if (B.ui && B.ui.snd) B.ui.snd.click();
            setOpen(opening);
        });
        widget.btn.replaceWith(g);
        g.append(widget.btn, cover);
        setOpen(false);
        return { setOpen, isOpen: () => g.classList.contains('open'), cover };
    }

    // 旋鈕：金屬鈕頭加指示線。點旋鈕換下一格；spring 代表點一下就去那個會彈回的位置。
    function knob(def, onSet) {
        const n = def.opts.length;
        const ang = def.angles || (n === 2 ? [-42, 42] : [-64, 0, 64]);
        const wrap = el('div', 'b7-knob');
        if (def.label) wrap.append(el('span', 'b7-engr b7-knob-lab', def.label));
        const area = el('div', 'b7-knob-a');
        const ticks = svgEl('svg', { class: 'b7-knob-ticks', viewBox: '-46 -46 92 92', 'aria-hidden': 'true' });
        ang.forEach((a) => {
            const r = a * Math.PI / 180;
            svgEl('line', {
                x1: Math.sin(r) * 20, y1: -Math.cos(r) * 20,
                x2: Math.sin(r) * 25, y2: -Math.cos(r) * 25, class: 'b7-tick'
            }, ticks);
        });
        area.append(ticks);
        const dial = el('button', 'b7-knob-dial');
        dial.type = 'button';
        dial.dataset.id = def.id;
        const sv = svgEl('svg', { viewBox: '-20 -20 40 40', 'aria-hidden': 'true' });
        svgEl('ellipse', { cx: 0, cy: 2.2, rx: 16, ry: 15, class: 'b7-knob-shadow' }, sv);
        const head = svgEl('g', {}, sv);
        svgEl('circle', { cx: 0, cy: 0, r: 16, class: 'b7-knob-side' }, head);
        svgEl('circle', { cx: 0, cy: 0, r: 13.2, class: 'b7-knob-top' }, head);
        svgEl('rect', { x: -1.5, y: -13, width: 3, height: 11, rx: 1, class: 'b7-knob-slot' }, head);
        dial.append(sv);
        area.append(dial);
        let cur = def.opts[0];
        const go = (v) => onSet(def.id, v);
        const next = () => def.opts[(Math.max(0, def.opts.indexOf(cur)) + 1) % n];
        const prev = () => def.opts[(Math.max(0, def.opts.indexOf(cur)) - 1 + n) % n];
        dial.addEventListener('click', () => go(def.spring || next()));
        dial.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); go(def.spring || next()); }
            else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); go(prev()); }
            else if ((e.key === 'Enter' || e.key === ' ') && def.spring) { e.preventDefault(); go(def.spring); }
        });
        const btns = def.opts.map((o, k) => {
            const bt = el('button', 'b7-dopt', o);
            bt.type = 'button';
            bt.dataset.v = o;
            const r = ang[k] * Math.PI / 180;
            bt.style.left = (46 + Math.sin(r) * 38) + 'px';
            bt.style.top = (46 - Math.cos(r) * 38) + 'px';
            bt.addEventListener('click', () => go(o));
            area.append(bt);
            return bt;
        });
        wrap.append(area);
        return {
            el: wrap,
            dial,
            set(v) {
                cur = def.opts.indexOf(v) >= 0 ? v : def.opts[0];
                const k = Math.max(0, def.opts.indexOf(cur));
                head.setAttribute('transform', `rotate(${ang[k]})`);
                const shown = def.spring && v === def.spring ? def.opts[Math.max(0, def.opts.indexOf(def.home || 'AUTO'))] || cur : cur;
                dial.setAttribute('aria-label', `${(def.label || def.id).replace(/\n/g, ' ')}，目前 ${shown}，點一下${def.spring ? '扳到 ' + def.spring : '換下一格'}`);
                btns.forEach((bt) => {
                    const o = bt.dataset.v === cur;
                    bt.classList.toggle('on', o);
                    bt.setAttribute('aria-pressed', String(o));
                });
            }
        };
    }

    // 撥桿：點桿子換下一格。旁邊的字是刻度，不是一排按鈕。
    function lever(def, onSet) {
        const n = def.opts.length;
        const ys = n === 2 ? [-11, 11] : [-13, 0, 13];
        const wrap = el('div', 'b7-tgl');
        wrap.append(el('span', 'b7-engr', def.label));
        const hit = el('button', 'b7-lev');
        hit.type = 'button';
        hit.dataset.id = def.id;
        const sv = svgEl('svg', { viewBox: '-18 -20 36 40', 'aria-hidden': 'true' });
        svgEl('rect', { x: -8, y: -16, width: 16, height: 32, rx: 3, class: 'b7-lev-slot' }, sv);
        const stem = svgEl('line', { x1: 0, y1: 0, x2: 0, y2: -11, class: 'b7-lev-stem' }, sv);
        const ball = svgEl('circle', { cx: 0, cy: -11, r: 5.2, class: 'b7-lev-ball' }, sv);
        hit.append(sv);
        const marks = el('div', 'b7-marks');
        const markEls = def.opts.map((o) => {
            const m = el('i', '', o);
            marks.append(m);
            return m;
        });
        let cur = def.opts[0];
        const go = (v) => onSet(def.id, v);
        hit.addEventListener('click', () => go(def.opts[(Math.max(0, def.opts.indexOf(cur)) + 1) % n]));
        hit.addEventListener('keydown', (e) => {
            const i = Math.max(0, def.opts.indexOf(cur));
            if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { e.preventDefault(); go(def.opts[(i + 1) % n]); }
            else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { e.preventDefault(); go(def.opts[(i - 1 + n) % n]); }
        });
        wrap.append(hit, marks);
        return {
            el: wrap,
            set(v) {
                cur = def.opts.indexOf(v) >= 0 ? v : def.opts[0];
                const k = Math.max(0, def.opts.indexOf(cur));
                const y = ys[k];
                const mid = n === 3 && k === 1;
                stem.setAttribute('y2', mid ? 0 : y);
                ball.setAttribute('cy', mid ? 0 : y);
                ball.setAttribute('r', mid ? 6.2 : 5.2);
                hit.setAttribute('aria-label', `${def.label.replace(/\n/g, ' ')}，目前 ${cur}，點一下換下一格`);
                markEls.forEach((m, i) => m.classList.toggle('on', i === k));
            }
        };
    }

    // 油門台上的燃油開關：CUTOFF 在下，RUN 在上。可以拖，也可以點兩邊的字。
    function fuelLever(side, onSet) {
        const wrap = el('div', 'b7-fuel cutoff');
        wrap.append(el('div', 'b7-engr b7-fuel-name', side === 'L' ? 'L FUEL CONTROL' : 'R FUEL CONTROL'));
        const run = el('button', 'b7-fuel-pos', 'RUN');
        const slot = el('div', 'b7-fuel-slot');
        const knobB = el('button', 'b7-fuel-knob');
        const cut = el('button', 'b7-fuel-pos b7-cut', 'CUTOFF');
        run.type = 'button';
        cut.type = 'button';
        knobB.type = 'button';
        knobB.append(el('i', 'b7-fuel-line'));
        slot.append(knobB);
        wrap.append(run, slot, cut);
        let val = 'CUTOFF';
        const set = (v) => {
            val = v === 'RUN' ? 'RUN' : 'CUTOFF';
            wrap.classList.toggle('run', val === 'RUN');
            wrap.classList.toggle('cutoff', val !== 'RUN');
            run.setAttribute('aria-pressed', String(val === 'RUN'));
            cut.setAttribute('aria-pressed', String(val !== 'RUN'));
            knobB.setAttribute('aria-label', `${side === 'L' ? '左' : '右'}燃油開關，目前 ${val}。往上或點 RUN 是運轉，往下或點 CUTOFF 是切斷`);
        };
        const go = (v) => { if (v !== val) onSet(v); else set(v); };
        run.addEventListener('click', () => go('RUN'));
        cut.addEventListener('click', () => go('CUTOFF'));
        knobB.addEventListener('click', () => go(val === 'RUN' ? 'CUTOFF' : 'RUN'));
        let drag = null;
        knobB.addEventListener('pointerdown', (e) => {
            drag = { y: e.clientY, id: e.pointerId };
            knobB.setPointerCapture(e.pointerId);
        });
        knobB.addEventListener('pointermove', (e) => {
            if (!drag || e.pointerId !== drag.id) return;
            const dy = e.clientY - drag.y;
            if (dy < -18) { drag.y = e.clientY; go('RUN'); }
            else if (dy > 18) { drag.y = e.clientY; go('CUTOFF'); }
        });
        const end = () => { drag = null; };
        knobB.addEventListener('pointerup', end);
        knobB.addEventListener('pointercancel', end);
        set('CUTOFF');
        return { el: wrap, set };
    }

    // 聲音只有兩種：開關喀嚦，和主警告嗶一聲。不載入音檔。
    const snd = {
        supported: !!(root.AudioContext || root.webkitAudioContext),
        enabled: true,
        volume: 0.6
    };
    let actx = null;
    let master = null;
    let noise = null;

    function prefs() {
        try {
            const raw = root.localStorage && root.localStorage.getItem('b777f-snd');
            if (!raw) return;
            const o = JSON.parse(raw);
            if (typeof o.on === 'boolean') snd.enabled = o.on;
            if (typeof o.vol === 'number') snd.volume = Math.max(0, Math.min(1, o.vol));
        } catch (e) { /* 沒有存取權限時用預設 */ }
    }
    function savePrefs() {
        try {
            if (root.localStorage) root.localStorage.setItem('b777f-snd', JSON.stringify({ on: snd.enabled, vol: snd.volume }));
        } catch (e) { /* 忽略 */ }
    }
    prefs();

    function ensure() {
        const AC = root.AudioContext || root.webkitAudioContext;
        if (actx || !AC) return actx;
        actx = new AC();
        master = actx.createGain();
        master.gain.value = 0;
        const comp = actx.createDynamicsCompressor();
        master.connect(comp);
        comp.connect(actx.destination);
        const len = actx.sampleRate;
        noise = actx.createBuffer(1, len, actx.sampleRate);
        const d = noise.getChannelData(0);
        for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
        applyVol(0.2);
        return actx;
    }
    function applyVol(fade) {
        if (!actx) return;
        const g = snd.enabled ? snd.volume * snd.volume : 0;
        master.gain.cancelScheduledValues(actx.currentTime);
        master.gain.setTargetAtTime(g, actx.currentTime, fade || 0.05);
    }
    function live() { return actx && snd.enabled && actx.state === 'running'; }

    snd.unlock = () => {
        if (!snd.enabled || !snd.supported) return;
        ensure();
        if (actx && actx.state === 'suspended') actx.resume();
    };
    snd.setEnabled = (on) => { snd.enabled = !!on; savePrefs(); if (snd.enabled) snd.unlock(); applyVol(0.08); };
    snd.setVolume = (v) => { snd.volume = Math.max(0, Math.min(1, v)); savePrefs(); applyVol(0.04); };
    snd.isOn = () => snd.enabled;
    snd.getVolume = () => snd.volume;

    snd.click = () => {
        if (!live()) return;
        const t = actx.currentTime;
        const src = actx.createBufferSource();
        src.buffer = noise;
        const f = actx.createBiquadFilter();
        f.type = 'bandpass';
        f.frequency.value = 1900;
        f.Q.value = 0.8;
        const g = actx.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.45, t + 0.004);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.045);
        src.connect(f); f.connect(g); g.connect(master);
        src.start(t, Math.random() * 0.2, 0.06);
        src.stop(t + 0.07);
        const o = actx.createOscillator();
        o.type = 'triangle';
        o.frequency.setValueAtTime(180, t);
        o.frequency.exponentialRampToValueAtTime(70, t + 0.05);
        const og = actx.createGain();
        og.gain.setValueAtTime(0.0001, t);
        og.gain.exponentialRampToValueAtTime(0.2, t + 0.005);
        og.gain.exponentialRampToValueAtTime(0.0001, t + 0.055);
        o.connect(og); og.connect(master);
        o.start(t); o.stop(t + 0.07);
    };

    snd.warn = () => {
        if (!live()) return;
        [0, 0.22].forEach((at) => {
            const t = actx.currentTime + at;
            const o = actx.createOscillator();
            o.type = 'square';
            o.frequency.value = 820;
            const f = actx.createBiquadFilter();
            f.type = 'lowpass';
            f.frequency.value = 1400;
            const g = actx.createGain();
            g.gain.setValueAtTime(0.0001, t);
            g.gain.exponentialRampToValueAtTime(0.18, t + 0.01);
            g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
            o.connect(f); f.connect(g); g.connect(master);
            o.start(t); o.stop(t + 0.18);
        });
    };

    B.ui = { el, svgEl, ann, cap, guard, knob, lever, fuelLever, toast, snd };
    B.toast = toast;
})(window);
