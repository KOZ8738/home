// A320 頁的聲音：全部用 Web Audio 即時合成，不需要任何音檔。
// 瀏覽器規定要使用者點過頁面才能出聲，所以第一次點擊或按鍵之後才會啟動。
(function (root) {
    'use strict';

    const A = root.A320 = root.A320 || {};
    const snd = A.snd = {};

    const AC = root.AudioContext || root.webkitAudioContext;
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

    let ctx = null;
    let master = null;
    let noiseBuf = null;
    let L = null;                 // 常駐的聲音層（引擎、APU、空調…）
    let enabled = true;
    let volume = 0.5;
    let quiet = true;             // 剛換情境時，不要為了狀態跳變響起提示音
    let prev = {};
    let lastTick = 0;
    let nextIgn = 0;
    let prevPh = [];              // 上一次的發動機啟動階段（點著的瞬間要「轟」一聲）
    // APU 啟動中的點火器（APU 只有一個點火器）；沒有 A.sys.engStart（舊版 sys）時發動機啟動中也算
    const apuIgn = (st) => (st.apu.s === 'start' ? 'A' : '') ||
        (A.sys && typeof A.sys.engStart === 'function' ? '' : (st.eng.some((e) => e.s === 'start') ? 'A' : ''));

    // ---------- 偏好 ----------
    try {
        const raw = localStorage.getItem('a320-snd');
        if (raw) {
            const o = JSON.parse(raw);
            if (typeof o.on === 'boolean') enabled = o.on;
            if (typeof o.vol === 'number') volume = clamp(o.vol, 0, 1);
        }
    } catch (e) { /* 無痕模式等情況，用預設值 */ }

    const save = () => { try { localStorage.setItem('a320-snd', JSON.stringify({ on: enabled, vol: volume })); } catch (e) { /* 忽略 */ } };

    snd.supported = !!AC;
    snd.isOn = () => enabled;
    snd.getVolume = () => volume;

    // ---------- 建立音訊環境 ----------
    function ensure() {
        if (ctx || !AC) return ctx;
        ctx = new AC();
        const comp = ctx.createDynamicsCompressor();
        master = ctx.createGain();
        master.gain.value = 0;
        master.connect(comp);
        comp.connect(ctx.destination);
        const len = ctx.sampleRate * 2;
        noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
        const d = noiseBuf.getChannelData(0);
        for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
        buildLayers();
        applyGain(1.2);
        return ctx;
    }

    function applyGain(fade) {
        if (!ctx) return;
        master.gain.cancelScheduledValues(ctx.currentTime);
        master.gain.setTargetAtTime(enabled ? volume * volume : 0, ctx.currentTime, fade || 0.08);
    }

    function unlock() {
        if (!enabled || !AC) return;
        ensure();
        syncRunning();
    }

    // suspend()/resume() 在舊版 Safari 不回傳 Promise，也可能直接丟錯
    function quietly(fn) {
        try { const p = fn(); if (p && p.catch) p.catch(() => {}); } catch (e) { /* 忽略 */ }
    }

    // 常駐的聲音來源（約 14 個）一直在跑，音量是 0 也照樣耗 CPU，所以關掉聲音或分頁在背景時
    // 把整個音訊環境暫停（模擬在背景時也停了，引擎聲不該一直響），回到前景、重新打開聲音時再繼續
    let suspendTimer = 0;
    function syncRunning() {
        if (!ctx) return;
        clearTimeout(suspendTimer);
        const want = enabled && !document.hidden;
        if (want) {
            if (ctx.state === 'suspended') {
                master.gain.cancelScheduledValues(ctx.currentTime);
                master.gain.setValueAtTime(0, ctx.currentTime);
                quietly(() => ctx.resume());
                applyGain(0.3);
            }
        } else if (ctx.state === 'running') {
            // 關掉聲音時先讓音量淡出再暫停；分頁切到背景就直接暫停
            suspendTimer = setTimeout(() => {
                if (!(enabled && !document.hidden) && ctx.state === 'running') quietly(() => ctx.suspend());
            }, document.hidden ? 0 : 300);
        }
    }

    snd.setEnabled = (on) => {
        enabled = !!on;
        save();
        if (enabled) { applyGain(0.4); unlock(); } else if (ctx) { applyGain(0.05); syncRunning(); }
        if (!enabled && root.speechSynthesis) { try { root.speechSynthesis.cancel(); } catch (e) { /* 忽略 */ } }
    };

    snd.setVolume = (v) => {
        volume = clamp(v, 0, 1);
        save();
        applyGain(0.05);
    };

    const live = () => ctx && enabled && ctx.state === 'running';

    // ---------- 小積木 ----------
    function noiseSrc() {
        const s = ctx.createBufferSource();
        s.buffer = noiseBuf;
        s.loop = true;
        s.start(0, Math.random() * 1.5);
        return s;
    }

    function biquad(type, f, q) {
        const b = ctx.createBiquadFilter();
        b.type = type;
        b.frequency.value = f;
        if (q) b.Q.value = q;
        return b;
    }

    function gain(v, to) {
        const g = ctx.createGain();
        g.gain.value = v;
        if (to) g.connect(to);
        return g;
    }

    function osc(type, f) {
        const o = ctx.createOscillator();
        o.type = type;
        o.frequency.value = f;
        o.start();
        return o;
    }

    const set = (param, v, tc) => param.setTargetAtTime(v, ctx.currentTime, tc || 0.15);

    // ---------- 常駐的聲音層 ----------
    function engineLayer(pan) {
        const out = gain(0);
        // 聲道位置（左右發動機）：引擎層、啟動器哨聲、燃燒轟聲都接到這裡
        let bus = master;
        if (ctx.createStereoPanner) {
            bus = ctx.createStereoPanner();
            bus.pan.value = pan;
            bus.connect(master);
        }
        out.connect(bus);
        const lp = biquad('lowpass', 300, 0.7);
        noiseSrc().connect(lp);
        lp.connect(gain(0.9, out));
        const whine = osc('sawtooth', 300);
        const wf = biquad('bandpass', 1800, 2);
        const wg = gain(0);
        whine.connect(wf);
        wf.connect(wg);
        wg.connect(out);
        const rum = osc('triangle', 40);
        rum.connect(gain(0.5, out));
        // 啟動器（空氣渦輪）的尖銳哨聲：只有啟動閥開著時才有，音高跟著 N2 往上爬。
        // 不跟著引擎層的總音量走（N2 很低時引擎層幾乎沒聲音）
        const so = osc('sawtooth', 900);
        const sf = biquad('bandpass', 2600, 5);
        const sg = gain(0, bus);
        so.connect(sf);
        sf.connect(sg);
        // 點著以後燃燒室的低沉轟聲（EGT 越高越響）
        const comb = biquad('lowpass', 140, 0.9);
        noiseSrc().connect(comb);
        const cg = gain(0, bus);
        comb.connect(cg);
        return { out, lp, whine, wg, rum, so, sf, sg, cg };
    }

    function buildLayers() {
        L = { eng: [engineLayer(-0.35), engineLayer(0.35)] };

        // APU
        const apuOut = gain(0, master);
        const a = osc('sawtooth', 120);
        const af = biquad('lowpass', 700, 0.8);
        a.connect(af);
        af.connect(apuOut);
        const an = biquad('bandpass', 900, 0.7);
        noiseSrc().connect(an);
        an.connect(gain(0.6, apuOut));
        L.apu = { out: apuOut, o: a, f: af };

        // 空調（氣流聲）
        const airOut = gain(0, master);
        const airF = biquad('bandpass', 2400, 0.5);
        noiseSrc().connect(airF);
        airF.connect(airOut);
        L.air = { out: airOut };

        // 電子設備的嗡聲
        const humOut = gain(0, master);
        osc('sine', 400).connect(humOut);
        osc('sine', 1200).connect(gain(0.35, humOut));
        L.hum = { out: humOut };

        // 風切聲（在空中和滑跑時）
        const windOut = gain(0, master);
        const windF = biquad('highpass', 900, 0.5);
        noiseSrc().connect(windF);
        windF.connect(windOut);
        L.wind = { out: windOut };

        // 液壓泵
        const pumpOut = gain(0, master);
        const pf = biquad('lowpass', 800, 1);
        osc('sawtooth', 185).connect(pf);
        pf.connect(pumpOut);
        L.pump = { out: pumpOut };
    }

    // ---------- 一次性的聲音 ----------
    function burst(opts) {
        if (!live()) return;
        const t = ctx.currentTime + (opts.at || 0);
        const s = ctx.createBufferSource();
        s.buffer = noiseBuf;
        const f = biquad(opts.type || 'bandpass', opts.f || 1500, opts.q || 1);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(opts.v || 0.3, t + 0.002);
        g.gain.exponentialRampToValueAtTime(0.0001, t + (opts.d || 0.03));
        s.connect(f);
        f.connect(g);
        g.connect(master);
        s.start(t, Math.random() * 1.5, (opts.d || 0.03) + 0.05);
    }

    function tone(f, d, o) {
        if (!live()) return;
        o = o || {};
        const t = ctx.currentTime + (o.at || 0);
        const os = ctx.createOscillator();
        os.type = o.type || 'sine';
        os.frequency.setValueAtTime(f, t);
        if (o.to) os.frequency.exponentialRampToValueAtTime(o.to, t + d);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(o.v || 0.2, t + (o.a || 0.006));
        g.gain.exponentialRampToValueAtTime(0.0001, t + d);
        os.connect(g);
        let last = g;
        if (o.lp) { const lp = biquad('lowpass', o.lp, 0.7); g.connect(lp); last = lp; }
        last.connect(master);
        os.start(t);
        os.stop(t + d + 0.05);
    }

    snd.click = () => { burst({ f: 2200, q: 0.9, v: 0.32, d: 0.025 }); tone(140, 0.05, { v: 0.16, to: 80 }); };
    snd.clack = () => { burst({ f: 1100, q: 0.8, v: 0.4, d: 0.035 }); burst({ f: 3200, q: 1, v: 0.12, d: 0.012, at: 0.045 }); tone(190, 0.07, { v: 0.2, to: 90 }); };
    snd.flap = () => { burst({ type: 'lowpass', f: 700, v: 0.35, d: 0.07 }); tone(260, 0.09, { v: 0.1, to: 150, type: 'triangle' }); };
    snd.tick = () => {
        if (!live()) return;
        const n = performance.now();
        if (n - lastTick < 22) return;
        lastTick = n;
        burst({ f: 3600, q: 1.4, v: 0.2, d: 0.012 });
    };

    snd.chime = (n) => {
        for (let i = 0; i < (n || 1); i++) {
            tone(880, 0.7, { v: 0.2, at: i * 0.42, a: 0.01 });
            tone(1318, 0.5, { v: 0.08, at: i * 0.42, a: 0.01 });
        }
    };

    // 自動駕駛解除的「衝鋒號」：一次約 1.5 秒（要連續響就由 a320-fault.js 每 1.5 秒叫一次）
    snd.CAVALRY_S = 1.5;
    snd.cavalry = () => {
        const seq = [523, 659, 784, 1047, 784, 1047];
        seq.forEach((f, i) => tone(f, i === 5 ? 0.75 : 0.13, { type: 'sawtooth', v: 0.12, at: i * 0.13, lp: 2600 }));
    };

    // 連續重複鈴聲（CRC，紅色警告）：sec 秒長，a320-fault.js 一段接一段地叫
    snd.CRC_S = 1.1;
    snd.fire = (sec) => {
        const n = Math.floor((sec || 3) / 0.22);
        for (let i = 0; i < n; i++) tone(1850, 0.18, { v: 0.14, at: i * 0.22, a: 0.004, type: 'triangle' });
    };
    snd.crc = () => snd.fire(snd.CRC_S);

    // 三聲提示（triple click）：進場能力降級、部分模式退回，0.5 秒內三下
    snd.tripleClick = () => {
        for (let i = 0; i < 3; i++) {
            burst({ f: 3000, q: 1.2, v: 0.3, d: 0.02, at: i * 0.16 });
            tone(1600, 0.05, { v: 0.12, at: i * 0.16, a: 0.002 });
        }
    };

    // 高度提醒的 C 和弦（C、E、G），sec 秒
    snd.cchord = (sec) => {
        const d = sec || 1.5;
        [523.25, 659.25, 783.99].forEach((f) => tone(f, d, { v: 0.09, a: 0.02 }));
    };

    // ---------- 合成語音（無線電高度報讀、RETARD、MINIMUM……）----------
    // 用瀏覽器的 speechSynthesis（英文聲音）。一次只講一句：講話中又來新的，只留最新的一句排隊，
    // 舊的就跳過（已經晚了，報出來也沒有意義）；排隊超過 1.5 秒也不講了。
    const synth = root.speechSynthesis || null;
    let voice = null;
    let sayBusyUntil = 0;
    let sayPending = null;
    function pickVoice() {
        if (!synth) return;
        const vs = synth.getVoices() || [];
        voice = vs.find((v) => /^en[-_]US/i.test(v.lang)) || vs.find((v) => /^en/i.test(v.lang)) || null;
    }
    if (synth) {
        pickVoice();
        try { synth.addEventListener('voiceschanged', pickVoice); } catch (e) { /* 舊瀏覽器 */ }
    }
    function speakNow(text) {
        const u = new root.SpeechSynthesisUtterance(text);
        u.lang = 'en-US';
        if (voice) u.voice = voice;
        u.rate = 1.15;
        u.pitch = 0.9;
        u.volume = clamp(volume, 0, 1);
        const done = () => { sayBusyUntil = 0; flushSay(); };
        u.onend = done;
        u.onerror = done;
        // 有些瀏覽器不一定會送 end 事件：用估計的長度當保險
        sayBusyUntil = performance.now() + 300 + text.length * 75;
        try { synth.speak(u); } catch (e) { sayBusyUntil = 0; }
    }
    function flushSay() {
        if (!sayPending) return;
        const p = sayPending;
        sayPending = null;
        if (performance.now() - p.at < 1500) speakNow(p.text);
    }
    snd.speechSupported = !!(synth && root.SpeechSynthesisUtterance);
    snd.say = (text) => {
        if (!enabled || !snd.speechSupported || document.hidden) return false;
        if (performance.now() < sayBusyUntil) { sayPending = { text, at: performance.now() }; return true; }
        speakNow(text);
        return true;
    };
    // 估計的長度到了但 end 事件沒來：每次 update 檢查一下排隊的句子
    function pollSay() { if (sayPending && performance.now() >= sayBusyUntil) { sayBusyUntil = 0; flushSay(); } }

    snd.clunk = () => { burst({ type: 'lowpass', f: 400, v: 0.5, d: 0.08 }); tone(90, 0.12, { v: 0.3, to: 55 }); };

    snd.touch = (vs) => {
        const hard = clamp((-vs - 100) / 900, 0, 1);
        burst({ type: 'lowpass', f: 260 + hard * 300, v: 0.45 + hard * 0.35, d: 0.28 });
        tone(70, 0.3, { v: 0.3 + hard * 0.25, to: 40 });
        burst({ f: 1800, q: 0.6, v: 0.18, d: 0.35, at: 0.05 });
    };

    snd.call = (id) => {
        if (id === 'callEmer') { for (let i = 0; i < 3; i++) tone(988, 0.16, { v: 0.2, at: i * 0.2 }); return; }
        snd.chime(id === 'callMech' ? 1 : 2);
    };

    // ---------- 常駐聲音的更新（每 0.1 秒）----------
    snd.update = function (st, F) {
        pollSay();
        if (!st || !live() || !L) { prev = {}; return; }
        const now = ctx.currentTime;
        const pw = !!st.buses.dcbat;
        const air = F && F.phase === 'AIR';
        const thrust = (F && F.thrust) || 0;

        const S = A.sys;
        const info = (i) => (S && typeof S.engStart === 'function' ? S.engStart(i) : null);
        let ignOn = apuIgn(st);
        st.eng.forEach((e, i) => {
            const l = L.eng[i];
            const es = info(i);
            const f = clamp(e.n2 / 90, 0, 1.1);
            const on = e.n2 > 1 ? 1 : 0;
            // 還沒點著（啟動器帶轉、乾轉）時只有空氣聲，點著以後才有燃燒的厚度
            const lit = e.s === 'run' || (es ? es.lit : e.s === 'start' && e.n2 > 25);
            const lev = on * (Math.pow(f, 1.4) * 0.5 * (lit ? 1 : 0.6) + (e.s === 'run' ? thrust * 0.12 : 0));
            set(l.out.gain, lev, 0.2);
            set(l.lp.frequency, 160 + f * 1100 + thrust * 500, 0.25);
            set(l.whine.frequency, 260 + e.n2 * 16, 0.12);
            set(l.wg.gain, on * Math.pow(f, 2.2) * 0.07, 0.2);
            set(l.rum.frequency, 26 + e.n2 * 0.45, 0.2);
            // 啟動器哨聲：啟動閥開著才響，N2 0 → 50 % 音高約 700 → 3700 Hz
            const sv = !!(es && es.startValve);
            set(l.so.frequency, 700 + e.n2 * 60, 0.15);
            set(l.sf.frequency, 1400 + e.n2 * 70, 0.15);
            set(l.sg.gain, sv ? 0.035 + clamp(e.n2 / 50, 0, 1) * 0.025 : 0, sv ? 0.35 : 0.6);
            // 燃燒轟聲：點著之後跟著 EGT，起動中最明顯，到慢車後由引擎層接手
            const starting = !!(es && es.lit && e.s === 'start');
            set(l.cg.gain, starting ? clamp((e.egt - 60) / 550, 0, 1) * 0.16 : 0, 0.4);
            // 點著的瞬間：一聲低沉的「轟」
            const ph = es ? es.phase : '';
            if (!quiet && ph === 'LIGHT' && prevPh[i] !== 'LIGHT' && prevPh[i] !== undefined) {
                burst({ type: 'lowpass', f: 220, v: 0.55, d: 0.7 });
                tone(48, 0.9, { v: 0.32, to: 30, a: 0.05 });
            }
            prevPh[i] = ph;
            if (es && es.ign && es.ign.length > ignOn.length) ignOn = es.ign;
        });

        const apu = st.apu;
        const an = apu.s === 'off' ? 0 : apu.n / 100;
        set(L.apu.out.gain, an > 0.01 ? Math.pow(an, 1.2) * 0.13 : 0, 0.25);
        set(L.apu.o.frequency, 70 + apu.n * 3.4, 0.15);
        set(L.apu.f.frequency, 500 + apu.n * 12, 0.2);

        const packs = (st.pb.pack1 ? 1 : 0) + (st.pb.pack2 ? 1 : 0);
        const flowing = pw && st.air && (st.air.L > 8 || st.air.R > 8);
        set(L.air.out.gain, flowing ? 0.02 + packs * 0.018 : 0, 0.5);
        set(L.hum.out.gain, pw ? 0.012 : 0, 0.3);
        set(L.pump.out.gain, pw && st.pb.hydYel && st.hyd.y > 100 && st.buses.ac2 ? 0.02 : 0, 0.3);

        const ias = (F && F.ias) || 0;
        const moving = air || (F && F.phase === 'ROLL');
        set(L.wind.out.gain, moving ? Math.pow(clamp(ias / 320, 0, 1.2), 3) * 0.07 : 0, 0.3);

        // 點火器的答答聲：只在點火器通電時（發動機：N2 16 % 到 50 %，或手動啟動 MASTER ON 之後；APU 啟動中）。
        // 一個點火器約每 0.5 秒一下；A 和 B 都通電時是兩下
        if (ignOn) {
            if (now > nextIgn) {
                burst({ f: 2600, q: 1.2, v: 0.14, d: 0.015 });
                if (ignOn === 'AB') burst({ f: 2300, q: 1.2, v: 0.12, d: 0.015, at: 0.11 });
                nextIgn = now + 0.45 + Math.random() * 0.15;
            }
        }

        // 狀態改變時才響的提示音（AP 接上沒有聲音；AP／A/THR 斷開的警告聲由 a320-fault.js 的警告迴圈負責）
        const cur = { pw, seat: st.sel.seat, nosmk: st.sel.nosmk };
        if (!quiet && prev.pw !== undefined) {
            if (cur.pw !== prev.pw) snd.clunk();
            if (cur.seat !== prev.seat || cur.nosmk !== prev.nosmk) snd.chime(1);
        }
        prev = cur;
        quiet = false;
    };

    // 換情境或重置時呼叫，下一次 update 不會因為狀態突變而響提示音
    snd.reset = () => {
        quiet = true; prev = {}; prevPh = [];
        sayPending = null; sayBusyUntil = 0;
        if (synth) { try { synth.cancel(); } catch (e) { /* 忽略 */ } }
    };

    // ---------- 按鍵聲：整頁一個監聽 ----------
    function onClick(e) {
        if (!enabled) return;
        const t = e.target;
        if (!t || !t.closest || !t.closest('.ck-wrap')) return;
        unlock();
        const pb = t.closest('.ck-pb-btn');
        if (t.closest('.ck-gcover')) return snd.flap();
        if (t.closest('.ck-lev') || t.closest('.ck-lopt')) return snd.clack();
        if (t.closest('.ck-dk-dial') || t.closest('.ck-dopt')) return snd.tick(), snd.click();
        if (pb) {
            const id = pb.dataset.id || '';
            if (/^fireTest/.test(id)) return snd.fire(3);
            if (/^call/.test(id)) return snd.click(), snd.call(id);
            return snd.click();
        }
        if (t.tagName === 'INPUT') return;
        if (t.closest('.ck-fcu button, .ck-fcu .ck-fcu-btn, .ck-tab, .seg-opt, .btn, .ck-mini2, .ck-opt')) snd.click();
    }

    snd.init = () => {
        document.addEventListener('click', onClick, true);
        document.addEventListener('visibilitychange', syncRunning);
        const first = () => {
            unlock();
            ['pointerdown', 'keydown', 'touchstart'].forEach((ev) => document.removeEventListener(ev, first, true));
        };
        ['pointerdown', 'keydown', 'touchstart'].forEach((ev) => document.addEventListener(ev, first, true));
    };
})(window);
