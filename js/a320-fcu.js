// FCU（飛行控制單元）、簡化的飛行模型、PFD 精簡版、平面地圖。
// 座標：以「跑道座標」計算——跑道入口在原點，跑道沿 +x 延伸 1.5 海里，內部航向 090。
// 選別的跑道時，只是把顯示的航向和地圖轉 (跑道航向 − 90) 度；機場標高加在高度上。
// 這是教學示意：風在各高度都一樣、沒有風切，物理量都是簡化的。
// 中央座的推力桿、襟翼、減速板和起落架手柄（LEV）在下面的「操縱桿」段落：推力用一條很簡單的能量式
// （推力／重量 − 阻力／重量 − 爬升角）算速度變化，阻力隨襟翼、起落架、減速板增加；不是完整的飛行模型。
(function (root) {
    'use strict';

    const A = root.A320;
    const U = A.ui;
    const el = U.el, svgEl = U.svgEl;
    const fcu = A.fcu = {};
    const F = fcu.state = {};

    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const approach = (v, to, rate, dt) => (v < to ? Math.min(to, v + rate * dt) : Math.max(to, v - rate * dt));
    const wrap180 = (d) => ((d + 540) % 360) - 180;
    const wrap360 = (d) => ((d % 360) + 360) % 360;
    const D2R = Math.PI / 180;
    const R2D = 180 / Math.PI;
    const pad = (n, w) => String(Math.round(n)).padStart(w, '0');
    const GP_TAN = Math.tan(3 * D2R);
    const LOC_ANT = 1.9;   // 航向台天線位置（跑道盡頭，海里）
    const RWY_HDG = 90;
    const THR_RED = 1500;  // 推力減小高度（離地呎，和 MCDU PERF TAKE OFF 的 THR RED 一樣）

    // ---------- 跑道、天氣、進場設定 ----------
    // 跑道方向和機場標高是近似值，只用來示意，不能拿來導航。
    const RUNWAYS = [
        { id: 'TRN09', name: '教學跑道 09', rwy: '09', hdg: 90, elev: 0 },
        { id: 'RCTP05L', name: '桃園 RCTP 05L', rwy: '05L', hdg: 53, elev: 106 },
        { id: 'RCTP23R', name: '桃園 RCTP 23R', rwy: '23R', hdg: 233, elev: 106 },
        { id: 'RCSS10', name: '松山 RCSS 10', rwy: '10', hdg: 97, elev: 18 },
        { id: 'RCKH09', name: '高雄 RCKH 09', rwy: '09', hdg: 91, elev: 31 },
        { id: 'VHHH07R', name: '香港 VHHH 07R', rwy: '07R', hdg: 73, elev: 28 },
        { id: 'RJTT34R', name: '羽田 RJTT 34R', rwy: '34R', hdg: 337, elev: 21 }
    ];
    // contact：在離地多高時看得到跑道燈（呎）
    const WX = {
        clear: { name: '晴天，能見度 10 公里以上', contact: 1e9 },
        low: { name: '低雲，雲底 300 呎', contact: 300 },
        rvr350: { name: '霧，跑道視程 350 公尺', contact: 110 },
        rvr200: { name: '濃霧，跑道視程 200 公尺', contact: 60 },
        rvr75: { name: '極濃霧，跑道視程 75 公尺', contact: 15 }
    };
    // 各種進場能力的最低高度（離地呎）。CAT 3 DUAL 沒有決斷高，100 呎是警戒高。
    const MINS = { 'CAT 1': 200, 'CAT 2': 100, 'CAT 3 SINGLE': 50, 'CAT 3 DUAL': 100, RNAV: 350 };
    const AUTOLAND = { cross: 20, tail: 10, head: 30 };   // 自動降落風限（節）
    const cfg = fcu.cfg = { rwy: 'TRN09', type: 'ils', wx: 'clear', windDir: 0, windSpd: 0, gust: 0, ilsFail: 'none' };
    fcu.RUNWAYS = RUNWAYS;
    fcu.WX = WX;
    const runway = () => RUNWAYS.find((r) => r.id === cfg.rwy) || RUNWAYS[0];
    const toReal = (h) => wrap360(h + (F.off || 0));
    const toInt = (h) => wrap360(h - (F.off || 0));
    const agl = () => F.alt - (F.elev || 0);
    const LAT_APP = ['LOC*', 'LOC', 'LAND', 'APP NAV'];
    const VERT_APP = ['G/S*', 'G/S', 'LAND', 'FLARE', 'FINAL'];
    const rnav = () => F.apprType === 'rnav';
    // 風：吹來的方向（真實航向）和風速 → 跑道座標下的風向量（節，x 向東、y 向北）
    function windVec() {
        const d = toInt(cfg.windDir) * D2R;
        return { x: -cfg.windSpd * Math.sin(d), y: -cfg.windSpd * Math.cos(d) };
    }
    fcu.windComp = function () {
        const w = windVec();
        return { head: Math.round(-w.x), cross: Math.round(Math.abs(w.y)), from: w.y < 0 ? '左' : '右' };
    };
    // 要飛某個地面航跡時應該對準的航向（扣掉側風造成的偏流）
    function headingForTrack(trk) {
        const tas = Math.max(60, tasFromIas(F.ias, F.alt));
        const w = windVec();
        const cross = w.x * Math.cos(trk * D2R) - w.y * Math.sin(trk * D2R);
        return wrap360(trk + Math.asin(clamp(-cross / tas, -0.5, 0.5)) * R2D);
    }

    // ---------- 大氣 ----------
    function isa(alt) {
        const h = alt * 0.3048;
        let T, p;
        if (h <= 11000) { T = 288.15 - 0.0065 * h; p = Math.pow(T / 288.15, 5.2559); }
        else { T = 216.65; p = 0.22336 * Math.exp(-(h - 11000) / 6341.6); }
        return { T, delta: p };
    }
    // 指示空速當作校正空速（CAS），用可壓縮流公式和標準大氣的靜壓換算馬赫數：
    // qc = p·((1 + 0.2M²)^3.5 − 1)，CAS = a0·√(5·((qc/p0 + 1)^(2/7) − 1))，a0 = 661.47 節。
    // 例如 FL350、M.78 約 263 節（以前用等效空速，會少十幾節）。
    const A0 = 661.47;
    const speedOfSound = (alt) => 38.967 * Math.sqrt(isa(alt).T);
    function machOf(ias, alt) {
        const qc = Math.pow(1 + 0.2 * Math.pow(Math.max(0, ias) / A0, 2), 3.5) - 1;   // qc/p0
        return Math.sqrt(5 * (Math.pow(qc / isa(alt).delta + 1, 2 / 7) - 1));
    }
    function iasFromMach(m, alt) {
        const qc = isa(alt).delta * (Math.pow(1 + 0.2 * m * m, 3.5) - 1);            // qc/p0
        return A0 * Math.sqrt(5 * (Math.pow(qc + 1, 2 / 7) - 1));
    }
    const tasFromIas = (ias, alt) => machOf(ias, alt) * speedOfSound(alt);
    fcu.machOf = machOf;
    fcu.iasFromMach = iasFromMach;

    /* LEV：中央座操縱桿、推力、特性速度 */
    // ---------- 操縱桿與構型 ----------
    // 推力桿角度 TLA（度）：−20 REV MAX、−6 REV IDLE、0 IDLE、25 CL、35 FLX/MCT、45 TOGA（DSC-70-90-20）
    const TLA = { REV: -20, REVI: -6, IDLE: 0, CL: 25, FLX: 35, TOGA: 45 };
    const TLA_STEPS = [TLA.REV, TLA.REVI, TLA.IDLE, TLA.CL, TLA.FLX, TLA.TOGA];
    const near = (v, d) => Math.abs(v - d) <= 0.6;
    const isRev = (v) => v <= -3;
    // 構型索引：0 乾淨、1 CONF 1、2 CONF 1+F、3 CONF 2、4 CONF 3、5 FULL；[縫翼°, 襟翼°]（DSC-27-30-20）
    const SURF = [[0, 0], [18, 0], [18, 10], [22, 15], [22, 20], [27, 35]];
    const CONF_N = ['0', '1', '1+F', '2', '3', 'FULL'];
    const VFE_T = [Infinity, 230, 215, 200, 185, 177];   // PRO-ABN-OVERSPEED 的 VFE
    const VS64 = [148, 126, 117, 112, 110, 106];          // 64 噸時的 1g 失速速度 VS（示意值，依重量開根號換算）
    const ZFW_DEF = 58.0;                                 // 沒在 MCDU INIT B 輸入 ZFW 時假設的零油重（噸）
    const SLAT_RATE = 1.5, FLAP_RATE = 1.4;              // 縫翼、襟翼移動速度（°/秒，兩套液壓都有時）
    const GEAR_UP_T = 11, GEAR_DN_T = 13;                // 起落架收起／放下約幾秒
    const G_KT = 19.07;                                   // 1 g 換算成每秒幾節
    const leverConf = () => [0, F.conf1F ? 2 : 1, 3, 4, 5][F.flapLever || 0];
    // 縫翼、襟翼實際到位的構型（兩個都到了才算）
    function achConf() {
        let k = 0;
        for (let i = 1; i < SURF.length; i++) if (F.slatPos >= SURF[i][0] - 0.5 && F.flapPos >= SURF[i][1] - 0.5) k = i;
        return k;
    }
    function grossWt() {
        const s = A.sys && A.sys.state;
        const fuel = s && s.fuel ? (s.fuel.L + s.fuel.C + s.fuel.R) / 1000 : 0;
        return (typeof F.zfw === 'number' ? F.zfw : ZFW_DEF) + fuel;
    }
    // 特性速度（DSC-22_10-50-20）：VLS＝1.13 VS（起飛，收過一段襟翼前）、1.23 VS、乾淨 1.28 VS；
    // F ≈ 1.2 VS(1+F)、S ≈ 1.235 VS(乾淨)、綠點＝2×重量（噸）＋85，FL200 以上每千呎加 1 節；
    // VFE／VFE NEXT（PRO-ABN-OVERSPEED）；VMAX＝VMO/MMO（350/.82）、VLE（280/.67）、VFE 取最小；
    // VAPP＝VLS（著陸構型）＋max(5, 塔台逆風÷3，最多 15)（DSC-22_30-60-20）
    function speeds() {
        const W = grossWt(), r = Math.sqrt(W / 64);
        const alt = F.alt || 0;
        const hi = Math.max(0, alt - 20000) / 1000;
        const kA = achConf(), kL = leverConf();
        const vs = VS64[kA] * r;
        const fac = kA === 0 ? 1.28 : F.toVls ? 1.13 : 1.23;
        const vls = vs * fac + hi * 1.2 + 6 * (F.sbEff || 0);
        const gd = 2 * W + 85 + hi;
        const vfe = VFE_T[Math.max(kA, kL)];
        const nxt = [1, 3, 4, 5, null][F.flapLever || 0];
        const vfeNext = nxt === null ? null : VFE_T[nxt];
        const gearOut = F.gearPos > 0.001 || F.gearLever === 'DOWN';
        const vle = gearOut ? Math.min(280, iasFromMach(0.67, alt)) : Infinity;
        const vmo = Math.min(350, iasFromMach(0.82, alt));
        const vmax = Math.min(vmo, vle, vfe);
        const kind = vmax === vmo ? 'vmo' : vmax === vle ? 'vle' : 'vfe';
        const vlsLdg = 1.23 * VS64[F.ldgConf3 ? 4 : 5] * r;
        const hw = Math.max(0, fcu.windComp().head);
        const vappC = Math.round(vlsLdg + Math.max(5, Math.min(15, hw / 3)));
        const vapp = typeof F.vappSel === 'number' ? F.vappSel : vappC;
        return {
            W, vs, vls, gd, f: 1.2 * VS64[2] * r, s: 1.235 * VS64[0] * r, vfe, vfeNext, vle, vmo, vmax, kind,
            vlsLdg, vappC, vapp, kA, kL,
            // 高攻角保護速度（正常法則）：α PROT、α FLOOR（在 PROT 和 MAX 之間）、α MAX
            aprot: vs * 1.11 + hi * 1.2, afloor: vs * 1.075 + hi * 1.2, amax: vs * 1.04 + hi * 1.2
        };
    }
    fcu.speeds = speeds;

    // ---------- 推力：N1 限制（CFM56-5B 的示意值；FCOM 沒有 N1 表）----------
    function n1Rating() {
        const a = Math.max(0, F.alt || 0) / 1000;
        const toga = Math.min(100, 89 + a * 0.13);
        const mct = Math.min(toga - 0.5, 86.5 + a * 0.16);
        const cl = Math.min(mct - 0.5, 82 + a * 0.21);
        const oat = isa(F.elev || 0).T - 273.15;   // 機場的外界溫度（這裡用標準大氣）
        // 落地之後（FMS 的 DONE 階段）起飛資料作廢：地面推力限制回到 TOGA
        const landed = (F.phase === 'ROLL' && !F.rto) || (F.phase === 'GND' && !!F.touchdownMsg);
        const flexOk = typeof F.flex === 'number' && F.flex > oat && !landed;
        // FLEX：溫度比外界高才有效（DSC-70-30-40），每高 1 °C 約少 0.13% N1，最多少約 8%，不會低於 CL
        const flx = flexOk ? clamp(toga - (F.flex - oat) * 0.13, Math.max(cl, toga - 8), toga) : mct;
        // 慢車：地面 19.5%；空中隨高度升高，襟翼放下時是進場慢車（DSC-70-20）
        const idle = F.phase !== 'AIR' ? 19.5 : 22 + a * 0.4 + (F.flapLever > 0 ? 3 : 0);
        return { toga, mct, cl, flx, flexOk, oat, idle, rev: 71, revIdle: 21 };
    }
    // 推力桿位置 → N1（手動推力：各檔之間線性內插）
    function leverN1(t, R, onGnd) {
        const mx = F.flxMode ? R.flx : R.mct;
        if (isRev(t)) {
            if (!onGnd) return R.idle;   // 空中反推不會展開
            return t >= TLA.REVI ? R.revIdle : R.revIdle + (R.rev - R.revIdle) * clamp((TLA.REVI - t) / (TLA.REVI - TLA.REV), 0, 1);
        }
        if (t <= 0) return R.idle;
        if (t <= TLA.CL) return R.idle + (R.cl - R.idle) * t / TLA.CL;
        if (t <= TLA.FLX) return R.cl + (mx - R.cl) * (t - TLA.CL) / (TLA.FLX - TLA.CL);
        return mx + (R.toga - mx) * clamp((t - TLA.FLX) / (TLA.TOGA - TLA.FLX), 0, 1);
    }
    // N1 ↔ 推力（佔 TOGA 推力的比例）：推力大約和 (N1 超過慢車的比例)^1.8 成正比
    const fracOf = (n1, R) => Math.pow(clamp((n1 - R.idle) / (R.toga - R.idle), 0, 1.15), 1.8);
    const n1Of = (fr, R) => R.idle + (R.toga - R.idle) * Math.pow(clamp(fr, 0, 1.2), 1 / 1.8);
    // 兩具發動機 TOGA 推力／重量（海平面約 0.35，隨高度和馬赫數遞減）
    function tmaxW() {
        const m = machOf(Math.max(0, F.ias), F.alt);
        return 24 / grossWt() * Math.pow(isa(F.alt).delta, 0.75) * (1 - 0.35 * m + 0.2 * m * m);
    }
    // 實際推力／重量：用發動機現在的 N1（a320-sys.js 的引擎模型）；反推展開時是負的
    function thrustW(R) {
        const e = A.sys.state.eng;
        let s = 0;
        for (let i = 0; i < 2; i++) {
            if (!e[i] || e[i].s !== 'run') continue;
            if (F.rev[i] > 0.5) s -= 0.3 * F.rev[i] * clamp((e[i].n1 - R.revIdle) / (R.rev - R.revIdle), 0.05, 1);
            else s += fracOf(e[i].n1, R);
        }
        return s / 2 * tmaxW();
    }
    // 阻力／重量：乾淨構型的拋物線阻力（綠點速度是最小阻力速度，最大升阻比約 17.5），
    // 加上縫翼、襟翼、起落架、減速板的增量
    function dragW(ias, gd, clean) {
        const v = Math.max(80, ias);
        const base = 0.057 * 0.5 * (Math.pow(v / gd, 2) + Math.pow(gd / v, 2));
        if (clean) return base;
        return base + 0.0004 * F.slatPos + 0.0011 * F.flapPos + 0.02 * F.gearPos + 0.03 * F.sbEff;
    }
    // 給 ECAM：推力限制模式和 N1（DSC-70-30-30：推力桿在兩檔之間時用較高那一檔）
    fcu.thrLimit = function () {
        const R = n1Rating();
        const t = F.tla || [0, 0];
        const mx = Math.max(t[0], t[1]);
        if (t.every(isRev) && F.phase !== 'AIR') return { mode: 'MREV', n1: R.rev };
        const gndTo = F.phase !== 'AIR';
        if (mx > TLA.FLX + 0.6 || F.autoToga) return { mode: 'TOGA', n1: R.toga };
        if (mx > TLA.CL + 0.6 || gndTo) {
            if (F.flxMode || (gndTo && R.flexOk)) return { mode: 'FLX', n1: R.flx, flexT: F.flex };
            return gndTo && mx <= TLA.CL + 0.6 ? { mode: 'TOGA', n1: R.toga } : { mode: 'MCT', n1: R.mct };
        }
        return { mode: 'CL', n1: R.cl };
    };
    fcu.tlaDetent = function (i) {
        const v = (F.tla || [0, 0])[i] || 0;
        if (isRev(v)) return 'REV';
        if (near(v, TLA.IDLE)) return 'IDLE';
        if (near(v, TLA.CL)) return 'CL';
        if (near(v, TLA.FLX)) return F.flxMode ? 'FLX' : 'MCT';
        if (near(v, TLA.TOGA)) return 'TOGA';
        return '';
    };
    fcu.n1Cmd = (i) => (F.n1c ? F.n1c[i] : 19.5);
    /* /LEV */

    // ---------- 情境 ----------
    const ROUTES = {
        cruise: [{ x: 30, y: 20, n: 'ALPHA' }, { x: 90, y: 60, n: 'BRAVO' }, { x: 150, y: 60, n: 'CHARLIE' }],
        cold: [{ x: 22, y: 6, n: 'DEPAR' }, { x: 60, y: 40, n: 'ENRTE' }, { x: 110, y: 40, n: 'FINAL' }],
        ils: []
    };

    fcu.apply = function (name) {
        const base = {
            power: false, phase: 'GND', x: 0.05, y: 0, alt: 0, hdg: 90, ias: 0, vs: 0, bank: 0, pitch: 0,
            ap1: false, ap2: false, athr: false,
            spdMgd: false, spdSel: 220, spdPreset: false, machMode: false, machSel: 0.78,
            hdgMgd: false, hdgSel: 90, hdgPreset: false,
            altSel: 5000, altStep: 100, vsSel: 0, vsPreset: false,
            expedite: false, locArm: false, apprArm: false,
            lat: '', vert: '', holdAlt: 0, thrust: 0, gearDown: true,
            /* LEV */
            // 操縱桿（給 ECAM 和其他程式讀）：襟翼手柄 0–4（0、1、2、3、FULL），conf1F＝1 檔是 1+F；
            // slatPos／flapPos 實際角度（°）；gearLever 'UP'|'DOWN'、gearPos 0（收好）–1（放下鎖住）；
            // spdBrk 減速板手柄 0（RET）–1（FULL），spdArm 地面擾流板預位；sbEff 實際減速板、gndSpl 地面擾流板 0–1；
            // tla 推力桿角度、rev 反推展開 0–1、n1c 每具發動機的 N1 指令
            flapLever: 0, conf1F: false, slatPos: 0, flapPos: 0, slatLock: false, flapConf: '0',
            gearLever: 'DOWN', gearPos: 1, spdBrk: 0, spdArm: false, sbEff: 0, sbLatch: false, gndSpl: 0, gsCmd: 0,
            tla: [0, 0], rev: [0, 0], n1c: [19.5, 19.5],
            // A/THR：athr＝武裝或作動（FCU 燈亮）、athrActive 作動、athrMode FMA 第 1 欄的模式、manThr 武裝時的 MAN 字樣、
            // athrLimited 推力被推力桿限制（AUTO FLT A/THR LIMITED）、lvrMsg 第 3 行（LVR CLB／LVR MCT／LVR ASYM）、
            // thrLk 推力鎖（THR LK，ENG THRUST LOCKED）、aFloor／togaLk（A.FLOOR／TOGA LK）、retard（自動降落 RETARD）
            athrActive: false, athrMode: '', manThr: '', athrLimited: false, lvrMsg: '', lvrClb: false, lvrChT: 0,
            thrLk: false, thrLkN1: null, thrLkTla: null, aFloor: false, togaLk: false, retard: false,
            flxMode: false, autoToga: false, autoTogaT: 0, thrLvrNotSet: false, togaPrev: false, thrRedDone: true,
            toVls: false, vlsT: 99, fmsAppr: false, zfw: null, ldgConf3: false, vappSel: null, v1: null,
            rto: false, toBlocked: false, gearRemind: false, revRemind: false, aoa: 0,
            // gndSplrArm＝spdArm（給 ECAM 的名字）；autoBrk 'OFF'|'LO'|'MED'|'MAX'（AUTO/BRK 鈕）、abActive 自動煞車在煞、
            // abDecel DECEL 燈；parkBrk 停留煞車手柄
            gndSplrArm: false, autoBrk: 'OFF', abActive: false, abDecel: false, abT: 0, parkBrk: false, decelG: 0,
            /* /LEV */
            // 斷開警告（由 a320-fault.js 設定）：AUTO FLT AP OFF（紅）、AP OFF 備忘（紅）、AUTO FLT A/THR OFF、A/THR OFF 備忘（琥珀）
            apOffWarn: false, apOffMemo: false, athrOffWarn: false, athrOffMemo: false,
            route: (ROUTES[name] || []).map((w) => Object.assign({}, w)), wp: 0, trail: [], scenario: name,
            range: 40, touchdownMsg: '', dh: null, mda: null, vr: null, iasTr: 0, fdBank: 0, fdVs: 0,
            off: runway().hdg - 90, elev: runway().elev, apprType: cfg.type, ga: false, gaTrk: 90,
            locOK: true, gsOK: true, failAt: null, failWhat: '', minDone: false, hundredDone: false,
            handFly: false, noAutoland: false, windChk: false, gust: 0, gsKt: 0, vxKt: 0, vyKt: 0, trk: 90,
            // 起飛資料（MCDU PERF TAKE OFF）、推力桿在 TOGA／FLX（toThr）、氣壓基準、巡航高度（MCDU INIT）
            v2: null, flex: null, toThr: '', capFrom: '', crzFl: null,
            baroStd: false, qnh: 1013, transAlt: 11000, transFl: 110,
            // SRS 記住的速度（單發、重飛）、重飛後武裝的 NAV、ALT* 退回 V/S 的確認倒數、沒有 SRS 時 V/S 接上的倒數
            srsMem: null, gaMem: null, navArm: false, navFrom: null, revT: 0, revWhy: '', vsAt: null
        };
        Object.keys(F).forEach((k) => delete F[k]);
        Object.assign(F, base);
        // 各情境的起始狀態都一致：巡航＝襟翼 0、起落架收、推力桿 CL、A/THR 作動；
        // 進場＝CONF 1（S 速度）、起落架收、推力桿 CL；冷艙＝推力桿 IDLE、襟翼 0、起落架放下
        if (name === 'cruise') {
            Object.assign(F, {
                phase: 'AIR', x: -40, y: 0, alt: 35000, hdg: 74, ap1: true, athr: true,
                spdMgd: true, hdgMgd: true, altSel: 35000, holdAlt: 35000, lat: 'NAV', vert: 'ALT CRZ', range: 80,
                crzFl: 350, baroStd: true, tla: [TLA.CL, TLA.CL], gearLever: 'UP', gearPos: 0, gearDown: false
            });
            F.hdgSel = Math.round(toReal(74));
            F.ias = iasFromMach(0.78, 35000);
        } else if (name === 'ils') {
            const a0 = Math.round((F.elev + 3000) / 100) * 100;
            Object.assign(F, {
                phase: 'AIR', x: -14, y: -2.5, alt: a0, hdg: 60, ias: 180, ap1: true, athr: true, spdMgd: true,
                spdSel: 180, altSel: a0, holdAlt: a0, lat: 'HDG', vert: 'ALT', range: 20,
                tla: [TLA.CL, TLA.CL], gearLever: 'UP', gearPos: 0, gearDown: false,
                flapLever: 1, conf1F: false, slatPos: 18, flapPos: 0, flapConf: '1', fmsAppr: true
            });
            F.ias = Math.round(speeds().s);   // CONF 1 的管理速度是 S
            F.spdSel = F.ias;
            F.hdgSel = Math.round(toReal(60)) || 360;
            const rw = runway().rwy;
            F.route = [{ x: -11, y: 0, n: 'CF' + rw }, { x: -6, y: 0, n: 'FF' + rw }];
        } else {
            F.range = 10;
            F.alt = F.elev;
            F.parkBrk = true;   // 冷艙：停留煞車拉著
            F.hdgSel = Math.round(toReal(90)) || 360;
            F.altSel = Math.round((F.elev + 5000) / 100) * 100;
        }
        F.power = A.sys.power();
        // 發動機 N1 直接對到這個情境的推力指令，省得一開始推力不對（只改 N1）
        thrustStep(0);
        try { A.sys.state.eng.forEach((e, i) => { if (e.s === 'run') e.n1 = F.n1c[i]; }); } catch (e) { /* sys 還沒好 */ }
        setupFailure();
        if (fcu.syncEfis) fcu.syncEfis();
        F.power = A.sys.power();
        F.trail = [];
        fcu.invalidate();
    };

    // ---------- 速度目標 ----------
    // V2：MCDU PERF TAKE OFF 輸入的值（沒輸入時 SRS 不會接上；地面上 PFD 的速度目標用 VR＋4 或 150 節示意）。
    const v2Speed = () => F.v2 || (F.vr ? F.vr + 4 : 150);
    // SRS 速度目標（FCOM）：
    // - 起飛：地面 V2，離地後 V2＋10；一具發動機失效時是偵測到失效那一刻的速度，限制在 V2 到 V2＋15
    // - 重飛：SRS GA 接上那一刻的速度和 VAPP 取大的，上限是 VLS＋25（單發 VLS＋15）和 VMAX−5 取小的
    function srsIas() {
        const eng = A.sys.enginesRunning();
        if (F.ga) {
            const lim = speeds();
            return Math.min(Math.max(F.gaMem || 0, lim.vapp), lim.vls + (eng >= 2 ? 25 : 15), lim.vmax - 5);
        }
        if (eng < 2 && F.srsMem !== null && F.srsMem !== undefined) return F.srsMem;
        return v2Speed() + 10;
    }
    // FMS 的進場階段（APPR）：情境一開始就在進場、按了 APPR、或下降中放了襟翼
    const apprPhase = () => F.fmsAppr || F.apprArm || LAT_APP.includes(F.lat) || F.handFly;
    function managedIas() {
        if (F.vert === 'SRS') return srsIas();
        if (apprPhase()) {
            // 進場的管理速度（DSC-22_30-60-20）：目前構型的機動速度，不低於 VAPP——
            // 乾淨＝綠點、CONF 1＝S、CONF 2＝F、CONF 3＝F（著陸構型是 FULL 時）或 VAPP、FULL＝VAPP；
            // 上限是下一個構型的 VFE（FULL 時 VFE−5）
            const sp = speeds();
            const L = F.flapLever || 0;
            let man = L === 0 ? sp.gd : L === 1 ? sp.s : L === 2 ? sp.f : L === 3 ? (F.ldgConf3 ? sp.vapp : sp.f) : sp.vapp;
            man = Math.max(man, sp.vapp);
            const top = sp.vfeNext !== null ? sp.vfeNext : sp.vfe - 5;
            return Math.min(man, top);
        }
        if (F.alt < 10000) return 250;
        return Math.min(280, iasFromMach(0.78, F.alt));
    }
    function usingMach() {
        if (F.spdMgd) return F.alt >= 10000 && iasFromMach(0.78, F.alt) < 280;
        return F.machMode;
    }
    // pfd：PFD 上洋紅色三角形的位置。起飛 SRS 時導引用 V2＋10，但 PFD 的三角形一直在 V2（FCOM）。
    function targetIas(pfd) {
        if (F.phase === 'TO') return v2Speed();   // 地面滾行時速度目標是 V2
        if (F.vert === 'SRS') return pfd && !F.ga ? v2Speed() : srsIas();
        let t;
        if (F.spdMgd) t = managedIas();
        else t = F.machMode ? iasFromMach(F.machSel, F.alt) : F.spdSel;
        if (F.expedite && ['OP CLB', 'OP DES', 'CLB', 'DES'].includes(F.vert)) t = Math.min(300, iasFromMach(0.8, F.alt));
        // 上限：VMAX（VMAX 是 VFE／VLE 時）或 VMAX−5（VMAX 是 VMO/MMO 時）；
        // 下限：管理速度或 A/THR 作動時是 VLS（離地 10 秒內 VLS 還沒算出來，不限制）
        const sp = speeds();
        const hi = sp.kind === 'vmo' ? sp.vmax - 5 : sp.vmax;
        const lo = (F.spdMgd || F.athrActive) && F.phase === 'AIR' && F.vlsT >= 10 ? sp.vls : 100;
        return clamp(t, Math.min(lo, hi), hi);
    }
    fcu.targetIas = targetIas;

    // ---------- 進場幾何 ----------
    const gpAlt = (x) => (F.elev || 0) + 50 + Math.max(0, -x) * 6076 * GP_TAN;
    const locDots = () => (Math.atan2(F.y, LOC_ANT - F.x) * R2D) / 1.25;
    const gsDots = () => {
        const dist = Math.max(0.3, -F.x + 0.1) * 6076;
        const ang = Math.atan2(gpAlt(F.x) - F.alt, dist) * R2D;
        return ang / 0.35;
    };
    const ilsValid = () => F.x > -26 && F.x < 1.5 && Math.abs(F.y) < 9;

    // ---------- 模式判斷 ----------
    const apOn = () => F.ap1 || F.ap2;

    // 給聲音／ECAM 用的事件：window 上的 'a320:fcu'，detail.type 是
    // apOff（detail.voluntary：機長自己斷開）、tripleClick（模式退回，detail.why）、
    // lvrClb（過了推力減小高度）、minimum、hundredAbove、athrOff（detail.voluntary：用 instinctive pb 斷開）、
    // takeoverPb／athrPb（AP、A/THR 已經斷開後再按一次側桿 takeover pb／推力桿按鈕：清除警告）。
    // LEV 另外的事件：athrIdleDisc（離地 50 呎以下／地面收 IDLE 斷開 A/THR，不出警告）、aFloor（A.FLOOR 接上）、
    // lvrClb（每 5 秒一次，detail.msg 'LVR CLB'|'LVR MCT'，detail.caut＝推力桿在 CL 以下，要 MASTER CAUT 閃）——
    // lvrClb 可以 preventDefault()：ECAM 那邊接手單響和 MASTER CAUT，這裡就不自己響。
    function emit(type, detail) {
        try { return root.dispatchEvent(new CustomEvent('a320:fcu', { cancelable: true, detail: Object.assign({ type }, detail || {}) })); } catch (e) { return true; /* 舊瀏覽器沒有 CustomEvent */ }
    }
    // 模式退回時的三聲提示（聲音由 a320-snd.js 的 tripleClick 負責，沒有就不響）
    function tripleClick(why) {
        if (A.snd && A.snd.tripleClick) A.snd.tripleClick();
        emit('tripleClick', { why });
    }
    // 退回 V/S，用目前的垂直速度。confirm：三聲提示等 5 秒，機組在 5 秒內確認（拉 ALT、轉 V/S、推 ALT）就不響
    function revertVs(why, msg, confirm) {
        F.vert = 'V/S'; F.vsSel = clamp(Math.round(F.vs / 100) * 100, -6000, 6000); F.vsPreset = false; F.expedite = false;
        if (confirm) { F.revT = 5; F.revWhy = why; } else tripleClick(why);
        if (msg) A.toast(msg);
    }
    const revConfirmed = () => { F.revT = 0; };

    function checkArmed() {
        // LOC（或 RNAV 的 APP NAV）截獲
        const latOK = rnav() || F.locOK;
        if (F.locArm && !LAT_APP.includes(F.lat) && latOK && ilsValid() && F.x < 0) {
            const lead = 0.3 + 18 * Math.abs(F.vyKt / 3600);
            if (Math.abs(F.y) < lead && Math.abs(wrap180(F.hdg - RWY_HDG)) < 75) {
                F.lat = rnav() ? 'APP NAV' : 'LOC*';
                F.locArm = false;
                F.hdgMgd = false;
                A.toast(rnav() ? 'APP NAV：沿 GPS 算出的最後進場航道飛。' : 'LOC*：截獲航向台');
            }
        }
        if (F.lat === 'LOC*' && Math.abs(F.y) < 0.12 && Math.abs(wrap180(F.trk - RWY_HDG)) < 10) F.lat = 'LOC';
        // G/S（或 RNAV 的 FINAL）截獲：只能由下往上
        if (F.apprArm && ['LOC*', 'LOC', 'APP NAV'].includes(F.lat) && !VERT_APP.includes(F.vert) && (rnav() || F.gsOK)) {
            const delta = F.alt - gpAlt(F.x);
            if (delta >= -35 && delta <= 110 && F.x < -0.5) {
                F.vert = rnav() ? 'FINAL' : 'G/S*';
                F.apprArm = false;
                A.toast(rnav() ? 'FINAL APP：沿 GPS 計算的 3° 下降路徑下降。' : 'G/S*：截獲下滑道');
            }
        }
        if (F.vert === 'G/S*' && Math.abs(F.alt - gpAlt(F.x)) < 20) F.vert = 'G/S';
        // LAND / FLARE（只有 ILS 可以自動降落）
        if ((F.vert === 'G/S' || F.vert === 'G/S*') && F.lat === 'LOC' && agl() < 400) { F.lat = 'LAND'; F.vert = 'LAND'; }
        if ((F.vert === 'LAND' || F.vert === 'G/S') && agl() < 40) F.vert = 'FLARE';
        // 高度截獲
        if (['OP CLB', 'OP DES', 'CLB', 'DES', 'V/S'].includes(F.vert)) {
            const err = F.altSel - F.alt;
            const toward = Math.abs(F.vs) > 50 && Math.sign(err) === Math.sign(F.vs);
            if (toward && Math.abs(err) <= Math.abs(F.vs) * 0.17 + 40) { F.capFrom = F.vert; F.vert = 'ALT*'; F.holdAlt = F.altSel; F.expedite = false; }
            else if (F.vert !== 'V/S' && Math.abs(err) > 60 && Math.sign(err) !== (F.vert === 'OP CLB' || F.vert === 'CLB' ? 1 : -1)) {
                // 真機：爬升中把 FCU 高度設到下面（或下降中設到上面），模式退回 V/S，維持目前的垂直速度
                revertVs('wrongDir', 'FCU 高度設在反方向：模式退回 V/S，維持目前的垂直速度（三聲提示）。要轉 V/S 旋鈕或重新拉出 ALT 旋鈕。');
            }
        }
        if (F.vert === 'ALT*' && Math.abs(F.holdAlt - F.alt) < 25 && Math.abs(F.vs) < 250) {
            // 用 CLB 或 OP CLB 爬到 MCDU 的巡航高度 → ALT CRZ（截獲時 FMA 顯示 ALT CRZ*）
            F.vert = crzTarget() ? 'ALT CRZ' : 'ALT';
        }
    }
    // ALT CRZ：AP/FD 用 CLB 或 OP CLB 爬向 MCDU 的巡航高度（FCU 高度就是巡航高度）時武裝（藍色 ALT CRZ），
    // 截獲中顯示 ALT CRZ*、到了變 ALT CRZ
    const isCrz = (alt) => !!F.crzFl && Math.abs(alt - F.crzFl * 100) < 50;
    function altCrzArmed() { return ['CLB', 'OP CLB'].includes(F.vert) && isCrz(F.altSel); }
    function crzTarget() { return ['CLB', 'OP CLB'].includes(F.capFrom) && isCrz(F.holdAlt); }

    // ---------- 縱向／橫向指令 ----------
    function climbCap() { return Math.max(600, 3300 - F.alt * 0.055); }

    function vertCmd(tgt, gs) {
        switch (F.vert) {
            case 'SRS': return 2200;
            case 'ALT': case 'ALT CRZ': return clamp((F.holdAlt - F.alt) * 3, -800, 800);
            case 'ALT*': return clamp((F.holdAlt - F.alt) * 3.2, -3500, 3500);
            case 'OP CLB': case 'CLB': {
                let c = climbCap() * clamp(1 - Math.max(0, tgt - F.ias) / 60 * 0.7, 0.3, 1);
                if (F.expedite) c *= 1.25;
                return c;
            }
            case 'OP DES': {
                let d = clamp(1800 + (F.ias - 250) * 8, 1200, 4500);
                if (F.expedite) d *= 1.4;
                return -d;
            }
            case 'DES': {
                let d = clamp(gs * 5.3, 1200, 3000);
                if (F.expedite) d *= 1.4;
                return -d;
            }
            case 'V/S': return F.vsSel;
            case 'G/S*': case 'G/S': case 'LAND': case 'FINAL': return pathCmd(gs);
            case 'FLARE': return flareCmd();
            default: return F.vs; // 沒有自動駕駛：維持目前的垂直速度
        }
    }

    function pathCmd(gs) {
        const err = F.alt - gpAlt(F.x);
        return -(gs * 5.3) - clamp(err * 2.5, -500, 500);
    }
    const flareCmd = () => -clamp(agl() * 6, 120, 700);

    function navBearing() {
        const r = F.route;
        if (!r.length || F.wp >= r.length) return F.hdg;
        const w = r[F.wp];
        const dx = w.x - F.x, dy = w.y - F.y;
        if (Math.hypot(dx, dy) < 1.6) {
            A.toast(`通過 ${w.n}`);
            F.wp++;
            return navBearing();
        }
        return wrap360(Math.atan2(dx, dy) * R2D);
    }

    const locHeading = () => headingForTrack(RWY_HDG + clamp(F.y * 25, -40, 40));

    function latCmd() {
        switch (F.lat) {
            case 'HDG': return toInt(F.hdgSel);
            case 'NAV': return headingForTrack(navBearing());
            case 'LOC*': case 'LOC': case 'LAND': case 'APP NAV': return locHeading();
            case 'GA TRK': return headingForTrack(F.gaTrk);
            case 'RWY': case 'ROLL OUT': return RWY_HDG;
            default: return F.hdg;
        }
    }

    // ---------- 自動駕駛開關 ----------
    function engageDefaults() {
        if (!F.lat) {
            if (F.hdgMgd && F.route.length && F.wp < F.route.length) F.lat = 'NAV';
            else { F.lat = 'HDG'; F.hdgSel = Math.round(toReal(F.hdg)) % 360 || 360; F.hdgMgd = false; F.hdgPreset = false; }
        }
        if (!F.vert) {
            if (Math.abs(F.vs) < 150) { F.vert = 'ALT'; F.holdAlt = Math.round(F.alt / 100) * 100; }
            else { F.vert = 'V/S'; F.vsSel = Math.round(F.vs / 100) * 100; }
        }
    }

    // why：takeover（側桿 takeover pb）、fcuButton（按 FCU 的 AP 鈕）、power、att、minimum、rollout、touchdown。
    // 斷開後的警告（AP OFF 備忘／AUTO FLT AP OFF、衝鋒號、MASTER WARN）由 a320-fault.js 依這個事件處理：
    // takeover pb（minimum、rollout 是機長在最低高度／滑行時按 takeover pb）是正常斷開，其他方式都算非正常斷開。
    const TAKEOVER = ['takeover', 'minimum', 'rollout'];
    function apOffEvent(why) {
        emit('apOff', { why, voluntary: why === 'fcuButton' || TAKEOVER.includes(why), takeover: TAKEOVER.includes(why), phase: F.phase });
    }
    function disengageAll(why) {
        const was = apOn();
        F.ap1 = F.ap2 = false;
        F.lat = ''; F.vert = '';
        F.locArm = F.apprArm = false; F.expedite = false;
        if (was) apOffEvent(why || '');
    }
    // A/THR 斷開（DSC-22_30-50-40）：正常斷開＝推力桿上的 instinctive disconnect pb（why 'instinctive'）或
    // 兩支推力桿都收到 IDLE（'idle'）；FCU 的 A/THR 鈕、失去電源等是非正常斷開——
    // 非正常斷開時推力鎖住（THR LK）：發動機維持斷開前的推力，直到推力桿動了為止。
    function athrOff(why) {
        if (!F.athr) return;
        const wasActive = F.athrActive;
        F.athr = false; F.athrActive = false; F.aFloor = false; F.togaLk = false; F.retard = false;
        const std = why === 'instinctive' || why === 'idle';
        if (!std && wasActive && A.sys.enginesRunning() > 0) {
            F.thrLk = true; F.thrLkN1 = F.n1c.slice(); F.thrLkTla = F.tla.slice();
        }
        // 離地 50 呎以下（或地面）把推力桿都收到 IDLE：沒有警告（DSC-22_30-50-40-B）
        if (why === 'idle' && (F.phase !== 'AIR' || agl() < 50)) { emit('athrIdleDisc', { phase: F.phase }); return; }
        emit('athrOff', { why, voluntary: std, phase: F.phase, thrLk: F.thrLk });
    }

    // 可以同時接上 AP1 和 AP2（FCOM）：LOC（武裝或 LOC*／LOC）和 G/S（武裝或 G/S*／G/S）都有，
    // 也就是 ILS 的 APPR；LAND、FLARE、ROLL OUT 是它的延續。或是重飛（SRS GA 和 GA TRK 都還接著）。
    // 只有 LOC、或 RNAV 的 APP NAV／FINAL APP 都不行。
    const dualApOK = () => {
        const loc = F.locArm || ['LOC*', 'LOC', 'LAND'].includes(F.lat);
        const gs = F.apprArm || ['G/S*', 'G/S', 'LAND', 'FLARE'].includes(F.vert);
        return (loc && gs && !rnav()) || F.lat === 'ROLL OUT' || (F.ga && F.vert === 'SRS' && F.lat === 'GA TRK');
    };
    // GA TRK 在無線電高度 100 呎以下不能脫離
    const gaTrkLocked = () => F.phase === 'AIR' && F.lat === 'GA TRK' && agl() < 100;

    function pressAP(n) {
        const key = 'ap' + n;
        if (!F.power) return;
        if (F[key]) {
            if (F[n === 1 ? 'ap2' : 'ap1']) F[key] = false;   // 另一具還接著：只斷開這一具
            else {
                disengageAll('fcuButton');
                A.toast('AP 已斷開（用 FCU 的 AP 鈕斷開算非正常斷開：衝鋒號會一直響，按 MASTER WARN 或 takeover pb 停止）。飛機會維持目前的航向和垂直速度。');
            }
            fcu.invalidate();
            return;
        }
        if (F.phase === 'ROLL') { A.toast('著陸滾行中不能再接上 AP。'); return; }
        if (F.phase !== 'AIR') { A.toast('AP 只能在空中接上：先按「起飛」。'); return; }
        if (!A.sys.apPower()) { A.toast('AP 接不上：自動駕駛電腦（FMGC）需要交流電（AC BUS 1 或 2），只有電池時不能用。地面接 EXT PWR 或開 APU GEN，空中要讓發電機或 APU GEN 恢復供電。'); return; }
        if (A.sys.attOK() < 1) { A.toast('AP 接不上：沒有有效的姿態資料（ADIRS 還沒對準）。'); return; }
        if (!A.sys.flightCtlOK()) { A.toast('AP 接不上：FAC 或 ELAC 被關掉了（頂板 FLT CTL）。'); return; }
        const other = n === 1 ? 'ap2' : 'ap1';
        if (F[other] && !dualApOK()) {
            // 不在進場：按另一具 AP 是「換手」，原本那具斷開（沒有 AP OFF 警告）
            F[other] = false;
            A.toast(`AP${n} 接上、AP${n === 1 ? 2 : 1} 斷開：只有 ILS 進場 LOC 和 G/S 都武裝或接上（按 APPR），或重飛時，才能兩具 AP 一起用。`);
        }
        F[key] = true;
        F.apOffWarn = false;
        if (F.vert !== 'SRS' && F.lat !== 'RWY') engageDefaults();
        fcu.invalidate();
    }

    // FCU 的 A/THR 鈕（DSC-22_30-50-30）：推力桿在 CL 以上 → 武裝（MAN 推力）；在作動範圍（IDLE 以上到 CL）→ 作動。
    // 要離地 100 呎以上、不在 LAND／FLARE。地面上 A/THR 是推力桿推到 FLX／TOGA、SRS 接上時武裝的。
    function pressATHR() {
        if (!F.power) return;
        if (F.athr) {
            const lk = F.athrActive;
            athrOff('fcuButton');
            A.toast('A/THR 斷開（用 FCU 的 A/THR 鈕算非正常斷開：ECAM 出現 AUTO FLT A/THR OFF，按 MASTER CAUT 清除）。' +
                (lk ? '推力鎖住（FMA 閃 THR LK）：維持斷開前的推力，動一下推力桿才解除，之後推力照推力桿位置。' : '推力照推力桿位置。'));
        } else if (!A.sys.apPower()) {
            A.toast('A/THR 接不上：自動駕駛電腦（FMGC）需要交流電，只有電池時不能用。');
            return;
        } else if (F.phase !== 'AIR') {
            A.toast('地面上按 A/THR 鈕沒有作用：起飛時把推力桿推到 FLX 或 TOGA（MCDU 有 V2、襟翼放下，SRS 接上），A/THR 就會武裝。');
            return;
        } else if (agl() < 100 || ['LAND', 'FLARE'].includes(F.vert)) {
            A.toast('離地 100 呎以下、或在 LAND／FLARE 時 A/THR 接不上。');
            return;
        } else if (F.tla.every((v) => v <= 0.6)) {
            A.toast('推力桿在 IDLE：A/THR 接不上（作動範圍是 IDLE 以上到 CL）。先把推力桿推到 CL。');
            return;
        } else {
            F.athr = true; F.thrLk = false;
            const above = F.tla.some((v) => v > TLA.CL + 0.6);
            A.toast(above ? 'A/THR 武裝（FMA 藍色 A/THR）：推力桿在 CL 以上，推力照推力桿；把推力桿收到 CL，A/THR 才開始控制。' : 'A/THR 接上：推力桿在 CL，自動推力開始控制（最大到 CL 推力）。');
        }
        fcu.invalidate();
    }

    // 側桿上的 takeover pb（AP 斷開）和推力桿上的 A/THR instinctive disconnect pb。
    // 第一次按斷開；斷開後再按一次是確認、清掉警告（交給 a320-fault.js）。
    fcu.takeover = function () {
        if (!F.power || !apOn()) { emit('takeoverPb'); return false; }
        disengageAll('takeover');
        A.toast('AP 已用 takeover pb 斷開：紅色 AP OFF、衝鋒號、MASTER WARN。再按一次 takeover pb（或按 MASTER WARN）確認、清除警告。');
        fcu.invalidate();
        return true;
    };
    fcu.athrDisc = function () {
        if (!F.power || !F.athr) { emit('athrPb'); return false; }
        athrOff('instinctive');
        A.toast('A/THR 已用推力桿上的按鈕斷開：琥珀色 A/THR OFF 和 MASTER CAUT 幾秒後自己消失。推力馬上變成推力桿位置的推力（推力桿在 CL 就是爬升推力，先把推力桿收到差不多的推力再斷開）。');
        fcu.invalidate();
        return true;
    };

    function needAP(msg) {
        if (!F.power) return false;
        if (F.phase !== 'AIR') { A.toast('起飛之後才能用這個。'); return false; }
        if (!apOn()) { A.toast(msg || '先接上 AP1 或 AP2。'); return false; }
        return true;
    }

    function pressLOC() {
        if (!needAP('LOC 需要自動駕駛：先按 AP1。')) return;
        if (cfg.type === 'rnav' && !['LOC*', 'LOC'].includes(F.lat)) { A.toast('現在設定的是 RNAV（GPS）進場，沒有航向台：直接按 APPR。'); return; }
        if (F.lat === 'LOC*' || F.lat === 'LOC') {
            F.lat = 'HDG'; F.hdgSel = Math.round(toReal(F.hdg)) % 360 || 360; F.hdgMgd = false; F.apprArm = false;
            if (['G/S*', 'G/S'].includes(F.vert)) { F.vert = 'V/S'; F.vsSel = Math.round(F.vs / 100) * 100; }
        } else {
            F.locArm = !F.locArm;
            if (!F.locArm) F.apprArm = false;
        }
        fcu.invalidate();
    }

    function pressAPPR() {
        if (!needAP('APPR 需要自動駕駛：先按 AP1。')) return;
        if (['LAND', 'FLARE'].includes(F.vert)) { A.toast('已經在自動降落最後階段，不能取消 APPR：要中止就按「重飛」。'); return; }
        const engaged = ['LOC*', 'LOC', 'APP NAV'].includes(F.lat) || ['G/S*', 'G/S', 'FINAL'].includes(F.vert);
        if (F.apprArm || engaged) {
            F.apprArm = false;
            if (!engaged) F.locArm = false;
            else {
                F.lat = 'HDG'; F.hdgSel = Math.round(toReal(F.hdg)) % 360 || 360; F.hdgMgd = false;
                if (['G/S*', 'G/S', 'FINAL'].includes(F.vert)) { F.vert = 'V/S'; F.vsSel = Math.round(F.vs / 100) * 100; }
            }
        } else {
            F.apprType = cfg.type;
            F.apprArm = true;
            F.locArm = !['LOC*', 'LOC', 'APP NAV'].includes(F.lat);
            F.minDone = false; F.hundredDone = false; F.windChk = false; F.noAutoland = false;
            if (!rnav() && !F.locOK) A.toast('注意：航向台（LOC）沒有訊號，APPR 會一直等不到截獲。改用 RNAV（GPS）進場比較好。');
            else if (!rnav() && !F.gsOK) A.toast('注意：下滑道（G/S）沒有訊號，只會截獲 LOC，不會自動下降。');
        }
        fcu.invalidate();
    }

    function pressEXPED() {
        if (!needAP()) return;
        if (!['OP CLB', 'OP DES', 'CLB', 'DES'].includes(F.vert)) { A.toast('EXPED 只用在爬升或下降模式（CLB、DES、OP CLB、OP DES）。'); return; }
        F.expedite = !F.expedite;
        fcu.invalidate();
    }

    // ---------- 旋鈕 ----------
    const round100 = (v) => Math.round(v / 100) * 100;
    const k = {
        spdTurn(d) {
            if (!F.power) return;
            if (F.spdMgd) F.spdPreset = true;
            if (F.machMode) F.machSel = clamp(Math.round((F.machSel + d * 0.01) * 100) / 100, 0.1, 0.89);
            else F.spdSel = clamp(F.spdSel + d, 100, 350);
        },
        spdPush() { if (!F.power) return; F.spdMgd = true; F.spdPreset = false; },
        spdPull() {
            if (!F.power) return;
            if (F.spdMgd && !F.spdPreset) {
                if (F.machMode) F.machSel = Math.round(machOf(F.ias, F.alt) * 100) / 100;
                else F.spdSel = clamp(Math.round(F.ias), 100, 350);
            }
            F.spdMgd = false; F.spdPreset = false;
        },
        spdMach() {
            if (!F.power) return;
            F.machMode = !F.machMode;
            if (F.machMode) F.machSel = clamp(Math.round(machOf(F.ias || 150, F.alt) * 100) / 100, 0.1, 0.89);
            else F.spdSel = clamp(Math.round(F.ias || 150), 100, 350);
        },
        hdgTurn(d) { if (!F.power) return; F.hdgSel = wrap360(F.hdgSel + d); if (F.hdgMgd) F.hdgPreset = true; },
        hdgPush() {
            if (!F.power) return;
            if (gaTrkLocked()) return;
            F.hdgMgd = true; F.hdgPreset = false;
            if (F.phase === 'AIR' && apOn() && !LAT_APP.includes(F.lat)) {
                if (F.route.length && F.wp < F.route.length) { F.lat = 'NAV'; A.toast('NAV：沿著航線飛。'); }
                else { A.toast('這個情境沒有可飛的航線，維持目前航向。'); F.hdgMgd = false; }
            }
        },
        hdgPull() {
            if (!F.power) return;
            if (gaTrkLocked()) return;
            if (F.hdgMgd && !F.hdgPreset) F.hdgSel = Math.round(toReal(F.hdg)) % 360 || 360;
            F.hdgMgd = false; F.hdgPreset = false;
            F.navArm = false;
            if (F.phase === 'AIR' && apOn() && F.lat !== 'RWY') {
                if (['LOC*', 'LOC', 'APP NAV'].includes(F.lat)) { F.locArm = F.apprArm = false; if (['G/S*', 'G/S', 'FINAL'].includes(F.vert)) { F.vert = 'V/S'; F.vsSel = round100(F.vs); } }
                if (F.lat !== 'LAND') F.lat = 'HDG';
            }
        },
        altTurn(d) {
            if (!F.power) return;
            F.altSel = clamp(F.altSel + d * F.altStep, 100, 49000);
            // 真機：ALT* 截獲中 FCU 高度改了超過 250 呎 → 退回 V/S（目前的垂直速度），方向對的話會再截獲新的高度。
            // 5 秒內沒有確認（拉 ALT、設新的 V/S、推 ALT）才響三聲提示
            if (F.vert === 'ALT*' && Math.abs(F.altSel - F.holdAlt) > 250) revertVs('altChange', 'ALT* 截獲中 FCU 高度改了超過 250 呎：模式退回 V/S，維持目前的垂直速度。5 秒內拉出或推入 ALT、或轉 V/S 確認，不然會響三聲提示。', true);
        },
        altRing() { if (!F.power) return; F.altStep = F.altStep === 100 ? 1000 : 100; },
        altGo(managed) {
            if (!F.power) return;
            if (!needAP('先接上 AP1，才能用高度旋鈕啟動爬升或下降。')) return;
            revConfirmed();
            if (VERT_APP.includes(F.vert) || F.vert === 'SRS') return;
            const err = F.altSel - F.alt;
            F.expedite = false;
            if (Math.abs(err) <= 60) { F.vert = 'ALT'; F.holdAlt = F.altSel; return; }
            F.vert = err > 0 ? (managed ? 'CLB' : 'OP CLB') : (managed ? 'DES' : 'OP DES');
        },
        vsTurn(d) {
            if (!F.power) return;
            revConfirmed();
            if (F.vert !== 'V/S' && !F.vsPreset) { F.vsSel = round100(F.vs); F.vsPreset = true; }
            F.vsSel = clamp(F.vsSel + d * 100, -6000, 6000);
        },
        vsPull() {
            if (!F.power || !needAP('先接上 AP1，才能用 V/S。')) return;
            if (VERT_APP.includes(F.vert) || F.vert === 'SRS') return;
            if (!F.vsPreset) F.vsSel = round100(F.vs);
            F.vsPreset = false; F.expedite = false; F.vert = 'V/S'; revConfirmed();
        },
        vsPush() {
            if (!F.power || !needAP('先接上 AP1，才能用 V/S。')) return;
            if (VERT_APP.includes(F.vert) || F.vert === 'SRS') return;
            F.vsSel = 0; F.vsPreset = false; F.expedite = false; F.vert = 'V/S'; revConfirmed();
        }
    };
    fcu.act = k;

    // ---------- 起飛 ----------
    // 「起飛」按鈕只是幫忙推推力桿：有 FLEX 溫度推到 FLX/MCT，沒有就推到 TOGA；襟翼在 0 的話先放到 1（1+F）。
    // 真正的起飛由推力桿決定（fcu.step 的地面段落）：至少一支推力桿到 FLX/MCT 或 TOGA 就開始滾行。
    fcu.takeoff = function () {
        if (F.phase !== 'GND') { A.toast('飛機已經在空中或正在滑行。'); return; }
        if (!F.power) { A.toast('FCU 沒有電：先到頂板開電池。'); return; }
        if (!F.flapLever) { lv.setFlaps(1); A.toast('襟翼在 0：先放到 1（地面是 CONF 1+F）再起飛。'); }
        const fx = typeof F.flex === 'number' && n1Rating().flexOk;
        lv.setTla(null, fx ? TLA.FLX : TLA.TOGA);
        F.toBlocked = false;
        fcu.invalidate();
    };
    // 推力桿到起飛推力：開始滾行。SRS TO（DSC-22_30-40-20-20）：在地面、縫翼或襟翼放下、MCDU 有 V2、
    // 至少一支推力桿在 TOGA（或有 FLEX 溫度時在 FLX/MCT）——SRS 接上時 A/THR 武裝（DSC-22_30-50-30）
    function beginTakeoff() {
        const why = !F.power ? 'FCU 沒有電：先到頂板開電池。'
            : A.sys.enginesRunning() < 2 ? '兩具發動機都要在 AVAIL 才能起飛：先到頂板啟動發動機。'
                : A.sys.attOK() < 1 ? 'ADIRS 還沒有姿態資料，等 ALIGN 燈熄滅。' : '';
        if (why) { F.toBlocked = true; A.toast(why + '（煞車踩著，推力桿收回 IDLE 再試一次）'); return; }
        const R = n1Rating();
        const extended = F.slatPos > 1 || F.flapPos > 1;
        const togaSet = F.tla.some((v) => near(v, TLA.TOGA) || v > TLA.TOGA - 0.6);
        const flxSet = R.flexOk && F.tla.some((v) => near(v, TLA.FLX));
        const srs = !!F.v2 && extended && (togaSet || flxSet);
        F.phase = 'TO'; F.x = 0.05; F.y = 0; F.hdg = RWY_HDG; F.lat = 'RWY'; F.vert = srs ? 'SRS' : ''; F.vs = 0; F.alt = F.elev;
        F.ga = false; F.minDone = false; F.handFly = false; F.srsMem = null; F.vsAt = null; F.navArm = false;
        F.touchdownMsg = ''; F.rto = false; F.fmsAppr = false; F.thrRedDone = false; F.toVls = true; F.vlsT = 0;
        F.gearRemind = false; F.revRemind = false;
        if (srs && A.sys.apPower()) { F.athr = true; F.thrLk = false; }
        if (F.v2) { F.spdMgd = true; F.spdPreset = false; }   // 有 V2 或 SRS 接上時速度自動變成管理
        A.toast(`${flxSet ? `FLEX 推力（${F.flex}°），FMA MAN FLX` : togaSet ? '起飛推力 TOGA，FMA MAN TOGA' : 'MCT 推力（沒有 FLEX 溫度：8 秒後自動 TOGA）'}${srs ? '，A/THR 武裝（藍色）' : ''}。` +
            `到 ${F.vr || 150} 節自動抬輪；正爬升後把起落架手柄收到 UP（G 鍵），離地後按 AP1；到 1500 呎 FMA 閃 LVR CLB，把推力桿收到 CL（Shift＋T）。` +
            (!F.v2 ? '注意：MCDU PERF TAKE OFF 沒有輸入 V2，SRS 不會接上、A/THR 也不會武裝，離地 5 秒後變成 V/S。' : !extended ? '注意：襟翼縫翼沒有放下，SRS 不會接上。' : ''));
        fcu.invalidate();
    }

    function land(vsAtTouch) {
        F.phase = 'ROLL';
        const auto = F.lat === 'LAND' || F.vert === 'FLARE';
        const belly = !F.gearDown;
        F.alt = F.elev; F.vs = 0; F.bank = 0; F.pitch = 0; F.aoa = 0;
        // 自動降落時 AP 保持接上（ROLL OUT），減速到約 30 節才斷開。A/THR：機組把推力桿收到 IDLE 才斷開；
        // 還沒收的話在地面上只給慢車（RETARD）。VLS 從接地起不顯示。
        if (!auto && apOn()) { F.ap1 = F.ap2 = false; apOffEvent('touchdown'); }
        F.handFly = false; F.toVls = false; F.vlsT = 0; F.aFloor = false; F.togaLk = false;
        if (F.athr) F.retard = true;
        F.lat = 'ROLL OUT'; F.vert = ''; F.locArm = F.apprArm = false; F.expedite = false;
        const wc = fcu.windComp();
        let msg = belly ? '起落架沒有放下就接地（機腹著地）' : (vsAtTouch < -900 ? '重落地（下降率 ' : (auto ? '自動降落接地，下降率 ' : '接地，下降率 ')) + Math.round(-vsAtTouch) + ' 呎／分';
        if (belly) { F.ias = Math.min(F.ias, 90); F.belly = true; }
        if (wc.cross >= 5) msg += `，${wc.from}側風 ${wc.cross} 節`;
        if (wc.cross > 38) msg += '（超過 A320 示範過的最大側風 38 節）';
        else if (auto && wc.cross > AUTOLAND.cross) msg += `（超過自動降落側風限制 ${AUTOLAND.cross} 節）`;
        if (Math.abs(F.y) > 0.012) msg += `，偏離中心線約 ${Math.round(Math.abs(F.y) * 1852)} 公尺`;
        F.touchdownMsg = msg;
        const idle = F.tla.every((v) => v <= 0.6);
        A.toast(F.touchdownMsg + '。' + (idle ? '' : '推力桿收到 IDLE，') + '拉反推（Shift＋T 往後到 REV），70 節收回 REV IDLE，停下來前收回 IDLE；減速板收回 RET 解除地面擾流板。');
        if (A.snd) A.snd.touch(vsAtTouch);
    }

    // ---------- 重飛 ----------
    // 按鈕或程式（最低高度看不到跑道、訊號失效）：把推力桿推到 TOGA，SRS GA 接上
    fcu.goAround = function (why) {
        if (F.phase !== 'AIR') { A.toast('只有在空中才能重飛。'); return; }
        if (!F.power) return;
        if (A.sys.enginesRunning() === 0) { A.toast('沒有推力，沒辦法重飛。'); return; }
        lv.setTla(null, TLA.TOGA, true);
        F.togaPrev = true;
        if (!F.flapLever) { A.toast('推力桿在 TOGA，但襟翼手柄在 0：SRS GA 不會接上（要襟翼至少在 1）。'); return; }
        engageGa(why);
    };
    // SRS GA（DSC-22_30-40-90-20）：至少一支推力桿推到 TOGA、襟翼手柄至少在 1、在空中
    function engageGa(why) {
        F.ga = true;
        F.handFly = false;
        F.minDone = true;
        F.gaTrk = F.trk;
        F.gaMem = F.ias;   // SRS GA 的速度目標：接上那一刻的速度（和 VAPP 取大的）
        F.vert = 'SRS';
        // 橫向（FCOM）：NAV 接著就留著；HDG 留著、NAV 武裝；其他管理模式（LOC、LAND……）換成 GA TRK、NAV 武裝
        // （HDG 有預設值時 NAV 不武裝）。這裡沒有重飛程序，航線走完了就加一個跑道正前方的重飛航點。
        const hdgPre = F.hdgPreset;
        if (F.lat !== 'NAV') {
            if (F.wp >= F.route.length) F.route.push({ x: 8, y: 0, n: 'MA' + runway().rwy });
            F.navArm = !hdgPre;
            F.navFrom = { x: F.x, y: F.y };
            if (F.lat !== 'HDG') {
                F.lat = 'GA TRK';
                F.hdgMgd = false; if (!hdgPre) F.hdgSel = Math.round(toReal(F.hdg)) % 360 || 360;
            }
        }
        F.locArm = F.apprArm = false; F.expedite = false; F.retard = false;
        if (A.sys.apPower()) { F.athr = true; F.thrLk = false; }   // SRS GA 接上時 A/THR 武裝（MAN TOGA）
        F.thrRedDone = false; F.fmsAppr = false; F.toVls = false; F.gearRemind = false;
        F.spdMgd = true; F.spdPreset = false;
        const maa = Math.round((F.elev + 3000) / 100) * 100;
        if (F.altSel <= F.alt + 300) F.altSel = Math.max(maa, Math.ceil((F.alt + 1000) / 100) * 100);
        F.gaCount = (F.gaCount || 0) + 1;
        A.toast(why || `GO AROUND：推力桿 TOGA，SRS 拉起，沿目前航跡爬升，目標 ${F.altSel} 呎。襟翼收一段（F 鍵加 Shift），正爬升後收起落架（G 鍵）；1500 呎閃 LVR CLB 時把推力桿收到 CL。`);
        fcu.invalidate();
    }

    // ---------- ILS 故障 ----------
    function setupFailure() {
        F.locOK = cfg.ilsFail !== 'loc';
        F.gsOK = cfg.ilsFail !== 'gs';
        F.failAt = cfg.ilsFail === 'random' ? F.elev + 500 + Math.random() * 1300 : null;
        F.failWhat = Math.random() < 0.5 ? 'loc' : 'gs';
    }
    fcu.setCfg = function (key, val) {
        cfg[key] = val;
        if (key === 'ilsFail') {
            const wasLoc = F.locOK, wasGs = F.gsOK;
            setupFailure();
            if (wasLoc && !F.locOK) loseSignal('loc');
            if (wasGs && !F.gsOK) loseSignal('gs');
        }
        fcu.invalidate();
    };
    function loseSignal(what) {
        if (what === 'loc') F.locOK = false; else F.gsOK = false;
        if (rnav()) return;
        const inApp = F.phase === 'AIR' && (F.apprArm || F.locArm || LAT_APP.includes(F.lat) || VERT_APP.includes(F.vert));
        if (!inApp) { A.toast(what === 'loc' ? '航向台（LOC）訊號失效。' : '下滑道（G/S）訊號失效。'); return; }
        const low = agl() < 1000;
        if (what === 'loc') {
            if (['LOC*', 'LOC', 'LAND'].includes(F.lat)) { F.lat = 'HDG'; F.hdgSel = Math.round(toReal(F.hdg)) % 360 || 360; F.hdgMgd = false; }
            F.locArm = false;
        }
        if (['G/S*', 'G/S', 'LAND', 'FLARE'].includes(F.vert)) { F.vert = 'V/S'; F.vsSel = round100(F.vs); }
        if (F.lat === 'LAND') F.lat = 'LOC';
        F.apprArm = false;
        if (low && apOn()) {
            fcu.goAround(`${what === 'loc' ? 'LOC' : 'G/S'} 訊號失效，已經低於 1000 呎，進場不再穩定：GO AROUND。`);
            return;
        }
        A.toast(what === 'loc'
            ? 'LOC 訊號失效：PFD 出現紅色 LOC 旗標，模式退回 HDG 和 V/S。按「重飛」，或把進場方式改成 RNAV（GPS）再按 APPR。'
            : 'G/S 訊號失效：PFD 出現紅色 G/S 旗標，垂直模式退回 V/S。按「重飛」，或改成 RNAV（GPS）再按 APPR。');
    }
    function checkFailure() {
        if (F.failAt === null || F.apprType !== 'ils' || !(LAT_APP.includes(F.lat) || VERT_APP.includes(F.vert))) return;
        if (F.alt <= F.failAt && F.vs < 0) { F.failAt = null; loseSignal(F.failWhat); }
    }

    // ---------- 進場能力（CAT）與最低高度 ----------
    // 簡化規則：CAT 3 DUAL 要雙 AP、A/THR、雙發、三套液壓、兩台 ELAC 和 FAC、兩條 AC 匯流排；
    // CAT 3 SINGLE 要單 AP、A/THR、雙發、至少兩套液壓；只剩 AP 就是 CAT 2；沒有 AP 是 CAT 1。
    // 離地 200 呎以下 CAT 3 SINGLE／DUAL 會記住，只要還有一具 AP 接著、在 LAND／FLARE／ROLL OUT 就一直顯示（DSC-22_30-70）
    function capability() {
        const landMode = F.lat === 'LAND' || F.lat === 'ROLL OUT' || ['LAND', 'FLARE'].includes(F.vert);
        if (F.capMem && apOn() && landMode) return F.capMem;
        F.capMem = null;
        const c = capNow();
        if (/^CAT 3/.test(c) && F.phase === 'AIR' && agl() < 200 && landMode) F.capMem = c;
        return c;
    }
    function capNow() {
        if (!(F.apprArm || LAT_APP.includes(F.lat) || VERT_APP.includes(F.vert))) return '';
        if (rnav()) return 'RNAV';
        if (!F.locOK || !F.gsOK) return '';
        if (!apOn()) return 'CAT 1';
        const s = A.sys.state;
        const pb = s.pb;
        const hyd = [s.hyd.g, s.hyd.b, s.hyd.y].filter((v) => v > 1500).length;
        const eng = A.sys.enginesRunning();
        const elac = (pb.elac1 ? 1 : 0) + (pb.elac2 ? 1 : 0);
        const fac = (pb.fac1 ? 1 : 0) + (pb.fac2 ? 1 : 0);
        const ac = (s.buses.ac1 ? 1 : 0) + (s.buses.ac2 ? 1 : 0);
        if (F.ap1 && F.ap2 && F.athr && eng === 2 && hyd === 3 && elac === 2 && fac === 2 && ac === 2) return 'CAT 3 DUAL';
        if (F.athr && eng === 2 && hyd >= 2 && elac >= 1 && fac >= 1) return 'CAT 3 SINGLE';
        if (elac >= 1 && fac >= 1) return 'CAT 2';
        return 'CAT 1';
    }
    fcu.capability = capability;
    // 最低高度（離地呎）：MCDU PERF APPR 輸入的 DH／MDA 優先
    function minFor(cap) {
        if (!cap) return null;
        if (cap === 'RNAV') return F.mda !== null ? Math.max(0, F.mda - F.elev) : MINS.RNAV;
        if (cap === 'CAT 3 DUAL') return typeof F.dh === 'number' ? F.dh : MINS[cap];
        return typeof F.dh === 'number' ? Math.max(F.dh, MINS[cap]) : MINS[cap];
    }
    fcu.minimum = () => minFor(capability());

    function checkMinimums() {
        const active = LAT_APP.includes(F.lat) || VERT_APP.includes(F.vert);
        if (F.phase !== 'AIR' || F.minDone || F.ga || !active || F.vs >= 0) return;
        const h = agl();
        const cap = capability();
        // 1000 呎：自動降落風限檢查
        if (!F.windChk && h < 1000 && !rnav()) {
            F.windChk = true;
            const wc = fcu.windComp();
            const over = wc.cross > AUTOLAND.cross ? `側風 ${wc.cross} 節（上限 ${AUTOLAND.cross}）`
                : wc.head < -AUTOLAND.tail ? `順風 ${-wc.head} 節（上限 ${AUTOLAND.tail}）`
                    : wc.head > AUTOLAND.head ? `逆風 ${wc.head} 節（上限 ${AUTOLAND.head}）` : '';
            if (over) {
                F.noAutoland = true;
                A.toast(`1000 呎：${over}，超過自動降落限制。到最低高度時 AP 會斷開改手動落地，看不到跑道就重飛。`);
            }
        }
        if (!cap) return;
        const m = minFor(cap);
        const noDh = cap === 'CAT 3 DUAL' && typeof F.dh !== 'number';
        if (!F.hundredDone && h <= m + 100 && !noDh) { F.hundredDone = true; emit('hundredAbove', { min: m }); A.toast('HUNDRED ABOVE：再一百呎到最低高度。'); }
        if (h > m) return;
        F.minDone = true;
        emit('minimum', { min: m, noDh });
        const w = WX[cfg.wx] || WX.clear;
        const see = noDh || w.contact >= m;
        if (!see) {
            fcu.goAround(`MINIMUM：${cap === 'RNAV' ? `RNAV 最低高度 ${m} 呎（離地）` : `${cap}，決斷高 ${m} 呎`}，${w.name}，看不到跑道。GO AROUND。`);
            return;
        }
        if (cap === 'RNAV' || F.noAutoland) {
            disengageAll('minimum');
            F.handFly = true;
            A.toast(cap === 'RNAV'
                ? 'MINIMUM：看到跑道了。RNAV 進場不能自動降落，AP 斷開，機長目視手動落地（模擬）。'
                : 'MINIMUM：看到跑道。風超過自動降落限制，AP 斷開，機長手動落地（模擬）。');
            return;
        }
        A.toast(noDh ? `ALERT HEIGHT 100 呎：雙自動駕駛正常，${F.dh === 'NO' ? 'NO DH' : '沒有輸入 DH'}，繼續自動降落。` : `MINIMUM：看到跑道燈，繼續自動降落（${cap}，決斷高 ${m} 呎）。`);
    }

    /* LEV */
    // ---------- 操縱桿：手柄 API（畫面、鍵盤和測試共用）----------
    const lv = fcu.lev = {
        // i：0、1（左、右推力桿）或 null＝兩支一起
        setTla(i, v) {
            const set = (k) => { F.tla[k] = clamp(Math.round(v * 10) / 10, TLA.REV, TLA.TOGA); };
            if (i === null || i === undefined) { set(0); set(1); } else set(i);
            if (F.phase === 'AIR' && F.tla.some(isRev) && !F.revAirToast) { F.revAirToast = true; A.toast('空中反推不會展開：推力桿在 REV 範圍時 FADEC 只給慢車。'); }
            levRender(true);
        },
        // 一次一檔：REV MAX、REV IDLE、IDLE、CL、FLX/MCT、TOGA
        stepTla(dir, i) {
            const both = i === null || i === undefined;
            const cur = both ? (dir > 0 ? Math.max(F.tla[0], F.tla[1]) : Math.min(F.tla[0], F.tla[1])) : F.tla[i];
            const nx = dir > 0 ? TLA_STEPS.find((d) => d > cur + 0.6) : TLA_STEPS.slice().reverse().find((d) => d < cur - 0.6);
            if (nx === undefined) return;
            lv.setTla(both ? null : i, nx);
            if (A.snd && A.snd.clack) A.snd.clack();
        },
        // 襟翼手柄 0–4（0、1、2、3、FULL）。1 檔：地面或 100 節以下是 1+F；從 2 以上收到 1 而且不到 210 節也是 1+F；
        // 空中從 0 放到 1 是 CONF 1（DSC-27-30-20）
        setFlaps(n) {
            n = clamp(Math.round(n), 0, 4);
            const prev = F.flapLever || 0;
            if (n === prev) return;
            const air = F.phase === 'AIR';
            if (n === 1) {
                if (!air || F.ias <= 100) F.conf1F = true;
                else if (prev >= 2) F.conf1F = F.ias < 210;
                else F.conf1F = false;
            }
            // 縫翼 α/速度鎖：收到 0 時攻角大於 8.5° 或速度小於 148 節，縫翼不收（地面 60 節以下不作用）
            if (n === 0 && prev > 0 && (F.aoa > 8.5 || F.ias < 148) && !(!air && F.ias < 60)) F.slatLock = true;
            if (air && n < prev) F.toVls = false;   // 收過一段襟翼：VLS 從 1.13 VS 變成 1.23 VS
            F.flapLever = n;
            if (A.snd && A.snd.flap) A.snd.flap();
            levRender(true);
        },
        stepFlaps(d) { lv.setFlaps((F.flapLever || 0) + d); },
        // 起落架手柄：地面鎖在 DOWN（DSC-32-10-40）
        setGear(p) {
            if (p !== 'UP' && p !== 'DOWN') return;
            if (p === F.gearLever) return;
            if (p === 'UP' && F.phase !== 'AIR') { A.toast('地面上起落架手柄鎖在 DOWN（主起落架避震器壓縮時有連鎖）。'); return; }
            F.gearLever = p;
            if (F.phase === 'AIR' && F.ias >= 260) A.toast('空速 260 節以上起落架不會動（放下限制 250 節、收起 220 節）。');
            if (A.snd && A.snd.clunk) A.snd.clunk();
            levRender(true);
        },
        toggleGear() { lv.setGear(F.gearLever === 'UP' ? 'DOWN' : 'UP'); },
        // 減速板手柄 0（RET）–1（FULL）；拉起來（armSpd）＝地面擾流板預位，只有在 RET 才拉得起來
        setSpdBrk(v) {
            F.spdBrk = clamp(Math.round(v * 20) / 20, 0, 1);
            if (F.spdBrk > 0.05) F.spdArm = false;
            levRender(true);
        },
        armSpd(on) {
            if (F.spdBrk > 0.05) return false;
            F.spdArm = on === undefined ? !F.spdArm : !!on;
            if (A.snd && A.snd.click) A.snd.click();
            levRender(true);
            return true;
        },
        stepSpdBrk(d) {
            const marks = [0, 0.5, 1];
            const cur = F.spdBrk;
            const nx = d > 0 ? marks.find((m) => m > cur + 0.01) : marks.slice().reverse().find((m) => m < cur - 0.01);
            if (nx === undefined) { if (d < 0) lv.armSpd(); return; }
            lv.setSpdBrk(nx);
        },
        // AUTO/BRK 鈕（DSC-32-30-20）：LO、MED、MAX；按亮著的那個就解除。要綠系統液壓（正常煞車）和直流電
        setAutoBrk(m) {
            if (!['OFF', 'LO', 'MED', 'MAX'].includes(m)) return false;
            if (m !== 'OFF' && m === F.autoBrk) m = 'OFF';
            const hy = A.sys.state && A.sys.state.hyd;
            if (m !== 'OFF' && (!F.power || !hy || hy.g < 1500)) { A.toast('自動煞車沒有預位：要有電和綠系統液壓（正常煞車）。'); return false; }
            F.autoBrk = m; F.abActive = false; F.abDecel = false; F.abT = 0;
            if (A.snd && A.snd.click) A.snd.click();
            levRender(true);
            return true;
        },
        // 停留煞車手柄
        setParkBrk(on) {
            F.parkBrk = on === undefined ? !F.parkBrk : !!on;
            if (A.snd && A.snd.clack) A.snd.clack();
            levRender(true);
        }
    };

    // ---------- 襟翼、起落架、減速板（每一步）----------
    function leverStep(dt) {
        const air = F.phase === 'AIR';
        const hy = (A.sys.state && A.sys.state.hyd) || { g: 0, b: 0, y: 0 };
        const ok = (v) => (v >= 1500 ? 1 : 0);
        // 1+F 在 210 節自動收回襟翼（CONF 1）；CONF 1 減速到 100 節以下襟翼自動放到 10°（DSC-27-30-10）
        if (F.flapLever === 1) {
            if (F.conf1F && air && F.ias >= 210) { F.conf1F = false; A.toast('CONF 1+F：速度到 210 節，襟翼自動收回（CONF 1）。'); }
            else if (!F.conf1F && F.ias <= 100) F.conf1F = true;
        }
        // 縫翼 α/速度鎖解除：攻角小於 7.6° 而且速度大於 154 節
        if (F.slatLock && (F.flapLever !== 0 || (F.aoa < 7.6 && F.ias > 154) || (!air && F.ias < 60))) F.slatLock = false;
        const k = leverConf();
        let sT = SURF[k][0];
        if (F.slatLock) sT = Math.max(sT, Math.min(F.slatPos, SURF[1][0]));
        // 縫翼由綠、藍液壓推動，襟翼由綠、黃液壓：少一套就半速（DSC-27-30-10）
        F.slatPos = approach(F.slatPos, sT, SLAT_RATE * [0, 0.5, 1][ok(hy.g) + ok(hy.b)], dt);
        F.flapPos = approach(F.flapPos, SURF[k][1], FLAP_RATE * [0, 0.5, 1][ok(hy.g) + ok(hy.y)], dt);
        F.flapConf = CONF_N[k];
        // 起落架：綠系統液壓；空速 260 節以上不動
        const up = F.gearLever === 'UP';
        if (ok(hy.g) && (!air || F.ias < 260)) F.gearPos = approach(F.gearPos, up ? 0 : 1, 1 / (up ? GEAR_UP_T : GEAR_DN_T), dt);
        F.gearDown = F.gearPos >= 0.999;
        // 減速板（DSC-27-10-20）：CONF FULL、推力桿超過 MCT、A.FLOOR、α PROT 時不能伸出；伸出中遇到就收回，
        // 要把手柄收回 RET 再拉才會再伸出。AP 接著時最多半格。
        let sb = 0;
        if (air) {
            const inhib = F.flapLever === 4 || F.tla.some((v) => v > TLA.FLX + 0.6) || F.aFloor || F.ias < speeds().aprot;
            if (inhib && F.spdBrk > 0.05) F.sbLatch = true;
            if (F.spdBrk <= 0.05) F.sbLatch = false;
            sb = F.sbLatch ? 0 : Math.min(F.spdBrk, apOn() ? 0.5 : 1);
        }
        const slowRet = apOn() && (F.ias > 315 || machOf(F.ias, F.alt) > 0.75);   // 這時從全開收回約 25 秒
        F.sbEff = approach(F.sbEff, sb, sb > F.sbEff ? 1.2 : slowRet ? 0.04 : 0.8, dt);
        // 地面擾流板：落地時預位（或減速板手柄不在 RET）而且推力桿都在 IDLE 以下，或拉了反推 → 全開；
        // 預位、推力桿在 CL 以下 → 部分展開。中止起飛：超過 72 節才展開。解除預位或推力桿超過 20° 收回。
        if (F.phase === 'ROLL' || F.phase === 'GND') {
            const t = F.tla;
            const armed = F.spdArm || F.spdBrk > 0.05;
            const idle = t.every((v) => v <= 0.6);
            const revSel = t.some(isRev) && t.every((v) => v <= TLA.FLX + 0.6);
            if (F.phase === 'ROLL') {
                if (F.rto) { if (((F.spdArm && idle) || revSel) && (F.ias > 72 || F.gsCmd > 0)) F.gsCmd = 1; }
                else if ((armed && idle) || revSel) F.gsCmd = 1;
                else if (F.spdArm && t.every((v) => v <= TLA.CL + 0.6) && F.gsCmd < 0.5) F.gsCmd = 0.5;
            }
            if ((!armed && !revSel) || t.some((v) => v > 20)) F.gsCmd = 0;
        } else F.gsCmd = 0;
        F.gndSpl = approach(F.gndSpl, F.gsCmd, 2.5, dt);
        F.gndSplrArm = F.spdArm;
        // 自動煞車（DSC-32-30-10）：預位條件不見了就解除；地面擾流板展開指令出現時作動（MAX 要輪速 40 節以上），
        // MED 2 秒、LO 4 秒後才開始煞；地面擾流板收回就停止（仍然預位）
        if (F.autoBrk !== 'OFF' && (!F.power || hy.g < 1500)) { F.autoBrk = 'OFF'; F.abActive = false; }
        if (F.autoBrk !== 'OFF' && F.phase === 'ROLL' && F.gsCmd >= 1 && (F.autoBrk !== 'MAX' || F.ias > 40 || F.abActive)) {
            F.abT += dt;
            F.abActive = F.abT >= (F.autoBrk === 'MAX' ? 0 : F.autoBrk === 'MED' ? 2 : 4);
        } else if (F.gsCmd < 1 || F.phase !== 'ROLL') { F.abActive = false; F.abT = 0; }
    }
    // 自動煞車的目標減速度（g）：LO 1.7 m/s²、MED 3 m/s²、MAX 最大煞車
    const AB_G = { LO: 1.7 / 9.81, MED: 3 / 9.81, MAX: 0.45 };

    // ---------- 推力：A/THR 狀態、模式、每具發動機的 N1 指令（每一步）----------
    function thrustStep(dt) {
        const R = n1Rating();
        const eng = (A.sys.state && A.sys.state.eng) || [];
        const run = [0, 1].map((i) => !!eng[i] && eng[i].s === 'run');
        const nRun = (run[0] ? 1 : 0) + (run[1] ? 1 : 0);
        const aeo = nRun === 2;
        const t = F.tla;
        const air = F.phase === 'AIR';
        const onGnd = !air;
        // 反推：地面、推力桿在 REV 範圍就展開（約 1.5 秒）
        for (let i = 0; i < 2; i++) F.rev[i] = approach(F.rev[i], onGnd && run[i] && isRev(t[i]) ? 1 : 0, 0.7, dt);
        // FLX：地面輸入了 FLEX 溫度、推力桿在 FLX/MCT；之後要推到 TOGA 或收到 CL 才變成 MCT（DSC-70-30-40）
        if (F.phase === 'GND') F.flxMode = R.flexOk;
        else if (F.flxMode && (t.some((v) => v > TLA.TOGA - 0.6) || t.every((v) => v <= TLA.CL + 0.6))) F.flxMode = false;
        // 自動 TOGA：地面、襟翼放下、沒有 FLEX、推力桿在 FLX/MCT——3 秒後 ENG THR LEVERS NOT SET，8 秒後自動 TOGA；
        // 推力桿到 TOGA 或 CL、或拉反推就解除
        if (F.autoToga && (t.some((v) => v > TLA.TOGA - 0.6 || near(v, TLA.CL) || isRev(v)))) F.autoToga = false;
        const atCond = F.phase !== 'ROLL' && onGnd && (F.slatPos > 1 || F.flapPos > 1) && !R.flexOk && t.some((v) => near(v, TLA.FLX)) && !t.some((v) => v > TLA.TOGA - 0.6);
        F.autoTogaT = atCond && !F.autoToga ? F.autoTogaT + dt : 0;
        if (F.autoTogaT >= 8) { F.autoToga = true; F.autoTogaT = 0; }
        F.thrLvrNotSet = atCond && F.autoTogaT >= 3;
        const lev = t.map((v) => leverN1(v, R, onGnd));
        // 兩支推力桿收到 IDLE（收的那一刻）：A/THR 正常斷開（A.FLOOR 作動中不算；推力桿本來就在 IDLE 時
        // A.FLOOR／TOGA LK 接上的 A/THR 要用 instinctive pb 斷開）
        const allIdle = t.every((v) => v <= 0.6);
        if (F.athr && allIdle && !F.idlePrev && !F.aFloor) athrOff('idle');
        F.idlePrev = allIdle;
        // 推力鎖：推力桿動了就解除
        if (F.thrLk && (!F.thrLkTla || t.some((v, i) => Math.abs(v - F.thrLkTla[i]) > 0.6))) F.thrLk = false;
        // A/THR 作動範圍（DSC-22_30-50-30）：兩支都在 IDLE 以上到 CL；或一支在這個範圍、另一支在 IDLE 或 CL 到 MCT 之間
        // （FLEX 起飛不算）；單發：運轉那具的推力桿在 IDLE 以上到 MCT
        const inA = (v) => v > 0.6 && v <= TLA.CL + 0.6;
        const mid = (v) => v > TLA.CL + 0.6 && v <= TLA.FLX + 0.6 && !F.flxMode;
        const opT = aeo ? Math.max(t[0], t[1]) : nRun === 1 ? t[run[0] ? 0 : 1] : 0;
        let range = false;
        if (aeo) range = (inA(t[0]) && inA(t[1])) || (inA(t[0]) && (near(t[1], 0) || mid(t[1]))) || (inA(t[1]) && (near(t[0], 0) || mid(t[0])));
        // 單發：FLEX 起飛中發動機失效時，推力桿還在 FLX/MCT 不會作動——要先收到 FLX/MCT 以下再推回來（DSC-22_30-50-30）
        else if (nRun === 1) range = opT > 0.6 && opT <= TLA.FLX + 0.6 && !(F.flxMode && near(opT, TLA.FLX));
        const sp = speeds();
        if (air && dt > 0) alphaFloor(sp, nRun);
        F.athrActive = F.athr && nRun > 0 && (range || F.aFloor || F.togaLk);
        if (F.retard && air && !apOn()) F.retard = false;   // RETARD 時最後一具 AP 斷開：回到 SPEED
        if (!F.athr) F.retard = false;
        // 模式（DSC-22_30-50-50）
        let mode = '', cmd = null, lim = false;
        if (F.athrActive) {
            if (F.aFloor) { mode = 'A.FLOOR'; cmd = R.toga; }
            else if (F.togaLk) { mode = 'TOGA LK'; cmd = R.toga; }
            else if (F.retard || F.phase === 'ROLL') { mode = 'THR IDLE'; cmd = R.idle; }
            else {
                lim = aeo ? t.every((v) => v < TLA.CL - 0.6) : opT < TLA.FLX - 0.6;
                if (['SRS', 'CLB', 'OP CLB'].includes(F.vert)) {
                    if (aeo && near(opT, TLA.CL)) { mode = 'THR CLB'; cmd = R.cl; }
                    else if (!aeo && near(opT, TLA.FLX)) { mode = 'THR MCT'; cmd = R.mct; }
                    else { mode = 'THR LVR'; cmd = Math.max(lev[0], lev[1]); }
                } else if (['OP DES', 'DES'].includes(F.vert)) { mode = 'THR IDLE'; cmd = R.idle; }
                else { mode = lim ? 'THR LVR' : usingMach() ? 'MACH' : 'SPEED'; cmd = speedN1(R, sp); }
            }
        }
        F.athrMode = mode;
        F.athrLimited = F.athrActive && lim;
        // A/THR 武裝、推力桿在作動範圍以上：MAN TOGA／MAN FLX／MAN MCT／MAN THR
        let man = '';
        if (F.athr && !F.athrActive) man = opT > TLA.TOGA - 0.6 ? 'TOGA' : near(opT, TLA.FLX) ? (F.flxMode ? 'FLX' : 'MCT') : 'THR';
        F.manThr = man;
        F.toThr = opT > TLA.TOGA - 0.6 || F.autoToga ? 'TOGA' : near(opT, TLA.FLX) && F.flxMode ? 'FLX' : '';
        // 每具發動機的 N1 指令：推力鎖 → 鎖住的值；A.FLOOR／TOGA LK → TOGA；反推（展開前是反推慢車）；
        // A/THR 作動 → A/THR 的指令，最多到推力桿位置的推力；其他 → 推力桿位置
        F.n1c = [0, 1].map((i) => {
            if (F.thrLk && F.thrLkN1) return F.thrLkN1[i];
            if (F.athrActive && (F.aFloor || F.togaLk)) return R.toga;
            if (isRev(t[i])) return onGnd ? (F.rev[i] > 0.95 ? lev[i] : R.revIdle) : R.idle;
            if (F.autoToga) return R.toga;
            if (F.athrActive && cmd !== null) return clamp(cmd, R.idle, Math.max(R.idle, lev[i]));
            return lev[i];
        });
        // 舊的單一推力值（a320-sys.js 的引擎模型沒有讀 n1Cmd 時用它；聲音也用它）：換算成同樣的 N1
        const th = F.n1c.map((n, i) => (run[i] ? Math.pow(clamp((n - 19.5) / (93 - 19.5), 0, 1), 2) : 0));
        F.thrust = nRun ? (th[0] + th[1]) / nRun : 0;
        // TOGA 檔（重飛用：從別的位置推到 TOGA 的那一刻）
        const toga = t.some((v) => v > TLA.TOGA - 0.6);
        if (toga && !F.togaPrev) F.togaEdge = true;
        if (!toga) F.togaEdge = false;
        F.togaPrev = toga;
        // LVR CLB／LVR MCT／LVR ASYM（DSC-22_30-50-30）：A/THR 武裝或作動、離地 100 呎以上
        let lvr = '';
        if (F.athr && air && agl() > 100 && !F.aFloor && !F.togaLk) {
            if (aeo) {
                const below = t.every((v) => v < TLA.CL - 0.6);
                const above = t.some((v) => v > TLA.CL + 0.6);
                const toPh = !F.thrRedDone && t.some((v) => v >= TLA.FLX - 0.6);   // 推力減小高度之前的 MAN TOGA／FLX
                if ((below || above) && !toPh) lvr = 'LVR CLB';
                else if (!below && !above && !near(t[0], t[1]) && t.some((v) => near(v, TLA.CL)) && !t.some((v) => v <= 0.6)) lvr = 'LVR ASYM';
            } else if (nRun === 1 && (opT < TLA.FLX - 0.6 || (F.thrRedDone && opT > TLA.FLX + 0.6))) lvr = 'LVR MCT';
        }
        F.lvrMsg = lvr;
        const want = lvr === 'LVR CLB' || lvr === 'LVR MCT';
        if (want && !F.lvrClb) F.lvrChT = 0;
        F.lvrClb = want;
        // 閃 LVR CLB 時每 5 秒單響；推力桿在 CL 以下時 MASTER CAUT 也閃（DSC-22_30-80-20）
        if (want && dt > 0) { F.lvrChT -= dt; if (F.lvrChT <= 0) { F.lvrChT = 5; lvrChime(); } }
        if (!want || !F.athrLimited) lvrCautOff();
    }
    // A/THR SPEED/MACH：算出要多少推力才能用平順的加速度到目標速度，換成 N1
    function speedN1(R, sp) {
        const tgt = targetIas();
        const a = clamp((tgt - F.ias) * 0.3 - (F.iasTr || 0) * 0.5, -1.5, 1.5);
        let need;
        if (F.phase === 'AIR') {
            const tas = Math.max(60, tasFromIas(F.ias, F.alt));
            need = dragW(F.ias, sp.gd) + clamp(F.vs / (tas * 101.27), -0.35, 0.35) + a / G_KT;
        } else need = 0.03 + a / G_KT;
        return n1Of(Math.max(0, need) / tmaxW(), R);
    }
    // A.FLOOR（DSC-22_40-30、DSC-22_30-50-50）：攻角超過 α FLOOR（這裡用對應的速度，減速越快越早觸發）→ TOGA，
    // 不管推力桿和 A/THR；條件消失、速度回到 VLS 以上 → TOGA LK（TOGA 鎖住），斷開 A/THR 才解除。
    // 離地到進場 100 呎都有；M .60 以上、單發且襟翼放下、替代／直接法則時沒有。
    function alphaFloor(sp, nRun) {
        const law = !A.sys.flightCtlOK || A.sys.flightCtlOK();
        const avail = F.power && A.sys.apPower() && nRun > 0 && law && machOf(F.ias, F.alt) < 0.6 &&
            !(nRun < 2 && (F.slatPos > 1 || F.flapPos > 1)) && !(agl() < 100 && F.vs <= 0) && F.vlsT > 1;
        const trig = sp.afloor + Math.max(0, -(F.iasTr || 0)) * 1.5;
        if (!F.aFloor && avail && F.ias < trig) {
            F.aFloor = true; F.togaLk = false; F.thrLk = false; F.athr = true; F.retard = false;
            emit('aFloor');
            A.toast('A.FLOOR：攻角太大，自動加到 TOGA 推力（不管推力桿在哪裡）。速度回到 VLS 以上會變成 TOGA LK，要按推力桿上的 A/THR 斷開鈕才解除。');
        }
        if (F.aFloor && (!avail || F.ias >= sp.vls)) { F.aFloor = false; F.togaLk = true; }
    }
    function lvrChime() {
        const caut = F.athrLimited;
        if (!emit('lvrClb', { msg: F.lvrMsg, caut })) return;   // ECAM 接手了（preventDefault）
        const st = A.sys.state;
        if (A.snd && A.snd.chime && st && st.buses && st.buses.dcbat) A.snd.chime(1);
        if (caut && A.fault && A.fault.master) { A.fault.master.caut = true; F.lvrCaut = true; }
    }
    function lvrCautOff() {
        if (!F.lvrCaut) return;
        F.lvrCaut = false;
        const fw = A.fault && A.fault.fwc;
        if (A.fault && A.fault.master && !(fw && (fw.athr || Object.keys(fw.amber || {}).length))) A.fault.master.caut = false;
    }
    // L/G GEAR NOT DOWN 的觸發條件（PRO-ABN-LG）：起落架沒放下鎖住、離地 750 呎以下，而且
    // 兩具 N1 都不到 75%（單發時運轉那具不到 97%），或襟翼在 1 以上、不是起飛推力。給 ECAM 用；起落架手柄的紅色箭頭也照這個亮。
    fcu.gearNotDown = function () {
        if (F.phase !== 'AIR' || F.gearDown || agl() >= 750) return false;
        const run = A.sys.state.eng.filter((x) => x.s === 'run');
        const lowN1 = run.length === 2 ? run.every((x) => x.n1 < 75) : run.length === 1 ? run[0].n1 < 97 : true;
        const toPwr = F.tla.some((v) => v >= TLA.FLX - 0.6);
        // 'N1'＝推力低的條件、'FLAPS'＝襟翼條件（這時聲音只能用 EMER CANC 停），false＝沒有觸發
        return lowN1 ? 'N1' : F.flapLever >= 1 && !toPwr ? 'FLAPS' : false;
    };
    // 目前的慢車 N1（地面 19.5 %；空中隨高度、襟翼放下時是進場慢車），給 E/WD 的 IDLE 指示
    fcu.idleN1 = () => n1Rating().idle;
    // 推力桿位置對應的 N1（E/WD 的藍色圓圈）
    fcu.tlaN1 = (i) => leverN1((F.tla || [0, 0])[i] || 0, n1Rating(), F.phase !== 'AIR');
    // 目前的最大 N1（TOGA），E/WD 的琥珀色 N1 上限
    fcu.n1Max = () => n1Rating().toga;
    /* /LEV */

    // ---------- 飛行模型 ----------
    fcu.step = function (dt) {
        F.power = A.sys.power();
        if (!F.power && apOn()) disengageAll('power');
        // AP 和 A/THR 要交流電（FMGC）：只剩電池或 ELEC EMER CONFIG 時斷開（非正常斷開）
        if (apOn() && !A.sys.apPower()) disengageAll('power');
        if (F.athr && (!F.power || !A.sys.apPower())) athrOff('power');
        leverStep(dt);
        thrustStep(dt);
        const R = n1Rating();
        if (F.phase === 'GND') {
            F.ias = 0;
            // 推力桿推到 FLX/MCT 或 TOGA：開始起飛滾行（檢查沒過就等推力桿收回再試）
            const fwd = F.tla.some((v) => v >= TLA.FLX - 0.6);
            if (fwd && !F.toBlocked) beginTakeoff();
            else if (!fwd) F.toBlocked = false;
            return;
        }

        const engines = A.sys.enginesRunning();
        if (F.phase === 'TO') {
            // 推力桿收回 IDLE（或拉反推）：中止起飛
            if (F.tla.every((v) => v <= 0.6)) {
                F.phase = 'ROLL'; F.rto = true; F.lat = ''; F.vert = '';
                A.toast('中止起飛（REJECTED TAKEOFF）：推力收回慢車' + (F.ias > 72 && F.spdArm ? '、地面擾流板展開' : '') + '，拉反推、煞車。');
                return;
            }
            // 停留煞車拉著：飛機不會動（ECAM 的 CONFIG PARK BRK 由 a320-ecam／fault 負責）
            if (F.parkBrk) {
                if (F.ias < 1 && !F.pbToast) { F.pbToast = true; A.toast('停留煞車（PARK BRK）還拉著，飛機不會動：放開停留煞車（P 鍵）。'); }
                F.ias = Math.max(0, F.ias - G_KT * 0.45 * dt);
                return;
            }
            F.pbToast = false;
            // 起飛滾行：推力／重量減掉滾動摩擦和空氣阻力
            const aero = (0.025 + 0.0004 * F.slatPos + 0.0007 * F.flapPos) * Math.pow(F.ias / 150, 2);
            F.ias = Math.max(0, F.ias + G_KT * (thrustW(R) - 0.015 - aero) * dt);
            const v = tasFromIas(F.ias, 0);
            F.x += (Math.max(0, v + windVec().x) / 3600) * dt;
            if (F.ias >= (F.vr || 150)) {
                F.phase = 'AIR'; F.alt = F.elev + 1; F.vlsT = 0;
                F.autoBrk = 'OFF'; F.abActive = false;   // 自動煞車離地後解除
                A.toast('V1、抬輪。正爬升後把起落架手柄收到 UP（G 鍵）。');
                // 沒有 SRS（沒輸入 V2）：機長自己拉起來爬升，5 秒後 V/S 接上（用當時的垂直速度）
                if (F.vert !== 'SRS') { F.vs = 1800; F.vsAt = 5; }
            }
            return;
        }
        if (F.phase === 'ROLL') {
            // 減速：煞車（沒有自動煞車時當作機組輕踩；地面擾流板展開後輪子壓得比較緊）、空氣阻力（擾流板加倍）、
            // 反推（負推力）。自動煞車作動時把總減速度調到 LO／MED 的目標，MAX 是最大煞車；停留煞車拉著就是全力煞車。
            const aero = (0.025 + 0.0004 * F.slatPos + 0.0007 * F.flapPos) * (1 + F.gndSpl) * Math.pow(F.ias / 150, 2);
            const thrW = thrustW(R);
            const other = 0.015 + aero - thrW;
            let brake = F.belly ? 0.35 : 0.05 + 0.04 * F.gndSpl;
            if (F.abActive) brake = F.autoBrk === 'MAX' ? AB_G.MAX : clamp(AB_G[F.autoBrk] - other, 0, 0.5);
            if (F.parkBrk) brake = 0.45;
            if (F.ias <= 0.5) brake = 0;
            F.decelG = brake + other;
            F.abDecel = F.abActive && F.decelG >= 0.8 * AB_G[F.autoBrk];
            F.ias = clamp(F.ias - G_KT * F.decelG * dt, 0, 170);
            F.hdg += wrap180(RWY_HDG - F.hdg) * Math.min(1, dt * 1.5);
            F.y += (0 - F.y) * Math.min(1, dt * 0.6);
            F.x += (F.ias / 3600) * dt;
            // 自動降落的 ROLL OUT：AP 一直接著，減速到 30 節以下由機長斷開（FMA 的 ROLL OUT 留著）
            if (apOn() && F.ias < 30) {
                F.ap1 = F.ap2 = false;
                apOffEvent('rollout');
                A.toast('減速到 30 節以下：機長斷開 AP，接手滑行。');
            }
            if (!F.revRemind && F.ias < 70 && F.tla.some((v) => v < TLA.REVI - 1)) { F.revRemind = true; A.toast('70 節：反推收回 REV IDLE（T 鍵往前一格），停下來前收回 IDLE。'); }
            if (F.ias < 3 && thrW <= 0.02) {
                F.phase = 'GND'; F.ias = 0; F.lat = ''; F.rto = false; F.retard = false; F.belly = false;
                F.autoBrk = 'OFF'; F.abActive = false; F.abDecel = false;   // 機組踩煞車：自動煞車解除
                A.toast('已停止。推力桿收回 IDLE、減速板收回 RET（解除地面擾流板預位）、收襟翼。可以再按「起飛」，或換一個情境。');
            }
            return;
        }

        // ---- 空中 ----
        F.vlsT += dt;
        if (apOn() && A.sys.attOK() < 1) { disengageAll('att'); A.toast('AP 斷開：姿態資料消失。'); }
        checkArmed();
        checkFailure();
        checkMinimums();
        if (F.phase !== 'AIR') return;
        // 兩具 AP 只能在進場時一起用：離開進場模式就剩 AP1
        if (F.ap1 && F.ap2 && !dualApOK()) { F.ap2 = false; A.toast('已不在 ILS 進場或重飛模式：AP2 斷開，留下 AP1。'); }

        // 推力減小高度（THR RED，離地 1500 呎）：推力桿還在 TOGA／FLX 時第 3 行閃 LVR CLB（thrustStep），要機組收到 CL
        if (!F.thrRedDone && agl() >= THR_RED) {
            F.thrRedDone = true;
            if (F.athr && F.tla.some((v) => v > TLA.CL + 0.6)) A.toast('THR RED：FMA 閃 LVR CLB，把推力桿收到 CL（Shift＋T 往後一格，或拖曳推力桿），A/THR 才開始控制推力（THR CLB）。');
        }
        // 推力桿推到 TOGA：SRS GA（襟翼手柄至少在 1，不在起飛 SRS）
        if (F.togaEdge) { F.togaEdge = false; if (F.flapLever > 0 && !(F.vert === 'SRS' && !F.ga)) engageGa(); }
        // FMS 進場階段：下降中、離地 7200 呎以下放了襟翼
        if (!F.fmsAppr && !F.ga && F.thrRedDone && F.vert !== 'SRS' && F.flapLever > 0 && F.vs < -300 && agl() < 7200) F.fmsAppr = true;
        // 教學提示：進場低於 1000 呎還沒放起落架（真的警告 L/G GEAR NOT DOWN 由 ECAM 負責，見 fcu.gearNotDown）
        if (!F.gearRemind && apprPhase() && F.gearPos < 1 && F.vs < -200 && agl() < 1000) {
            F.gearRemind = true;
            A.toast('起落架還沒放下！把起落架手柄放到 DOWN（G 鍵）。');
        }

        // 起飛 SRS 時一具發動機失效：速度目標記住失效那一刻的速度（限制在 V2 到 V2＋15）
        if (F.vert === 'SRS' && !F.ga && engines < 2 && F.srsMem === null) F.srsMem = clamp(F.ias, v2Speed(), v2Speed() + 15);
        // 沒有 SRS 的起飛：離地 5 秒後 V/S 接上
        if (F.vsAt !== null && F.vsAt !== undefined) {
            F.vsAt -= dt;
            if (F.vsAt <= 0) { F.vsAt = null; if (!F.vert) { F.vert = 'V/S'; F.vsSel = round100(F.vs); F.vsPreset = false; } }
        }
        // ALT* 退回 V/S 之後 5 秒內沒有確認：三聲提示
        if (F.revT > 0) { F.revT -= dt; if (F.revT <= 0) { F.revT = 0; tripleClick(F.revWhy); } }
        // 重飛後武裝的 NAV：高於 100 呎、進到航線這一段的截獲範圍（離航段 1 海里內、方向差不到 90°）就接上
        if (F.navArm && agl() > 100 && F.wp < F.route.length) {
            const w = F.route[F.wp];
            const a = F.wp > 0 ? F.route[F.wp - 1] : (F.navFrom || { x: F.x, y: F.y });
            const lx = w.x - a.x, ly = w.y - a.y, L = Math.hypot(lx, ly) || 1;
            const xt = Math.abs(((F.x - a.x) * ly - (F.y - a.y) * lx) / L);
            const legTrk = Math.atan2(lx, ly) * R2D;
            if (xt < 1 && Math.abs(wrap180(legTrk - F.trk)) < 90) {
                F.navArm = false; F.lat = 'NAV'; F.hdgMgd = true; F.hdgPreset = false;
                A.toast('NAV 接上：沿重飛航線飛。');
            }
        }

        // SRS 到離地 1500 呎後轉成爬升（起飛或重飛）
        if (F.vert === 'SRS' && agl() >= 1500) {
            if (apOn()) {
                const wasGa = F.ga;
                // 重飛：GA TRK 一直保持，直到機長選 NAV（推 HDG 旋鈕）或拉出 HDG
                if (!wasGa) F.lat = F.hdgMgd && F.route.length ? 'NAV' : 'HDG';
                if (F.lat === 'HDG') F.hdgMgd = false;
                F.vert = F.altSel > F.alt + 100 ? (F.spdMgd ? 'CLB' : 'OP CLB') : 'ALT';
                if (F.vert === 'ALT') F.holdAlt = F.altSel;
                F.ga = false;
                A.toast(wasGa ? '離地 1500 呎：加速高度，轉成爬升到 FCU 高度；橫向維持 GA TRK。推 HDG 旋鈕接 NAV，或拉出 HDG 繞回來，再按 APPR 重新進場。' : '1500 呎：轉成爬升模式。到 F 速度收襟翼 1、S 速度收到 0（Shift＋F）。');
            } else if (!F.warnedAp) {
                F.warnedAp = true;
                A.toast('1500 呎了還沒接 AP：按 AP1，不然飛機只會維持目前的爬升率。');
                F.lat = ''; F.vert = ''; F.ga = false;
            }
        }
        if (!F.vert && !apOn()) F.warnedAp = false;

        // 陣風：指示空速隨機起伏，A/THR 會去修正
        if (cfg.gust > 0) {
            const g0 = F.gust;
            F.gust = clamp(F.gust + (-F.gust * 0.8 + (Math.random() * 2 - 1) * cfg.gust * 2.2) * dt, -cfg.gust, cfg.gust);
            F.ias += F.gust - g0;
        } else F.gust = 0;

        const sp = speeds();
        const tgt = targetIas();
        const tas = tasFromIas(F.ias, F.alt);
        const gs = Math.max(40, F.gsKt || tas);
        // 能量：推力／重量（發動機實際 N1）和阻力／重量
        const thrW = thrustW(R);
        // 地面效應：離地 80 呎以下誘導阻力變小（拉平時速度不會掉太多）
        const dw = dragW(F.ias, sp.gd) * (0.45 + 0.55 * clamp(agl() / 80, 0, 1));
        // 用俯仰控制速度的模式（SRS、CLB、OP CLB、OP DES、DES）：速度照目標，推力多寡改變爬升／下降率——
        // 在正常的推力（爬升 CL、下降慢車、乾淨構型）時就是原本的路徑，推力少就爬得慢，減速板、襟翼、起落架讓下降變陡
        const pitchMode = (apOn() || F.vert === 'SRS') && ['SRS', 'CLB', 'OP CLB', 'OP DES', 'DES'].includes(F.vert);

        // 垂直速度
        let cmd = F.handFly ? (agl() < 40 ? flareCmd() : pathCmd(gs)) : vertCmd(tgt, gs);
        if (pitchMode) {
            if (F.vert === 'SRS' || F.vert === 'CLB' || F.vert === 'OP CLB') {
                const ref = F.vert === 'SRS' ? 0.2 : Math.max(0.012, fracOf(R.cl, R) * tmaxW() - dw);
                cmd *= clamp((thrW - dw) / ref, -1.5, 1.6);
            } else cmd *= clamp((dw - thrW) / dragW(F.ias, sp.gd, true), 0.1, 3);
        }
        const manual = !apOn() && F.vert !== 'SRS' && !F.handFly;
        if (!manual) F.vs += (cmd - F.vs) * Math.min(1, dt / 1.4);

        // 速度
        if (engines === 0) athrOff('engines');
        if (pitchMode) F.ias = approach(F.ias, tgt, F.ias < tgt ? 1.6 : 2.2, dt);
        else F.ias += G_KT * (thrW - dw - clamp(F.vs / (Math.max(60, tas) * 101.27), -0.35, 0.35)) * dt;
        // α MAX（正常法則的高攻角保護）：速度不會再低，飛機用掉高度來保住速度
        if (F.ias < sp.amax && F.vlsT > 2) {
            F.ias = sp.amax;
            if (!pitchMode) F.vs = Math.min(F.vs, (thrW - dw) * Math.max(60, tas) * 101.27);
        }
        // α PROT：AP 斷開（高攻角保護作動）
        if (apOn() && F.vlsT > 10 && agl() > 100 && F.ias < sp.aprot - 1) { disengageAll('aprot'); A.toast('速度掉到 α PROT：AP 斷開（高攻角保護）。加推力、放低機頭。'); }
        // 自動降落 RETARD（DSC-22_30-50-50）：LAND、FLARE、A/THR SPEED，約 30 呎 A/THR 收到慢車；10 呎報 RETARD，機組把推力桿收到 IDLE
        if (!F.retard && F.athrActive && apOn() && F.vert === 'FLARE' && agl() < 30 && !F.aFloor && !F.togaLk) F.retard = true;

        // 橫向
        const guided = apOn() || F.lat === 'RWY' || F.lat === 'GA TRK' || F.handFly;
        const hdgTarget = F.handFly ? locHeading() : guided ? latCmd() : F.hdg;
        const err = wrap180(hdgTarget - F.hdg);
        const V = tas * 0.5144;
        const bankMax = 25;
        const bankCmd = guided ? clamp(err * 1.1, -bankMax, bankMax) : 0;
        F.fdBank = bankCmd;
        F.fdVs = cmd;
        const ip = F.iasPrev === undefined ? F.ias : F.iasPrev;
        F.iasTr += ((F.ias - ip) / Math.max(dt, 1e-3) - F.iasTr) * Math.min(1, dt * 1.2);
        F.iasPrev = F.ias;
        F.bank += (bankCmd - F.bank) * Math.min(1, dt / 1.2);
        const turn = Math.min(3, Math.abs(9.81 * Math.tan(F.bank * D2R) / V) * R2D) * Math.sign(F.bank);
        F.hdg = wrap360(F.hdg + turn * dt);

        // 位置和高度
        const w = windVec();
        F.vxKt = tas * Math.sin(F.hdg * D2R) + w.x;
        F.vyKt = tas * Math.cos(F.hdg * D2R) + w.y;
        F.gsKt = Math.hypot(F.vxKt, F.vyKt);
        F.trk = wrap360(Math.atan2(F.vxKt, F.vyKt) * R2D);
        F.x += (F.vxKt / 3600) * dt;
        F.y += (F.vyKt / 3600) * dt;
        F.alt = clamp(F.alt + (F.vs / 60) * dt, F.elev, 41000);
        // 飛過的航點自動往下一個排（不管現在是不是 NAV 模式）
        if (F.wp < F.route.length && F.lat !== 'NAV') {
            const w = F.route[F.wp];
            const dx = w.x - F.x, dy = w.y - F.y;
            const ahead = dx * F.vxKt + dy * F.vyKt;
            if (Math.hypot(dx, dy) < 1.6 || (ahead < 0 && Math.hypot(dx, dy) < 8)) F.wp++;
        }

        // 姿態角（顯示用）：攻角大約和 (VS／速度)² 成正比（1.28 VS 時約 6°）
        const gamma = Math.atan2(F.vs, tas * 101.27) * R2D;
        F.aoa = clamp(12 * Math.pow(sp.vs / Math.max(60, F.ias), 2) - 1.5, 0, 16);
        F.pitch = gamma + F.aoa;

        if (F.alt <= F.elev && F.vs <= 0) { land(F.vs); return; }

        // 軌跡
        F.trailT = (F.trailT || 0) + dt;
        if (F.trailT >= 4) { F.trailT = 0; F.trail.push([F.x, F.y]); if (F.trail.length > 90) F.trail.shift(); }
    };

    // ---------- 說明文字 ----------
    function vertHelp() {
        const tgt = pad(F.altSel, 0);
        switch (F.vert) {
            case 'SRS': return F.ga ? `重飛 SRS：TOGA 推力，用俯仰維持 ${Math.round(srsIas())} 節（重飛那一刻的速度和 VAPP 取大的）爬升；離地 1500 呎轉成爬升到 ${tgt} 呎。` : `起飛中：SRS 用俯仰維持 ${Math.round(srsIas())} 節（離地後 V2＋10；只剩一具發動機時是失效那一刻的速度，限制在 V2 到 V2＋15），PFD 的速度三角形停在 V2；到 1500 呎轉成爬升。`;
            case 'ALT CRZ': return `ALT CRZ：在 MCDU 的巡航高度 FL${Math.round(F.holdAlt / 100)} 保持平飛（管理模式）。`;
            case 'FINAL': return 'FINAL APP：RNAV（GPS）進場，沿電腦算出的 3° 路徑下降。最低高度 350 呎時要看到跑道，AP 會斷開改目視落地。';
            case 'ALT': return `ALT：保持 ${Math.round(F.holdAlt)} 呎。`;
            case 'ALT*': return `ALT*：正在平順地截獲 ${Math.round(F.holdAlt)} 呎。`;
            case 'OP CLB': return `OP CLB（開放爬升）：用爬升推力，靠俯仰維持速度，一路爬到 FCU 高度 ${tgt} 呎。`;
            case 'OP DES': return `OP DES（開放下降）：推力收到慢車，靠俯仰維持速度，一路下降到 FCU 高度 ${tgt} 呎。`;
            case 'CLB': return `CLB（管理爬升）：依飛行計畫的速度剖面爬升到 FCU 高度 ${tgt} 呎。`;
            case 'DES': return `DES（管理下降）：沿著電腦算出的約 3° 路徑下降到 FCU 高度 ${tgt} 呎。`;
            case 'V/S': return `V/S：維持 ${F.vsSel >= 0 ? '+' : ''}${F.vsSel} 呎／分。如果方向對，會自動截獲 FCU 高度 ${tgt} 呎。`;
            case 'G/S*': return 'G/S*：正在截獲下滑道。';
            case 'G/S': return 'G/S：沿著 3° 下滑道下降，速度由推力控制。';
            case 'LAND': return 'LAND：自動進場最後階段，AP 沿著航向台和下滑道飛。';
            case 'FLARE': return 'FLARE：拉平，把下降率收小再接地。';
            default:
                if (F.handFly) return '目視手動落地（模擬）：AP 已斷開，機長沿跑道中心線和 3° 路徑落地。';
                return apOn() || F.phase !== 'AIR' ? '' : 'AP 沒有接上：飛機維持目前的航向和垂直速度，不會自動修正。';
        }
    }
    function latHelp() {
        switch (F.lat) {
            case 'HDG': return `HDG：飛選定航向 ${pad(F.hdgSel, 3)}°。`;
            case 'NAV': return F.wp < F.route.length ? `NAV：沿航線飛向 ${F.route[F.wp].n}。` : 'NAV：航線結束，維持最後的航向。';
            case 'LOC*': return 'LOC*：正在截獲航向台中心線。';
            case 'LOC': return `LOC：沿著航向台中心線（${runway().name}，航向 ${pad(runway().hdg, 3)}）。`;
            case 'APP NAV': return `APP NAV：沿 GPS 最後進場航道（${runway().name}）。`;
            case 'GA TRK': return 'GA TRK：重飛時保持目前的地面航跡。';
            case 'LAND': return '';
            case 'RWY': return 'RWY：起飛滾行時保持跑道方向。';
            case 'ROLL OUT': return 'ROLL OUT：著陸滾行，沿跑道中心線減速。';
            default: return '';
        }
    }
    /* LEV */
    // 推力的說明（A/THR 和推力桿）
    function thrHelp() {
        if (F.phase === 'GND') return F.power ? '推力桿推到 FLX/MCT（有 FLEX 溫度）或 TOGA 開始起飛滾行；起飛前放開停留煞車、襟翼放 1 以上、減速板拉起預位地面擾流板、AUTO/BRK 按 MAX。' : '';
        if (F.thrLk) return 'THR LK（第 3 行閃）：A/THR 非正常斷開，推力鎖在斷開前的值（ECAM ENG THRUST LOCKED）。動一下推力桿就解除，之後推力照推力桿位置。';
        if (F.aFloor) return 'A.FLOOR：攻角太大，不管推力桿在哪裡都是 TOGA 推力。';
        if (F.togaLk) return 'TOGA LK：A.FLOOR 條件消失，TOGA 推力鎖住；按推力桿上的 A/THR 斷開鈕解除，推力回到推力桿位置。';
        let s = '';
        if (F.athr && !F.athrActive) {
            const m = F.manThr === 'FLX' ? `MAN FLX ${F.flex}` : 'MAN ' + F.manThr;
            s = `${m}：推力桿在 CL 以上，推力照推力桿，A/THR 只是武裝（藍色）。` + (F.thrRedDone ? '把推力桿收到 CL，A/THR 開始控制。' : `離地 ${THR_RED} 呎（THR RED）閃 LVR CLB 時收到 CL。`);
        } else if (F.athrActive) {
            const m = F.athrMode;
            s = F.athrLimited ? 'THR LVR：兩支推力桿都在 CL 以下，A/THR 的推力被推力桿位置限制（ECAM AUTO FLT A/THR LIMITED）。把推力桿推回 CL。'
                : m === 'THR CLB' ? 'A/THR：THR CLB，推力在爬升推力（CL 檔是 A/THR 的最大推力）。'
                    : m === 'THR IDLE' ? (F.retard ? 'A/THR：RETARD，推力收到慢車；聽到 RETARD 就把推力桿收到 IDLE（A/THR 斷開）。' : 'A/THR：THR IDLE，推力在慢車，用俯仰控制速度。')
                        : m === 'THR LVR' ? 'A/THR：THR LVR，推力照推力桿位置（推力桿不在 CL 檔）。'
                            : `A/THR：${m}，推力在 IDLE 到 CL 之間自動調整來維持目標速度。`;
        } else if (F.phase === 'AIR' || F.phase === 'ROLL') s = '手動推力：A/THR 沒有接上，推力照推力桿位置' + (F.phase === 'AIR' ? '，速度要自己用推力桿控制。' : '。');
        if (F.lvrMsg === 'LVR ASYM') s += ' LVR ASYM：兩支推力桿位置不一樣。';
        return s;
    }
    /* /LEV */
    function modeHelp() {
        const a = [vertHelp(), latHelp()].filter(Boolean);
        const th = thrHelp();
        if (th) a.push(th);
        if (F.phase === 'AIR') {
            const cap = capability();
            if (cap) {
                const w = WX[cfg.wx] || WX.clear;
                const mm = minFor(cap);
                a.push(cap === 'RNAV' ? `進場能力：RNAV（GPS），MDA ${Math.round(F.elev + mm)} 呎（離地 ${mm} 呎）。天氣：${w.name}。`
                    : `進場能力：${cap}，${cap === 'CAT 3 DUAL' && typeof F.dh !== 'number' ? (F.dh === 'NO' ? 'NO DH' : '沒有輸入 DH') + '（警戒高 100 呎）' : `決斷高 ${mm} 呎`}。天氣：${w.name}。`);
            }
            if (!F.locOK || !F.gsOK) a.push(`ILS 故障：${!F.locOK ? 'LOC' : ''}${!F.locOK && !F.gsOK ? '、' : ''}${!F.gsOK ? 'G/S' : ''} 沒有訊號。`);
        }
        if (F.touchdownMsg && F.phase !== 'AIR') a.unshift(F.touchdownMsg + '。');
        return a.join('\n');
    }

    // ---------- 畫面：FCU ----------
    let ui = null;
    let cache = {};
    fcu.invalidate = function () { cache = {}; levCache = {}; };

    function winText(kind) {
        if (!F.power) return '';
        switch (kind) {
            case 'spd':
                if (F.spdMgd && !F.spdPreset) return '---';
                return F.machMode ? F.machSel.toFixed(2).replace(/^0/, '') : String(F.spdSel);
            case 'hdg': return F.hdgMgd && !F.hdgPreset ? '---' : pad(F.hdgSel, 3);
            case 'alt': return String(F.altSel);
            case 'vs':
                if (F.vert === 'V/S' || F.vsPreset) return (F.vsSel < 0 ? '-' : '+') + pad(Math.abs(F.vsSel), 4);
                return '-----';
        }
        return '';
    }

    function buildFCU(host) {
        host.textContent = '';
        const grp = (cls) => { const g = el('div', 'ck-fcu-grp ' + cls); host.append(g); return g; };
        const label = (g, spans) => {
            const r = el('div', 'ck-fcu-lab');
            const o = {};
            spans.forEach(([key, t]) => { const s = el('span', '', t); r.append(s); o[key] = s; });
            g.append(r);
            return o;
        };
        const win = (g, n, name) => {
            const w = el('div', 'ck-win');
            const d = U.seg7(n, name);
            const dot = el('i', 'ck-md');
            dot.setAttribute('aria-hidden', 'true');
            w.append(d.el, dot);
            g.append(w);
            return { d, dot };
        };
        ui = {};

        // SPD
        let g = grp('g-spd');
        ui.spdLab = label(g, [['spd', 'SPD'], ['mach', 'MACH']]);
        ui.spd = win(g, 3, '速度視窗');
        g.append(U.knob({ id: 'spd', label: 'SPD', onTurn: k.spdTurn, onPush: k.spdPush, onPull: k.spdPull, pushHelp: '管理速度', pullHelp: '選定速度' }).el);
        const sm = el('button', 'ck-fb ck-fb-wide', 'SPD／MACH');
        sm.type = 'button';
        sm.addEventListener('click', k.spdMach);
        g.append(sm);

        // HDG
        g = grp('g-hdg');
        ui.hdgLab = label(g, [['hdg', 'HDG'], ['trk', 'TRK']]);
        ui.hdg = win(g, 3, '航向視窗');
        g.append(U.knob({ id: 'hdg', label: 'HDG', onTurn: k.hdgTurn, onPush: k.hdgPush, onPull: k.hdgPull, pushHelp: '管理航向（NAV）', pullHelp: '選定航向（HDG）' }).el);

        // 中央按鈕
        g = grp('g-mid');
        ui.btn = {};
        const defs = [['loc', 'LOC', pressLOC], ['ap1', 'AP1', () => pressAP(1)], ['ap2', 'AP2', () => pressAP(2)],
            ['appr', 'APPR', pressAPPR], ['athr', 'A/THR', pressATHR], ['exped', 'EXPED', pressEXPED]];
        const grid = el('div', 'ck-fcu-btns');
        defs.forEach(([id, l, fn]) => { const b = U.fcuButton({ id, label: l }, fn); ui.btn[id] = b; grid.append(b.el); });
        g.append(grid);

        // ALT
        g = grp('g-alt');
        ui.altLab = label(g, [['alt', 'ALT'], ['step', '100']]);
        ui.alt = win(g, 5, '高度視窗');
        const altK = U.knob({ id: 'alt', label: 'ALT', ring: true, onTurn: k.altTurn, onPush: () => k.altGo(true), onPull: () => k.altGo(false), onRing: k.altRing, pushHelp: '管理爬升／下降', pullHelp: '開放爬升／下降' });
        g.append(altK.el);
        ui.altStep = el('p', 'ck-note caption-5', '外圈：點一下切換 100／1000 呎');
        g.append(ui.altStep);

        // V/S
        g = grp('g-vs');
        ui.vsLab = label(g, [['vs', 'V/S'], ['fpa', 'FPA']]);
        ui.vs = win(g, 5, '垂直速度視窗');
        g.append(U.knob({ id: 'vs', label: 'V/S', onTurn: k.vsTurn, onPush: k.vsPush, onPull: k.vsPull, pushHelp: '垂直速度歸零', pullHelp: '啟動 V/S' }).el);
    }

    function renderPanel() {
        if (!ui) return;
        const set = (key, val, fn) => { if (cache[key] !== val) { cache[key] = val; fn(val); } };
        set('spd', winText('spd'), (t) => ui.spd.d.set(t));
        set('hdg', winText('hdg'), (t) => ui.hdg.d.set(t));
        set('alt', winText('alt'), (t) => ui.alt.d.set(t));
        set('vs', winText('vs'), (t) => ui.vs.d.set(t));
        set('spdDot', F.power && F.spdMgd, (v) => ui.spd.dot.classList.toggle('on', v));
        set('hdgDot', F.power && F.hdgMgd, (v) => ui.hdg.dot.classList.toggle('on', v));
        // ALT 管理點：垂直模式是管理模式（CLB、DES、ALT CRZ、FINAL APP）時亮
        set('altDot', F.power && ['CLB', 'DES', 'ALT CRZ', 'FINAL'].includes(F.vert), (v) => ui.alt.dot.classList.toggle('on', v));
        set('mach', F.power && F.machMode, (v) => { ui.spdLab.mach.classList.toggle('on', v); ui.spdLab.spd.classList.toggle('on', !v && F.power); });
        set('step', F.altStep, (v) => { ui.altLab.step.textContent = String(v); });
        const lit = {
            ap1: F.power && F.ap1, ap2: F.power && F.ap2, athr: F.power && F.athr,
            loc: F.power && !rnav() && (F.locArm || F.lat === 'LOC*' || F.lat === 'LOC' || F.lat === 'LAND'),
            appr: F.power && (F.apprArm || VERT_APP.includes(F.vert) || (rnav() && F.lat === 'APP NAV')),
            exped: F.power && F.expedite
        };
        for (const id in lit) set('b' + id, lit[id], (v) => ui.btn[id].set(v));
    }

    // ---------- 畫面：FMA ----------
    // 5 欄、每欄 3 行（照 FCOM 的 FMA 版面）：
    // 第 1 欄 推力：第 1–2 行 A/THR 模式或 MAN TOGA／MAN FLX（永久白框），第 3 行 LVR CLB（閃）
    // 第 2 欄 垂直、第 3 欄 橫向：第 1 行接上的模式（綠）、第 2 行武裝的模式（藍）
    // 第 4 欄 進場能力：第 1–2 行 CAT 3／DUAL，第 3 行 DH n 或 NO DH（有輸入才顯示）、MDA
    // 第 5 欄：第 1 行 AP1+2、第 2 行 1 FD 2、第 3 行 A/THR（白色＝作動中、藍色＝武裝）
    let fmaEls = null;
    function buildFMA(host) {
        host.textContent = '';
        fmaEls = [];
        for (let i = 0; i < 5; i++) {
            const c = el('div', 'ck-fma-c');
            const top = el('div', 'ck-fma-top');
            const a = el('p', 'ck-fma-l1');
            const b = el('p', 'ck-fma-l2');
            const d = el('p', 'ck-fma-l3');
            top.append(a, b);
            c.append(top, d);
            host.append(c);
            fmaEls.push({ a, b, d, c, top });
        }
    }
    // LAND、FLARE、ROLL OUT、FINAL APP 在真機 FMA 上是一個字，橫跨第 2、3 欄置中
    function fmaSpan(on) {
        if (cache.fmaSpan === on) return;
        cache.fmaSpan = on;
        fmaEls[1].c.style.gridColumn = on ? 'span 2' : '';
        fmaEls[2].c.style.display = on ? 'none' : '';
    }
    // 一行的內容：字串，或 [[字, 顏色], ...]（同一行不同顏色，例如 FLX 後面藍色的溫度）
    function fmaLine(p, txt, c, blink) {
        p.style.animation = blink ? 'ckBlink 1s steps(1, end) infinite' : '';
        p.dataset.c = c || '';
        if (Array.isArray(txt)) {
            p.textContent = '';
            txt.forEach(([t, cc]) => { const s = el('span', '', t); s.dataset.c = cc; p.append(s); });
        } else p.textContent = txt || ' ';
    }
    // o：{ l1, c1, l2, c2, l3, c3, blink1, blink3, box }
    function fmaSet(i, o) {
        const e = fmaEls[i];
        const key = 'fma' + i;
        const v = JSON.stringify(o);
        if (cache[key] === v) return;
        cache[key] = v;
        fmaLine(e.a, o.l1, o.c1, o.blink1);
        fmaLine(e.b, o.l2, o.c2);
        fmaLine(e.d, o.l3, o.c3, o.blink3);
        e.top.classList.toggle('box', !!o.box);
        e.top.classList.toggle('abox', !!o.abox);   // LEV：A.FLOOR／TOGA LK 的琥珀色閃框
    }
    function renderFMA() {
        if (!fmaEls) return;
        if (!F.power || !A.sys.dispPower('pfd1')) { fmaSpan(false); for (let i = 0; i < 5; i++) fmaSet(i, {}); return; }
        /* LEV */
        // 推力（第 1 欄，DSC-22_30-80-20）：A.FLOOR／TOGA LK（綠字、琥珀色閃框）；A/THR 武裝時 MAN TOGA／MAN FLX +nn（溫度藍色）／
        // MAN MCT／MAN THR（白色、永久白框）；作動時 A/THR 模式（綠）；第 3 行 LVR CLB／LVR MCT（白、閃）、LVR ASYM（琥珀）、
        // THR LK（琥珀、閃）
        const lvr = F.lvrMsg;
        const l3 = F.thrLk ? 'THR LK' : lvr;
        const lc3 = F.thrLk || lvr === 'LVR ASYM' ? 'a' : 'w';
        const bl3 = F.thrLk || lvr === 'LVR CLB' || lvr === 'LVR MCT';
        if (F.athrActive && (F.aFloor || F.togaLk)) fmaSet(0, { l1: F.aFloor ? 'A.FLOOR' : 'TOGA LK', c1: 'g', abox: true });
        else if (F.athr && !F.athrActive && F.manThr) {
            fmaSet(0, {
                l1: 'MAN', c1: 'w', l2: F.manThr === 'FLX' ? [['FLX ', 'w'], [(F.flex >= 0 ? '+' : '') + F.flex, 'b']] : F.manThr, c2: 'w', box: true,
                l3, c3: lc3, blink3: bl3
            });
        } else fmaSet(0, { l1: F.athrActive ? F.athrMode : '', c1: 'g', l3, c3: lc3, blink3: bl3 });
        /* /LEV */
        // 垂直
        let v1 = F.vert, armedV = '';
        if (v1 === 'ALT*' && crzTarget()) v1 = 'ALT CRZ*';
        if (F.expedite && v1) v1 += ' ·EXPED';
        const heading = ['OP CLB', 'OP DES', 'CLB', 'DES', 'V/S'].includes(F.vert) && Math.abs(F.vs) > 50 && Math.sign(F.altSel - F.alt) === Math.sign(F.vs);
        if (heading) armedV = altCrzArmed() ? 'ALT CRZ' : 'ALT';
        if (F.apprArm && !VERT_APP.includes(F.vert)) { const g = rnav() ? 'FINAL' : 'G/S'; armedV = armedV ? armedV + ' ' + g : g; }
        let lat1 = F.lat;
        const l2 = F.locArm ? (rnav() ? 'APP NAV' : 'LOC') : F.navArm ? 'NAV' : '';
        // 第 2＋3 欄合成一個字
        const joint = F.lat === 'ROLL OUT' ? 'ROLL OUT' : F.vert === 'FLARE' ? 'FLARE' : F.vert === 'LAND' && F.lat === 'LAND' ? 'LAND'
            : F.vert === 'FINAL' && F.lat === 'APP NAV' ? 'FINAL APP' : '';
        fmaSpan(!!joint);
        if (joint) { v1 = joint; lat1 = ''; armedV = ''; }
        fmaSet(1, { l1: v1, c1: 'g', l2: armedV, c2: 'b' });
        // 橫向（合成時這一欄被藏起來）
        fmaSet(2, { l1: lat1, c1: 'g', l2: joint ? '' : l2, c2: 'b' });
        // 進場能力（第 1–2 行）與最低高度（第 3 行）：DH／NO DH／MDA 只有機組在 MCDU 輸入了才顯示
        const cap = capability();
        const mm = minFor(cap);
        let c1 = '', c2 = '', c3 = '';
        if (cap === 'CAT 3 DUAL') { c1 = 'CAT 3'; c2 = 'DUAL'; }
        else if (cap === 'CAT 3 SINGLE') { c1 = 'CAT 3'; c2 = 'SINGLE'; }
        else if (cap === 'CAT 2' || cap === 'CAT 1') c1 = cap;
        if (cap && cap !== 'RNAV') c3 = typeof F.dh === 'number' ? 'DH ' + mm : F.dh === 'NO' ? 'NO DH' : '';
        else if (cap === 'RNAV' && F.mda !== null) c3 = 'MDA ' + Math.round(F.mda);
        fmaSet(3, { l1: c1, c1: 'w', l2: c2, c2: 'w', l3: c3, c3: 'b' });
        // 自動駕駛、FD、A/THR
        const apTxt = F.ap1 && F.ap2 ? 'AP1+2' : F.ap1 ? 'AP1' : F.ap2 ? 'AP2' : '';
        // A/THR：作動白色、武裝（推力桿在作動範圍以上）藍色
        fmaSet(4, { l1: apTxt, c1: 'w', l2: '1 FD 2', c2: 'w', l3: F.athr ? 'A/THR' : '', c3: F.athrActive ? 'w' : 'b' });
    }

    // ---------- 畫面：PFD（照 A320 PFD 的符號）----------
    // 灰色速度帶和高度帶、黃色參考線、鼓輪式高度讀數、V/S 指針、FD 指引桿、速度趨勢箭頭、VLS 和 VMAX。
    let pfd = null;
    const CX = 200, CY = 160;
    const PXD = 4.6;     // 每度俯仰的像素
    const PXK = 2.2;     // 每節
    const PXF = 0.16;    // 每呎
    const PXH = 4.4;     // 每度航向
    const TT = 70, TB = 250;   // 速度帶、高度帶的上下緣

    // V/S 刻度：1000 呎／分以內比較疏，6000 封頂
    const vsY = (v) => {
        const a = Math.abs(v);
        const y = a <= 1000 ? a * 0.045 : a <= 2000 ? 45 + (a - 1000) * 0.02 : 65 + Math.min(4000, a - 2000) * 0.00525;
        return Math.sign(v) * Math.min(88, y);
    };

    function buildPFD(host) {
        host.textContent = '';
        const svg = svgEl('svg', { viewBox: '0 0 420 330', class: 'ck-pfd-svg', role: 'img', 'aria-label': '主飛行顯示器（PFD）' });
        const defs = svgEl('defs', {}, svg);
        const clipD = (id, d) => { const c = svgEl('clipPath', { id }, defs); svgEl('path', { d }, c); };
        clipD('cpAdi', 'M118,76 Q200,54 282,76 L282,244 Q200,266 118,244 Z');
        clipD('cpSpd', `M30,${TT} H110 V${TB} H30 Z`);
        clipD('cpAlt', `M300,${TT} H344 V${TB} H300 Z`);
        clipD('cpHdg', 'M128,280 H272 V312 H128 Z');
        clipD('cpDrum', `M353,${CY - 21} H381 V${CY + 21} H353 Z`);
        const pat = (id, c1) => {
            const p = svgEl('pattern', { id, width: 6, height: 8, patternUnits: 'userSpaceOnUse' }, defs);
            svgEl('rect', { width: 6, height: 8, fill: '#000' }, p);
            svgEl('rect', { width: 6, height: 4, fill: c1 }, p);
        };
        pat('pfVmax', '#ff2b2b');
        pat('pfAprot', '#ffb224');
        svgEl('rect', { x: 0, y: 0, width: 420, height: 330, class: 'pf-bg' }, svg);
        pfd = {};

        // 姿態球
        const adiClip = svgEl('g', { 'clip-path': 'url(#cpAdi)' }, svg);
        pfd.adi = svgEl('g', {}, adiClip);
        svgEl('rect', { x: -400, y: -800, width: 800, height: 800, class: 'pf-sky' }, pfd.adi);
        svgEl('rect', { x: -400, y: 0, width: 800, height: 800, class: 'pf-gnd' }, pfd.adi);
        svgEl('line', { x1: -400, y1: 0, x2: 400, y2: 0, class: 'pf-hor' }, pfd.adi);
        for (let p = -30; p <= 30; p += 2.5) {
            if (p === 0) continue;
            const big = p % 10 === 0, mid = p % 5 === 0;
            const w = big ? 24 : mid ? 12 : 5;
            svgEl('line', { x1: -w, y1: -p * PXD, x2: w, y2: -p * PXD, class: 'pf-lad' }, pfd.adi);
            if (big) {
                [-1, 1].forEach((s) => {
                    const t = svgEl('text', { x: s * (w + 11), y: -p * PXD + 4, class: 'pf-t', 'text-anchor': 'middle' }, pfd.adi);
                    t.textContent = Math.abs(p);
                });
            }
        }
        // 橫滾刻度（固定）與天空指標（跟著轉）
        const rs = svgEl('g', { transform: `translate(${CX} ${CY})` }, svg);
        const R = 96;
        svgEl('path', { d: `M${-Math.sin(45 * D2R) * R},${-Math.cos(45 * D2R) * R} A${R},${R} 0 0 1 ${Math.sin(45 * D2R) * R},${-Math.cos(45 * D2R) * R}`, class: 'pf-arc' }, rs);
        [-45, -30, -20, -10, 10, 20, 30, 45].forEach((a) => {
            const r2 = Math.abs(a) === 30 || Math.abs(a) === 45 ? R + 10 : R + 6;
            svgEl('line', { x1: Math.sin(a * D2R) * R, y1: -Math.cos(a * D2R) * R, x2: Math.sin(a * D2R) * r2, y2: -Math.cos(a * D2R) * r2, class: 'pf-tick' }, rs);
        });
        svgEl('polygon', { points: `0,${-R} -6,${-R - 10} 6,${-R - 10}`, class: 'pf-yel' }, rs);
        pfd.sky = svgEl('g', {}, rs);
        svgEl('polygon', { points: `0,${-R + 2} -6,${-R + 11} 6,${-R + 11}`, class: 'pf-yel' }, pfd.sky);
        svgEl('rect', { x: -7, y: -R + 13, width: 14, height: 4, class: 'pf-yel' }, pfd.sky);

        // 飛行指引桿（綠色）
        pfd.fdH = svgEl('line', { x1: CX - 46, x2: CX + 46, y1: CY, y2: CY, class: 'pf-fd' }, svg);
        pfd.fdV = svgEl('line', { x1: CX, x2: CX, y1: CY - 46, y2: CY + 46, class: 'pf-fd' }, svg);
        // 飛機符號（黃色機翼，黑邊）
        svgEl('path', { d: `M${CX - 80},${CY - 3} H${CX - 30} V${CY + 11} H${CX - 36} V${CY + 3} H${CX - 80} Z`, class: 'pf-acs' }, svg);
        svgEl('path', { d: `M${CX + 80},${CY - 3} H${CX + 30} V${CY + 11} H${CX + 36} V${CY + 3} H${CX + 80} Z`, class: 'pf-acs' }, svg);
        svgEl('rect', { x: CX - 4, y: CY - 4, width: 8, height: 8, class: 'pf-acc' }, svg);

        // LOC / G/S 偏差
        pfd.ils = svgEl('g', {}, svg);
        for (let i = -2; i <= 2; i++) {
            if (i === 0) {
                svgEl('line', { x1: CX, y1: 262, x2: CX, y2: 274, class: 'pf-ilsc' }, pfd.ils);
                svgEl('line', { x1: 286, y1: CY, x2: 298, y2: CY, class: 'pf-ilsc' }, pfd.ils);
            } else {
                svgEl('circle', { cx: CX + i * 26, cy: 268, r: 3, class: 'pf-dot' }, pfd.ils);
                svgEl('circle', { cx: 292, cy: CY + i * 22, r: 3, class: 'pf-dot' }, pfd.ils);
            }
        }
        pfd.locD = svgEl('polygon', { points: '0,-6 7,0 0,6 -7,0', class: 'pf-dia' }, pfd.ils);
        pfd.gsD = svgEl('polygon', { points: '0,-7 6,0 0,7 -6,0', class: 'pf-dia' }, pfd.ils);
        pfd.locF = svgEl('text', { x: CX, y: 272, class: 'pf-flag pf-flag-s', 'text-anchor': 'middle' }, svg);
        pfd.locF.textContent = 'LOC';
        pfd.gsF = svgEl('text', { x: 292, y: CY + 4, class: 'pf-flag pf-flag-s', 'text-anchor': 'middle' }, svg);
        pfd.gsF.textContent = 'G/S';
        pfd.ra = svgEl('text', { x: CX, y: 238, class: 'pf-ra', 'text-anchor': 'middle' }, svg);

        // 速度帶
        svgEl('rect', { x: 30, y: TT, width: 66, height: TB - TT, class: 'pf-tape' }, svg);
        const sg = svgEl('g', { 'clip-path': 'url(#cpSpd)' }, svg);
        pfd.spdTape = svgEl('g', {}, sg);
        for (let v = 30; v <= 420; v += 10) {
            const y = -v * PXK;
            svgEl('line', { x1: 86, y1: y, x2: 96, y2: y, class: 'pf-tick' }, pfd.spdTape);
            if (v % 20 === 0) { const t = svgEl('text', { x: 82, y: y + 4.5, class: 'pf-tn', 'text-anchor': 'end' }, pfd.spdTape); t.textContent = v < 100 ? String(v) : String(v); }
        }
        pfd.vmax = svgEl('rect', { x: 96, width: 7, fill: 'url(#pfVmax)' }, pfd.spdTape);
        pfd.vls = svgEl('rect', { x: 96, width: 3, class: 'pf-vls' }, pfd.spdTape);
        pfd.aprot = svgEl('rect', { x: 96, width: 7, fill: 'url(#pfAprot)' }, pfd.spdTape);
        pfd.amax = svgEl('rect', { x: 96, width: 7, class: 'pf-amax' }, pfd.spdTape);
        pfd.gd = svgEl('circle', { cx: 101, r: 3.5, class: 'pf-gd' }, pfd.spdTape);
        /* LEV：F、S（綠字）、VFE NEXT（琥珀色 =）、V1（青色 1）、VR（青色圓圈） */
        pfd.fMk = svgEl('g', {}, pfd.spdTape);
        svgEl('line', { x1: 96, x2: 101, y1: 0, y2: 0, class: 'pf-fsl' }, pfd.fMk);
        pfd.fTxt = svgEl('text', { x: 102, y: 4.5, class: 'pf-fs' }, pfd.fMk);
        pfd.vfeN = svgEl('path', { d: 'M97,-2.2 H105 M97,2.2 H105', class: 'pf-vfen' }, pfd.spdTape);
        pfd.v1 = svgEl('text', { x: 98, y: 4.5, class: 'pf-v1' }, pfd.spdTape);
        pfd.v1.textContent = '1';
        pfd.vr = svgEl('circle', { cx: 101, r: 3.5, class: 'pf-vr' }, pfd.spdTape);
        /* /LEV */
        pfd.spdTgt = svgEl('polygon', { points: '97,0 109,-7 109,7', class: 'pf-tgt' }, sg);
        svgEl('line', { x1: 30, y1: TT, x2: 104, y2: TT, class: 'pf-edge' }, svg);
        svgEl('line', { x1: 30, y1: TB, x2: 104, y2: TB, class: 'pf-edge' }, svg);
        svgEl('line', { x1: 96, y1: TT, x2: 96, y2: TB, class: 'pf-edge' }, svg);
        pfd.trend = svgEl('path', { class: 'pf-trend' }, svg);
        svgEl('line', { x1: 22, y1: CY, x2: 112, y2: CY, class: 'pf-yref' }, svg);
        svgEl('polygon', { points: `${96},${CY} ${108},${CY - 6} ${108},${CY + 6}`, class: 'pf-yel' }, svg);
        pfd.spdTxt = svgEl('text', { x: 63, y: TT - 6, class: 'pf-tn', 'text-anchor': 'middle' }, svg);
        pfd.mach = svgEl('text', { x: 63, y: TB + 18, class: 'pf-g pf-tn', 'text-anchor': 'middle' }, svg);

        // 高度帶
        svgEl('rect', { x: 300, y: TT, width: 40, height: TB - TT, class: 'pf-tape' }, svg);
        const ag = svgEl('g', { 'clip-path': 'url(#cpAlt)' }, svg);
        pfd.gndRib = svgEl('rect', { x: 300, width: 40, class: 'pf-gndrib' }, ag);
        pfd.altPool = [];
        for (let i = 0; i < 14; i++) {
            const ln = svgEl('line', { x1: 300, x2: 308, class: 'pf-tick' }, ag);
            const tx = svgEl('text', { x: 336, class: 'pf-tn', 'text-anchor': 'end' }, ag);
            pfd.altPool.push([ln, tx]);
        }
        pfd.altSelBox = svgEl('g', {}, ag);
        svgEl('rect', { x: 301, y: -9, width: 38, height: 18, class: 'pf-selbox' }, pfd.altSelBox);
        pfd.altSelIn = svgEl('text', { x: 320, y: 4, class: 'pf-c pf-ts', 'text-anchor': 'middle' }, pfd.altSelBox);
        svgEl('line', { x1: 300, y1: TT, x2: 344, y2: TT, class: 'pf-edge' }, svg);
        svgEl('line', { x1: 300, y1: TB, x2: 344, y2: TB, class: 'pf-edge' }, svg);
        svgEl('path', { d: `M296,${CY - 13} H353 V${CY - 22} H382 V${CY + 22} H353 V${CY + 13} H296 Z`, class: 'pf-altwin' }, svg);
        pfd.altBig = svgEl('text', { x: 351, y: CY + 7, class: 'pf-altbig', 'text-anchor': 'end' }, svg);
        const dg = svgEl('g', { 'clip-path': 'url(#cpDrum)' }, svg);
        pfd.drum = [];
        for (let k = 0; k < 5; k++) pfd.drum.push(svgEl('text', { x: 379, class: 'pf-drum', 'text-anchor': 'end' }, dg));
        pfd.altSelTxt = svgEl('text', { x: 322, class: 'pf-c pf-tn', 'text-anchor': 'middle' }, svg);
        // 氣壓基準（STD 有黃框）。點一下切換 STD／QNH（代替 EFIS 控制面板上的氣壓旋鈕）
        pfd.baroG = svgEl('g', { role: 'button', tabindex: '0', 'aria-label': '氣壓基準：點一下切換 STD／QNH', style: 'cursor: pointer' }, svg);
        pfd.baroBox = svgEl('rect', { x: 300, y: TB + 19, width: 44, height: 18, fill: '#000', stroke: '#ffe14a', 'stroke-width': 1.4, 'pointer-events': 'all' }, pfd.baroG);
        pfd.baro = svgEl('text', { x: 322, y: TB + 32, class: 'pf-c pf-tn', 'text-anchor': 'middle' }, pfd.baroG);
        const baroToggle = () => {
            if (!F.power) return;
            F.baroStd = !F.baroStd;
            A.toast(F.baroStd ? '氣壓基準設 STD（1013 hPa），高度以飛行高度層（FL）顯示。' : `氣壓基準設 QNH ${F.qnh}，高度是海平面高度。`);
            if (A.snd && A.snd.click) A.snd.click();
        };
        pfd.baroG.addEventListener('click', baroToggle);
        pfd.baroG.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); baroToggle(); } });

        // V/S
        svgEl('path', { d: `M386,${CY - 92} H398 L412,${CY - 56} V${CY + 56} L398,${CY + 92} H386 Z`, class: 'pf-tape' }, svg);
        [500, 1000, 1500, 2000, 6000].forEach((v) => [1, -1].forEach((s) => {
            const y = CY - vsY(v * s);
            const long = v === 1000 || v === 2000 || v === 6000;
            svgEl('line', { x1: 386, y1: y, x2: long ? 393 : 390, y2: y, class: 'pf-tick' }, svg);
            if (long) { const t = svgEl('text', { x: 397, y: y + 3.5, class: 'pf-ts' }, svg); t.textContent = String(v / 1000); }
        }));
        svgEl('line', { x1: 384, y1: CY, x2: 394, y2: CY, class: 'pf-yref' }, svg);
        pfd.vsN = svgEl('line', { class: 'pf-vs' }, svg);
        pfd.vsBox = svgEl('rect', { x: 389, width: 22, height: 13, class: 'pf-vsbox' }, svg);
        pfd.vsTxt = svgEl('text', { x: 400, class: 'pf-g pf-ts', 'text-anchor': 'middle' }, svg);

        // 航向帶
        svgEl('rect', { x: 128, y: 280, width: 144, height: 30, class: 'pf-tape' }, svg);
        const hg = svgEl('g', { 'clip-path': 'url(#cpHdg)' }, svg);
        pfd.hdgPool = [];
        for (let i = 0; i < 12; i++) {
            const ln = svgEl('line', { y1: 280, class: 'pf-tick' }, hg);
            const tx = svgEl('text', { y: 305, class: 'pf-tn', 'text-anchor': 'middle' }, hg);
            pfd.hdgPool.push([ln, tx]);
        }
        pfd.crs = svgEl('line', { y1: 280, y2: 296, class: 'pf-crs' }, hg);
        pfd.trk = svgEl('polygon', { points: '0,281 4,286 0,291 -4,286', class: 'pf-trk' }, hg);
        pfd.hdgBug = svgEl('polygon', { points: '0,280 -6,272 6,272', class: 'pf-hsel' }, svg);
        pfd.hdgSelTxt = svgEl('text', { y: 300, class: 'pf-c pf-tn' }, svg);
        svgEl('line', { x1: CX, y1: 270, x2: CX, y2: 292, class: 'pf-yref' }, svg);

        pfd.flag = svgEl('text', { x: CX, y: CY - 20, class: 'pf-flag', 'text-anchor': 'middle' }, svg);
        host.append(svg);
        pfd.svg = svg;
        pfd.host = host;
    }

    function renderPFD() {
        if (!pfd) return;
        // PFD/ND 是顯示器，要交流電（機長側 PFD1/ND1 在 AC ESS）；FCU 面板本身只要直流電（F.power）
        const on = F.power && A.sys.dispPower('pfd1');
        pfd.host.classList.toggle('off', !on);
        if (!on) return;
        const air = F.phase === 'AIR';
        const att = A.sys.attOK() > 0;
        pfd.flag.textContent = att ? '' : 'ATT';
        const bank = att ? F.bank : 0, pitch = att ? F.pitch : 0;
        pfd.adi.setAttribute('transform', `translate(${CX} ${CY}) rotate(${(-bank).toFixed(2)}) translate(0 ${(pitch * PXD).toFixed(2)})`);
        pfd.sky.setAttribute('transform', `rotate(${(-bank).toFixed(2)})`);
        pfd.svg.classList.toggle('noatt', !att);

        // 飛行指引
        const fd = att && air && (apOn() || F.vert === 'SRS' || F.lat === 'GA TRK' || F.handFly);
        pfd.fdH.style.display = pfd.fdV.style.display = fd ? '' : 'none';
        if (fd) {
            const dy = clamp(((F.fdVs || 0) - F.vs) / 40, -40, 40);
            const dx = clamp(((F.fdBank || 0) - F.bank) * 2.2, -40, 40);
            pfd.fdH.setAttribute('transform', `translate(0 ${(-dy).toFixed(1)})`);
            pfd.fdV.setAttribute('transform', `translate(${dx.toFixed(1)} 0)`);
        }

        // 速度帶
        const ias = Math.max(30, F.ias);
        pfd.spdTape.setAttribute('transform', `translate(0 ${(CY + ias * PXK).toFixed(2)})`);
        /* LEV：速度帶的速度（DSC-31-40）——VMAX 紅黑條、VLS 琥珀條（頂端）、α PROT 黑琥珀條、α MAX 紅條，
           綠點（乾淨構型）、F（襟翼手柄 2、3）、S（手柄 1）、VFE NEXT（FL200 以下）、起飛時 V1「1」和 VR 圓圈。
           VLS 從接地到離地 10 秒不顯示。 */
        const lim = speeds();
        const vis = (on2) => (on2 ? '' : 'none');
        const yk = (v) => (-v * PXK).toFixed(1);
        pfd.vmax.setAttribute('y', yk(420));
        pfd.vmax.setAttribute('height', ((420 - lim.vmax) * PXK).toFixed(1));
        pfd.vmax.style.display = vis(air || F.phase === 'TO');
        const lowOn = air && F.vlsT >= 10;
        pfd.vls.setAttribute('y', yk(lim.vls));
        pfd.vls.setAttribute('height', (Math.max(0, lim.vls - lim.aprot) * PXK).toFixed(1));
        pfd.aprot.setAttribute('y', yk(lim.aprot));
        pfd.aprot.setAttribute('height', (Math.max(0, lim.aprot - lim.amax) * PXK).toFixed(1));
        pfd.amax.setAttribute('y', yk(lim.amax));
        pfd.amax.setAttribute('height', (Math.max(0, lim.amax - 30) * PXK).toFixed(1));
        [pfd.vls, pfd.aprot, pfd.amax].forEach((n) => { n.style.display = vis(lowOn); });
        const clean = F.flapLever === 0 && lim.kA === 0;
        pfd.gd.style.display = vis(air && clean);
        pfd.gd.setAttribute('cy', yk(lim.gd));
        const fs = air && F.flapLever >= 1 && F.flapLever <= 3;
        pfd.fMk.style.display = vis(fs);
        if (fs) {
            const v = F.flapLever === 1 ? lim.s : lim.f;
            pfd.fMk.setAttribute('transform', `translate(0 ${yk(v)})`);
            set1(pfd.fTxt, F.flapLever === 1 ? 'S' : 'F');
        }
        const vn = air && F.alt < 20000 && lim.vfeNext !== null;
        pfd.vfeN.style.display = vis(vn);
        if (vn) pfd.vfeN.setAttribute('transform', `translate(0 ${yk(lim.vfeNext)})`);
        const toPh = F.phase === 'TO' || F.phase === 'GND';
        pfd.v1.style.display = vis(toPh && !!F.v1);
        if (F.v1) pfd.v1.setAttribute('y', (-F.v1 * PXK + 4.5).toFixed(1));
        pfd.vr.style.display = vis(toPh && !!F.vr);
        if (F.vr) pfd.vr.setAttribute('cy', yk(F.vr));
        /* /LEV */
        // 目標速度：管理是洋紅色、選定是青色
        const tgt = air || F.phase === 'TO' ? targetIas(true) : null;
        const tcls = F.spdMgd && !F.spdPreset ? 'pf-tgt m' : 'pf-tgt c';
        if (tgt !== null) {
            const y = CY - (tgt - ias) * PXK;
            const inside = y > TT + 4 && y < TB - 4;
            pfd.spdTgt.setAttribute('transform', `translate(0 ${y.toFixed(1)})`);
            pfd.spdTgt.setAttribute('class', tcls);
            pfd.spdTgt.style.display = vis(inside);
            pfd.spdTxt.textContent = inside ? '' : String(Math.round(tgt));
            pfd.spdTxt.setAttribute('y', y <= TT + 4 ? TT - 6 : TB + 18);
            pfd.spdTxt.setAttribute('class', 'pf-tn ' + (F.spdMgd && !F.spdPreset ? 'pf-m' : 'pf-c'));
        } else { pfd.spdTgt.style.display = 'none'; pfd.spdTxt.textContent = ''; }
        // 速度趨勢（10 秒後的速度）
        const tr = (F.iasTr || 0) * 10;
        if (air && Math.abs(tr) > 2) {
            const y2 = CY - clamp(tr, -38, 38) * PXK;
            const d = tr > 0 ? 1 : -1;
            pfd.trend.setAttribute('d', `M90,${CY} V${y2.toFixed(1)} M85,${(y2 + d * 7).toFixed(1)} L90,${y2.toFixed(1)} L95,${(y2 + d * 7).toFixed(1)}`);
            pfd.trend.style.display = '';
        } else pfd.trend.style.display = 'none';
        const m = machOf(Math.max(1, F.ias), F.alt);
        pfd.mach.textContent = m >= 0.5 ? '.' + Math.round(m * 100) : '';
        // 速度帶背景在 ias 低於 30 時不要動

        // 高度帶（數字以百呎為單位，每 500 呎一個）
        const alt = F.alt;
        const base = Math.floor(alt / 100) * 100 - 600;
        pfd.altPool.forEach(([ln, tx], i) => {
            const v = base + i * 100;
            const y = CY - (v - alt) * PXF;
            ln.setAttribute('y1', y.toFixed(1)); ln.setAttribute('y2', y.toFixed(1));
            ln.setAttribute('x2', v % 500 === 0 ? 310 : 306);
            const lab = v % 500 === 0 && v >= 0;
            tx.style.display = lab ? '' : 'none';
            if (lab) { tx.setAttribute('y', (y + 4.5).toFixed(1)); tx.textContent = String(v / 100); }
        });
        // 地面參考（紅色）
        const gy = CY - (F.elev - alt) * PXF;
        pfd.gndRib.setAttribute('y', Math.max(TT, gy).toFixed(1));
        pfd.gndRib.setAttribute('height', Math.max(0, TB - Math.max(TT, gy)).toFixed(1));
        // 讀數：大字是百呎，鼓輪是 20 呎一格
        const a = Math.max(0, alt);
        pfd.altBig.textContent = String(Math.floor(a / 100));
        const b20 = Math.floor(a / 20) * 20;
        const frac = (a - b20) / 20;
        pfd.drum.forEach((t, k) => {
            const off = k - 2;
            const v = (((b20 + off * 20) % 100) + 100) % 100;
            t.textContent = String(v).padStart(2, '0');
            t.setAttribute('y', (CY + 5 + (-off + frac) * 15).toFixed(1));
        });
        // 選定高度
        const std = F.baroStd;
        const sy = CY - (F.altSel - alt) * PXF;
        const selIn = sy > TT + 8 && sy < TB - 8;
        pfd.altSelBox.style.display = vis(selIn);
        if (selIn) { pfd.altSelBox.setAttribute('transform', `translate(0 ${sy.toFixed(1)})`); pfd.altSelIn.textContent = String(Math.round(F.altSel / 100)); }
        pfd.altSelTxt.textContent = selIn ? '' : (std ? 'FL' + pad(F.altSel / 100, 3) : String(F.altSel));
        pfd.altSelTxt.setAttribute('y', sy <= TT + 8 ? TT - 6 : TB + 18);
        // 氣壓基準：不會自己切換。爬升階段過了過渡高度還在 QNH、或進場階段低於過渡高度層還在 STD，就閃爍提醒（DSC-34）
        const baroTxt = std ? 'STD' : 'QNH ' + F.qnh;
        set1(pfd.baro, baroTxt);
        pfd.baroBox.setAttribute('stroke', std ? '#ffe14a' : 'none');
        const ph = phaseName();
        const baroFlash = air && (std ? ph === 'APPR' && alt < F.transFl * 100 : ['TAKE OFF', 'CLB'].includes(ph) && alt > F.transAlt);
        F.baroFlash = baroFlash;
        pfd.baroG.style.opacity = baroFlash && Math.floor(performance.now() / 500) % 2 ? '0' : '';

        // V/S 指針
        const vs = F.vs;
        const yv = CY - vsY(vs);
        const px = 430, py = CY;
        const u = (412 - 388) / (px - 388);
        pfd.vsN.setAttribute('x1', 388); pfd.vsN.setAttribute('y1', yv.toFixed(1));
        pfd.vsN.setAttribute('x2', (388 + (px - 388) * u).toFixed(1)); pfd.vsN.setAttribute('y2', (yv + (py - yv) * u).toFixed(1));
        const showVs = Math.abs(vs) >= 200;
        pfd.vsTxt.textContent = showVs ? String(Math.round(Math.abs(vs) / 100)).padStart(2, '0') : '';
        const ty = vs > 0 ? yv - 6 : yv + 16;
        pfd.vsTxt.setAttribute('y', ty.toFixed(1));
        pfd.vsBox.setAttribute('y', (ty - 10).toFixed(1));
        pfd.vsBox.style.display = vis(showVs);
        const vsWarn = Math.abs(vs) > 6000 || (air && agl() < 2500 && vs < -2000);
        pfd.vsN.classList.toggle('warn', vsWarn);
        pfd.vsTxt.classList.toggle('pf-a', vsWarn);

        // 航向帶（數字是航向除以 10）
        const h = toReal(F.hdg);
        const b0 = Math.floor(h / 5) * 5 - 25;
        pfd.hdgPool.forEach(([ln, tx], i) => {
            const v = b0 + i * 5;
            const x = CX + wrap180(v - h) * PXH;
            ln.setAttribute('x1', x.toFixed(1)); ln.setAttribute('x2', x.toFixed(1));
            ln.setAttribute('y2', v % 10 === 0 ? 290 : 286);
            const lab = ((v % 10) + 10) % 10 === 0;
            tx.style.display = lab ? '' : 'none';
            if (lab) {
                const hn = wrap360(v) / 10;
                tx.setAttribute('x', x.toFixed(1));
                tx.textContent = String(hn === 0 ? 0 : hn);
                tx.setAttribute('class', 'pf-tn' + (hn % 3 === 0 ? ' pf-tb' : ''));
            }
        });
        const trkX = CX + wrap180(toReal(F.trk) - h) * PXH;
        pfd.trk.setAttribute('transform', `translate(${trkX.toFixed(1)} 0)`);
        pfd.trk.style.display = vis(air);
        const lsOn = air && !rnav() && (F.apprArm || F.locArm || LAT_APP.includes(F.lat) || VERT_APP.includes(F.vert)) && F.locOK;
        const cx2 = CX + wrap180(runway().hdg - h) * PXH;
        pfd.crs.setAttribute('x1', cx2.toFixed(1)); pfd.crs.setAttribute('x2', cx2.toFixed(1));
        pfd.crs.style.display = vis(lsOn);
        const showSel = air && !(F.hdgMgd && !F.hdgPreset);
        const dh = wrap180(F.hdgSel - h);
        if (showSel && Math.abs(dh) <= 16) {
            pfd.hdgBug.setAttribute('transform', `translate(${(CX + dh * PXH).toFixed(1)} 0)`);
            pfd.hdgBug.style.display = '';
            pfd.hdgSelTxt.textContent = '';
        } else {
            pfd.hdgBug.style.display = 'none';
            pfd.hdgSelTxt.textContent = showSel ? pad(F.hdgSel, 3) : '';
            pfd.hdgSelTxt.setAttribute('x', dh < 0 ? 124 : 276);
            pfd.hdgSelTxt.setAttribute('text-anchor', dh < 0 ? 'end' : 'start');
        }

        // LOC / G/S（RNAV 時顯示 GPS 計算的偏差）
        const wantIls = air && (F.locArm || F.apprArm || LAT_APP.includes(F.lat) || VERT_APP.includes(F.vert) || F.handFly);
        const showIls = wantIls && ilsValid();
        pfd.ils.style.display = vis(showIls);
        const ilsType = !rnav();
        pfd.locF.style.display = vis(wantIls && ilsType && !F.locOK);
        pfd.gsF.style.display = vis(wantIls && ilsType && !F.gsOK);
        if (showIls) {
            pfd.locD.style.display = vis(!(ilsType && !F.locOK));
            pfd.gsD.style.display = vis(!(ilsType && !F.gsOK));
            pfd.locD.setAttribute('transform', `translate(${(CX + clamp(locDots(), -2.4, 2.4) * 26).toFixed(1)} 268)`);
            pfd.gsD.setAttribute('transform', `translate(292 ${(CY - clamp(gsDots(), -2.4, 2.4) * 22).toFixed(1)})`);
        }
        // 無線電高度：低於 2500 呎顯示，接近最低高度變琥珀色
        const ra = agl();
        pfd.ra.textContent = air && ra < 2500 ? String(ra < 50 ? Math.max(0, Math.round(ra)) : ra < 100 ? Math.round(ra / 5) * 5 : Math.round(ra / 10) * 10) : '';
        const mn = air && !F.minDone ? fcu.minimum() : null;
        pfd.ra.classList.toggle('below', mn !== null && ra <= mn + 100);
    }

    // ---------- 畫面：ND（導航顯示器）----------
    // ARC：機頭朝上的 90° 扇形；ROSE NAV：機頭朝上的整圈羅盤；PLAN：北方朝上，以下一個航點為中心。
    let nd = null;
    const ND_RANGES = [10, 20, 40, 80, 160, 320];
    fcu.ndMode = 'ARC';
    const ND_GEOM = { ARC: { cx: 200, cy: 334, R: 272 }, NAV: { cx: 200, cy: 212, R: 152 }, PLAN: { cx: 200, cy: 212, R: 152 } };
    function buildND(host) {
        host.textContent = '';
        const svg = svgEl('svg', { viewBox: '0 0 400 400', class: 'ck-nd-svg', role: 'img', 'aria-label': '導航顯示器（ND）' });
        nd = { svg, host, mode: '' };
        const defs = svgEl('defs', {}, svg);
        const cp = svgEl('clipPath', { id: 'cpNd' }, defs);
        nd.clip = svgEl('circle', {}, cp);
        svgEl('rect', { width: 400, height: 400, class: 'nd-bg' }, svg);
        nd.fixed = svgEl('g', {}, svg);
        const cg = svgEl('g', { 'clip-path': 'url(#cpNd)' }, svg);
        nd.cl = svgEl('line', { class: 'nd-cl' }, cg);
        nd.rwy = svgEl('polygon', { class: 'nd-rwy' }, cg);
        nd.route = svgEl('polyline', { class: 'nd-route', fill: 'none' }, cg);
        nd.wps = svgEl('g', {}, cg);
        nd.rose = svgEl('g', {}, svg);
        nd.hsel = svgEl('polygon', { points: '0,0 -6,-10 6,-10', class: 'nd-hsel' }, svg);
        nd.trk = svgEl('polygon', { points: '0,-5 4,0 0,5 -4,0', class: 'nd-trk' }, svg);
        nd.lubber = svgEl('line', { class: 'nd-lub' }, svg);
        nd.ac = svgEl('path', { d: 'M0,-13 V24 M-19,0 H19 M-7,19 H7', class: 'nd-ac' }, svg);
        const T = (x, y, cls, anchor) => svgEl('text', { x, y, class: cls, 'text-anchor': anchor || 'start' }, svg);
        nd.gsL = T(8, 20, 'nd-w nd-s'); nd.gsL.textContent = 'GS';
        nd.gsV = T(30, 20, 'nd-g');
        nd.tasL = T(70, 20, 'nd-w nd-s'); nd.tasL.textContent = 'TAS';
        nd.tasV = T(97, 20, 'nd-g');
        nd.wind = T(8, 40, 'nd-g');
        nd.warr = svgEl('path', { d: 'M0,-9 V9 M-4,4 L0,9 L4,4', class: 'nd-warr' }, svg);
        nd.toN = T(316, 20, 'nd-w', 'end');
        nd.toB = T(392, 20, 'nd-g', 'end');
        nd.toD = T(372, 40, 'nd-g', 'end');
        nd.toNM = T(392, 40, 'nd-c nd-s', 'end'); nd.toNM.textContent = 'NM';
        nd.toE = T(392, 60, 'nd-g', 'end');
        nd.msg = T(200, 392, 'nd-w nd-s', 'middle');
        nd.appr = T(200, 20, 'nd-w', 'middle');
        host.append(svg);
    }

    function ndRebuild(mode, range) {
        const g = ND_GEOM[mode];
        nd.mode = mode; nd.range = range;
        nd.clip.setAttribute('cx', g.cx); nd.clip.setAttribute('cy', g.cy); nd.clip.setAttribute('r', mode === 'PLAN' ? 400 : g.R);
        nd.fixed.textContent = '';
        nd.rose.textContent = '';
        const fr = mode === 'ARC' ? [0.25, 0.5, 0.75] : [0.5];
        fr.forEach((f) => {
            const r = g.R * f;
            svgEl('circle', { cx: g.cx, cy: g.cy, r, class: 'nd-ring' }, nd.fixed);
            const a = mode === 'ARC' ? -42 : -45;
            const t = svgEl('text', { x: g.cx + Math.sin(a * D2R) * r - 4, y: g.cy - Math.cos(a * D2R) * r - 4, class: 'nd-c nd-s', 'text-anchor': 'end' }, nd.fixed);
            t.textContent = String(+(range * f).toFixed(1)).replace(/\.0$/, '');
        });
        if (mode === 'PLAN') {
            svgEl('circle', { cx: g.cx, cy: g.cy, r: g.R, class: 'nd-rose' }, nd.fixed);
            [['N', 0], ['E', 90], ['S', 180], ['W', 270]].forEach(([l, a]) => {
                const t = svgEl('text', { x: g.cx + Math.sin(a * D2R) * (g.R - 14), y: g.cy - Math.cos(a * D2R) * (g.R - 14) + 5, class: 'nd-w nd-b', 'text-anchor': 'middle' }, nd.fixed);
                t.textContent = l;
            });
            return;
        }
        // 羅盤刻度（跟著航向轉）
        svgEl('circle', { cx: 0, cy: 0, r: g.R, class: 'nd-rose' }, nd.rose);
        for (let a = 0; a < 360; a += 5) {
            const r2 = a % 10 === 0 ? g.R + 11 : g.R + 6;
            svgEl('line', { x1: Math.sin(a * D2R) * g.R, y1: -Math.cos(a * D2R) * g.R, x2: Math.sin(a * D2R) * r2, y2: -Math.cos(a * D2R) * r2, class: 'nd-tick' }, nd.rose);
            if (a % 10 === 0) {
                const rx = Math.sin(a * D2R) * (g.R + 22), ry = -Math.cos(a * D2R) * (g.R + 22) + 5;
                const t = svgEl('text', { x: rx, y: ry, class: 'nd-w ' + (a % 30 === 0 ? 'nd-b' : 'nd-s'), 'text-anchor': 'middle', transform: `rotate(${a} ${rx} ${ry - 5})` }, nd.rose);
                t.textContent = String(a / 10);
            }
        }
    }

    function renderND() {
        if (!nd) return;
        const ndOn = F.power && A.sys.dispPower('nd1');
        nd.host.classList.toggle('off', !ndOn);
        if (!ndOn) return;
        const mode = fcu.ndMode, range = F.range;
        if (nd.mode !== mode || nd.range !== range) ndRebuild(mode, range);
        const g = ND_GEOM[mode];
        const air = F.phase === 'AIR';
        const hReal = toReal(F.hdg);
        const s = g.R / range;
        // 中心點：PLAN 以下一個航點（沒有就用跑道）為中心
        const plan = mode === 'PLAN';
        const fp = fcu.api.plan();
        const toWp = fp.find((p) => p.type === 'to') || fp.find((p) => p.type === 'dest');
        const c0 = plan && toWp ? { x: toWp.x, y: toWp.y } : { x: F.x, y: F.y };
        const rot = (plan ? (F.off || 0) : -F.hdg) * D2R;
        const cs = Math.cos(rot), sn = Math.sin(rot);
        const P = (x, y) => {
            const dx = (x - c0.x) * s, dy = -(y - c0.y) * s;
            return [g.cx + dx * cs - dy * sn, g.cy + dx * sn + dy * cs];
        };
        const fmt = (p) => p[0].toFixed(1) + ',' + p[1].toFixed(1);
        // 羅盤
        nd.rose.setAttribute('transform', `translate(${g.cx} ${g.cy}) rotate(${(-hReal).toFixed(1)})`);
        nd.rose.style.display = plan ? 'none' : '';
        nd.lubber.style.display = plan ? 'none' : '';
        nd.lubber.setAttribute('x1', g.cx); nd.lubber.setAttribute('x2', g.cx);
        nd.lubber.setAttribute('y1', g.cy - g.R - 18); nd.lubber.setAttribute('y2', g.cy - g.R + 8);
        // 飛機符號
        const acp = P(F.x, F.y);
        const acRot = plan ? hReal : 0;
        nd.ac.setAttribute('transform', `translate(${acp[0].toFixed(1)} ${acp[1].toFixed(1)}) rotate(${acRot.toFixed(1)})`);
        // 航跡菱形與選定航向
        const onRose = (deg, node, r) => {
            const a = (deg - hReal) * D2R;
            node.setAttribute('transform', `translate(${(g.cx + Math.sin(a) * r).toFixed(1)} ${(g.cy - Math.cos(a) * r).toFixed(1)}) rotate(${(deg - hReal).toFixed(1)})`);
        };
        nd.trk.style.display = !plan && air ? '' : 'none';
        if (!plan && air) onRose(toReal(F.trk), nd.trk, g.R - 6);
        const showSel = !plan && air && !(F.hdgMgd && !F.hdgPreset);
        nd.hsel.style.display = showSel ? '' : 'none';
        if (showSel) onRose(F.hdgSel, nd.hsel, g.R);
        // 跑道與延伸中心線
        const a1 = P(0, 0.025), a2 = P(1.5, 0.025), a3 = P(1.5, -0.025), a4 = P(0, -0.025);
        nd.rwy.setAttribute('points', [a1, a2, a3, a4].map(fmt).join(' '));
        const c1 = P(-12, 0), c2 = P(0, 0);
        nd.cl.setAttribute('x1', c1[0].toFixed(1)); nd.cl.setAttribute('y1', c1[1].toFixed(1));
        nd.cl.setAttribute('x2', c2[0].toFixed(1)); nd.cl.setAttribute('y2', c2[1].toFixed(1));
        // 航路（綠色），下一個航點白色
        const di = fp.findIndex((p) => p.type === 'disc');
        const pts = [[F.x, F.y]].concat((di >= 0 ? fp.slice(0, di) : fp).filter((p) => p.type !== 'from').map((p) => [p.x, p.y]));
        nd.route.setAttribute('points', pts.map((p) => fmt(P(p[0], p[1]))).join(' '));
        nd.wps.textContent = '';
        fp.forEach((p) => {
            if (p.type === 'from' || p.type === 'dest' || p.type === 'disc') return;
            const q = P(p.x, p.y);
            const cls = p.type === 'to' ? 'nd-wpt to' : 'nd-wpt';
            svgEl('polygon', { points: `${q[0]},${q[1] - 5} ${q[0] + 5},${q[1]} ${q[0]},${q[1] + 5} ${q[0] - 5},${q[1]}`, class: cls }, nd.wps);
            const t = svgEl('text', { x: q[0] + 9, y: q[1] + 4, class: p.type === 'to' ? 'nd-w' : 'nd-g' }, nd.wps);
            t.textContent = p.n;
        });
        // 左上：地速、真空速、風
        set1(nd.gsV, air ? String(Math.round(F.gsKt)) : '0');
        set1(nd.tasV, air ? String(Math.round(tasFromIas(F.ias, F.alt))) : '---');
        const wOn = air && cfg.windSpd > 0;
        set1(nd.wind, air ? (cfg.windSpd > 0 ? `${pad(cfg.windDir, 3)}/${cfg.windSpd}` : '---/---') : '');
        nd.warr.style.display = wOn ? '' : 'none';
        if (wOn) nd.warr.setAttribute('transform', `translate(18 62) rotate(${((cfg.windDir + 180 - (plan ? 0 : hReal)) % 360).toFixed(0)})`);
        // 右上：下一個航點
        const tw = fp.find((p) => p.type === 'to') || fp.find((p) => p.type === 'dest');
        if (tw) {
            set1(nd.toN, tw.n);
            set1(nd.toB, pad(tw.brg, 3) + '°');
            set1(nd.toD, tw.dist < 20 ? tw.dist.toFixed(1) : String(Math.round(tw.dist)));
            set1(nd.toE, tw.eta);
        }
        [nd.toN, nd.toB, nd.toD, nd.toNM, nd.toE].forEach((n) => { n.style.display = tw ? '' : 'none'; });
        const cap = capability();
        set1(nd.appr, cap ? (cap === 'RNAV' ? 'RNAV' : 'ILS') + ' ' + runway().rwy : '');
        set1(nd.msg, F.phase === 'GND' && A.sys.attOK() < 1 ? 'ALIGN IRS' : '');
    }

    /* LEV */
    // ---------- 畫面：中央座操縱桿（減速板、推力桿、襟翼）和起落架手柄 ----------
    // 滑鼠拖曳或觸控拖曳手柄；鍵盤：手柄有焦點時方向鍵／Page Up／Page Down／Home／End，
    // 頁面上（不在輸入框、MCDU、旋鈕上）T／Shift＋T 推力桿前後一檔、F／Shift＋F 襟翼放／收一段、G 起落架、
    // B／Shift＋B 減速板伸出／收回（收到 RET 再按 Shift＋B 是預位地面擾流板）。
    let lev = null;
    let levCache = {};
    function levSlider(o) {
        const wrap = el('div', 'lv-slider ' + (o.cls || ''));
        const slot = el('div', 'lv-slot');
        const h = el('div', 'lv-handle', o.grip || '');
        h.tabIndex = 0;
        h.setAttribute('role', 'slider');
        h.setAttribute('aria-label', o.label);
        h.setAttribute('aria-orientation', 'vertical');
        slot.append(h);
        const frac = (v) => (o.top - v) / (o.top - o.bottom);
        if (o.marks) {
            const sc = el('div', 'lv-scale');
            sc.setAttribute('aria-hidden', 'true');
            o.marks.forEach(([v, t, c]) => { const m = el('span', 'lv-mk' + (c ? ' ' + c : ''), t); m.style.top = (frac(v) * 100).toFixed(2) + '%'; sc.append(m); });
            wrap.append(sc);
        }
        wrap.append(slot);
        o.parent.append(wrap);
        const valAt = (y) => {
            const r = slot.getBoundingClientRect();
            const f = clamp((y - r.top) / Math.max(1, r.height), 0, 1);
            return o.top - f * (o.top - o.bottom);
        };
        let drag = false, start = 0;
        slot.addEventListener('pointerdown', (e) => {
            if (e.button !== undefined && e.button !== 0) return;
            if (o.handleOnly && e.target !== h) return;
            e.preventDefault();
            drag = true; start = o.get();
            try { slot.setPointerCapture(e.pointerId); } catch (err) { /* 舊瀏覽器 */ }
            h.focus({ preventScroll: true });
            if (!o.handleOnly) o.drag(valAt(e.clientY), start);
        });
        slot.addEventListener('pointermove', (e) => { if (drag) o.drag(valAt(e.clientY), start); });
        const up = () => { if (drag) { drag = false; if (o.end) o.end(); } };
        slot.addEventListener('pointerup', up);
        slot.addEventListener('pointercancel', up);
        slot.addEventListener('lostpointercapture', up);
        h.addEventListener('keydown', (e) => { if (o.key(e)) e.preventDefault(); });
        return { wrap, slot, h, pos(v) { h.style.top = (frac(v) * 100).toFixed(2) + '%'; } };
    }
    function buildLevers(host) {
        if (!host) return;
        host.textContent = '';
        lev = { host, linked: true };
        const sec = (cls, title) => {
            const s = el('div', 'lv-sec ' + cls);
            s.append(el('p', 'lv-title', title));
            host.append(s);
            return s;
        };
        // 減速板
        let s = sec('lv-sb', 'SPEED BRAKE');
        lev.arm = el('button', 'lv-arm', 'ARM');
        lev.arm.type = 'button';
        lev.arm.setAttribute('aria-label', '減速板手柄拉起：預位地面擾流板（只有在 RET 才拉得起來）');
        lev.arm.addEventListener('click', () => { if (!lv.armSpd()) A.toast('減速板手柄要先收回 RET 才能拉起來預位。'); });
        s.append(lev.arm);
        lev.sb = levSlider({
            parent: s, cls: 'lv-sb-s', label: '減速板手柄', top: 0, bottom: 1, grip: '',
            marks: [[0, 'RET'], [0.5, '1/2'], [1, 'FULL']],
            get: () => F.spdBrk,
            drag: (v) => { [0, 0.5, 1].forEach((m) => { if (Math.abs(v - m) < 0.07) v = m; }); lv.setSpdBrk(v); },
            key: (e) => {
                if (e.key === 'ArrowDown') { lv.setSpdBrk(F.spdBrk + 0.1); return true; }
                if (e.key === 'ArrowUp') { lv.setSpdBrk(F.spdBrk - 0.1); return true; }
                if (e.key === 'PageDown') { lv.stepSpdBrk(1); return true; }
                if (e.key === 'PageUp') { lv.stepSpdBrk(-1); return true; }
                if (e.key === ' ' || e.key === 'Enter') { lv.armSpd(); return true; }
                return false;
            }
        });
        lev.sbTxt = el('p', 'lv-read');
        s.append(lev.sbTxt);
        // 推力桿
        s = sec('lv-thr', 'THRUST LEVERS');
        const box = el('div', 'lv-thr-box');
        s.append(box);
        const marks = [[TLA.TOGA, 'TOGA'], [TLA.FLX, 'FLX/MCT'], [TLA.CL, 'CL'], [TLA.IDLE, 'IDLE'], [TLA.REVI, 'REV IDLE', 'rev'], [TLA.REV, 'REV MAX', 'rev']];
        lev.thr = [0, 1].map((i) => levSlider({
            parent: box, cls: 'lv-tl', label: `推力桿 ${i + 1}`, top: TLA.TOGA, bottom: TLA.REV, grip: String(i + 1), handleOnly: true,
            marks: i === 0 ? marks : null,
            get: () => F.tla[i],
            drag: (v, start) => {
                for (const d of TLA_STEPS) if (Math.abs(v - d) < 1.5) { v = d; break; }
                // 反推只能從 IDLE 拉起反推手柄（DSC-70-90-20-40）
                if (start > 0.6 && v < 0) v = 0;
                lv.setTla(lev.linked ? null : i, v);
            },
            end: () => { if (A.snd && A.snd.clack) A.snd.clack(); },
            key: (e) => {
                const k = lev.linked ? null : i;
                if (e.key === 'ArrowUp') { lv.setTla(k, F.tla[i] + 1); return true; }
                if (e.key === 'ArrowDown') { lv.setTla(k, F.tla[i] <= 0.6 && F.tla[i] >= -0.6 ? F.tla[i] : F.tla[i] > 0 ? Math.max(0, F.tla[i] - 1) : F.tla[i] - 1); return true; }
                if (e.key === 'PageUp') { lv.stepTla(1, k); return true; }
                if (e.key === 'PageDown') { lv.stepTla(-1, k); return true; }
                if (e.key === 'Home') { lv.setTla(k, TLA.TOGA); return true; }
                if (e.key === 'End') { lv.setTla(k, TLA.IDLE); return true; }
                return false;
            }
        }));
        lev.link = el('button', 'lv-link', '1+2 連動');
        lev.link.type = 'button';
        lev.link.setAttribute('aria-pressed', 'true');
        lev.link.setAttribute('aria-label', '兩支推力桿一起動（關掉可以分開操作）');
        lev.link.addEventListener('click', () => { lev.linked = !lev.linked; lev.link.setAttribute('aria-pressed', String(lev.linked)); });
        s.append(lev.link);
        lev.thrTxt = el('p', 'lv-read');
        s.append(lev.thrTxt);
        // 襟翼
        s = sec('lv-flp', 'FLAPS');
        lev.flp = levSlider({
            parent: s, cls: 'lv-fl', label: '襟翼手柄', top: 0, bottom: 4, grip: '',
            marks: [[0, '0'], [1, '1'], [2, '2'], [3, '3'], [4, 'FULL']],
            get: () => F.flapLever,
            drag: (v) => lv.setFlaps(Math.round(v)),
            key: (e) => {
                if (e.key === 'ArrowDown' || e.key === 'PageDown') { lv.stepFlaps(1); return true; }
                if (e.key === 'ArrowUp' || e.key === 'PageUp') { lv.stepFlaps(-1); return true; }
                return false;
            }
        });
        lev.flpTxt = el('p', 'lv-read');
        s.append(lev.flpTxt);
        // 停留煞車手柄
        lev.pk = el('button', 'lv-park');
        lev.pk.type = 'button';
        lev.pk.append(el('span', 'lv-park-l', 'PARK BRK'), el('span', 'lv-park-v'));
        lev.pk.addEventListener('click', () => lv.setParkBrk());
        s.append(lev.pk);
        // 起落架手柄和 LDG GEAR 指示燈
        s = sec('lv-gear', 'L/G');
        const ind = el('div', 'lv-gind');
        ind.setAttribute('aria-hidden', 'true');
        lev.gl = ['L', 'N', 'R'].map(() => {
            const c = el('div', 'lv-gl');
            const u = el('span', 'lv-unlk', 'UNLK');
            const d = el('span', 'lv-dn', '▼');
            c.append(u, d);
            ind.append(c);
            return { u, d };
        });
        s.append(ind);
        lev.gear = el('button', 'lv-gbtn');
        lev.gear.type = 'button';
        lev.gearH = el('span', 'lv-gh');
        lev.gArrow = el('span', 'lv-garrow', '▼');
        lev.gArrow.setAttribute('aria-hidden', 'true');
        lev.gear.append(el('span', 'lv-gup', 'UP'), lev.gearH, el('span', 'lv-gdn', 'DOWN'));
        lev.gear.addEventListener('click', () => lv.toggleGear());
        lev.gear.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowUp') { e.preventDefault(); lv.setGear('UP'); }
            else if (e.key === 'ArrowDown') { e.preventDefault(); lv.setGear('DOWN'); }
        });
        s.append(lev.gArrow, lev.gear);
        lev.gTxt = el('p', 'lv-read');
        s.append(lev.gTxt);
        // AUTO/BRK 鈕：上面 DECEL（綠）、下面 ON（藍）
        const ab = el('div', 'lv-ab');
        ab.setAttribute('role', 'group');
        ab.setAttribute('aria-label', '自動煞車 AUTO/BRK');
        lev.ab = {};
        ['LO', 'MED', 'MAX'].forEach((m) => {
            const b = el('button', 'lv-abb');
            b.type = 'button';
            const dc = el('span', 'lv-ab-dc', 'DECEL');
            const on = el('span', 'lv-ab-on', 'ON');
            b.append(dc, el('span', 'lv-ab-n', m), on);
            b.addEventListener('click', () => lv.setAutoBrk(m));
            ab.append(b);
            lev.ab[m] = { b, dc, on };
        });
        s.append(el('p', 'lv-title lv-ab-t', 'AUTO/BRK'), ab);
        // 讀螢幕的人用
        lev.live = el('p', 'sr-only');
        lev.live.setAttribute('aria-live', 'polite');
        host.append(lev.live);

        // 頁面快捷鍵
        document.addEventListener('keydown', (e) => {
            if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
            const tg = e.target;
            if (tg && (tg.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(tg.tagName) || (tg.closest && tg.closest('.mc-unit')))) return;
            if (host.closest('[hidden]')) return;
            const sh = e.shiftKey;
            const say = (t) => { lev.live.textContent = t; };
            if (e.code === 'KeyT') { lv.stepTla(sh ? -1 : 1, null); say('推力桿 ' + (fcu.tlaDetent(0) || Math.round(F.tla[0]) + '°')); }
            else if (e.code === 'KeyF') { lv.stepFlaps(sh ? -1 : 1); say('襟翼手柄 ' + ['0', '1', '2', '3', 'FULL'][F.flapLever]); }
            else if (e.code === 'KeyG') { lv.toggleGear(); say('起落架手柄 ' + F.gearLever); }
            else if (e.code === 'KeyP') { lv.setParkBrk(); say('停留煞車 ' + (F.parkBrk ? 'ON' : 'OFF')); }
            else if (e.code === 'KeyB') { lv.stepSpdBrk(sh ? -1 : 1); say('減速板 ' + (F.spdBrk > 0.05 ? Math.round(F.spdBrk * 100) + '%' : F.spdArm ? 'RET，地面擾流板預位' : 'RET')); }
            else return;
            e.preventDefault();
        });
        levRender(true);
    }
    function levRender(force) {
        if (!lev || !F.tla) return;   // 情境還沒套用
        if (force) levCache = {};
        const set = (k, v, fn) => { if (levCache[k] !== v) { levCache[k] = v; fn(v); } };
        const pw = !!F.power;
        // 減速板
        set('sb', F.spdBrk, (v) => {
            lev.sb.pos(v);
            lev.sb.h.setAttribute('aria-valuenow', String(v));
            lev.sb.h.setAttribute('aria-valuetext', v > 0.05 ? `伸出 ${Math.round(v * 100)}%` : 'RET');
        });
        set('arm', F.spdArm, (v) => { lev.arm.setAttribute('aria-pressed', String(v)); lev.sb.wrap.classList.toggle('armed', v); });
        const sbT = (F.spdArm ? '預位（GND SPLRS ARMED）' : F.spdBrk > 0.05 ? `手柄 ${Math.round(F.spdBrk * 100)}%` : 'RET') +
            (F.sbEff > 0.02 ? `，減速板 ${Math.round(F.sbEff * 100)}%` : '') + (F.sbLatch && F.spdBrk > 0.05 ? '（被抑制，收回 RET 再拉）' : '') +
            (F.gndSpl > 0.02 ? `，地面擾流板 ${Math.round(F.gndSpl * 100)}%` : '');
        set('sbT', sbT, (t) => { lev.sbTxt.textContent = t; });
        // 推力桿
        [0, 1].forEach((i) => set('t' + i, F.tla[i], (v) => {
            lev.thr[i].pos(v);
            lev.thr[i].h.setAttribute('aria-valuenow', String(v));
            lev.thr[i].h.setAttribute('aria-valuetext', (fcu.tlaDetent(i) || `${v}°`));
        }));
        const det = (i) => fcu.tlaDetent(i) || `${Math.round(F.tla[i])}°`;
        const e = A.sys.state && A.sys.state.eng;
        const n1 = (i) => (e && e[i] && e[i].s === 'run' ? e[i].n1.toFixed(1) : '--');
        const thrT = `${det(0)} / ${det(1)}　N1 ${n1(0)} / ${n1(1)}%` + (F.rev[0] > 0.05 || F.rev[1] > 0.05 ? `　REV ${F.rev.map((r) => (r > 0.95 ? '展開' : r > 0.05 ? '移動中' : '收起')).join(' / ')}` : '');
        set('thrT', thrT, (t) => { lev.thrTxt.textContent = t; });
        // 襟翼
        set('fl', F.flapLever, (v) => {
            lev.flp.pos(v);
            lev.flp.h.setAttribute('aria-valuenow', String(v));
            lev.flp.h.setAttribute('aria-valuetext', ['0', '1', '2', '3', 'FULL'][v]);
        });
        const moving = Math.abs(F.slatPos - SURF[leverConf()][0]) > 0.3 || Math.abs(F.flapPos - SURF[leverConf()][1]) > 0.3;
        const flT = `CONF ${F.flapConf}　S ${Math.round(F.slatPos)}° F ${Math.round(F.flapPos)}°${moving ? '（移動中）' : ''}`;
        set('flT', flT, (t) => { lev.flpTxt.textContent = t; });
        // 起落架：UNLK 紅＝不在選定位置鎖住（移動中）；▼ 綠＝放下鎖住；紅色箭頭＝L/G GEAR NOT DOWN
        set('gl', F.gearLever, (v) => {
            lev.gear.classList.toggle('up', v === 'UP');
            lev.gear.setAttribute('aria-label', `起落架手柄：${v === 'UP' ? 'UP（收起）' : 'DOWN（放下）'}，點一下切換`);
        });
        const unlk = pw && ((F.gearLever === 'UP' && F.gearPos > 0.001) || (F.gearLever === 'DOWN' && F.gearPos < 0.999));
        const dn = pw && F.gearPos >= 0.999;
        set('gi', `${unlk}${dn}`, () => lev.gl.forEach((g) => { g.u.classList.toggle('on', unlk); g.d.classList.toggle('on', dn); }));
        const arrow = pw && !!fcu.gearNotDown && fcu.gearNotDown();
        set('ga', arrow, (v) => lev.gArrow.classList.toggle('on', v));
        const gT = F.gearPos >= 0.999 ? '放下鎖住' : F.gearPos <= 0.001 ? '收上鎖住' : `移動中 ${Math.round(F.gearPos * 100)}%`;
        set('gT', gT, (t) => { lev.gTxt.textContent = t; });
        // AUTO/BRK、PARK BRK
        ['LO', 'MED', 'MAX'].forEach((m) => {
            const on = pw && F.autoBrk === m, dc = on && F.abDecel;
            set('ab' + m, `${on}${dc}`, () => {
                lev.ab[m].on.classList.toggle('on', on);
                lev.ab[m].dc.classList.toggle('on', dc);
                lev.ab[m].b.setAttribute('aria-pressed', String(on));
                lev.ab[m].b.setAttribute('aria-label', `自動煞車 ${m}${on ? '，已預位' : ''}${dc ? '，DECEL' : ''}`);
            });
        });
        set('pk', F.parkBrk, (v) => {
            lev.pk.classList.toggle('on', v);
            lev.pk.lastChild.textContent = v ? 'ON' : 'OFF';
            lev.pk.setAttribute('aria-pressed', String(v));
            lev.pk.setAttribute('aria-label', `停留煞車手柄：${v ? 'ON（拉起）' : 'OFF'}，點一下切換`);
        });
    }
    /* /LEV */

    // ---------- 總渲染 ----------
    let help = null, readout = null;
    fcu.build = function (h) {
        buildFCU(h.fcu);
        buildFMA(h.fma);
        buildPFD(h.pfd);
        buildND(h.map);
        buildLevers(h.levers || document.getElementById('ckLevers'));   // LEV：a320.html 裡的中央座操縱桿區塊
        help = h.help;
        readout = h.readout;
        const rngTxt = () => { if (h.ndRange) h.ndRange.textContent = F.range + ' NM'; };
        const step = (d) => {
            const i = ND_RANGES.indexOf(F.range);
            F.range = ND_RANGES[clamp((i < 0 ? 2 : i) + d, 0, ND_RANGES.length - 1)];
            rngTxt();
            if (A.snd && A.snd.click) A.snd.click();
        };
        if (h.zoomIn) h.zoomIn.addEventListener('click', () => step(-1));
        if (h.zoomOut) h.zoomOut.addEventListener('click', () => step(1));
        fcu.syncEfis = () => {
            rngTxt();
            if (h.ndModes) h.ndModes.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === fcu.ndMode)));
        };
        if (h.ndModes) h.ndModes.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => {
            fcu.ndMode = b.dataset.mode;
            fcu.syncEfis();
            if (A.snd && A.snd.click) A.snd.click();
        }));
        fcu.syncEfis();
    };

    fcu.renderFast = function () { renderPFD(); renderND(); levRender(false); };
    fcu.renderSlow = function () {
        renderPanel();
        renderFMA();
        const txt = !F.power ? 'FCU 沒有電：到頂板打開 BAT 1、BAT 2。'
            : !A.sys.dispPower('pfd1') ? 'PFD、ND 和 MCDU 是顯示器，要交流電：只開電池時不會亮，AP 和 A/THR 也不能接上。接上 EXT PWR，或啟動 APU 再開 APU GEN（空中要讓發電機恢復供電）。' : modeHelp();
        set1(help, txt);
        if (readout) {
            const r = F.power && F.phase !== 'GND' ? `速度 ${Math.round(F.ias)} 節（M${machOf(Math.max(1, F.ias), F.alt).toFixed(2)}）　高度 ${Math.round(F.alt)} 呎（離地 ${Math.round(agl())}）　航向 ${pad(toReal(F.hdg), 3)}°　垂直速度 ${Math.round(F.vs / 10) * 10} 呎／分` : '';
            set1(readout, r);
        }
    };
    function set1(node, txt) {
        if (!node) return;
        if (node.textContent !== txt) node.textContent = txt;
    }

    // ---------- 給 MCDU 和 ND 用的資料 ----------
    const utc = (msAhead) => { const d = new Date(Date.now() + msAhead); return String(d.getUTCHours()).padStart(2, '0') + String(d.getUTCMinutes()).padStart(2, '0'); };
    function phaseName() {
        if (F.phase === 'GND') return F.touchdownMsg ? 'DONE' : 'PREFLIGHT';
        if (F.phase === 'ROLL') return 'DONE';
        if (F.phase === 'TO' || (F.vert === 'SRS' && !F.ga)) return 'TAKE OFF';
        if (F.ga) return 'GO AROUND';
        if (apprPhase() || VERT_APP.includes(F.vert)) return 'APPR';
        if (['CLB', 'OP CLB'].includes(F.vert) || F.vs > 500) return 'CLB';
        if (['DES', 'OP DES'].includes(F.vert) || F.vs < -500) return 'DES';
        return 'CRZ';
    }
    const altStr = (a) => (a >= 11000 ? 'FL' + String(Math.round(a / 100)).padStart(3, '0') : String(Math.round(a / 10) * 10));
    fcu.api = {
        runway, toReal, agl, capability, phase: phaseName, cfg,
        icao: () => (runway().name.match(/[A-Z]{4}/) || ['ZZZZ'])[0],
        // 飛行計畫：FROM（上一個航點）、TO、之後的航點、目的地跑道
        plan() {
            const r = F.route;
            const gs = F.phase === 'AIR' ? Math.max(120, F.gsKt) : 250;
            const out = [];
            const rwName = 'RW' + runway().rwy;
            out.push({ type: 'from', n: F.wp > 0 ? r[F.wp - 1].n : F.phase === 'AIR' ? 'PPOS' : rwName, x: F.x, y: F.y, dist: 0, brg: 0, eta: '', spd: '', alt: '' });
            let px = F.x, py = F.y, cum = 0;
            const legs = r.slice(F.wp).map((w, k) => ({ w, idx: F.wp + k })).concat([{ w: { x: 0, y: 0, n: rwName }, idx: -1 }]);
            // 航路最後一點不是進場點時，和目的地之間是航路中斷（F-PLN DISCONTINUITY）
            const disc = r.length > 0 && !/^(CF|FF)/.test(r[r.length - 1].n) && F.wp < r.length;
            legs.forEach(({ w, idx }, k) => {
                if (idx < 0 && disc) out.push({ type: 'disc', n: '', x: px, y: py });
                const d = Math.hypot(w.x - px, w.y - py);
                cum += d;
                const brg = Math.round(toReal(Math.atan2(w.x - px, w.y - py) * R2D)) % 360 || 360;
                const dest = idx < 0;
                let alt, spd;
                if (dest) { alt = String(Math.round(F.elev)); spd = '---'; }
                else if (/^(CF|FF)/.test(w.n)) { alt = String(Math.round(gpAlt(w.x) / 10) * 10); spd = w.n.startsWith('FF') ? '160' : '180'; }
                else { const a = F.phase === 'AIR' ? Math.max(F.alt, F.altSel) : F.altSel; alt = altStr(a); spd = a >= 26000 ? '.78' : '250'; }
                out.push({ type: dest ? 'dest' : k === 0 ? 'to' : 'wpt', n: w.n, idx, x: w.x, y: w.y, dist: dest ? cum : d, legDist: d, cum, brg, eta: utc(cum / gs * 3600000), spd, alt });
                px = w.x; py = w.y;
            });
            return out;
        },
        dirTo(i) {
            if (i < 0 || i >= F.route.length) return false;
            F.wp = i;
            F.hdgMgd = true; F.hdgPreset = false;
            if (F.phase === 'AIR' && apOn() && !LAT_APP.includes(F.lat) && !['RWY', 'ROLL OUT'].includes(F.lat)) F.lat = 'NAV';
            A.toast(`DIR TO ${F.route[i].n}：直飛這個航點${F.lat === 'NAV' ? '，NAV 模式已接上' : '（按 HDG 旋鈕推入就會用 NAV 飛過去）'}。`);
            fcu.invalidate();
            return true;
        },
        getDH: () => F.dh, getMDA: () => F.mda, getVR: () => F.vr,
        setDH(v) { F.dh = v; fcu.invalidate(); },
        setMDA(v) { F.mda = v; fcu.invalidate(); },
        setVR(v) { F.vr = v; },
        getV2: () => F.v2, setV2(v) { F.v2 = v; },
        setFlex(v) { F.flex = v; },                       // FLEX TO TEMP（°C），null = TOGA 起飛
        setCrz(fl) { F.crzFl = fl; },                     // MCDU INIT 的巡航高度層（例如 350）
        setTrans(ft) { if (ft > 0) F.transAlt = ft; },    // PERF TAKE OFF 的過渡高度
        setTransFl(fl) { if (fl > 0) F.transFl = fl; },   // PERF APPR 的過渡高度層（例如 110）
        getTransFl: () => F.transFl,
        v2Default: () => v2Speed(),
        windComp: () => fcu.windComp(),
        /* LEV：重量和速度（MCDU INIT B、PERF TAKE OFF／APPR） */
        vapp: () => speeds().vapp,
        speeds: () => speeds(),
        getV1: () => F.v1, setV1(v) { F.v1 = v; },
        getZfw: () => F.zfw, setZfw(t) { F.zfw = typeof t === 'number' ? t : null; },   // 噸；null＝沒輸入（用 58.0 假設）
        gw: () => grossWt(),
        getLdgConf3: () => !!F.ldgConf3, setLdgConf3(on) { F.ldgConf3 = !!on; },
        getVappSel: () => F.vappSel, setVapp(v) { F.vappSel = typeof v === 'number' ? v : null; }
        /* /LEV */
    };

    fcu.canTakeoff = () => F.phase === 'GND' && F.power && A.sys.enginesRunning() === 2;
})(window);
