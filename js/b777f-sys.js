// 777F 頂板：系統狀態和互鎖。教學示意，不是飛機資料，也不是 FCOM。
// 1 倍速的秒數接近實機：ADIRU 對準 8 分鐘、APU 60 秒、發動機到慢車約 50 秒。
// 4 倍和 10 倍由頁面把 dt 放大，這裡不要再縮短。
(function (root) {
    'use strict';

    const B = root.B777F;
    const U = B.ui;
    const el = U.el;
    const sys = B.sys = {};

    const ALIGN_S = 8 * 60;
    const APU_S = 60;
    const START_S = 50;
    const ZONES = ['MAIN', 'FWD', 'AFT'];
    sys.cargoZones = ZONES;

    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const approach = (v, to, rate, dt) => (v < to ? Math.min(to, v + rate * dt) : Math.max(to, v - rate * dt));

    let st = null;
    let built = false;
    let quietDerive = false;
    const refs = { cap: {}, knob: {}, lever: {}, light: {}, guard: {}, lamp: {}, lcd: {}, gauge: {}, fire: {}, fuel: {} };

    Object.defineProperty(sys, 'state', { get: () => st });
    sys.power = () => !!(st && (st.buses.stby || st.buses.main));
    sys.aligned = () => !!(st && st.adiruP >= 1 && st.sel.adiru !== 'OFF');
    sys.navOK = () => !!(st && st.adiruP >= 1 && st.sel.adiru === 'NAV');

    function toast(text) { if (text) B.toast(text); }
    function once(key, text) {
        if (st.said[key]) return;
        st.said[key] = true;
        toast(text);
    }

    function engOff() { return { s: 'off', n1: 0, n2: 0, egt: 20, ff: 0, startValve: false, t: 0 }; }
    function engOn(n1, n2, egt, ff) { return { s: 'run', n1: n1, n2: n2, egt: egt, ff: ff, startValve: false, t: START_S }; }

    function switches() {
        return {
            bat: false,
            busTieL: true, busTieR: true,
            genContL: true, genContR: true,
            backupL: true, backupR: true,
            driveL: false, driveR: false,
            apuGen: true,
            extPri: false, extSec: false,
            cabinUtil: true,
            hydEngL: true, hydElecL: true, hydC1: true, hydC2: true,
            hydAir1: true, hydAir2: true, hydEngR: true, hydElecR: true,
            ratMan: false,
            pumpLFwd: false, pumpLAft: false, pumpRFwd: false, pumpRAft: false,
            pumpCL: false, pumpCR: false,
            xfeed1: false, xfeed2: false, jettL: false, jettR: false,
            packL: true, packR: true, isolL: true, isolR: true,
            bleedL: true, bleedR: true, apuBleed: false,
            pressAuto: true, ofvF: true, ofvA: true, recirc: true, eqCool: true,
            wingAi: true, engAiL: true, engAiR: true,
            winLF: true, winLS: true, winRF: true, winRS: true,
            landN: false, landL: false, landR: false, taxi: false, turnL: false, turnR: false,
            beacon: false, strobe: false, pos: false, logo: false, wingLt: false, wheel: false,
            crewOxy: true, supOxy: false, autostart: true
        };
    }

    function sels() {
        return {
            adiru: 'OFF', emer: 'ARM', seat: 'OFF', stby: 'AUTO',
            apu: 'OFF', eecL: 'NORM', eecR: 'NORM', startL: 'AUTO', startR: 'AUTO',
            fuelL: 'CUTOFF', fuelR: 'CUTOFF', ldg: '0',
            cargoMain: 'NORM', cargoFwd: 'NORM', cargoAft: 'NORM'
        };
    }

    function cargoFresh() {
        return { MAIN: { arm: false, disch: false }, FWD: { arm: false, disch: false }, AFT: { arm: false, disch: false } };
    }

    function base() {
        return {
            scenario: 'cold', phase: 'GND', thrust: 'idle', extAvail: true,
            pb: switches(), sel: sels(),
            eng: [engOff(), engOff()],
            apu: { s: 'off', n: 0, egt: 20, t: 0 },
            adiruP: 0,
            hyd: { L: 0, C: 0, R: 0 },
            fuel: { L: 26000, C: 18000, R: 26000 },
            bleed: { L: 0, R: 0 },
            buses: { acL: false, acR: false, main: false, stby: false, genL: false, genR: false, apu: false, extPri: false, extSec: false, batOnly: false },
            cargo: cargoFresh(),
            ratOut: false, ratAuto: false,
            ldgAlt: 0,
            flash: { fire: 0 },
            said: {},
            msg: { warn: [], caut: [], memo: [] },
            seenWarn: '', seenCaut: '', ackWarn: '', ackCaut: '',
            mwWarn: false, mwCaut: false, beep: false,
            t: 0
        };
    }

    const LIGHTS = {
        landN: 1, landL: 1, landR: 1, taxi: 1, turnL: 1, turnR: 1,
        beacon: 1, strobe: 1, pos: 1, logo: 1, wingLt: 1, wheel: 1
    };

    const SIDE = [
        { i: 0, name: '左', fuel: 'fuelL', start: 'startL', fire: 'fireL', bottle: 'bottleL', gen: 'genContL', drive: 'driveL', bleedKey: 'L', pumpA: 'pumpLFwd', pumpB: 'pumpLAft', tank: 'L' },
        { i: 1, name: '右', fuel: 'fuelR', start: 'startR', fire: 'fireR', bottle: 'bottleR', gen: 'genContR', drive: 'driveR', bleedKey: 'R', pumpA: 'pumpRFwd', pumpB: 'pumpRAft', tank: 'R' }
    ];

    function sidePress(i) {
        const s = SIDE[i];
        if (!st.buses.main) return false;
        return (st.pb[s.pumpA] || st.pb[s.pumpB]) && st.fuel[s.tank] > 0;
    }
    function fuelPress(i) {
        if (sidePress(i)) return true;
        if ((st.pb.xfeed1 || st.pb.xfeed2) && sidePress(i ? 0 : 1)) return true;
        return false;
    }
    sys.fuelPress = fuelPress;

    function computeBuses() {
        const genL = !!(st.pb.genContL && !st.pb.driveL && !st.pb.fireL && st.eng[0].n2 >= 50);
        const genR = !!(st.pb.genContR && !st.pb.driveR && !st.pb.fireR && st.eng[1].n2 >= 50);
        const apuG = !!(st.pb.apuGen && st.apu.s === 'run' && !st.pb.fireApu);
        const extPri = !!(st.pb.extPri && st.extAvail);
        const extSec = !!(st.pb.extSec && st.extAvail);
        const left = genL || extPri || apuG;
        const right = genR || extSec || apuG;
        let acL;
        let acR;
        if (st.pb.busTieL && st.pb.busTieR) acL = acR = left || right;
        else {
            acL = left || (!!st.pb.busTieL && right);
            acR = right || (!!st.pb.busTieR && left);
        }
        const main = !!(acL || acR);
        const stby = st.sel.stby === 'BAT' ? !!st.pb.bat : (!!st.pb.bat || main);
        st.buses = {
            acL: !!acL, acR: !!acR, main: main, stby: stby,
            genL: genL, genR: genR, apu: apuG, extPri: extPri, extSec: extSec,
            batOnly: !!st.pb.bat && !main
        };
    }

    function computeBleed() {
        const apu = st.apu.s === 'run' && st.pb.apuBleed && !st.pb.fireApu;
        const lEng = st.eng[0].s === 'run' && st.pb.bleedL && !st.pb.fireL;
        const rEng = st.eng[1].s === 'run' && st.pb.bleedR && !st.pb.fireR;
        let L = lEng ? 42 : 0;
        let R = rEng ? 42 : 0;
        const share = st.pb.isolL && st.pb.isolR;
        if (apu && share) { L = Math.max(L, 36); R = Math.max(R, 36); }
        else if (apu && st.pb.isolL) L = Math.max(L, 36);
        else if (apu && st.pb.isolR) R = Math.max(R, 36);
        if (share) {
            const m = Math.max(L, R);
            if (m >= 25) { L = m; R = m; }
        }
        if (st.pb.fireL) L = 0;
        if (st.pb.fireR) R = 0;
        st.bleed.L = L;
        st.bleed.R = R;
    }

    function targets(i) {
        let n1 = 22;
        if (st.thrust === 'cruise') n1 = 85;
        else if (st.thrust === 'approach') n1 = 55;
        return {
            n1: n1,
            n2: 63 + (n1 - 22) * 0.27,
            egt: 440 + (n1 - 22) * 3.6,
            ff: 680 + (n1 - 22) * 92
        };
    }

    function startBlocker(i) {
        const s = SIDE[i];
        if (!sys.power()) return '沒有電，啟動不了。';
        if (!st.pb.autostart) return '自動啟動是關的。這一頁不會改成讓你自己等 N2。';
        if (st.pb[s.fire]) return '火警開關拉出，這側不能啟動。';
        if (!fuelPress(i)) return '這側沒有燃油壓力。先打開這側的主油箱泵。';
        if (st.bleed[s.bleedKey] < 25) return '沒有引氣。先讓 APU 運轉並打開 APU BLEED，或用另一台已運轉發動機的引氣。';
        return '';
    }

    function maybeLight(i) {
        const s = SIDE[i];
        const e = st.eng[i];
        if (!e.startValve || st.sel[s.fuel] !== 'RUN') return;
        if (e.s === 'run' || e.s === 'start') return;
        const why = startBlocker(i);
        if (why) { toast(why); return; }
        e.s = 'start';
        e.t = 0;
        once('start' + i, s.name + '發動機自動啟動，會自己帶到慢車。');
    }

    function openStart(i) {
        computeBuses();
        computeBleed();
        const s = SIDE[i];
        const e = st.eng[i];
        if (e.s === 'run') { toast(s.name + '發動機已經在運轉。'); return; }
        if (st.pb[s.fire]) { toast('火警開關拉出，這側不能啟動。'); return; }
        if (!st.pb.autostart) { toast('自動啟動是關的。這一頁不會改成讓你自己等 N2。'); return; }
        if (!sys.power()) { toast('沒有電，啟動氣閥打不開。'); return; }
        e.startValve = true;
        if (e.s === 'off' || e.s === 'down') e.s = 'valve';
        toast(s.name + '啟動選擇彈回 AUTO，啟動氣閥保持開到慢車。燃油開關推到 RUN 就會自動點火。');
        maybeLight(i);
    }

    function setFuel(i, v) {
        computeBuses();
        computeBleed();
        const s = SIDE[i];
        const e = st.eng[i];
        if (st.pb[s.fire]) {
            st.sel[s.fuel] = 'CUTOFF';
            e.startValve = false;
            toast('火警開關拉出，這側燃油被切斷。');
            return;
        }
        if (v !== 'RUN') {
            st.sel[s.fuel] = 'CUTOFF';
            e.startValve = false;
            e.ff = 0;
            if (e.s === 'run' || e.s === 'start' || e.s === 'valve') e.s = e.n2 > 1 ? 'down' : 'off';
            toast(s.name + '燃油開關 CUTOFF。');
            return;
        }
        st.sel[s.fuel] = 'RUN';
        if (!e.startValve && e.s !== 'run') toast('燃油開關在 RUN。啟動氣閥還沒開，先把啟動選擇扳到 START。');
        else maybeLight(i);
    }

    function startApu() {
        const a = st.apu;
        if (st.pb.fireApu) { st.sel.apu = 'OFF'; toast('APU 火警開關拉出，不能啟動。'); return; }
        if (st.pb.bottleApu) { st.sel.apu = 'OFF'; toast('APU 滅火瓶已經放過，不能再啟動。'); return; }
        if (!st.pb.bat && !st.buses.main) { st.sel.apu = 'OFF'; toast('沒有電，APU 啟動不了。先開電池或接上外部電源。'); return; }
        if (a.s === 'run') { toast('APU 已經可用。'); return; }
        a.s = 'start';
        toast('APU 啟動中，1 倍速約 60 秒後可用。');
    }

    function killEng(i) {
        const s = SIDE[i];
        const e = st.eng[i];
        st.sel[s.fuel] = 'CUTOFF';
        e.startValve = false;
        e.ff = 0;
        if (e.s === 'run' || e.s === 'start' || e.s === 'valve') e.s = e.n2 > 1 ? 'down' : 'off';
    }

    function collect() {
        const warn = [];
        const caut = [];
        const memo = [];
        const test = st.flash.fire > st.t;
        if (test) {
            warn.push({ t: 'FIRE TEST' });
        }
        if (st.pb.fireL) warn.push({ t: 'ENG L FIRE HANDLE' });
        if (st.pb.fireR) warn.push({ t: 'ENG R FIRE HANDLE' });
        if (st.pb.fireApu) warn.push({ t: 'APU FIRE HANDLE' });
        if (st.phase === 'AIR' && !st.buses.main) warn.push({ t: 'ELEC MAIN LOSS' });
        if (st.pb.bottleL) caut.push({ t: 'ENG L BOTTLE' });
        if (st.pb.bottleR) caut.push({ t: 'ENG R BOTTLE' });
        if (st.pb.bottleApu) caut.push({ t: 'APU BOTTLE' });
        ZONES.forEach((z) => {
            if (st.cargo[z].disch) caut.push({ t: z + ' CARGO BOTTLE' });
            else if (st.cargo[z].arm) memo.push({ t: z + ' CARGO ARMED' });
        });
        SIDE.forEach((s) => {
            const e = st.eng[s.i];
            if ((e.s === 'run' || e.s === 'start') && st.sel[s.fuel] === 'RUN' && !fuelPress(s.i)) caut.push({ t: 'FUEL ' + s.bleedKey + ' PRESS' });
        });
        if (st.eng[0].s === 'run' && st.hyd.L < 400) caut.push({ t: 'HYD L PRESS' });
        if (st.eng[1].s === 'run' && st.hyd.R < 400) caut.push({ t: 'HYD R PRESS' });
        if ((st.eng[0].s === 'run' || st.eng[1].s === 'run') && st.hyd.C < 400) caut.push({ t: 'HYD C PRESS' });
        if (!st.pb.autostart) caut.push({ t: 'AUTOSTART OFF' });
        if (st.buses.extPri) memo.push({ t: 'EXT PWR PRI ON' });
        if (st.buses.extSec) memo.push({ t: 'EXT PWR SEC ON' });
        if (st.apu.s === 'start') memo.push({ t: 'APU START' });
        if (st.apu.s === 'run') memo.push({ t: 'APU RUNNING' });
        if (st.buses.batOnly) memo.push({ t: 'BATTERY ONLY' });
        if (st.sel.seat === 'ON') memo.push({ t: 'SEAT BELTS ON' });
        if (st.ratOut) memo.push({ t: 'RAT DEPLOYED' });
        if (st.eng[0].startValve) memo.push({ t: 'ENG L START VALVE' });
        if (st.eng[1].startValve) memo.push({ t: 'ENG R START VALVE' });
        if (st.sel.eecL === 'ALTN' || st.sel.eecR === 'ALTN') memo.push({ t: 'EEC ALTN' });
        if (st.sel.startL === 'CON' || st.sel.startR === 'CON') memo.push({ t: 'IGNITION CON' });
        if (st.sel.adiru !== 'OFF' && st.adiruP < 1 && sys.power()) {
            const min = Math.max(1, Math.ceil((1 - st.adiruP) * 8));
            memo.push({ t: 'ADIRU ALIGN  ' + min + ' MIN' });
        }
        if (st.pb.jettL || st.pb.jettR) memo.push({ t: 'FUEL JETTISON' });
        return { warn: warn, caut: caut, memo: memo };
    }

    function derive() {
        computeBuses();
        computeBleed();
        if (st.phase === 'AIR' && !st.buses.acL && !st.buses.acR) st.ratAuto = true;
        else st.ratAuto = false;
        if (st.ratAuto || st.pb.ratMan) st.ratOut = true;
        const m = collect();
        const wk = m.warn.map((x) => x.t).join('|');
        const ck = m.caut.map((x) => x.t).join('|');
        if (!quietDerive && wk && wk !== st.seenWarn) st.beep = true;
        st.seenWarn = wk;
        st.seenCaut = ck;
        st.mwWarn = !!(wk && wk !== st.ackWarn);
        st.mwCaut = !!(ck && ck !== st.ackCaut);
        st.msg = m;
    }

    function latched(id) {
        if (id === 'driveL' || id === 'driveR' || id === 'jettL' || id === 'jettR' || id === 'supOxy') return !!st.pb[id];
        if (id === 'ratMan') return !!st.pb.ratMan;
        return false;
    }

    sys.apply = function (name) {
        const next = base();
        next.scenario = name;
        if (name === 'cruise' || name === 'approach') {
            const appr = name === 'approach';
            next.phase = 'AIR';
            next.thrust = appr ? 'approach' : 'cruise';
            next.extAvail = false;
            next.pb.bat = true;
            next.pb.pumpLFwd = next.pb.pumpLAft = next.pb.pumpRFwd = next.pb.pumpRAft = true;
            next.pb.pumpCL = next.pb.pumpCR = true;
            next.pb.beacon = true;
            next.pb.strobe = true;
            next.pb.pos = true;
            next.sel.fuelL = next.sel.fuelR = 'RUN';
            next.sel.adiru = 'NAV';
            next.adiruP = 1;
            next.sel.seat = appr ? 'ON' : 'OFF';
            next.sel.ldg = appr ? '2000' : '0';
            next.ldgAlt = appr ? 2000 : 0;
            const n1 = appr ? 55 : 85;
            const tgN2 = 63 + (n1 - 22) * 0.27;
            const tgE = 440 + (n1 - 22) * 3.6;
            const tgF = 680 + (n1 - 22) * 92;
            next.eng = [engOn(n1, tgN2, tgE, tgF), engOn(n1, tgN2, tgE, tgF)];
            next.hyd = { L: 3000, C: 3000, R: 3000 };
        }
        st = next;
        quietDerive = true;
        derive();
        quietDerive = false;
        st.ackWarn = st.seenWarn;
        st.ackCaut = st.seenCaut;
        st.mwWarn = false;
        st.mwCaut = false;
        st.beep = false;
        resetGuards();
        refresh();
    };

    sys.step = function (dt) {
        if (!st || !(dt > 0)) return;
        st.t += dt;

        SIDE.forEach((s) => { if (st.pb[s.fire]) killEng(s.i); });
        if (st.pb.fireApu && (st.apu.s === 'start' || st.apu.s === 'run')) {
            st.apu.s = 'down';
            st.pb.apuBleed = false;
            st.sel.apu = 'OFF';
        }

        const a = st.apu;
        if (st.sel.apu === 'OFF' && (a.s === 'start' || a.s === 'run')) a.s = 'down';
        if (a.s === 'start') {
            a.t += dt;
            a.n = clamp(a.t / APU_S, 0, 1) * 100;
            a.egt = 40 + a.n * 4.2;
            if (a.t >= APU_S) {
                a.s = 'run';
                a.n = 100;
                a.t = APU_S;
                a.egt = 420;
                once('apuAvail', st.pb.apuGen ? 'APU 可用，發電機接上。' : 'APU 可用。把 APU GEN 打開才會供電。');
            }
        } else if (a.s === 'run') {
            a.n = 100;
            a.egt = approach(a.egt, st.pb.apuBleed ? 480 : 390, 30, dt);
        } else if (a.s === 'down') {
            a.t = Math.max(0, a.t - dt * (APU_S / 20));
            a.n = Math.max(0, (a.t / APU_S) * 100);
            a.egt = Math.max(20, a.egt - 28 * dt);
            if (a.t <= 0) { a.s = 'off'; a.n = 0; a.egt = Math.max(20, a.egt); }
        } else a.egt = Math.max(20, a.egt - 20 * dt);

        computeBuses();
        computeBleed();

        if (st.phase === 'AIR' && !st.buses.main && !st.said.rat && (st.ratAuto || (!st.buses.acL && !st.buses.acR))) {
            /* toast after derive sets ratOut; flagged here once power is already gone */
        }

        SIDE.forEach((s) => {
            const e = st.eng[s.i];
            // valve 代表啟動氣閥已開、還在等燃油開關。CUTOFF 時不要在這裡關閥。
            if ((e.s === 'run' || e.s === 'start') && st.sel[s.fuel] !== 'RUN' && !st.pb[s.fire]) {
                e.startValve = false;
                e.s = e.n2 > 1 ? 'down' : 'off';
            }
            if (e.s === 'valve' && st.sel[s.fuel] === 'RUN' && !startBlocker(s.i)) {
                e.s = 'start';
                e.t = Math.max(0, e.t);
                once('start' + s.i, s.name + '發動機自動啟動，會自己帶到慢車。');
            }
            if (e.s === 'start') {
                const bleedOk = st.bleed[s.bleedKey] >= 25;
                const fuelOk = fuelPress(s.i);
                if (!bleedOk || !fuelOk || !st.pb.autostart) {
                    const key = 'hold' + s.i;
                    if (!st.said[key]) {
                        st.said[key] = true;
                        toast(!st.pb.autostart ? '自動啟動關了，啟動先停著。這一頁不提供手動等 N2。' : (!bleedOk ? '引氣不夠，啟動先停著。' : '燃油壓力不夠，啟動先停著。'));
                    }
                } else {
                    st.said['hold' + s.i] = false;
                    e.t += dt;
                    const pr = clamp(e.t / START_S, 0, 1);
                    e.n2 = 63 * pr;
                    e.n1 = 22 * pr * pr;
                    e.egt = pr < 0.62 ? 30 + 760 * (pr / 0.62) : 790 - ((pr - 0.62) / 0.38) * 350;
                    e.ff = pr > 0.22 ? 280 + 420 * pr : 0;
                    if (e.t >= START_S) {
                        e.s = 'run';
                        e.startValve = false;
                        e.n2 = 63;
                        e.n1 = 22;
                        e.egt = 440;
                        e.ff = 680;
                        e.t = START_S;
                        st.said['idle' + s.i] = false;
                        once('idle' + s.i, s.name + '發動機已到慢車。');
                    }
                }
            } else if (e.s === 'run') {
                if (!fuelPress(s.i)) {
                    e.s = 'down';
                    e.ff = 0;
                    once('flame' + s.i, s.name + '發動機沒有燃油壓力，停車了。');
                } else {
                    const tg = targets(s.i);
                    e.n1 = approach(e.n1, tg.n1, 6, dt);
                    e.n2 = approach(e.n2, tg.n2, 4, dt);
                    e.egt = approach(e.egt, tg.egt, 35, dt);
                    e.ff = approach(e.ff, tg.ff, 700, dt);
                }
            } else if (e.s === 'down') {
                e.n2 = Math.max(0, e.n2 - (63 / 18) * dt);
                e.n1 = Math.max(0, e.n1 - (30 / 12) * dt);
                e.egt = Math.max(20, e.egt - 22 * dt);
                e.ff = 0;
                e.startValve = false;
                if (e.n2 < 0.4 && e.n1 < 0.4) { e.s = 'off'; e.n1 = 0; e.n2 = 0; e.t = 0; }
            } else {
                e.ff = 0;
                e.egt = Math.max(20, e.egt - 15 * dt);
            }
            if (e.s === 'run' || e.s === 'start') {
                const burn = Math.max(0, e.ff) / 3600 * dt;
                st.fuel[s.tank] = Math.max(0, st.fuel[s.tank] - burn);
            }
        });

        if (st.apu.s === 'run' || st.apu.s === 'start') st.fuel.L = Math.max(0, st.fuel.L - (90 / 3600) * dt);
        if (st.pb.jettL && st.pb.pumpCL && st.fuel.C > 0 && st.buses.main) st.fuel.C = Math.max(0, st.fuel.C - 20 * dt);
        if (st.pb.jettR && st.pb.pumpCR && st.fuel.C > 0 && st.buses.main) st.fuel.C = Math.max(0, st.fuel.C - 20 * dt);

        const lSrc = (st.pb.hydEngL && st.eng[0].s === 'run' && !st.pb.fireL) || (st.pb.hydElecL && st.buses.main);
        const rSrc = (st.pb.hydEngR && st.eng[1].s === 'run' && !st.pb.fireR) || (st.pb.hydElecR && st.buses.main);
        const bleedAny = st.bleed.L >= 20 || st.bleed.R >= 20;
        const cPumps = (st.pb.hydC1 && st.buses.main) || (st.pb.hydC2 && st.buses.main) || ((st.pb.hydAir1 || st.pb.hydAir2) && bleedAny);
        st.hyd.L = approach(st.hyd.L, lSrc ? 3000 : 0, 4000, dt);
        st.hyd.R = approach(st.hyd.R, rSrc ? 3000 : 0, 4000, dt);
        st.hyd.C = approach(st.hyd.C, cPumps ? 3000 : (st.ratOut ? 2200 : 0), 4000, dt);

        if (st.sel.adiru === 'OFF') st.adiruP = 0;
        else if (sys.power() && st.adiruP < 1) {
            const was = st.adiruP;
            st.adiruP = Math.min(1, st.adiruP + dt / ALIGN_S);
            if (was < 1 && st.adiruP >= 1) {
                toast(st.sel.adiru === 'NAV' ? 'ADIRU 對準完成，導航可用。' : 'ADIRU 對準完成。要導航的話把開關撥到 NAV。');
            }
        }

        const wasRat = st.ratOut;
        derive();
        if (!wasRat && st.ratOut && st.ratAuto) once('rat', '兩邊主電源都沒了，RAT 自動放出，中央液壓帶飛控。');
    };

    function setSel(id, v) {
        if (!st) return;
        if (id === 'apu') {
            if (v === 'START') { st.sel.apu = 'ON'; startApu(); }
            else {
                st.sel.apu = v;
                if (v === 'OFF' && (st.apu.s === 'start' || st.apu.s === 'run')) {
                    st.apu.s = 'down';
                    toast('APU 關閉中。');
                }
            }
            derive(); refresh(); return;
        }
        if (id === 'startL' || id === 'startR') {
            const i = id === 'startL' ? 0 : 1;
            if (v === 'START') { st.sel[id] = 'AUTO'; openStart(i); }
            else st.sel[id] = v;
            derive(); refresh(); return;
        }
        if (id === 'fuelL' || id === 'fuelR') {
            setFuel(id === 'fuelL' ? 0 : 1, v);
            derive(); refresh(); return;
        }
        if (id === 'adiru') {
            st.sel.adiru = v;
            if (v === 'OFF') { st.adiruP = 0; toast('ADIRU 關閉，對準進度清除。'); }
            else if (!sys.power()) toast('沒有電，ADIRU 不會開始對準。先開電池或接上電源。');
            else if (st.adiruP >= 1 && v === 'NAV') toast('ADIRU 已對準，導航可用。');
            else if (st.adiruP >= 1) toast('ADIRU 已對準。撥到 NAV 才算導航可用。');
            else toast('ADIRU 開始對準，1 倍速約 8 分鐘。');
            derive(); refresh(); return;
        }
        if (id === 'ldg') {
            st.sel.ldg = v;
            st.ldgAlt = Number(v) || 0;
            derive(); refresh(); return;
        }
        if (LIGHTS[id]) {
            st.pb[id] = v === 'ON';
            derive(); refresh(); return;
        }
        if (st.sel[id] !== undefined) st.sel[id] = v;
        derive(); refresh();
    }
    sys.setSel = setSel;

    function press(id) {
        if (!st) return;
        if (id === 'extPri' || id === 'extSec') {
            if (!st.extAvail) { toast(st.phase === 'AIR' ? '空中沒有外部電源。' : '現在沒有外部電源。'); return; }
            st.pb[id] = !st.pb[id];
            const which = id === 'extPri' ? '主外部電源' : '次外部電源';
            toast(st.pb[id] ? which + ' ON。' : which + '已斷開。');
            derive(); refresh(); return;
        }
        if (id === 'driveL' || id === 'driveR') {
            if (st.pb[id]) { toast('DRIVE 已經斷開，這頁不能再接上。'); return; }
            st.pb[id] = true;
            toast((id === 'driveL' ? '左' : '右') + '發電機驅動已斷開。');
            derive(); refresh(); return;
        }
        if (id === 'ratMan') {
            if (st.pb.ratMan) { toast('RAT 已經放出，這頁不能收回。'); return; }
            st.pb.ratMan = true;
            st.ratOut = true;
            toast('RAT 手動放出。空中兩邊主電源都沒了時也會自己放出，中央液壓帶飛控。');
            derive(); refresh(); return;
        }
        if (id === 'fireTest') {
            st.flash.fire = st.t + 4;
            toast('火警測試：發動機、APU 和貨艙的火警燈會亮幾秒。');
            derive(); refresh(); return;
        }
        if (id.indexOf('arm') === 0 && ZONES.indexOf(id.slice(3)) >= 0) {
            const z = id.slice(3);
            const c = st.cargo[z];
            if (c.disch) { toast(z + ' 滅火瓶已經放出。'); return; }
            c.arm = !c.arm;
            toast(c.arm ? z + ' 貨艙火警已 ARM。接著才能 DISCH。' : z + ' 貨艙火警 ARM 取消。');
            derive(); refresh(); return;
        }
        if (id.indexOf('disch') === 0 && ZONES.indexOf(id.slice(5)) >= 0) {
            const z = id.slice(5);
            const c = st.cargo[z];
            if (c.disch) { toast(z + ' 貨艙滅火瓶已經放完。'); return; }
            if (!c.arm) { toast('先把 ' + z + ' 貨艙火警 ARM，才能 DISCH。'); return; }
            c.disch = true;
            toast(z + ' 貨艙滅火瓶已放出。');
            derive(); refresh(); return;
        }
        if (id === 'jettL' || id === 'jettR') {
            st.pb[id] = !st.pb[id];
            if (st.pb[id]) toast('放油嘴打開。這一頁只從有油的中央油箱往外放，而且要那一側的超控泵在轉。');
            derive(); refresh(); return;
        }
        if (st.pb[id] === undefined) return;
        st.pb[id] = !st.pb[id];
        if (id === 'bat') toast(st.pb.bat ? '電池 ON，待命電來了。' : '電池 OFF。沒有別的電源時，燈和 EICAS 會滅掉。');
        if (id === 'autostart' && !st.pb.autostart) toast('自動啟動關掉了。這一頁的發動機啟動不會改成手動等 N2。');
        if (id === 'apuBleed' && st.pb.apuBleed) toast('APU 引氣打開。隔離閥在 AUTO 時，兩邊啟動都能用到這股氣。');
        if (id === 'apuGen' && !st.pb.apuGen) toast('APU GEN 關掉，發電機不會接上匯流排。');
        derive(); refresh();
    }
    sys.press = press;

    sys.firePull = function (which) {
        if (!st) return;
        const map = { L: SIDE[0], R: SIDE[1] };
        if (which === 'APU') {
            if (st.pb.fireApu) {
                if (st.pb.bottleApu) { toast('滅火瓶已經放出，APU 火警開關不能復位。'); return; }
                st.pb.fireApu = false;
                toast('APU 火警開關已復位。');
                derive(); refresh(); return;
            }
            st.pb.fireApu = true;
            st.pb.apuBleed = false;
            st.sel.apu = 'OFF';
            if (st.apu.s === 'start' || st.apu.s === 'run') st.apu.s = 'down';
            toast('APU 火警開關拉出：APU 停車，並切斷燃油和引氣。轉動才放滅火瓶。');
            derive(); refresh(); return;
        }
        const s = map[which];
        if (!s) return;
        if (st.pb[s.fire]) {
            if (st.pb[s.bottle]) { toast('滅火瓶已經放出，火警開關不能復位。'); return; }
            st.pb[s.fire] = false;
            toast(s.name + '發動機火警開關已復位。');
            derive(); refresh(); return;
        }
        st.pb[s.fire] = true;
        killEng(s.i);
        toast(s.name + '發動機火警開關拉出：停車，並切斷燃油、液壓和引氣。轉動才放滅火瓶。');
        derive(); refresh();
    };

    sys.fireTurn = function (which) {
        if (!st) return;
        const pulled = which === 'APU' ? st.pb.fireApu : st.pb[which === 'L' ? 'fireL' : 'fireR'];
        const key = which === 'APU' ? 'bottleApu' : (which === 'L' ? 'bottleL' : 'bottleR');
        if (!pulled) { toast('要先拉出火警開關，再轉動放滅火瓶。'); return; }
        if (st.pb[key]) { toast('這側的滅火瓶已經放完。'); return; }
        st.pb[key] = true;
        toast('滅火瓶已放出，火警開關不能再復位。');
        derive(); refresh();
    };

    sys.ack = function (kind) {
        if (!st) return;
        if (kind === 'warn') { st.ackWarn = st.seenWarn; st.mwWarn = false; }
        else { st.ackCaut = st.seenCaut; st.mwCaut = false; }
        refresh();
    };
    sys.takeBeep = function () {
        if (!st || !st.beep) return false;
        st.beep = false;
        return true;
    };
    sys.hydNormal = function () {
        if (!st) return false;
        const p = st.pb;
        return p.hydEngL && p.hydElecL && p.hydC1 && p.hydC2 && p.hydAir1 && p.hydAir2 && p.hydEngR && p.hydElecR;
    };

    // ---------- 畫面 ----------
    const W = 1600;
    const H = 1224;

    function resetGuards() {
        if (!built) return;
        for (const id in refs.guard) refs.guard[id].setOpen(latched(id));
    }

    function refresh() {
        if (!built || !st) return;
        const pw = sys.power();
        for (const id in refs.cap) {
            const w = refs.cap[id];
            const r = w.lit(st) || [false, false];
            if (w.top) w.top.set(pw && !!r[0], false);
            if (w.bot) w.bot.set(pw && !!r[1], false);
            let pressed = !!st.pb[id];
            if (id.indexOf('arm') === 0 && st.cargo[id.slice(3)]) pressed = st.cargo[id.slice(3)].arm;
            if (id.indexOf('disch') === 0 && st.cargo[id.slice(5)]) pressed = st.cargo[id.slice(5)].disch;
            const name = (w.btn.dataset.id || id);
            w.btn.setAttribute('aria-pressed', String(pressed));
            const engr = w.el.querySelector('.b7-engr');
            const label = engr ? engr.textContent.replace(/\s+/g, ' ') : name;
            w.btn.setAttribute('aria-label', label + (pressed ? '，目前作動' : '，目前未作動'));
        }
        for (const id in refs.guard) if (latched(id) && !refs.guard[id].isOpen()) refs.guard[id].setOpen(true);
        for (const id in refs.knob) refs.knob[id].set(st.sel[id]);
        for (const id in refs.lever) refs.lever[id].set(st.sel[id]);
        for (const id in refs.light) refs.light[id].set(st.pb[id] ? 'ON' : 'OFF');
        if (refs.lamp.onBat) refs.lamp.onBat.set(pw && st.buses.batOnly, false);
        if (refs.lamp.apu) refs.lamp.apu.set(pw && st.apu.s === 'run', false);
        if (refs.lamp.svL) refs.lamp.svL.set(pw && st.eng[0].startValve, false);
        if (refs.lamp.svR) refs.lamp.svR.set(pw && st.eng[1].startValve, false);
        if (refs.lcd.adiru) {
            let t = '';
            if (pw) {
                if (st.sel.adiru === 'OFF') t = 'OFF';
                else if (st.adiruP >= 1) t = st.sel.adiru === 'NAV' ? 'NAV' : 'ALIGN';
                else t = Math.round(st.adiruP * 100) + '%';
            }
            refs.lcd.adiru.textContent = t;
        }
        if (refs.lcd.ldg) refs.lcd.ldg.textContent = pw ? String(st.ldgAlt) : '';
        if (refs.gauge.crew) {
            const n = refs.gauge.crew.querySelector('b');
            const on = pw && st.pb.crewOxy;
            n.textContent = on ? '1650' : '----';
            refs.gauge.crew.classList.toggle('ok', on);
        }
        ['L', 'R', 'APU'].forEach((w) => {
            const f = refs.fire[w];
            if (!f) return;
            const pulled = w === 'APU' ? st.pb.fireApu : st.pb[w === 'L' ? 'fireL' : 'fireR'];
            const test = st.flash.fire > st.t;
            f.btn.classList.toggle('out', !!pulled);
            f.lamp.set(pw && (pulled || test), false);
            f.btn.setAttribute('aria-pressed', String(!!pulled));
            f.btn.setAttribute('aria-label', (w === 'APU' ? 'APU' : (w === 'L' ? '左發動機' : '右發動機')) + '火警開關，' + (pulled ? '已拉出，再按一次可復位' : '推入，按一下拉出'));
        });
        if (refs.fuel.L) refs.fuel.L.set(st.sel.fuelL);
        if (refs.fuel.R) refs.fuel.R.set(st.sel.fuelR);
    }
    sys.refresh = refresh;

    function build(host) {
        host.textContent = '';
        const wrap = el('div', 'b7-scroll');
        const box = el('div', 'b7-box');
        const stage = el('div', 'b7-stage');
        stage.style.width = W + 'px';
        stage.style.height = H + 'px';
        stage.setAttribute('role', 'group');
        stage.setAttribute('aria-label', '777F 頂板');
        box.append(stage);
        wrap.append(box);

        const defs = U.svgEl('svg', { class: 'b7-defs', width: '0', height: '0', 'aria-hidden': 'true' });
        const dd = U.svgEl('defs', {}, defs);
        const grad = (id, x2, y2, stops) => {
            const g = U.svgEl('linearGradient', { id: id, x1: '0', y1: '0', x2: x2, y2: y2 }, dd);
            stops.forEach((s) => U.svgEl('stop', { offset: s[0], 'stop-color': s[1] }, g));
        };
        grad('b7Chrome', '0', '1', [['0', '#f5f7f8'], ['0.42', '#c5ccd1'], ['1', '#6e767e']]);
        grad('b7ChromeSide', '1', '1', [['0', '#8b949c'], ['0.5', '#e7ebed'], ['1', '#5c656d']]);
        stage.append(defs);

        function panel(x, y, w, h) {
            const d = el('div', 'b7-pn');
            d.style.cssText = 'left:' + x + 'px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px';
            stage.append(d);
            return d;
        }
        function at(node, x, y, cls) {
            node.classList.add('b7-at');
            if (cls) cls.split(/\s+/).forEach((c) => { if (c) node.classList.add(c); });
            node.style.left = x + 'px';
            node.style.top = y + 'px';
            stage.append(node);
            return node;
        }
        function ttl(text, x, y) { return at(el('div', 'b7-ttl', text), x, y); }
        function bar(x, y, w) {
            const d = el('div', 'b7-bar');
            d.style.cssText = 'left:' + x + 'px;top:' + y + 'px;width:' + w + 'px';
            stage.append(d);
        }
        const F = ['FAULT', 'amber'];
        const OFF = ['OFF', 'white'];
        const ONW = ['ON', 'white'];

        function cap(id, label, x, y, top, bot, lit, opt) {
            const w = U.cap({ id: id, label: label, top: top, bot: bot }, (pid) => { U.snd.click(); press(pid); });
            w.lit = lit;
            refs.cap[id] = w;
            at(w.el, x, y);
            if (opt && opt.guard) refs.guard[id] = U.guard(w, label.replace(/\n/g, ' '), opt.guard === 'metal', () => latched(id), opt.swing);
            return w;
        }
        function addKnob(id, label, opts, angles, x, y, extra) {
            const w = U.knob(Object.assign({ id: id, label: label, opts: opts, angles: angles }, extra || {}), (pid, v) => { U.snd.click(); setSel(pid, v); });
            refs.knob[id] = w;
            at(w.el, x, y);
            return w;
        }
        function addLever(id, label, opts, x, y) {
            const w = U.lever({ id: id, label: label, opts: opts }, (pid, v) => { U.snd.click(); setSel(pid, v); });
            refs.lever[id] = w;
            at(w.el, x, y);
            return w;
        }
        function ind(text, x, y) {
            const d = el('div', 'b7-ind');
            const a = U.ann(text, 'white');
            d.append(a);
            at(d, x, y);
            return a;
        }

        panel(8, 8, 392, 216);
        panel(408, 8, 760, 216);
        panel(1176, 8, 416, 216);
        panel(8, 232, 980, 320);
        panel(996, 232, 596, 320);
        panel(8, 560, 1584, 112);
        panel(8, 680, 1008, 316);
        panel(1024, 680, 568, 316);
        panel(8, 1004, 760, 212);
        panel(776, 1004, 220, 212);
        panel(1004, 1004, 588, 212);

        // 左前：ADIRU、緊急燈、隨附人員安全帶和氧氣。讀數放在旋鈕旁，不蓋住安全帶撥桿。
        ttl('ADIRU', 100, 20);
        addKnob('adiru', '', ['OFF', 'ALIGN', 'NAV'], [-70, 0, 70], 100, 82);
        const lcdA = el('div', 'b7-lcd', '');
        refs.lcd.adiru = at(lcdA, 196, 148);
        ttl('ON BAT', 210, 36);
        refs.lamp.onBat = ind('ON BAT', 210, 64);
        ttl('EMER LIGHTS', 310, 20);
        addKnob('emer', '', ['OFF', 'ARM', 'ON'], [-70, 0, 70], 310, 82);
        addLever('seat', 'SEAT BELTS', ['OFF', 'ON'], 78, 176);
        const gCrew = el('div', 'b7-gauge');
        gCrew.append(el('span', 'b7-engr b7-gauge-l', 'CREW OXY'), el('b', '', '----'), el('i', '', 'PSI'));
        refs.gauge.crew = at(gCrew, 210, 188);
        cap('supOxy', 'SUPNR\nOXYGEN', 318, 176, null, ONW, (s) => [false, !!s.pb.supOxy], { guard: 'red', swing: 'right' });

        // 中上火警
        ttl('FIRE', 788, 22);
        function fireHandle(which, label, x, y) {
            const btn = el('button', 'b7-fire-h');
            btn.type = 'button';
            const lamp = U.ann('FIRE', 'red');
            btn.append(lamp, el('b', '', label));
            btn.addEventListener('click', () => { U.snd.click(); sys.firePull(which); });
            at(btn, x, y);
            const turn = el('button', 'b7-turn', 'TURN');
            turn.type = 'button';
            turn.setAttribute('aria-label', label + ' 轉動放滅火瓶');
            turn.addEventListener('click', () => { U.snd.click(); sys.fireTurn(which); });
            at(turn, x, y + 78);
            refs.fire[which] = { btn: btn, lamp: lamp, turn: turn };
        }
        fireHandle('L', 'ENG L', 530, 92);
        fireHandle('APU', 'APU', 760, 92);
        fireHandle('R', 'ENG R', 990, 92);
        cap('fireTest', 'TEST', 1110, 92, null, ['TEST', 'white'], (s) => [false, s.flash.fire > s.t]);

        // 貨艙火警。DISCH 護蓋往右掀，不蓋住上面的 ARM。
        ttl('CARGO FIRE', 1384, 22);
        [['MAIN', 1260], ['FWD', 1384], ['AFT', 1508]].forEach((pair) => {
            const z = pair[0];
            const x = pair[1];
            cap('arm' + z, z, x, 90, ['FIRE', 'amber'], ['ARMED', 'white'], (s) => [s.flash.fire > s.t, s.cargo[z].arm]);
            cap('disch' + z, 'DISCH', x, 166, null, ['DISCH', 'white'], (s) => [false, s.cargo[z].disch], { guard: 'red', swing: 'right' });
        });

        // 電氣
        ttl('ELECTRICAL', 90, 246);
        bar(48, 364, 860);
        cap('bat', 'BATTERY', 70, 300, null, OFF, (s) => [false, !s.pb.bat]);
        addKnob('stby', 'STBY PWR', ['AUTO', 'BAT'], [-50, 50], 230, 300);
        cap('busTieL', 'L BUS TIE\nAUTO', 420, 300, null, ['ISLN', 'white'], (s) => [false, !s.pb.busTieL]);
        cap('busTieR', 'R BUS TIE\nAUTO', 580, 300, null, ['ISLN', 'white'], (s) => [false, !s.pb.busTieR]);
        function genLit(side) {
            return (s) => {
                const on = s.pb[side === 'L' ? 'genContL' : 'genContR'];
                const gen = side === 'L' ? s.buses.genL : s.buses.genR;
                const n2 = s.eng[side === 'L' ? 0 : 1].n2;
                return [on && n2 >= 50 && !gen, !on];
            };
        }
        cap('genContL', 'L GEN\nCONT', 70, 416, F, OFF, genLit('L'));
        cap('genContR', 'R GEN\nCONT', 220, 416, F, OFF, genLit('R'));
        cap('backupL', 'L BACKUP\nGEN', 390, 416, F, OFF, (s) => [false, !s.pb.backupL]);
        cap('backupR', 'R BACKUP\nGEN', 560, 416, F, OFF, (s) => [false, !s.pb.backupR]);
        cap('apuGen', 'APU GEN', 740, 416, F, OFF, (s) => [s.pb.apuGen && s.apu.s === 'run' && !s.buses.apu, !s.pb.apuGen]);
        cap('driveL', 'L DRIVE\nDISC', 70, 500, null, ['DISC', 'white'], (s) => [false, !!s.pb.driveL], { guard: 'metal', swing: 'right' });
        cap('driveR', 'R DRIVE\nDISC', 230, 500, null, ['DISC', 'white'], (s) => [false, !!s.pb.driveR], { guard: 'metal', swing: 'right' });
        cap('extPri', 'EXT PWR\nPRIMARY', 440, 500, ['AVAIL', 'white'], ONW, (s) => [s.extAvail && !s.pb.extPri, !!(s.pb.extPri && s.extAvail)]);
        cap('extSec', 'EXT PWR\nSECONDARY', 620, 500, ['AVAIL', 'white'], ONW, (s) => [s.extAvail && !s.pb.extSec, !!(s.pb.extSec && s.extAvail)]);
        cap('cabinUtil', 'CABIN\nUTILITY', 820, 500, null, OFF, (s) => [false, !s.pb.cabinUtil]);

        // 液壓。RAT 護蓋往左掀，不蓋住上面的 R ELEC DEMAND。
        ttl('HYDRAULIC', 1088, 246);
        bar(1044, 352, 500);
        function engHyd(id, engi, psiKey) {
            return (s) => {
                const on = s.pb[id];
                const src = on && s.eng[engi].s === 'run' && !(engi === 0 ? s.pb.fireL : s.pb.fireR);
                return [src && s.hyd[psiKey] < 200, !on];
            };
        }
        function elecHyd(id, psiKey) {
            return (s) => {
                const on = s.pb[id];
                return [on && s.buses.main && s.hyd[psiKey] < 200, !on];
            };
        }
        cap('hydEngL', 'L ENG\nPUMP', 1088, 304, F, OFF, engHyd('hydEngL', 0, 'L'));
        cap('hydC1', 'C1 ELEC\nPRIMARY', 1248, 304, F, OFF, elecHyd('hydC1', 'C'));
        cap('hydC2', 'C2 ELEC\nPRIMARY', 1408, 304, F, OFF, elecHyd('hydC2', 'C'));
        cap('hydEngR', 'R ENG\nPUMP', 1532, 304, F, OFF, engHyd('hydEngR', 1, 'R'));
        cap('hydElecL', 'L ELEC\nDEMAND', 1088, 404, F, OFF, elecHyd('hydElecL', 'L'));
        cap('hydAir1', 'C1 AIR\nDEMAND', 1248, 404, F, OFF, (s) => {
            const bleed = s.bleed.L >= 20 || s.bleed.R >= 20;
            return [s.pb.hydAir1 && bleed && s.hyd.C < 200, !s.pb.hydAir1];
        });
        cap('hydAir2', 'C2 AIR\nDEMAND', 1408, 404, F, OFF, (s) => {
            const bleed = s.bleed.L >= 20 || s.bleed.R >= 20;
            return [s.pb.hydAir2 && bleed && s.hyd.C < 200, !s.pb.hydAir2];
        });
        cap('hydElecR', 'R ELEC\nDEMAND', 1532, 404, F, OFF, elecHyd('hydElecR', 'R'));
        cap('ratMan', 'RAT', 1532, 490, null, ONW, (s) => [false, !!s.ratOut], { guard: 'red', swing: 'left' });

        // 燃油。放油嘴護蓋往右掀，並收在面板裡。
        ttl('FUEL', 70, 574);
        bar(40, 626, 1480);
        function mainPump(id, side) {
            return (s) => {
                const on = s.pb[id];
                const qty = s.fuel[side];
                const run = on && s.buses.main && qty > 0;
                return [on && !run, !on];
            };
        }
        function ctrPump(id) {
            return (s) => {
                const on = s.pb[id];
                const run = on && s.buses.main && s.fuel.C > 0;
                return [on && !run, !on];
            };
        }
        cap('pumpLFwd', 'L FWD', 80, 626, F, OFF, mainPump('pumpLFwd', 'L'));
        cap('pumpLAft', 'L AFT', 230, 626, F, OFF, mainPump('pumpLAft', 'L'));
        cap('pumpCL', 'CTR L\nOVRD', 400, 626, F, OFF, ctrPump('pumpCL'));
        cap('xfeed1', 'X FEED\nFWD', 570, 626, null, ONW, (s) => [false, !!s.pb.xfeed1]);
        cap('xfeed2', 'X FEED\nAFT', 740, 626, null, ONW, (s) => [false, !!s.pb.xfeed2]);
        cap('pumpCR', 'CTR R\nOVRD', 910, 626, F, OFF, ctrPump('pumpCR'));
        cap('pumpRFwd', 'R FWD', 1080, 626, F, OFF, mainPump('pumpRFwd', 'R'));
        cap('pumpRAft', 'R AFT', 1230, 626, F, OFF, mainPump('pumpRAft', 'R'));
        cap('jettL', 'L JETT\nNOZZLE', 1360, 626, null, ONW, (s) => [false, !!s.pb.jettL], { guard: 'red', swing: 'right' });
        cap('jettR', 'R JETT\nNOZZLE', 1496, 626, null, ONW, (s) => [false, !!s.pb.jettR], { guard: 'red', swing: 'right' });

        // 空氣、貨艙溫度和增壓。旋鈕在上，燈帽分兩列，避免疊在一起。
        ttl('AIR CONDITIONING', 140, 694);
        addKnob('cargoMain', 'MAIN', ['COLD', 'NORM', 'WARM'], [-60, 0, 60], 160, 762);
        addKnob('cargoFwd', 'FWD', ['COLD', 'NORM', 'WARM'], [-60, 0, 60], 310, 762);
        addKnob('cargoAft', 'AFT', ['COLD', 'NORM', 'WARM'], [-60, 0, 60], 460, 762);
        addKnob('ldg', 'LDG ALT', ['0', '1000', '2000', '4000', '8000'], [-80, -40, 0, 40, 80], 700, 762);
        const lcdL = el('div', 'b7-lcd', '');
        refs.lcd.ldg = at(lcdL, 820, 762);
        cap('packL', 'L PACK\nAUTO', 80, 864, F, OFF, (s) => [false, !s.pb.packL]);
        cap('packR', 'R PACK\nAUTO', 200, 864, F, OFF, (s) => [false, !s.pb.packR]);
        cap('isolL', 'L ISOL\nAUTO', 320, 864, null, OFF, (s) => [false, !s.pb.isolL]);
        cap('isolR', 'R ISOL\nAUTO', 440, 864, null, OFF, (s) => [false, !s.pb.isolR]);
        cap('recirc', 'RECIRC', 580, 864, null, OFF, (s) => [false, !s.pb.recirc]);
        cap('eqCool', 'EQUIP\nCOOL', 720, 864, null, ['OVRD', 'white'], (s) => [false, !s.pb.eqCool]);
        cap('bleedL', 'L ENG\nBLEED', 80, 948, F, OFF, (s) => [s.pb.bleedL && s.pb.fireL, !s.pb.bleedL]);
        cap('bleedR', 'R ENG\nBLEED', 200, 948, F, OFF, (s) => [s.pb.bleedR && s.pb.fireR, !s.pb.bleedR]);
        cap('apuBleed', 'APU\nBLEED', 320, 948, null, ONW, (s) => [false, !!s.pb.apuBleed]);
        cap('pressAuto', 'PRESS\nAUTO', 460, 948, null, ['MAN', 'white'], (s) => [false, !s.pb.pressAuto]);
        cap('ofvF', 'FWD\nOFV', 600, 948, null, ['MAN', 'white'], (s) => [false, !s.pb.ofvF]);
        cap('ofvA', 'AFT\nOFV', 740, 948, null, ['MAN', 'white'], (s) => [false, !s.pb.ofvA]);

        // 防冰和窗熱，跟空調的旋鈕列、燈帽列對齊。
        ttl('ANTI-ICE', 1160, 694);
        cap('wingAi', 'WING\nAUTO', 1140, 762, F, OFF, (s) => [false, !s.pb.wingAi]);
        cap('engAiL', 'L ENG\nAUTO', 1300, 762, F, OFF, (s) => [false, !s.pb.engAiL]);
        cap('engAiR', 'R ENG\nAUTO', 1460, 762, F, OFF, (s) => [false, !s.pb.engAiR]);
        ttl('WINDOW HEAT', 1280, 876);
        cap('winLF', 'L FWD', 1120, 948, null, OFF, (s) => [false, !s.pb.winLF]);
        cap('winLS', 'L SIDE', 1260, 948, null, OFF, (s) => [false, !s.pb.winLS]);
        cap('winRF', 'R FWD', 1400, 948, null, OFF, (s) => [false, !s.pb.winRF]);
        cap('winRS', 'R SIDE', 1536, 948, null, OFF, (s) => [false, !s.pb.winRS]);

        // 燈光、APU、發動機
        ttl('EXTERIOR LIGHTS', 120, 1018);
        addLever('landN', 'NOSE', ['OFF', 'ON'], 70, 1074);
        addLever('landL', 'LEFT LDG', ['OFF', 'ON'], 190, 1074);
        addLever('landR', 'RIGHT LDG', ['OFF', 'ON'], 310, 1074);
        addLever('taxi', 'TAXI', ['OFF', 'ON'], 430, 1074);
        addLever('turnL', 'TURN L', ['OFF', 'ON'], 550, 1074);
        addLever('turnR', 'TURN R', ['OFF', 'ON'], 670, 1074);
        addLever('beacon', 'BEACON', ['OFF', 'ON'], 70, 1158);
        addLever('strobe', 'STROBE', ['OFF', 'ON'], 190, 1158);
        addLever('pos', 'POSITION', ['OFF', 'ON'], 310, 1158);
        addLever('logo', 'LOGO', ['OFF', 'ON'], 430, 1158);
        addLever('wingLt', 'WING', ['OFF', 'ON'], 550, 1158);
        addLever('wheel', 'WHEEL WELL', ['OFF', 'ON'], 670, 1158);
        Object.keys(LIGHTS).forEach((id) => {
            refs.light[id] = refs.lever[id];
            delete refs.lever[id];
        });

        ttl('APU', 886, 1018);
        addKnob('apu', '', ['OFF', 'ON', 'START'], [-70, 0, 70], 886, 1086);
        refs.lamp.apu = ind('AVAIL', 886, 1170);

        ttl('ENGINE', 1120, 1018);
        addKnob('eecL', 'L EEC', ['NORM', 'ALTN'], [-50, 50], 1108, 1086);
        addKnob('eecR', 'R EEC', ['NORM', 'ALTN'], [-50, 50], 1248, 1086);
        addKnob('startL', 'L START', ['START', 'AUTO', 'CON'], [-70, 0, 70], 1396, 1086, { spring: 'START' });
        addKnob('startR', 'R START', ['START', 'AUTO', 'CON'], [-70, 0, 70], 1524, 1086, { spring: 'START' });
        cap('autostart', 'AUTOSTART', 1108, 1178, null, OFF, (s) => [false, !s.pb.autostart]);
        refs.lamp.svL = ind('VALVE', 1396, 1178);
        refs.lamp.svR = ind('VALVE', 1524, 1178);

        const ped = el('div', 'b7-ped');
        ped.setAttribute('role', 'group');
        ped.setAttribute('aria-label', '油門台燃油開關');
        ped.append(el('div', 'b7-ped-title', 'FUEL CONTROL'));
        const row = el('div', 'b7-ped-row');
        ['L', 'R'].forEach((side) => {
            const key = side === 'L' ? 'fuelL' : 'fuelR';
            const w = U.fuelLever(side, (v) => { U.snd.click(); setSel(key, v); });
            refs.fuel[side] = w;
            row.append(w.el);
        });
        ped.append(row);
        host.append(wrap, ped);

        const fit = () => {
            const w = wrap.clientWidth;
            if (w < 40) return;
            const sc = Math.max(0.82, Math.min(1, w / W));
            stage.style.transform = 'scale(' + sc + ')';
            box.style.width = (W * sc) + 'px';
            box.style.height = (H * sc) + 'px';
        };
        if (root.ResizeObserver) new root.ResizeObserver(fit).observe(wrap);
        else root.addEventListener('resize', fit);
        fit();
        built = true;
        refresh();
    }
    sys.build = build;
})(window);
