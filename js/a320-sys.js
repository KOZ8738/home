// A320 頂板：系統狀態和邏輯（簡化版，只做教學示意，不是真實飛機資料）。
// 時間壓縮：ADIRS 對準 25 秒（實機約 10 分鐘）、APU 啟動 15 秒。發動機啟動照實機時間（約 50 秒到慢車）。
// 模擬速度 4×、10× 會再加快。
(function (root) {
    'use strict';

    const A = root.A320;
    const U = A.ui;
    const el = U.el;
    const sys = A.sys = {};

    const ALIGN_T = 25, APU_T = 15, DOWN_T = 60, IDLE_N2 = 58.5, IDLE_N1 = 19.5;
    // 發動機數字照 CFM56-5B 的大概範圍：TOGA N1 約 93%、巡航 82–86%；EGT 上限起飛 950 °C、啟動 725 °C。
    // EGT 單位 °C，燃油流量 KG/H（每具）。慢車（FCOM）：N1 19.5 %、N2 58.5 %、EGT 390 °C、FF 275 KG/H
    const N1_MAX = 93, AMB = 20, IDLE_EGT = 390, FF_IDLE = 275, FF_TOGA = 3700;
    // 運轉中 N2 跟 N1 的關係（慢車 19.5／58.5、巡航 84／92、TOGA 93／約 97）
    const n2ForN1 = (n1) => IDLE_N2 + (n1 - IDLE_N1) * 0.52;
    const CAB_WARN = 9550;   // 客艙高度超過這個值：CAB PR EXCESS CAB ALT
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const psi = (h) => 14.7 * Math.pow(1 - 6.8756e-6 * h, 5.2559);
    const approach = (v, to, rate, dt) => (v < to ? Math.min(to, v + rate * dt) : Math.max(to, v - rate * dt));

    let st = null;
    const DEF = {};   // 畫面上新增的按鈕預設值（build 時登記）
    const refs = { pb: {}, sel: {}, tg: {}, ir: [], live: {}, guard: {}, extra: [] };
    sys.state = null;

    function fresh() {
        return {
            pb: Object.assign({}, DEF, {
                bat1: false, bat2: false, ext: false, gen1: true, gen2: true, apugen: true, bustie: true,
                apumaster: false, apustart: false, apubleed: false, bleed1: true, bleed2: true, pack1: true, pack2: true,
                hydEng1: true, hydEng2: true, hydBlue: true, hydYel: false, ptu: true,
                fL1: true, fL2: true, fC1: true, fC2: true, fR1: true, fR2: true, xfeed: false,
                wai: false, eai1: false, eai2: false,
                elac1: true, elac2: true, sec1: true, sec2: true, sec3: true, fac1: true, fac2: true,
                fire1: false, fireapu: false, fire2: false, idg1: false, idg2: false,
                galy: true, commercial: true, acess: false,
                gpwsSys: true, gpwsGs: true, gpwsFlap: true, gpwsTerr: true,
                evacHorn: false, emerMan: false, rcdr: false, oxy: true,
                hotAir: true, ram: false, blower: false, extract: false,
                manStart1: false, manStart2: false, ditch: false, probe: false
            }),
            sel: {
                ir1: 'OFF', ir2: 'OFF', ir3: 'OFF', xbleed: 'AUTO', mode: 'NORM', m1: 'OFF', m2: 'OFF',
                // 著陸燈平常收起（RETRACT）：OFF 是放出但不亮，E/WD 會顯示 LDG LT 備忘（DSC-33）
                strobe: 'AUTO', beacon: 'OFF', wing: 'OFF', navlogo: 'OFF', rwyto: 'OFF', landl: 'RETR', landr: 'RETR', nose: 'OFF',
                seat: 'OFF', nosmk: 'OFF', emer: 'ARM',
                evacCapt: 'CAPT', door: 'NORM', audioIntRad: 'INT', ldgElev: 'AUTO', ovhd: 'OFF', iceInd: 'OFF', cabVs: 'UP', cargoFwd: 'MED', cargoAft: 'MED', tempC: 'MED', tempF: 'MED', tempA: 'MED', flow: 'NORM', cabMode: 'AUTO', wipC: 'OFF', wipF: 'OFF', dome: 'OFF', ann: 'BRT'
            },
            flash: {},
            flt: {},
            cabAlt: null,
            rat: false,        // RAT 已放出（飛行中放出就不會收回，換情境才重設）
            emer: false,       // ELEC EMER CONFIG：AC BUS 1 和 2 都沒電
            emerGen: false,    // RAT 帶動的 EMER GEN 正在供電給 AC ESS
            cabExcess: false,  // 空中客艙高度超過 9550 呎（CAB PR EXCESS CAB ALT）
            packFlow: [false, false],
            xbleedOpen: false,
            idgDisc: [false, false],   // IDG 已斷開（不可逆，換情境才重設）
            // FIRE 按鈕按下、滅火瓶放出的時間（st.t 秒），給程序計時用；放開 FIRE 按鈕時 pushedAt 變回 null
            fire: { 1: { pushedAt: null, agent1At: null, agent2At: null }, 2: { pushedAt: null, agent1At: null, agent2At: null }, apu: { pushedAt: null, agentAt: null } },
            // seq：進行中的啟動程序（自動、手動、乾轉），availUntil：AVAIL 指示到什麼時候，ignNext：下次自動啟動用的點火器
            eng: [0, 1].map(() => ({ s: 'off', n2: 0, n1: 0, egt: 20, ff: 0, seq: null, availUntil: 0, availAir: false, ignNext: 'A' })),
            // 啟動故障（給 ECAM）：'NOLIGHT'|'HOT'|'HUNG'|'STARTER'|'LO_AIR'|'THR_LVR'|null；NEW START IN PROGRESS
            engStartFault: [null, null], engStartFaultAt: [null, null], engNewStart: [false, false],
            startFlt: [null, null],            // 注入的啟動故障 { kind, n }
            // 啟動器限制（LIM-ENG）：這次循環違反了什麼 'PAUSE'|'COOL'|null；lastOff 上次啟動閥關閉時間、failed 連續失敗循環
            starterLimit: [null, null],
            starter: [0, 1].map(() => ({ lastOff: -1e9, failed: 0, coolUntil: 0 })),
            // 啟動時 PACK 閥自動關閉（DSC-21-10-50、DSC-70-80-40）
            packStart: { modeAt: null, lastReq: [-1e9, -1e9], closed: [false, false] },
            apu: { s: 'off', n: 0, egt: 20 },
            ir: [{ p: 0 }, { p: 0 }, { p: 0 }],
            bat: [100, 100],
            hyd: { g: 0, b: 0, y: 0 },
            fuel: { L: 3400, C: 2600, R: 3400 },
            buses: { ac1: false, ac2: false, acess: false, dc1: false, dc2: false, dcbat: false, dcess: false, src: '', batOnly: false },
            air: { L: 0, R: 0 },
            extAvail: true,
            t: 0
        };
    }

    // ---------- 外部查詢 ----------
    const thrust = () => (A.fcu && A.fcu.state.thrust) || 0;
    const onGround = () => !A.fcu || A.fcu.state.phase !== 'AIR';
    // 運轉中發動機要跟的 N1：LEV 的 A.fcu.n1Cmd(i)；沒有（或不是數字）就用 fcu.state.thrust（0–1）換算
    function n1Target(i, th) {
        const f = A.fcu;
        if (f && typeof f.n1Cmd === 'function') {
            const v = Number(f.n1Cmd(i));
            if (Number.isFinite(v)) return clamp(v, IDLE_N1, 104);
        }
        return IDLE_N1 + (N1_MAX - IDLE_N1) * Math.sqrt(clamp(th, 0, 1));
    }
    // sys.power：有直流電（DC ESS／電池）。頂板燈號和 FCU 面板本身用這個。
    sys.power = () => !!st.buses.dcess;
    // 顯示器（DU）要交流電：PFD1／ND1／E/WD／MCDU1 在 AC ESS，SD／PFD2／ND2／MCDU2 在 AC BUS 2。地面只有電池時全部不亮。
    // 只剩電池（ELEC EMER CONFIG、EMER GEN 沒在供電，AC ESS 由靜態變流器供電）時 AC ESS SHED 卸載：ND1 和 MCDU1 也不亮，只剩 PFD1、E/WD
    sys.dispPower = (du) => {
        if (/^(sd|pfd2|nd2|mcdu2)$/.test(du || '')) return !!st.buses.ac2;
        if (/^(nd1|mcdu1)$/.test(du || '') && st.emer && !st.emerGen) return false;
        return !!st.buses.acess;
    };
    // AP／A/THR（FMGC）要 AC BUS 1 或 2：只有電池、或 ELEC EMER CONFIG 時都不能用
    sys.apPower = () => !!(st.buses.ac1 || st.buses.ac2);
    sys.emerConfig = () => !!st.emer;
    sys.cabExcess = () => !!st.cabExcess;
    // 火警偵測（由故障注入決定，按 FIRE 按鈕不會讓它亮）：n = 1、2 或 'apu'
    const fireDet = (s, n) => { const d = s.flt[n === 'apu' ? 'apuFire' : 'fire' + n]; return !!d && !d.hidden; };
    sys.fireDetected = (n) => fireDet(st, n);
    sys.running = (i) => st.eng[i].s === 'run';
    sys.enginesRunning = () => (st.eng[0].s === 'run' ? 1 : 0) + (st.eng[1].s === 'run' ? 1 : 0);
    sys.navAligned = () => st.ir.reduce((n, r, i) => n + (st.sel['ir' + (i + 1)] === 'NAV' && r.p >= 1 ? 1 : 0), 0);
    sys.attOK = () => st.ir.reduce((n, r, i) => {
        const m = st.sel['ir' + (i + 1)];
        return n + ((m === 'NAV' && r.p >= 0.2) || (m === 'ATT' && r.p >= 1) ? 1 : 0);
    }, 0);
    sys.flightCtlOK = () => (st.pb.fac1 || st.pb.fac2) && (st.pb.elac1 || st.pb.elac2);
    sys.apuAvail = () => st.apu.s === 'run';

    // ---- 發動機啟動的查詢（給 ECAM、聲音、教學）----
    // AVAIL：地面成功啟動後穩定顯示 10 秒；空中重新點火後閃 1 分鐘；推力桿推離慢車就消失（DSC-70-90-40）
    sys.engAvail = (i) => { const e = st.eng[i]; return e.s === 'run' && st.t < e.availUntil; };
    sys.engAvailPulse = (i) => sys.engAvail(i) && !!st.eng[i].availAir;
    // ''|'CRANK'|'IGN'|'FUEL'|'LIGHT'|'AVAIL'|'ABORT'
    sys.engStartPhase = (i) => {
        const e = st.eng[i], sq = e.seq;
        if (!sq) return sys.engAvail(i) ? 'AVAIL' : '';
        if (sq.aborted) return 'ABORT';
        if (sq.lit) return 'LIGHT';
        if (sq.hp && sq.ign) return 'FUEL';
        if (sq.ign) return 'IGN';
        return 'CRANK';
    };
    // 細節（ENG SD 頁：點火器 A／B、啟動閥、HP 燃油閥；ECAM：故障、NEW START IN PROGRESS、啟動器限制）
    sys.engStart = (i) => {
        const e = st.eng[i], sq = e.seq, c = st.starter[i];
        return {
            phase: sys.engStartPhase(i), kind: sq ? sq.kind : '', inFlight: !!sq && sq.air,
            ign: sq ? sq.ign : '', startValve: !!sq && sq.sv, hpValve: !!sq && sq.hp, lit: !!sq && sq.lit,
            attempt: sq ? sq.att : 0, dryCrank: !!sq && sq.dry > 0, fuelStage: sq ? sq.stage : 0,
            fault: st.engStartFault[i], faultText: st.engStartFault[i] ? sys.START_FAULT_TEXT[st.engStartFault[i]] : '',
            newStart: !!st.engNewStart[i], faultLight: engFaultLt(i), n2Grey: !!sq && !sq.aborted,
            starterLimit: st.starterLimit[i], coolLeft: Math.max(0, c.coolUntil - st.t), pauseLeft: Math.max(0, PAUSE_T - (st.t - c.lastOff)),
            failedCycles: c.failed, avail: sys.engAvail(i), availPulse: sys.engAvailPulse(i)
        };
    };
    // ENG n FAULT 燈（MASTER 旁）：自動啟動中止、或地面自動啟動偵測到故障（DSC-70-90-20）
    function engFaultLt(i) {
        const sq = st.eng[i].seq, f = st.engStartFault[i];
        if (!sq) return false;
        return sq.aborted || (sq.kind === 'AUTO' && !sq.air && !!f && f !== 'THR_LVR');
    }
    // 注入啟動故障（下一次啟動才會發生，成功啟動或 clear 後消失）：kind 'NOLIGHT'|'HOT'|'HUNG'；
    // n＝幾次嘗試（NOLIGHT）或幾段減油（HOT／HUNG）之後才好，預設一直都在（FADEC 最後中止）
    sys.injectStartFault = (i, kind, n) => {
        if (!/^(NOLIGHT|HOT|HUNG)$/.test(kind)) return false;
        st.startFlt[i] = { kind, n: n > 0 ? n : Infinity };
        return true;
    };
    sys.clearStartFault = (i) => { st.startFlt[i] = null; };
    sys.anyAC = () => st.buses.ac1 || st.buses.ac2;
    // PTU 正在一邊替另一邊加壓（給 ECAM 的 HYD PTU 備忘）
    sys.ptuRunning = () => !!st.ptuRun;

    // 地面電源車接著就一直可用；發動機發電機上線時自動優先供電，EXT PWR 不會自己斷開
    const extAvailNow = () => st.extAvail && onGround();

    // ---------- 發動機啟動 ----------
    const pumpsOK = (i) => {
        const p = st.pb;
        const own = i === 0 ? (p.fL1 || p.fL2 || p.fC1 || p.fC2) : (p.fR1 || p.fR2 || p.fC1 || p.fC2);
        const other = i === 0 ? (p.fR1 || p.fR2) : (p.fL1 || p.fL2);
        return own || (p.xfeed && other);
    };

    // ===== ENG 啟動（FADEC 控制，CFM56-5B）=====
    // 自動啟動：ENG MODE IGN/START、MASTER ON → 啟動閥打開（要有引氣壓力）、N2 上升；地面 N2 16 % 點火（第一次只用一個點火器，
    // 每次啟動 A／B 輪流；重試時兩個都用），22 % 開 HP 燃油閥（空中：馬上點火、15 % 給油），給油後最多 15 秒點著（EGT、N1 上升），
    // N2 50 % 啟動閥關閉、地面點火停止，慢慢加速到慢車後顯示 AVAIL（地面 10 秒，空中閃 1 分鐘）。
    // 地面自動啟動的保護：點不著、熱啟動、懸掛（N2 停住）、啟動氣壓太低、啟動器時間過長 → 中止（關 HP 閥、關點火），
    // 自動乾轉排掉燃油蒸氣，最多三次嘗試（點不著）或分段減油（熱啟動、懸掛）。空中和手動啟動 FADEC 只警告不中止
    // （手動啟動唯一例外：地面 50 % N2 之前 EGT 超過 725 °C）。
    const IGN_N2 = 16, FUEL_N2 = 22, FUEL_N2_AIR = 15, SV_CLOSE_N2 = 50, N2_MOT = 26, REENG_N2 = 20;
    const LIGHT_MAX = 18, DRY_T = 30, START_EGT = 725, MAX_ATT = 3, STARTER_MAX = 120, LO_AIR = 21;
    const PAUSE_T = 20, COOL_T = 900, COOL_N = 4, AVAIL_GND = 10, AVAIL_AIR = 60;
    // ECAM 的 ENG n START FAULT 第二行（給 a320-ecam.js／a320-fault.js 用，駕駛艙英文）
    sys.START_FAULT_TEXT = {
        NOLIGHT: 'IGNITION FAULT', HOT: 'EGT OVERLIMIT', HUNG: 'STALL', STARTER: 'STARTER TIME EXCEEDED',
        LO_AIR: 'LO START AIR PRESS', THR_LVR: 'THR LEVER NOT AT IDLE'
    };

    // 推力桿在慢車（LEV 的 A.fcu.tlaDetent 存在就用它；倒推也算「沒有往前推」）
    function leverIdle(i) {
        const f = A.fcu;
        if (f && typeof f.tlaDetent === 'function') { const d = f.tlaDetent(i); return d === 'IDLE' || d === 'REV'; }
        if (f && typeof f.n1Cmd === 'function') { const v = Number(f.n1Cmd(i)); if (Number.isFinite(v)) return v <= IDLE_N1 + 1; }
        // 沒有推力桿模型：地面看 fcu.state.thrust；空中 A/THR 會推它，不能當成桿位
        return !onGround() || thrust() < 0.05;
    }

    function setFault(i, kind) {
        if (st.engStartFault[i] === kind) return;
        st.engStartFault[i] = kind;
        st.engStartFaultAt[i] = st.t;
        const txt = { NOLIGHT: '點不著火', HOT: 'EGT 超過啟動限制', HUNG: 'N2 停住不再加速（懸掛）', STARTER: '啟動器時間過長', LO_AIR: '啟動氣壓太低', THR_LVR: '推力桿不在 IDLE' }[kind];
        A.toast(`ENG ${i + 1} START FAULT：${txt}。`);
    }

    function newSeq(i, kind) {
        const e = st.eng[i];
        const air = !onGround();
        const sq = {
            kind, air, t: 0, att: 1, svCmd: !air || e.n2 < REENG_N2, sv: false, cyc: false, ign: '', hp: false, lit: false,
            ignT: null, fuelT: null, litT: null, delay: 2.5 + Math.random() * 2, dry: 0, final: false, aborted: false,
            stage: 0, stageT: -1e9, mark: e.n2, markT: 0, svRun: 0, loAirT: 0, ignSel: 'AB'
        };
        if (kind === 'AUTO' && !air) { sq.ignSel = e.ignNext; e.ignNext = e.ignNext === 'A' ? 'B' : 'A'; }
        e.seq = sq;
        e.s = 'start';
        st.engStartFault[i] = null;
        st.engNewStart[i] = false;
        st.starterLimit[i] = null;
        // THR LEVER NOT AT IDLE：要有 LEV 的推力桿位置才判斷（沒有時 fcu.state.thrust 在 A/THR 下不代表桿位）
        if (A.fcu && typeof A.fcu.tlaDetent === 'function' && !leverIdle(i) && kind !== 'CRANK') setFault(i, 'THR_LVR');
        return sq;
    }

    // 啟動器循環（LIM-ENG）：一次自動啟動（最多三次嘗試）算一個循環；地面兩個循環之間要停 20 秒；
    // 連續四次失敗的循環之後要冷卻 15 分鐘。真機不會擋，只是限制：這裡照樣啟動，記下違反的項目（教學模式提示）。
    function starterBegin(i) {
        const c = st.starter[i];
        const sq = st.eng[i].seq;
        if (sq.air) return;
        let v = null;
        if (st.t < c.coolUntil) v = 'COOL';
        else if (st.t - c.lastOff < PAUSE_T) v = 'PAUSE';
        st.starterLimit[i] = v;
        if (v === 'COOL') A.toast(`ENG ${i + 1}：連續四次啟動失敗後，啟動器要冷卻 15 分鐘（還差 ${Math.ceil((c.coolUntil - st.t) / 60)} 分鐘）。這次啟動違反啟動器限制。`);
        else if (v === 'PAUSE') A.toast(`ENG ${i + 1}：兩次啟動循環之間要停 20 秒讓啟動器冷卻（才過了 ${Math.floor(st.t - c.lastOff)} 秒）。這次啟動違反啟動器限制。`);
    }

    function starterEnd(i, ok) {
        const c = st.starter[i];
        const sq = st.eng[i].seq;
        if (!sq || !sq.cyc) return;
        sq.cyc = false;
        if (sq.air) return;
        c.lastOff = st.t;
        if (ok) c.failed = 0;
        else if (sq.kind !== 'CRANK') {
            c.failed++;
            if (c.failed >= COOL_N) { c.coolUntil = st.t + COOL_T; c.failed = 0; }
        }
    }

    // 結束啟動程序（MASTER OFF、MAN START OFF、FIRE 按鈕）：關燃油、點火、啟動閥
    function endSeq(i) {
        const e = st.eng[i];
        if (!e.seq) return;
        starterEnd(i, false);
        e.seq = null;
        st.engNewStart[i] = false;
        if (e.s !== 'run') e.s = e.n2 > 0.5 ? 'down' : 'off';
    }

    // 地面自動啟動的中止：關 HP 閥和點火，啟動器繼續帶轉（自動乾轉）；retry＝乾轉完再試一次
    function abortAttempt(i, kind, retry) {
        const sq = st.eng[i].seq;
        setFault(i, kind);
        sq.hp = false; sq.ign = ''; sq.lit = false;
        sq.dry = DRY_T;
        sq.final = !retry;
        st.engNewStart[i] = !!retry;
        A.toast(retry ? `ENG ${i + 1}：FADEC 中止這次嘗試，自動乾轉 30 秒後重新啟動（NEW START IN PROGRESS）。`
            : `ENG ${i + 1}：FADEC 中止啟動，自動乾轉 30 秒排掉燃油蒸氣。完成後把 ENG MASTER ${i + 1} 撥到 OFF。`);
    }

    // FADEC 結束中止程序：關啟動閥，等飛行員把 MASTER 撥到 OFF（FAULT 燈亮）
    function abortFinal(i) {
        const e = st.eng[i], sq = e.seq;
        sq.hp = false; sq.ign = ''; sq.lit = false; sq.svCmd = false; sq.sv = false; sq.aborted = true; sq.dry = 0;
        st.engNewStart[i] = false;
        starterEnd(i, false);
    }

    // 注入的啟動故障是否還在作用（n：失敗幾次嘗試／幾段減油後才好；預設一直都在）
    function faultOn(i, kind) {
        const f = st.startFlt[i], sq = st.eng[i].seq;
        if (!f || f.kind !== kind || !sq) return false;
        if (kind === 'NOLIGHT') return sq.att <= f.n;
        return sq.stage < f.n;
    }

    const startEgt = (n2) => (n2 <= 40 ? 560 + 60 * clamp((n2 - FUEL_N2) / 18, 0, 1) : 620 - 230 * clamp((n2 - 40) / (IDLE_N2 - 40), 0, 1));

    function seqStep(i, dt) {
        const e = st.eng[i], sq = e.seq;
        const n = i + 1;
        const master = st.sel['m' + n] === 'ON';
        const air = st.air[i === 0 ? 'L' : 'R'];
        const auto = sq.kind === 'AUTO';
        const gndAuto = auto && !sq.air;
        sq.t += dt;

        // 手動啟動、乾轉：燃油和點火跟著開關走（FADEC 只監視）
        if (sq.kind === 'MAN') {
            sq.hp = master && !sq.aborted;
            if (sq.hp && sq.fuelT === null) sq.fuelT = sq.t;
            if (!sq.hp) { sq.fuelT = null; sq.lit = false; }
            sq.ign = sq.hp && e.n2 < SV_CLOSE_N2 ? 'AB' : '';
            if (sq.ign && sq.ignT === null) sq.ignT = sq.t;
            if (!sq.ign && !sq.lit) sq.ignT = null;
        } else if (sq.kind === 'CRANK') {
            sq.hp = master;   // 濕轉（維修用）：有燃油沒有點火
            sq.ign = '';
            sq.lit = false;
        }

        // 啟動閥：地面新的循環要等 N2 低於 20 % 才打開；要有引氣壓力才打得開
        if (sq.svCmd && !sq.cyc) {
            if (sq.air || e.n2 < REENG_N2) { sq.cyc = true; starterBegin(i); }
        }
        sq.sv = sq.svCmd && sq.cyc && air >= 15;
        const af = clamp((air - 10) / 22, 0, 1);
        const mot = N2_MOT * af;

        if (gndAuto && sq.dry > 0) {
            // 自動乾轉中：沒有燃油、沒有點火
            sq.dry -= dt;
            if (sq.dry <= 0) {
                sq.dry = 0;
                if (sq.final) abortFinal(i);
                else {
                    sq.att++;
                    sq.ignT = null; sq.fuelT = null; sq.litT = null; sq.svRun = 0;
                    sq.delay = 2.5 + Math.random() * 2;
                }
            }
        } else if (auto && !sq.aborted) {
            // 自動啟動的步驟（DSC-70-80-40）
            if (!sq.ign && (sq.air || (e.n2 >= IGN_N2 && e.n2 < SV_CLOSE_N2))) {
                sq.ign = sq.air || sq.att > 1 ? 'AB' : sq.ignSel;
                sq.ignT = sq.t;
            }
            if (sq.ign && !sq.hp && e.n2 >= (sq.air ? FUEL_N2_AIR : FUEL_N2)) { sq.hp = true; sq.fuelT = sq.t; }
        }

        // 點著：給油後 2.5–4.5 秒（注入「點不著」就不會點著）
        if (sq.hp && !sq.lit && sq.ign && sq.fuelT !== null && sq.t - sq.fuelT >= sq.delay && !faultOn(i, 'NOLIGHT')) {
            sq.lit = true; sq.litT = sq.t; sq.mark = e.n2; sq.markT = sq.t;
            if (st.engNewStart[i] && st.engStartFault[i] === 'NOLIGHT') st.engNewStart[i] = false;
        }
        const hot = sq.lit && faultOn(i, 'HOT');
        const hung = sq.lit && faultOn(i, 'HUNG');

        // N2
        if (sq.lit) {
            let rc = e.n2 < SV_CLOSE_N2 ? 0.55 + 0.04 * (e.n2 - FUEL_N2) : 1.6 * (IDLE_N2 + 1.1 - e.n2) / 9.6;
            if (hung) rc *= clamp((33 - e.n2) / 4, 0, 1);
            const rs = sq.sv ? 0.14 * af * Math.max(0, mot - e.n2) : 0;
            e.n2 += Math.max(0, rc + rs) * dt;
        } else if (sq.sv) {
            if (e.n2 < mot) e.n2 += 0.14 * Math.max(0.15, af) * (mot - e.n2) * dt;
            else e.n2 = approach(e.n2, mot, 1 + 0.03 * e.n2, dt);
        } else e.n2 = Math.max(0, e.n2 - (1 + 0.03 * e.n2) * dt);

        // N1、EGT、FF
        const x = clamp((e.n2 - 24) / (IDLE_N2 - 24), 0, 1);
        e.n1 = approach(e.n1, sq.lit ? 0.1 * e.n2 * (1 - x) + IDLE_N1 * Math.pow(x, 1.6) : 0.1 * e.n2, 4, dt);
        if (sq.lit) {
            const tgt = startEgt(e.n2) + (hot ? 330 : 0) + (hung ? 60 : 0);
            e.egt += clamp((tgt - e.egt) * dt / 2, -40 * dt, 70 * dt);
        } else e.egt = approach(e.egt, AMB, 8, dt);
        if (sq.hp) {
            const ffT = (sq.lit ? 120 + (FF_IDLE - 120) * clamp((e.n2 - FUEL_N2) / (IDLE_N2 - FUEL_N2), 0, 1) : 110) * (hot ? 1.25 : 1) * (1 - 0.08 * sq.stage);
            e.ff = approach(e.ff, ffT, 150, dt);
        } else e.ff = approach(e.ff, 0, 400, dt);

        // ---- FADEC 監視（DSC-70-80-40 PROTECTION、PRO-ABN-ENG START FAULT）----
        if (!sq.aborted && !(gndAuto && sq.dry > 0)) {
            // 點不著：點火後 18 秒內沒有點著
            if (sq.ign && !sq.lit && sq.ignT !== null && sq.t - sq.ignT > LIGHT_MAX) {
                if (gndAuto) abortAttempt(i, 'NOLIGHT', sq.att < MAX_ATT);
                else setFault(i, 'NOLIGHT');
            }
            // 熱啟動：快超過 725 °C 時地面自動啟動分段減油（NEW START IN PROGRESS），還是超過就中止
            if (sq.lit && e.n2 < SV_CLOSE_N2) {
                if (gndAuto && sq.stage < 2 && e.egt >= 680 + 20 * sq.stage && sq.t - sq.stageT > 0.5) {
                    sq.stage++; sq.stageT = sq.t; setFault(i, 'HOT'); st.engNewStart[i] = true;
                }
                if (e.egt > START_EGT) {
                    if (gndAuto) abortAttempt(i, 'HOT', false);
                    else if (sq.kind === 'MAN' && !sq.air) { setFault(i, 'HOT'); sq.aborted = true; sq.hp = false; sq.ign = ''; sq.lit = false; sq.svCmd = false; starterEnd(i, false); A.toast(`ENG ${i + 1}：手動啟動 EGT 超過 725 °C，FADEC 中止啟動。`); }
                    else setFault(i, 'HOT');
                }
            }
            // 懸掛：點著以後 N2 在 50 % 以下約 5 秒加速不到 1 %
            if (sq.lit && !sq.aborted && e.n2 < SV_CLOSE_N2 && sq.t - sq.markT >= 5) {
                if (e.n2 - sq.mark < 1 && sq.t - sq.litT > 4) {
                    if (gndAuto && sq.stage < 2) { sq.stage++; sq.stageT = sq.t; setFault(i, 'HUNG'); st.engNewStart[i] = true; }
                    else if (gndAuto) abortAttempt(i, 'HUNG', false);
                    else setFault(i, 'HUNG');
                }
                sq.mark = e.n2; sq.markT = sq.t;
            }
            // 啟動氣壓太低：啟動閥該開著、壓力低於 21 PSI 超過 5 秒
            if (sq.svCmd && sq.cyc && air < LO_AIR && e.n2 < SV_CLOSE_N2) sq.loAirT += dt; else sq.loAirT = 0;
            if (sq.loAirT > 5 && !sq.aborted) {
                if (gndAuto) { setFault(i, 'LO_AIR'); abortFinal(i); } else setFault(i, 'LO_AIR');
            }
            // 啟動器時間過長：一次嘗試（或乾轉）啟動閥連續開超過 2 分鐘
            if (sq.sv) sq.svRun += dt;
            if (sq.svRun > STARTER_MAX && !sq.aborted && !sq.air) {
                if (gndAuto) { setFault(i, 'STARTER'); abortFinal(i); } else setFault(i, 'STARTER');
            }
        }
        if (st.engStartFault[i] === 'THR_LVR' && leverIdle(i)) st.engStartFault[i] = null;

        // N2 50 %：啟動閥關閉，地面點火停止；之後慢慢加速到慢車
        if (sq.lit && e.n2 >= SV_CLOSE_N2 && sq.svCmd) {
            sq.svCmd = false;
            starterEnd(i, true);
            if (!sq.air) sq.ign = '';
            st.engNewStart[i] = false;
        }
        if (sq.lit && e.n2 >= IDLE_N2) {
            e.n2 = IDLE_N2; e.n1 = Math.max(e.n1, IDLE_N1);
            starterEnd(i, true);
            e.s = 'run';
            e.seq = null;
            e.availUntil = st.t + (sq.air ? AVAIL_AIR : AVAIL_GND);
            e.availAir = sq.air;
            st.engNewStart[i] = false;
            if (st.engStartFault[i] !== 'THR_LVR') st.engStartFault[i] = null;
            if (st.startFlt[i]) st.startFlt[i] = null;
            A.toast(`ENG ${i + 1} AVAIL：已達慢車（N1 ${IDLE_N1}%、N2 ${IDLE_N2}%、EGT 約 ${IDLE_EGT} °C、FF 約 ${FF_IDLE} KG/H）。`);
            return;
        }
        if (sq.aborted) e.s = e.n2 > 0.5 ? 'down' : 'off';
        else e.s = 'start';
    }

    // MAN START／ENG MODE 的組合：手動啟動（IGN/START＋MAN START ON）、乾轉（CRANK＋MAN START ON）
    function manCtl(i) {
        const e = st.eng[i], n = i + 1;
        const man = !!st.pb['manStart' + n], mode = st.sel.mode;
        const master = st.sel['m' + n] === 'ON';
        const want = man && (mode === 'IGN/START' || mode === 'CRANK') && st.buses.dcbat && !st.pb['fire' + n];
        const kind = mode === 'CRANK' ? 'CRANK' : 'MAN';
        const sq = e.seq;
        if (!sq) {
            if (want && e.s !== 'run' && !master) newSeq(i, kind);
            return;
        }
        if (sq.kind === 'AUTO') return;
        if (want) { if (!sq.aborted && !sq.lit) sq.kind = kind; return; }
        // MAN START OFF（或 ENG MODE 回 NORM）：MASTER 也 OFF 時中止手動啟動／停止乾轉
        if (!master || sq.kind === 'CRANK' || sq.aborted) endSeq(i);
    }

    // 啟動時的 PACK 閥（DSC-21-10-50 PACK pb-sw、DSC-70-80-40）：
    // ENG MODE 撥到 IGN/START（或 CRANK）時，還沒運轉那一側的 PACK 閥馬上關閉；30 秒內沒有把 MASTER 撥到 ON 就重新打開。
    // MASTER ON（或 MAN START ON）、啟動閥開著、N2 < 50 % 時保持關閉；地面上要延遲 30 秒才重新打開
    // （避免第二具發動機啟動時多關一次）。X BLEED 開著時兩個 PACK 閥都關。ENG MODE 回 NORM：恢復正常。
    function packStartStep() {
        const ps = st.packStart, e = st.eng;
        const mode = st.sel.mode;
        const startMode = mode === 'IGN/START' || mode === 'CRANK';
        if (!startMode) ps.modeAt = null;
        else if (ps.modeAt === null) ps.modeAt = st.t;
        const gnd = onGround();
        const side = [0, 1].map((i) => {
            if (!startMode) return false;
            const sq = e[i].seq;
            const starting = !!sq && sq.svCmd && !sq.aborted && e[i].n2 < SV_CLOSE_N2;
            if (starting) { ps.lastReq[i] = st.t; return true; }
            const win = !sq && e[i].s !== 'run' && st.t - ps.modeAt < 30;
            return win || (gnd && st.t - ps.lastReq[i] < 30);
        });
        const any = side[0] || side[1];
        ps.closed = st.xbleedOpen ? [any, any] : side;
        return ps.closed;
    }

    function startBlocker(i) {
        if (!st.buses.dcbat) return '沒有電，發動機啟動不了。';
        const ef = st.flt['eng' + (i + 1) + 'fail'];
        if (ef && !ef.restartable) return `ENG ${i + 1} 已經損壞，無法重新啟動。`;
        if (i === 0 ? st.pb.fire1 : st.pb.fire2) return `ENG ${i + 1} FIRE 按鈕被按下，發動機鎖住了：先把它放開。`;
        const e = st.eng[i];
        const man = !!st.pb['manStart' + (i + 1)];
        // 空中 ENG MASTER OFF 再 ON（風車轉速夠）：FADEC 不管旋鈕在哪裡都會自動重新點火（DSC-70-80-30）
        const quick = !onGround() && e.s === 'down' && e.n2 >= 10;
        if (st.sel.mode !== 'IGN/START' && !(st.sel.mode === 'CRANK' && man) && !quick) return 'ENG MODE 要先撥到 IGN/START，MASTER 才會開始啟動。';
        if (!sys.anyAC()) return '燃油泵需要交流電。';
        if (!pumpsOK(i)) return '這一側的燃油泵全都關了，先把燃油泵打開。';
        return '';
    }

    function setMaster(i, v) {
        const key = 'm' + (i + 1);
        const e = st.eng[i];
        if (v === 'ON') {
            if (e.s === 'run' || (e.seq && !e.seq.aborted)) {
                if (st.sel[key] !== 'ON' && e.seq && e.seq.kind === 'MAN') A.toast(`ENG ${i + 1} 手動啟動：MASTER ON，HP 燃油閥打開、點火器 A 和 B 都點火。給油後 15 秒內要看到 EGT 上升。`);
                if (st.sel[key] !== 'ON' && e.seq && e.seq.kind === 'CRANK') A.toast(`ENG ${i + 1} 濕轉（維修用）：有燃油、沒有點火。`);
                st.sel[key] = 'ON';
                return;
            }
            const why = startBlocker(i);
            if (why) { st.sel[key] = 'OFF'; A.toast(`ENG ${i + 1} MASTER 沒有啟動：${why}`); return; }
            st.sel[key] = 'ON';
            const man = !!st.pb['manStart' + (i + 1)];
            if (e.seq) endSeq(i);
            newSeq(i, man ? (st.sel.mode === 'CRANK' ? 'CRANK' : 'MAN') : 'AUTO');
            if (st.air[i === 0 ? 'L' : 'R'] < LO_AIR) A.toast(`ENG ${i + 1}：引氣壓力不夠，啟動閥打不開（LO START AIR PRESS）。先開 APU 和 APU BLEED，或用另一具發動機的引氣（X BLEED）。`);
            else A.toast(`ENG ${i + 1} 啟動中：N2 16 % 點火、22 % 給油，約 50 秒到慢車。`);
        } else {
            st.sel[key] = 'OFF';
            const sq = e.seq;
            // 手動啟動／乾轉時 MASTER OFF 只關燃油和點火，啟動閥要等 MAN START OFF 才關
            if (sq && (sq.kind === 'AUTO' || sq.aborted)) endSeq(i);
            else if (e.s === 'run') e.s = 'down';
        }
    }

    function apuStart() {
        const a = st.apu;
        if (st.flt.apuFire) { A.toast('APU 火警之後 APU 被鎖住，不能再啟動。'); return; }
        if (st.pb.fireapu) { A.toast('APU FIRE 按鈕被按下，APU 鎖住了：先把它放開。'); return; }
        if (!st.pb.apumaster) { A.toast('先把 APU MASTER SW 按下（ON 亮藍燈），再按 START。'); return; }
        if (!st.buses.dcbat) { A.toast('沒有電，APU 啟動不了。'); return; }
        if (a.s === 'off') { a.s = 'start'; a.n = 0; A.toast(`APU 啟動中，約 ${APU_T} 秒後 AVAIL。`); }
    }

    // ---------- 每一步 ----------
    sys.step = function (dt) {
        const p = st.pb, e = st.eng, a = st.apu, b = st.buses;
        st.t += dt;
        const th = thrust();
        if (A.fault) A.fault.step(dt);
        // FIRE 按鈕關掉 LP 燃油閥：發動機斷油停車。ENG MASTER／APU MASTER SW 不會自己動，要飛行員照程序關。
        for (let i = 0; i < 2; i++) {
            if (!(i ? p.fire2 : p.fire1)) continue;
            if (e[i].seq) endSeq(i);
            if (e[i].s === 'run' || e[i].s === 'start') e[i].s = 'down';
        }
        if (p.fireapu && (a.s === 'start' || a.s === 'run')) a.s = 'down';
        const fl = A.fcu && A.fcu.state;
        const air = !!fl && fl.phase === 'AIR';
        const ias = (fl && fl.ias) || 0;
        const alt = (fl && fl.alt) || 0;
        const delta = Math.pow(1 - 6.8756e-6 * clamp(alt, 0, 45000), 5.2559);   // 大氣壓力比

        // 發動機
        for (let i = 0; i < 2; i++) {
            const en = e[i];
            manCtl(i);
            if (en.seq) {
                seqStep(i, dt);
            } else if (en.s === 'run') {
                // 推力：LEV 的 A.fcu.n1Cmd(i)（推力桿或 A/THR 指令的 N1），沒有就照舊用 fcu.state.thrust 換算
                const n1 = n1Target(i, th);
                // 加速：低轉速慢、中高轉速快（慢車到 TOGA 約 6–7 秒）；減速約 11 %/秒；接近目標時平順收斂
                const up = n1 > en.n1;
                const rate = up ? 5.5 + 13 * clamp((en.n1 - 20) / 50, 0, 1) : 11;
                en.n1 = approach(en.n1, n1, Math.min(rate, Math.abs(n1 - en.n1) * 2.5 + 0.3), dt);
                en.n2 = approach(en.n2, n2ForN1(en.n1), 15, dt);
                const k = clamp((en.n1 - IDLE_N1) / (N1_MAX - IDLE_N1), 0, 1.15);
                en.egt = approach(en.egt, IDLE_EGT + 430 * k * k, 80, dt);
                // 燃油流量：TOGA 海平面約 3700 KG/H，高空空氣稀薄就少很多（FL350 巡航約 1250）
                en.ff = FF_IDLE + (FF_TOGA - FF_IDLE) * Math.pow(k, 3.2) * (0.25 + 0.75 * delta);
                // AVAIL 指示：推力桿往前推離慢車就消失
                if (en.availUntil > st.t && !leverIdle(i)) en.availUntil = 0;
            } else if (en.s === 'down') {
                // 停車：從慢車約 35 秒、從大推力約 45 秒轉到 0
                const n2 = Math.max(0, en.n2 - (IDLE_N2 / DOWN_T + en.n2 * 0.03) * dt);
                en.n1 = en.n2 > 0 ? en.n1 * n2 / en.n2 : 0;
                en.n2 = n2;
                en.egt = approach(en.egt, AMB, 10, dt);
                en.ff = 0;
                if (en.n2 <= 0) { en.n2 = 0; en.n1 = 0; en.s = 'off'; }
            } else {
                en.ff = 0;
                en.egt = approach(en.egt, AMB, 3, dt);
            }
        }

        // APU
        if (!p.apumaster && (a.s === 'start' || a.s === 'run')) a.s = 'down';
        if (a.s === 'start') {
            a.n = Math.min(100, a.n + (100 / APU_T) * dt);
            a.egt = 30 + a.n * 5.2 * (a.n < 70 ? 1 : 1 - (a.n - 70) / 30 * 0.4);
            if (a.n >= 100) { a.s = 'run'; A.toast('APU AVAIL。可以開 APU BLEED 和 APU GEN 了。'); }
        } else if (a.s === 'run') {
            a.egt = approach(a.egt, 380, 40, dt);
        } else if (a.s === 'down') {
            a.n = Math.max(0, a.n - (100 / 6) * dt);
            a.egt = Math.max(20, a.egt - 60 * dt);
            if (a.n <= 0) a.s = 'off';
        } else a.egt = Math.max(20, a.egt - 40 * dt);
        p.apustart = false;

        // 電力
        const gen1 = p.gen1 && !st.idgDisc[0] && !p.fire1 && !st.flt.gen1 && e[0].n2 >= 50;
        const gen2 = p.gen2 && !st.idgDisc[1] && !p.fire2 && !st.flt.gen2 && e[1].n2 >= 50;
        const extOn = p.ext && extAvailNow();
        const apuG = p.apugen && a.s === 'run';
        const gnd = extOn ? 'EXT' : apuG ? 'APU' : '';
        const tie = p.bustie;
        b.ac1 = gen1 || !!gnd || (tie && gen2);
        b.ac2 = gen2 || !!gnd || (tie && gen1);
        b.src = gen1 || gen2 ? 'GEN' : gnd;
        b.acess = b.ac1 || b.ac2;
        b.dc1 = b.ac1;
        b.dc2 = b.ac2;
        const anyBat = (p.bat1 && st.bat[0] > 0) || (p.bat2 && st.bat[1] > 0);
        b.batOnly = !b.dc1 && !b.dc2 && anyBat;
        b.dcbat = b.dc1 || b.dc2 || anyBat;
        b.dcess = b.dcbat;
        // AC BUS 1 和 2 都沒電（例如兩具發動機都停了）：ELEC EMER CONFIG（DSC-24-10-30-30）。
        // 速度 100 節以上 RAT 自動放出（只看速度，滑跑中也會；放出後不會收回），帶動 EMER GEN 供 AC ESS；
        // RAT 放出、EMER GEN 接上之前約 8 秒由電池供電。EMER GEN 沒在供電時由電池經靜態變流器供 AC ESS，
        // 地面上低於 50 節 AC ESS 自動卸載（所有顯示器都暗）。
        const acLost = !b.ac1 && !b.ac2;
        if (acLost && ias > 100 && !st.rat) { st.rat = true; st.ratAt = st.t; }
        st.emer = acLost && (air || st.rat || !!st.flt.elecEmer);
        st.emerGen = false;
        if (st.emer) {
            st.emerGen = st.rat && ias >= 125 && st.t - (st.ratAt || 0) >= 8;
            b.acess = st.emerGen || (anyBat && (air || ias >= 50));
            b.src = st.emerGen ? 'EMER' : '';
            b.batOnly = !st.emerGen && anyBat;
            b.dcbat = st.emerGen || anyBat;
            b.dcess = b.dcbat;
        }
        for (let i = 0; i < 2; i++) {
            const on = i === 0 ? p.bat1 : p.bat2;
            if (b.batOnly && on) st.bat[i] = Math.max(0, st.bat[i] - (100 / 2700) * dt);
            else if (on && (b.dc1 || b.dc2)) st.bat[i] = Math.min(100, st.bat[i] + (100 / 600) * dt);
        }

        // ADIRS
        st.ir.forEach((r, i) => {
            const m = st.sel['ir' + (i + 1)];
            if (!b.dcbat || m === 'OFF') r.p = 0;
            else if (m === 'NAV') r.p = Math.min(1, r.p + dt / ALIGN_T);
            else r.p = Math.min(1, r.p + dt / 6);
        });

        // 液壓
        const h = st.hyd;
        // 液壓故障（a320-fault.js）：kind 'pump' 只有發動機泵失效；其他（油箱漏油）整個系統沒油
        const fG = st.flt.hydG, fY = st.flt.hydY;
        const leakG = !!fG && fG.kind !== 'pump', leakY = !!fY && fY.kind !== 'pump';
        let g = e[0].n2 >= 50 && p.hydEng1 && !p.fire1 && !fG ? 3000 : 0;
        let y = (e[1].n2 >= 50 && p.hydEng2 && !p.fire2 && !fY) || (p.hydYel && b.ac2 && !leakY) ? 3000 : 0;
        const bl = p.hydBlue && b.ac2 && (e[0].n2 >= 50 || e[1].n2 >= 50) ? 3000 : (st.rat && air && ias >= 100 ? 2600 : 0);
        // PTU 只傳遞液壓「動力」，兩個系統的油不相通：沒油的那一側它救不回來；空轉過熱後就失效（ptuOvht）
        // 第一具發動機啟動時 PTU 被抑制（DSC-29-20 PTU pb-sw：地面、只有一個 ENG MASTER ON、停留煞車拉著），
        // 第二具啟動時才會動一下（自動測試）
        const oneMaster = (st.sel.m1 === 'ON') !== (st.sel.m2 === 'ON');
        const ptuInhib = !air && oneMaster && !!(A.fcu && A.fcu.state && A.fcu.state.parkBrk);
        st.ptuRun = false;
        if (p.ptu && !st.flt.ptuOvht && !ptuInhib) {
            if (g < 500 && y > 2000 && b.dcbat && !leakG) { g = 2500; st.ptuRun = true; }
            else if (y < 500 && g > 2000 && b.dcbat && !leakY) { y = 2500; st.ptuRun = true; }
        }
        h.g = approach(h.g, g, 1500, dt);
        h.b = approach(h.b, bl, 1500, dt);
        h.y = approach(h.y, y, 1500, dt);

        // 引氣
        // APU FIRE 按鈕關掉 APU 引氣閥和 X BLEED 閥；ENG FIRE 按鈕關掉那一側的引氣閥（和 PACK 閥，見下面）
        const apuAir = p.apubleed && a.s === 'run' && !p.fireapu;
        const eAir = (i) => (e[i].n2 >= 50 && !st.flt['bleed' + (i + 1)] && (i === 0 ? p.bleed1 && !p.fire1 : p.bleed2 && !p.fire2));
        const xOpen = !p.fireapu && (st.sel.xbleed === 'OPEN' || (st.sel.xbleed === 'AUTO' && apuAir));
        st.xbleedOpen = xOpen;
        // APU 引氣接在左側（X BLEED 閥的左邊）；右側要靠 X BLEED 打開
        const L = eAir(0) || apuAir || (xOpen && eAir(1));
        const R = eAir(1) || (xOpen && (apuAir || eAir(0)));
        st.air.L = approach(st.air.L, L ? 35 : 0, 40, dt);
        st.air.R = approach(st.air.R, R ? 35 : 0, 40, dt);

        // 燃油消耗（有漏油時，漏的是發動機油管：那具發動機運轉中就一直漏）
        const f = st.fuel;
        for (let i = 0; i < 2; i++) {
            const own = i === 0 ? 'L' : 'R';
            const oth = i === 0 ? 'R' : 'L';
            const use = (e[i].ff / 3600) * dt;
            const useC = (p.fC1 || p.fC2) && f.C > 0 && b.acess;
            const tk = f[own] > 0 ? own : (p.xfeed && f[oth] > 0 ? oth : own);
            if (use > 0) {
                if (useC) f.C = Math.max(0, f.C - use);
                else f[tk] = Math.max(0, f[tk] - use);
            }
            if (e[i].s === 'run' && st.flt['fuelLeak' + (i + 1)]) f[tk] = Math.max(0, f[tk] - (400 / 60) * dt);
            // 燃油用完：發動機熄火
            const fed = useC || f[own] > 0 || (p.xfeed && f[oth] > 0);
            if (e[i].s === 'run' && !fed && A.fault) A.fault.inject('eng' + (i + 1) + 'fail', 0, { restartable: true, reason: 'fuel' });
        }
        if (a.s === 'run') f.L = Math.max(0, f.L - (130 / 3600) * dt);

        // 客艙高度：任何一個 PACK 有引氣（左右發動機、APU、X BLEED 都可以）就能維持增壓
        // PACK 閥：ENG FIRE 按鈕會關掉那一側的；空中只剩電池時（EMER GEN 沒在供電）PACK 閥不能動作
        const packPwr = b.dcbat && !(air && b.batOnly);
        const pc = packStartStep();
        st.packFlow[0] = p.pack1 && !p.fire1 && st.air.L >= 15 && packPwr && !pc[0];
        st.packFlow[1] = p.pack2 && !p.fire2 && st.air.R >= 15 && packPwr && !pc[1];
        const pres = (st.packFlow[0] || st.packFlow[1]) && !st.flt.decomp;
        const cabTgt = pres ? Math.min(alt, 1500 + alt * 0.16) : alt;
        if (st.cabAlt === null) st.cabAlt = cabTgt;
        if (pres || st.flt.decomp) st.cabAlt = approach(st.cabAlt, cabTgt, (st.flt.decomp ? 3500 : 600) / 60, dt);
        else {
            // 沒有 PACK 供氣：機身漏氣，壓差越大爬得越快（約 300–2000 呎／分）
            const dp = Math.max(0, psi(st.cabAlt) - psi(alt));
            st.cabAlt = Math.min(alt, approach(st.cabAlt, alt, clamp(300 + 220 * dp, 300, 2000) / 60, dt));
        }
        // CAB PR EXCESS CAB ALT（PRO-ABN-CAB_PR）：巡航時 9550 呎；爬升、下降時 9550 呎和「機場氣壓高度＋1000 呎」取高的
        const ph = A.fcu && A.fcu.api ? A.fcu.api.phase() : '';
        const lim = ph === 'CRZ' ? CAB_WARN : Math.max(CAB_WARN, ((fl && fl.elev) || 0) + 1000);
        st.cabExcess = air && st.cabAlt > (st.cabExcess ? lim - 100 : lim);

        // MASTER WARN 和連續重複鈴聲由 a320-fault.js 的警告迴圈依 sys.emerConfig()／sys.cabExcess() 處理
    };

    // ---------- 燈號邏輯 ----------
    // ---------- 建立畫面 ----------
    function setSel(id, v) {
        if (id === 'm1') return setMaster(0, v), sys.refresh();
        if (id === 'm2') return setMaster(1, v), sys.refresh();
        st.sel[id] = v;
        if (id === 'mode' && v === 'IGN/START') A.toast('ENG MODE：IGN/START（PACK 閥自動關閉）。接著把 ENG MASTER 撥到 ON（自動啟動），或先按 MAN START（手動啟動）。');
        if (id === 'mode' && v === 'CRANK') A.toast('ENG MODE：CRANK。MASTER 保持 OFF，按 MAN START ON 乾轉（只有啟動器帶轉，沒有點火、沒有燃油），至少 30 秒。');
        sys.refresh();
    }

    const MOMENTARY = /^(call|fireTest|smokeTest|cvrTest|emerTest)/;

    function press(id) {
        const p = st.pb;
        if (id === 'apustart') { apuStart(); return sys.refresh(); }
        const AG = { ag1a: 'fire1', ag1b: 'fire1', ag2a: 'fire2', ag2b: 'fire2', agapu: 'fireapu' };
        if (AG[id]) {
            if (p[id]) { A.toast('滅火瓶已經放出，沒辦法收回。'); return; }
            if (!p[AG[id]]) { A.toast('要先按下對應的 FIRE 按鈕，SQUIB 燈亮了才能放出滅火劑。'); return; }
        }
        if (id === 'ext' && !p.ext && !extAvailNow()) {
            A.toast(onGround() ? '這個機位沒有地面電源。' : '在空中沒有地面電源。');
            return;
        }
        // IDG 斷開：按一下就斷（按鈕會彈回），飛行中不能重新接上，只能在地面由維修人員復位（換情境才重設）
        if (id === 'idg1' || id === 'idg2') {
            const i = id === 'idg1' ? 0 : 1;
            if (st.idgDisc[i]) A.toast(`IDG ${i + 1} 已經斷開，不能重新接上（要在地面由維修人員復位）。`);
            else { st.idgDisc[i] = true; A.toast(`IDG ${i + 1} 已斷開（不可逆）：GEN ${i + 1} 不再供電，由另一具發電機或 APU GEN 接手。`); }
            return sys.refresh();
        }
        if (MOMENTARY.test(id)) {
            const fire = id.startsWith('fireTest');
            if (fire) A.toast('FIRE 測試：火警燈全亮 3 秒。');
            st.flash[fire ? 'fireTest' : id] = st.t + (fire ? 3 : 1.2);
            return sys.refresh();
        }
        p[id] = !p[id];
        // 程序計時用：FIRE 按鈕按下、滅火瓶放出的時間
        const fm = /^fire(1|2|apu)$/.exec(id);
        if (fm) st.fire[fm[1]].pushedAt = p[id] ? st.t : null;
        const am = /^ag(1|2)(a|b)$/.exec(id);
        if (am && p[id]) st.fire[am[1]][am[2] === 'a' ? 'agent1At' : 'agent2At'] = st.t;
        if (id === 'agapu' && p[id]) st.fire.apu.agentAt = st.t;
        if (fm && p[id]) A.toast(fm[1] === 'apu'
            ? 'APU FIRE 按鈕按下：APU 停機，關閉燃油和引氣，SQUIB 燈亮。APU MASTER SW 要自己關。再按一次可放開。'
            : 'FIRE 按鈕按下：關閉該側的燃油（LP 閥）、引氣、液壓和發電機，SQUIB 燈亮，發動機斷油停車。ENG MASTER 要自己撥到 OFF。再按一次可放開。');
        if (id === 'apumaster' && p.apumaster) A.toast('APU MASTER SW ON。接著按 START。');
        const ms = /^manStart(1|2)$/.exec(id);
        if (ms && p[id]) {
            const m = st.sel.mode;
            A.toast(m === 'CRANK' ? `ENG ${ms[1]} 乾轉：啟動閥打開，N2 升到最大帶轉轉速（約 25 %）。結束時 MAN START OFF、ENG MODE NORM。`
                : m === 'IGN/START' ? `ENG ${ms[1]} 手動啟動：啟動閥打開。N2 到 22 %（或最大帶轉轉速、至少 20 %）時把 MASTER ${ms[1]} 撥到 ON。`
                    : 'MAN START 要配合 ENG MODE：IGN/START（手動啟動）或 CRANK（乾轉）才有作用。');
        }
        if (id === 'apumaster' && !p.apumaster && st.apu.s === 'run') A.toast('APU 關閉中。');
        sys.refresh();
    }

    const off = (id, fault) => (s) => [fault ? fault(s) : false, !s.pb[id]];
    const on = (id, top) => (s) => [top ? top(s) : false, !!s.pb[id]];

    // 撥桿開關：真機是直立的，選項由上到下排（第一個在最上面＝桿子往上扳）。
    // 點桿子切到下一格，或直接點旁邊的文字。
    function tgl(def) {
        const n = def.opts.length;
        const ys = n === 2 ? [-10, 10] : n === 3 ? [-10, 0, 10] : [-11, -4, 4, 11];
        const wrap = el('div', 'ck-tgl');
        wrap.dataset.id = def.id;
        const lev = el('button', 'ck-lev');
        lev.type = 'button';
        lev.dataset.id = def.id;
        const sv = U.svgEl('svg', { viewBox: '-14 -16 28 32', 'aria-hidden': 'true' });
        U.svgEl('polygon', { points: '0,-11 9.5,-5.5 9.5,5.5 0,11 -9.5,5.5 -9.5,-5.5', class: 'ck-lev-nut' }, sv);
        U.svgEl('circle', { cx: 0, cy: 0, r: 6, class: 'ck-lev-well' }, sv);
        const stem = U.svgEl('line', { x1: 0, y1: 0, x2: 0, y2: -10, class: 'ck-lev-stem' }, sv);
        const ball = U.svgEl('circle', { cx: 0, cy: -10, r: 3, class: 'ck-lev-ball' }, sv);
        lev.append(sv);
        let cur = def.opts[0];
        lev.addEventListener('click', () => setSel(def.id, def.opts[(def.opts.indexOf(cur) + 1) % n]));
        const col = el('div', 'ck-tgl-row');
        const btns = def.opts.map((o) => {
            const bt = el('button', 'ck-opt ck-lopt', o);
            bt.type = 'button';
            bt.dataset.v = o;
            bt.addEventListener('click', () => setSel(def.id, o));
            col.append(bt);
            return bt;
        });
        const body = el('div', 'ck-tgl-body');
        body.append(lev, col);
        wrap.append(el('span', 'ck-pb-label', def.label), body);
        return {
            el: wrap,
            set(v) {
                cur = v;
                const k = Math.max(0, def.opts.indexOf(v));
                const y = ys[k];
                const mid = n === 3 && k === 1;
                stem.setAttribute('y2', mid ? 0 : y);
                ball.setAttribute('cy', mid ? 0 : y);
                ball.setAttribute('r', mid ? 4.6 : 3);
                lev.setAttribute('aria-label', `${def.label}：${v}，點一下切到下一格`);
                btns.forEach((bt) => { const o = bt.dataset.v === v; bt.classList.toggle('on', o); bt.setAttribute('aria-pressed', String(o)); });
            }
        };
    }

    // 旋鈕：厚重的鈕頭加一條指示線，選項文字排在四周
    function dialKnob(def, onSet) {
        const n = def.opts.length;
        const ang = def.angles || (n === 2 ? [-45, 45] : [-60, 0, 60]);
        const wrap = el('div', 'ck-dk');
        if (def.label) wrap.append(el('span', 'ck-pb-label', def.label));
        const area = el('div', 'ck-dk-a');
        const ticks = U.svgEl('svg', { class: 'ck-dk-ticks', viewBox: '-38 -38 76 76', 'aria-hidden': 'true' });
        ang.forEach((a) => {
            const r = a * Math.PI / 180;
            U.svgEl('line', { x1: Math.sin(r) * 24, y1: -Math.cos(r) * 24, x2: Math.sin(r) * 28, y2: -Math.cos(r) * 28, class: 'ck-dk-tick' }, ticks);
        });
        area.append(ticks);
        const dial = el('button', 'ck-sel-dial ck-dk-dial');
        dial.type = 'button';
        dial.dataset.id = def.id;
        const sv = U.svgEl('svg', { viewBox: '-20 -20 40 40', 'aria-hidden': 'true' });
        U.svgEl('circle', { cx: 0, cy: 1.5, r: 18, class: 'ck-dk-shadow' }, sv);
        const head = U.svgEl('g', { class: 'ck-dk-head' }, sv);
        U.svgEl('circle', { cx: 0, cy: 0, r: 18, class: 'ck-dk-side' }, head);
        U.svgEl('circle', { cx: 0, cy: 0, r: 15, class: 'ck-dk-top' }, head);
        U.svgEl('rect', { x: -1.5, y: -14, width: 3, height: 12, rx: 1.2, class: 'ck-dk-slot' }, head);
        dial.append(sv);
        area.append(dial);
        let cur = def.opts[0];
        dial.addEventListener('click', () => onSet(def.id, def.opts[(def.opts.indexOf(cur) + 1) % n]));
        const btns = def.opts.map((o, k) => {
            const bt = el('button', 'ck-opt ck-dopt', o);
            bt.type = 'button';
            bt.dataset.v = o;
            const r = ang[k] * Math.PI / 180;
            bt.style.left = 38 + Math.sin(r) * 34 + 'px';
            bt.style.top = 38 - Math.cos(r) * 34 + 'px';
            bt.addEventListener('click', () => onSet(def.id, o));
            area.append(bt);
            return bt;
        });
        wrap.append(area);
        return {
            el: wrap,
            set(v) {
                cur = v;
                const k = Math.max(0, def.opts.indexOf(v));
                head.style.transform = `rotate(${ang[k]}deg)`;
                dial.setAttribute('aria-label', `${def.label || def.id}：${v}，點一下切到下一格`);
                btns.forEach((bt) => { const o = bt.dataset.v === v; bt.classList.toggle('on', o); bt.setAttribute('aria-pressed', String(o)); });
            }
        };
    }

    // ================= 頂板（照真機頂板照片的位置）=================
    // 座標：照片上的像素位置（照片約 1482 × 1403）乘上 K，換成「舞台」的像素。
    // 每個控制件都以自己的中心點定位；畫面寬度不夠時整個舞台一起縮小（最小 0.62 倍），再不夠就左右捲動。
    const K = 0.8;
    const S = (v) => Math.round(v * K);
    const STAGE_W = S(1456), STAGE_H = S(1405);

    function build(host) {
        host.textContent = '';
        const wrap = el('div', 'ck-oh-wrap');
        const box = el('div', 'ck-oh-box');
        const stage = el('div', 'ck-stage');
        stage.style.width = STAGE_W + 'px';
        stage.style.height = STAGE_H + 'px';
        box.append(stage);
        wrap.append(box);
        host.append(wrap);

        // 鉻色旋鈕用的漸層（整個舞台共用）
        const defs = U.svgEl('svg', { class: 'ck-defs', width: 0, height: 0, 'aria-hidden': 'true' });
        const dd = U.svgEl('defs', {}, defs);
        const grad = (id, stops, x2, y2) => {
            const g = U.svgEl('linearGradient', { id, x1: 0, y1: 0, x2, y2 }, dd);
            stops.forEach(([o, c]) => U.svgEl('stop', { offset: o, 'stop-color': c }, g));
        };
        grad('ckChrome', [['0', '#7c8288'], ['0.3', '#eef0f1'], ['0.6', '#b9bec3'], ['1', '#6a7076']], 1, 0);
        grad('ckChromeSide', [['0', '#3d4247'], ['0.5', '#9aa0a6'], ['1', '#30353a']], 1, 0);
        stage.append(defs);

        const svg = U.svgEl('svg', { class: 'ck-lines', width: STAGE_W, height: STAGE_H, 'aria-hidden': 'true' });
        stage.append(svg);
        const line = (pts) => U.svgEl('polyline', { points: pts.trim().split(/\s+/).map((q) => q.split(',').map((v) => S(Number(v))).join(',')).join(' '), class: 'ck-ln', fill: 'none' }, svg);
        const lines = (arr) => arr.forEach(line);

        const at = (node, x, y, cls) => {
            node.classList.add('ck-at');
            if (cls) node.classList.add(...cls.split(' '));
            node.style.left = S(x) + 'px';
            node.style.top = S(y) + 'px';
            stage.append(node);
            return node;
        };
        const panel = (x, y, w, h, cls) => {
            const d = el('div', 'ck-pn' + (cls ? ' ' + cls : ''));
            d.style.cssText = `left:${S(x)}px;top:${S(y)}px;width:${S(w)}px;height:${S(h)}px`;
            stage.append(d);
            return d;
        };
        const ttl = (text, x, y, cls) => at(el('span', 'ck-pn-t' + (cls ? ' ' + cls : ''), text), x, y);
        const tag = (text, x, y, cls) => at(el('span', 'ck-tag' + (cls ? ' ' + cls : ''), text), x, y);
        const box2 = (text, x, y) => tag(text, x, y, 'ck-tagbox');
        const vtag = (text, x, y) => {
            const t = el('span', 'ck-vt');
            text.split('').forEach((ch) => t.append(el('i', '', ch === ' ' ? ' ' : ch)));
            at(t, x, y);
        };
        const F = ['FAULT', 'amber'], OFFL = ['OFF', 'white'], ONL = ['ON', 'blue'];

        // kind: 'off'（預設按下）或 'on'（預設放開）
        const pb = (id, label, top, bot, lt, x, y, kind, cls) => {
            if (kind === 'off') DEF[id] = true;
            const b = U.pushButton({ id, label, top, bot }, () => press(id));
            b.lt = lt;
            refs.pb[id] = b;
            at(b.el, x, y, cls);
            if (/\b(red|ck-fire|ck-gk)\b/.test(cls || '') || /^ag(1a|1b|apu|2a|2b)$/.test(id)) addGuard(b, id, label, /ck-gk/.test(cls || ''));
            return b;
        };
        // 護蓋：先掀開才按得到；按下去的按鈕蓋子會保持掀開
        const addGuard = (b, id, label, black) => {
            const g = el('div', 'ck-gw' + (black ? ' gk' : ''));
            const cover = el('button', 'ck-gcover');
            cover.type = 'button';
            cover.dataset.for = id;
            const setOpen = (o) => {
                g.classList.toggle('open', o);
                cover.setAttribute('aria-expanded', String(o));
                cover.setAttribute('aria-label', `${label} 護蓋，目前${o ? '掀開，點一下蓋上' : '蓋著，點一下掀開'}`);
                b.btn.tabIndex = o ? 0 : -1;
            };
            cover.addEventListener('click', () => {
                const o = !g.classList.contains('open');
                if (!o && st && st.pb[id]) { A.toast('這個按鈕還按著，先放開才能蓋上護蓋。'); return; }
                setOpen(o);
            });
            b.btn.replaceWith(g);
            g.append(b.btn, cover);
            refs.guard[id] = { setOpen, isOpen: () => g.classList.contains('open') };
            setOpen(false);
        };
        const none = () => [false, false];
        const plain = (id, label, x, y, kind, cls, top, bot) => {
            const bo = bot || null;
            return pb(id, label, top || null, bo, (s2) => [false, bo ? !!s2.pb[id] : false], x, y, kind, cls);
        };
        const round = (id, label, x, y, cls) => pb(id, label, null, null, none, x, y, 'on', 'ck-round' + (cls ? ' ' + cls : ''));
        const sw = (id, label, opts, x, y) => {
            const t = tgl({ id, label, opts });
            refs.tg[id] = t;
            at(t.el, x, y);
        };
        const knob = (id, label, opts, x, y, angles) => {
            const k = dialKnob({ id, label, opts, angles }, setSel);
            refs.sel[id] = k;
            at(k.el, x, y, 'ck-at-knob');
        };
        const lcd = (key, x, y, cls, text) => {
            const d = el('div', 'ck-lcd ' + (cls || ''), text || '');
            if (key) refs.live[key] = d;
            return at(d, x, y);
        };

        // ================= 左欄 =================
        panel(15, 0, 335, 93);
        pb('doorVid', 'COCKPIT DOOR\nVIDEO', null, OFFL, off('doorVid'), 283, 62, 'off');

        // ADIRS
        panel(15, 98, 335, 307);
        ttl('ADIRS', 185, 114);
        lcd('adirs', 185, 141, 'ck-lcd-dark');
        const onb = el('div', 'ck-box');
        refs.onbat = U.ann('ON BAT', 'white');
        onb.append(refs.onbat);
        at(onb, 300, 141);
        [[1, 88], [3, 185], [2, 278]].forEach(([n, x]) => {
            const bx = el('div', 'ck-box ck-irbox');
            const fl = U.ann('FAULT', 'amber');
            const al = U.ann('ALIGN', 'white');
            bx.append(fl, al);
            bx.append(el('span', 'ck-pb-label', 'IR' + n));
            refs.ir[n - 1] = al;
            at(bx, x, 203);
            knob('ir' + n, '', ['OFF', 'NAV', 'ATT'], x - 2, 283, [-62, 0, 62]);
        });
        [[1, 88], [3, 185], [2, 278]].forEach(([n, x]) => pb('adr' + n, 'ADR' + n, null, OFFL, off('adr' + n), x, 360, 'off'));

        panel(15, 408, 335, 82);
        panel(15, 493, 335, 107);
        ttl('FLT CTL', 218, 509);
        pb('elac1', 'ELAC 1', F, OFFL, off('elac1'), 153, 557, 'off');
        pb('sec1', 'SEC 1', F, OFFL, off('sec1'), 218, 557, 'off');
        pb('fac1', 'FAC 1', F, OFFL, off('fac1'), 283, 557, 'off');

        panel(15, 603, 335, 92);
        ttl('EVAC', 218, 612);
        plain('evacCmd', 'COMMAND', 144, 660, 'on', 'ck-gk', null, ['ON', 'white']);
        round('evacHorn', 'HORN\nSHUT OFF', 219, 668);
        sw('evacCapt', 'CAPT & PURS', ['C&P', 'CAPT'], 296, 660);

        panel(15, 697, 335, 128);
        ttl('EMER ELEC PWR', 185, 710);
        pb('emerTest', 'EMER GEN\nTEST', null, ['TEST', 'white'], (s2) => [false, (s2.flash.emerTest || 0) > s2.t], 70, 770, 'on', 'ck-gk');
        plain('gen1Line', 'GEN 1 LINE', 145, 778, 'on', '', ['SMOKE', 'amber'], ['OFF', 'white']);
        // 紅色 FAULT：空中 AC BUS 1 和 2 都沒電、EMER GEN 又沒在供電
        // FAULT：ELEC EMER CONFIG 而 EMER GEN 沒在供電（包括 RAT 放出到 EMER GEN 接上的約 8 秒），地面空中都一樣
        pb('ratEmer', 'RAT &\nEMER GEN', ['FAULT', 'red'], null, (s2) => [s2.emer && !s2.emerGen, false], 212, 778, 'on');
        plain('emerMan', 'MAN ON', 272, 768, 'on', 'red', ['FAULT', 'amber'], ONL);

        panel(15, 828, 335, 97);
        ttl('GPWS', 183, 833);
        pb('gpwsTerr', 'TERR', F, OFFL, off('gpwsTerr'), 66, 892, 'off');
        pb('gpwsSys', 'SYS', null, OFFL, off('gpwsSys'), 130, 892, 'off');
        pb('gpwsGs', 'G/S\nMODE', null, OFFL, off('gpwsGs'), 193, 892, 'off');
        pb('gpwsFlap', 'FLAP\nMODE', null, OFFL, off('gpwsFlap'), 247, 892, 'off');
        pb('gpwsLdg', 'LDG\nFLAP 3', null, ['ON', 'blue'], on('gpwsLdg'), 300, 892, 'on');

        panel(15, 927, 335, 75);
        ttl('RCDR', 217, 929);
        pb('rcdr', 'GND CTL', null, ONL, on('rcdr'), 143, 976, 'on');
        round('cvrErase', 'CVR ERASE', 218, 976);
        round('cvrTest', 'CVR TEST', 295, 976);

        panel(15, 1004, 335, 104);
        ttl('OXYGEN', 217, 1013);
        plain('hiAlt', 'HIGH ALT\nLANDING', 66, 1076, 'on', 'red', null, ['ON', 'white']);
        plain('maskMan', 'MASK\nMAN ON', 140, 1068, 'on', 'red', null, ['ON', 'white']);
        pb('paxOxy', 'PASSENGER', null, ['ON', 'white'], on('paxOxy'), 218, 1079, 'on');
        pb('oxy', 'CREW SUPPLY', null, OFFL, off('oxy'), 294, 1079, 'off');

        panel(15, 1110, 335, 87);
        ttl('CALLS', 184, 1124);
        [['callMech', 'MECH', 68], ['callAll', 'ALL', 126], ['callFwd', 'FWD', 184], ['callAft', 'AFT', 240]].forEach(([id, l, x]) => round(id, l, x, 1168));
        pb('callEmer', 'EMER', ['CALL', 'white'], null, (s2) => [(s2.flash.callEmer || 0) > s2.t, false], 298, 1166, 'on');

        panel(15, 1200, 335, 205);
        ttl('RAIN RPLNT', 160, 1213);
        ttl('WIPER', 255, 1210);
        round('rainRplnt', '', 143, 1252);
        knob('wipC', '', ['OFF', 'SLOW', 'FAST'], 252, 1278, [0, 55, 100]);

        // ================= 中欄 =================
        panel(355, 0, 730, 130);
        sw('door', 'CKPT DOOR', ['NORM', 'BK UP', 'OFF'], 433, 58);
        pb('doorCtl', 'CTL', null, null, none, 533, 82, 'on');

        // FIRE
        panel(355, 135, 730, 170);
        vtag('FIRE', 370, 205); vtag('FIRE', 1070, 205);
        ttl('ENG 1', 512, 158, 'ck-pn-big'); ttl('APU', 722, 148, 'ck-pn-big'); ttl('ENG 2', 933, 160, 'ck-pn-big');
        const agent = (id, fid, x, y) => pb(id, id === 'agapu' ? 'AGENT' : id.endsWith('a') ? 'AGENT 1' : 'AGENT 2', ['SQUIB', 'white'], ['DISCH', 'amber'], (s2) => [!!s2.pb[fid], !!s2.pb[id]], x, y, 'on');
        // FIRE 燈：偵測到火警才亮，火警還在就一直亮（按下按鈕不會讓它亮）
        const fireLt = (n) => (s2) => [fireDet(s2, n) || (s2.flash.fireTest || 0) > s2.t, false];
        agent('ag1a', 'fire1', 409, 193); agent('ag1b', 'fire1', 611, 196);
        pb('fire1', 'ENG 1 FIRE', ['FIRE', 'red'], null, fireLt(1), 511, 232, 'on', 'ck-fire');
        round('fireTest', 'TEST', 409, 247, 'ck-mini');
        pb('fireapu', 'APU FIRE', ['FIRE', 'red'], null, fireLt('apu'), 722, 215, 'on', 'ck-fire');
        agent('agapu', 'fireapu', 668, 280);
        round('fireTestB', 'TEST', 775, 274, 'ck-mini');
        agent('ag2a', 'fire2', 831, 193); agent('ag2b', 'fire2', 1033, 196);
        pb('fire2', 'ENG 2 FIRE', ['FIRE', 'red'], null, fireLt(2), 933, 237, 'on', 'ck-fire');
        round('fireTestC', 'TEST', 1037, 254, 'ck-mini');

        // HYD
        panel(355, 308, 730, 150);
        vtag('HYD', 370, 385); vtag('HYD', 1070, 385);
        box2('GREEN', 507, 318); box2('BLUE', 722, 320); box2('YELLOW', 938, 320); box2('PTU', 833, 342);
        lines(['507,326 507,360', '507,360 938,360', '507,360 507,400', '722,328 722,400', '938,328 938,400', '613,360 613,380', '833,350 833,358']);
        pb('hydEng1', 'ENG 1 PUMP', F, OFFL, off('hydEng1', (s2) => s2.eng[0].s === 'run' && s2.pb.hydEng1 && s2.hyd.g < 1500), 505, 426, 'off');
        plain('ratMan', 'RAT MAN ON', 613, 396, 'on', 'red', null, ['ON', 'white']);
        pb('hydBlue', 'ELEC PUMP', F, OFFL, off('hydBlue', (s2) => s2.pb.hydBlue && sys.enginesRunning() > 0 && s2.hyd.b < 1500), 720, 424, 'off');
        pb('ptu', '', F, OFFL, off('ptu'), 830, 384, 'off');
        pb('hydEng2', 'ENG 2 PUMP', F, OFFL, off('hydEng2', (s2) => s2.eng[1].s === 'run' && s2.pb.hydEng2 && s2.hyd.y < 1500), 937, 428, 'off');
        pb('hydYel', 'ELEC PUMP', F, ONL, on('hydYel'), 1010, 414, 'on');

        // FUEL
        panel(355, 460, 730, 143);
        vtag('FUEL', 370, 520); vtag('FUEL', 1070, 520);
        box2('ENG 1', 507, 475); box2('APU', 650, 476); box2('ENG 2', 936, 477);
        lines(['507,483 507,505', '507,505 936,505', '650,484 650,505', '936,485 936,505', '720,505 720,520', '473,505 473,540', '535,505 535,540', '658,505 658,540', '783,505 783,540', '904,505 904,540', '966,505 966,540']);
        pb('xfeed', 'X FEED', null, ONL, on('xfeed'), 720, 493, 'on');
        const fp = (id, label, x, y) => pb(id, label, F, OFFL, off(id, (s2) => (id[1] === 'C' ? s2.pb[id] && s2.fuel.C <= 0 : false)), x, y, 'off');
        tag('L TK PUMPS', 504, 514); tag('R TK PUMPS', 935, 514);
        fp('fL1', '1', 473, 565); fp('fL2', '2', 535, 565);
        fp('fC1', 'CTR TK\nL XFR', 658, 568);
        pb('fuelMode', 'MODE SEL', ['FAULT', 'amber'], ['MAN', 'white'], on('fuelMode'), 718, 568, 'on');
        fp('fC2', 'CTR TK\nR XFR', 783, 568);
        fp('fR1', '1', 904, 567); fp('fR2', '2', 966, 567);

        // ELEC
        panel(355, 607, 730, 233);
        vtag('ELEC', 370, 715); vtag('ELEC', 1070, 705);
        box2('DC BUS 1', 507, 630); box2('DC BUS 2', 931, 631);
        lines(['507,642 507,684', '545,692 688,692', '752,692 893,692', '931,643 931,685', '720,701 720,738', '507,700 507,768', '930,700 930,768', '720,775 720,792', '629,775 629,792']);
        tag('BAT 1', 598, 616); tag('BAT', 694, 612); tag('BAT 2', 790, 616);
        lcd('bat1v', 598, 655, 'ck-lcd-red');
        lcd('bat2v', 790, 655, 'ck-lcd-red');
        // BAT FAULT 是充電電流異常（熱失控），不是電池沒電：只由故障點亮（fault.lit('bat1')）
        pb('bat1', '1', F, OFFL, (s2) => [false, !s2.pb.bat1], 672, 655, 'on');
        pb('bat2', '2', F, OFFL, (s2) => [false, !s2.pb.bat2], 717, 655, 'on');
        pb('commercial', 'COMMERCIAL', F, OFFL, off('commercial'), 432, 648, 'off');
        pb('galy', 'GALLEY & CAB', F, OFFL, off('galy'), 432, 712, 'off');
        pb('acess', 'AC ESS FEED', F, ['ALTN', 'white'], on('acess'), 864, 680, 'on');
        const busBox = (key, label, x, y) => { const d = el('div', 'ck-busbox', label); refs.live[key] = d; at(d, x, y); };
        busBox('ac1', 'AC BUS 1', 507, 692); busBox('acEss', 'AC ESS BUS', 720, 693); busBox('ac2', 'AC BUS 2', 932, 694);
        pb('bustie', 'BUS TIE', null, OFFL, off('bustie'), 718, 756, 'off');
        pb('ext', 'EXT PWR', ['AVAIL', 'green'], ONL, (s2) => [extAvailNow() && !s2.pb.ext, s2.pb.ext && extAvailNow()], 808, 791, 'on');
        // IDG FAULT：油溫過高或油壓太低（只由故障 st.flt.idg1／idg2 點亮），IDG 斷開後熄滅
        const idgLt = (i) => (s2) => [!!s2.flt['idg' + (i + 1)] && !s2.idgDisc[i], false];
        const genFault = (i) => (s2) => s2.pb['gen' + (i + 1)] && s2.eng[i].s === 'run' && (s2.eng[i].n2 < 50 || s2.idgDisc[i]);
        pb('idg1', 'IDG 1', F, null, idgLt(0), 432, 791, 'on', 'red');
        pb('gen1', 'GEN 1', F, OFFL, off('gen1', genFault(0)), 507, 790, 'off');
        // APU GEN 只有 FAULT 和 OFF（AVAIL 在 APU START 按鈕上）
        pb('apugen', 'APU GEN', F, OFFL, off('apugen'), 629, 797, 'off');
        pb('gen2', 'GEN 2', F, OFFL, off('gen2', genFault(1)), 930, 792, 'off');
        pb('idg2', 'IDG 2', F, null, idgLt(1), 1005, 794, 'on', 'red');

        // AIR COND
        panel(355, 845, 730, 252);
        vtag('AIR COND', 370, 960); vtag('AIR COND', 1070, 960);
        lines(['606,950 606,962', '719,950 719,962', '832,950 832,962', '503,962 930,962', '503,962 503,978', '930,962 930,978', '423,1010 930,1010', '505,1010 505,1022', '617,1010 617,1022', '716,1010 716,1022', '928,1010 928,1022', '503,992 503,1010', '930,992 930,1010', '825,1000 825,1022']);
        knob('flow', 'PACK FLOW', ['LO', 'NORM', 'HI'], 440, 908, [-68, -8, 52]);
        box2('COCKPIT', 606, 851); box2('FWD CABIN', 719, 852); box2('AFT CABIN', 832, 852);
        knob('tempC', '', ['COLD', 'MED', 'HOT'], 606, 910, [-115, 0, 115]);
        knob('tempF', '', ['COLD', 'MED', 'HOT'], 719, 910, [-115, 0, 115]);
        knob('tempA', '', ['COLD', 'MED', 'HOT'], 832, 910, [-115, 0, 115]);
        pb('hotAir', 'HOT AIR', F, OFFL, off('hotAir'), 983, 906, 'off');
        pb('pack1', 'PACK 1', F, OFFL, off('pack1'), 423, 982, 'off');
        pb('pack2', 'PACK 2', F, OFFL, off('pack2'), 1011, 986, 'off');
        box2('PACK 1', 503, 972); box2('PACK 2', 930, 973);
        tag('X BLEED', 825, 970);
        pb('bleed1', 'ENG 1 BLEED', F, OFFL, off('bleed1'), 505, 1050, 'off');
        pb('ram', 'RAM AIR', null, ONL, on('ram'), 617, 1050, 'on', 'red');
        pb('apubleed', 'APU BLEED', F, ONL, on('apubleed'), 716, 1052, 'on');
        knob('xbleed', '', ['SHUT', 'AUTO', 'OPEN'], 825, 1056, [-68, 0, 68]);
        pb('bleed2', 'ENG 2 BLEED', F, OFFL, off('bleed2'), 928, 1052, 'off');

        // ANTI ICE / PROBE / CABIN PRESS
        panel(355, 1100, 300, 110);
        ttl('ANTI ICE', 515, 1112);
        pb('wai', 'WING', F, ONL, on('wai'), 407, 1168, 'on');
        pb('eai1', 'ENG 1', F, ONL, on('eai1'), 553, 1170, 'on');
        pb('eai2', 'ENG 2', F, ONL, on('eai2'), 621, 1168, 'on');
        panel(658, 1100, 102, 110);
        ttl('PROBE/WINDOW', 709, 1112, 'ck-pn-s'); ttl('HEAT', 709, 1126, 'ck-pn-s');
        pb('probe', '', null, ONL, on('probe'), 713, 1168, 'on');
        panel(763, 1100, 322, 110);
        ttl('CABIN PRESS', 862, 1112); ttl('LDG ELEV', 950, 1115, 'ck-pn-s');
        sw('cabVs', 'MAN V/S CTL', ['UP', 'DN'], 800, 1166);
        const cm = U.pushButton({ id: 'cabMode', label: 'MODE SEL', top: F, bot: ['MAN', 'white'] }, () => setSel('cabMode', st.sel.cabMode === 'MAN' ? 'AUTO' : 'MAN'));
        at(cm.el, 866, 1166);
        refs.extra.push((pw2) => {
            cm.top.set(false, false);
            cm.bot.set(pw2 && st.sel.cabMode === 'MAN', false);
            cm.btn.setAttribute('aria-pressed', String(st.sel.cabMode === 'MAN'));
        });
        knob('ldgElev', '', ['AUTO', '0', '4', '8', '12'], 947, 1176, [0, 38, 76, 114, 152]);
        pb('ditch', 'DITCHING', null, ONL, on('ditch'), 1022, 1166, 'on', 'red');

        // EXT LT / APU / INT LT / SIGNS
        panel(355, 1213, 303, 192);
        ttl('EXT LT', 508, 1217);
        sw('strobe', 'STROBE', ['ON', 'AUTO', 'OFF'], 402, 1268);
        sw('beacon', 'BEACON', ['ON', 'OFF'], 468, 1268);
        sw('wing', 'WING', ['ON', 'OFF'], 546, 1268);
        sw('navlogo', 'NAV & LOGO', ['2', 'OFF', '1'], 625, 1268);
        sw('rwyto', 'RWY TURN\nOFF', ['ON', 'OFF'], 410, 1352);
        sw('landl', 'LAND L', ['ON', 'OFF', 'RETR'], 475, 1352);
        sw('landr', 'LAND R', ['ON', 'OFF', 'RETR'], 550, 1352);
        sw('nose', 'NOSE', ['T.O', 'TAXI', 'OFF'], 625, 1352);
        panel(660, 1213, 100, 192);
        ttl('APU', 716, 1217);
        pb('apumaster', 'MASTER SW', F, ONL, on('apumaster'), 716, 1284, 'on');
        pb('apustart', 'START', ONL, ['AVAIL', 'green'], (s2) => [s2.apu.s === 'start', s2.apu.s === 'run'], 716, 1352, 'on');
        panel(763, 1213, 322, 92);
        ttl('INT LT', 930, 1217);
        knob('ovhd', 'OVHD INTEG LT', ['OFF', 'BRT'], 797, 1268, [-60, 60]);
        sw('iceInd', 'ICE IND &\nSTBY COMPASS', ['ON', 'OFF'], 868, 1262);
        sw('dome', 'DOME', ['BRT', 'DIM', 'OFF'], 933, 1262);
        sw('ann', 'ANN LT', ['TEST', 'BRT', 'DIM'], 1007, 1262);
        panel(763, 1307, 322, 98);
        ttl('SIGNS', 928, 1314);
        sw('seat', 'SEAT BELTS', ['ON', 'AUTO', 'OFF'], 790, 1366);
        sw('nosmk', 'NO SMOKING', ['ON', 'AUTO', 'OFF'], 857, 1366);
        pb('emerLt', 'EMER EXIT LT', null, ['OFF', 'amber'], off('emerLt'), 930, 1364, 'off');
        sw('emer', '', ['ON', 'ARM', 'OFF'], 997, 1364);

        // ================= 右欄 =================
        panel(1090, 0, 350, 165, 'ck-deco');
        [1155, 1195, 1233, 1273, 1313, 1353, 1393].forEach((x) => { at(el('i', 'ck-pk'), x, 38); at(el('i', 'ck-pk'), x, 128); });
        sw('audioIntRad', 'INT / RAD', ['INT', 'RAD'], 1150, 96);
        round('audioVoice', 'VOICE', 1250, 96, 'ck-mini');
        round('audioReset', 'RESET', 1295, 96, 'ck-mini');
        panel(1090, 170, 350, 200, 'ck-deco');
        tag('ACTIVE', 1182, 185); tag('STBY/CRS', 1346, 185);
        lcd(null, 1182, 214, 'ck-lcd-red', 'dAtA');
        lcd(null, 1346, 214, 'ck-lcd-red', '118.000');
        at(el('span', 'ck-xfr', '⇄'), 1264, 214);
        [['VHF1', 1143, 263], ['VHF2', 1183, 263], ['VHF3', 1225, 263], ['HF1', 1143, 298], ['HF2', 1222, 298], ['AM', 1263, 298],
            ['NAV', 1143, 345], ['VOR', 1182, 345], ['LS', 1222, 345], ['GLS', 1263, 345], ['ADF', 1304, 345], ['BFO', 1344, 345]].forEach(([t, x, y]) => at(el('span', 'ck-rmp-b', t), x, y));
        at(el('i', 'ck-silver'), 1337, 275);
        panel(1090, 372, 350, 150, 'ck-blank');

        panel(1090, 525, 350, 85);
        ttl('FLT CTL', 1257, 543);
        pb('elac2', 'ELAC 2', F, OFFL, off('elac2'), 1160, 588, 'off');
        pb('sec2', 'SEC 2', F, OFFL, off('sec2'), 1224, 588, 'off');
        pb('sec3', 'SEC 3', F, OFFL, off('sec3'), 1289, 588, 'off');
        pb('fac2', 'FAC 2', F, OFFL, off('fac2'), 1357, 588, 'off');

        panel(1090, 635, 350, 180);
        ttl('CARGO HEAT', 1256, 645);
        pb('cargoHot', 'HOT AIR', F, OFFL, off('cargoHot'), 1287, 692, 'off');
        pb('aftIsol', 'AFT ISOL\nVALVE', F, OFFL, off('aftIsol'), 1370, 692, 'off');
        knob('cargoAft', 'AFT', ['COLD', 'MED', 'HOT'], 1340, 772, [-115, 0, 115]);

        panel(1090, 817, 350, 198);
        ttl('CARGO SMOKE', 1253, 820);
        pb('smokeFwd', 'FWD', ['SMOKE', 'amber'], null, none, 1160, 868, 'on');
        round('smokeTest', 'TEST', 1257, 866);
        pb('smokeAft', 'AFT', ['SMOKE', 'amber'], null, none, 1352, 868, 'on');
        pb('smokeFwd2', '', null, null, none, 1252, 928, 'on');
        plain('disch1', 'AGENT 1', 1145, 988, 'on', 'red', null, ['DISCH', 'amber']);
        pb('smokeFwd3', '', null, null, none, 1252, 988, 'on');
        plain('disch2', 'AGENT 2', 1363, 988, 'on', 'red', null, ['DISCH', 'amber']);

        panel(1090, 1018, 350, 87);
        ttl('VENTILATION', 1252, 1024);
        pb('blower', 'BLOWER', F, ['OVRD', 'white'], on('blower'), 1140, 1070, 'on');
        pb('extract', 'EXTRACT', F, ['OVRD', 'white'], on('extract'), 1212, 1070, 'on');
        pb('cabFans', 'CAB FANS', null, OFFL, off('cabFans'), 1362, 1072, 'off');

        panel(1090, 1108, 350, 102);
        ttl('ENG', 1252, 1115);
        tag('MAN START', 1170, 1128);
        pb('manStart1', '1', null, ONL, on('manStart1'), 1140, 1172, 'on');
        pb('manStart2', '2', null, ONL, on('manStart2'), 1210, 1172, 'on');

        panel(1090, 1213, 350, 192);
        ttl('WIPER', 1180, 1218); ttl('RAIN RPLNT', 1290, 1220);
        knob('wipF', '', ['OFF', 'SLOW', 'FAST'], 1180, 1284, [0, 55, 100]);
        round('rainRplnt2', '', 1290, 1258);

        // ---------------- 下方狀態列與中央座 ----------------
        const info = el('div', 'ck-oh-info');
        ['apu', 'air', 'cab'].forEach((k2) => { const p = el('p', 'ck-live caption-5'); refs.live[k2] = p; info.append(p); });
        host.append(info);
        const ped = el('div', 'ck-sec ck-oh-ped');
        const hd = el('div', 'ck-sec-hd');
        hd.append(el('h3', 'ck-sec-title', 'ENGINE'), el('span', 'ck-sec-note', '中央座：發動機啟動（不在頂板上）'));
        const body = el('div', 'ck-sec-body');
        ped.append(hd, body);
        host.append(ped);
        refs.engLt = [];
        [['mode', 'ENG MODE', ['CRANK', 'NORM', 'IGN/START']], ['m1', 'MASTER 1', ['ON', 'OFF']], ['m2', 'MASTER 2', ['ON', 'OFF']]].forEach(([id, l, o]) => {
            const t = tgl({ id, label: l, opts: o });
            refs.tg[id] = t;
            if (id === 'mode') { body.append(t.el); return; }
            // 每具發動機的 MASTER 旁邊：紅色 FIRE 燈（偵測到火警）、琥珀色 FAULT 燈（啟動故障，目前沒有模擬）
            const g = el('div', 'ck-eng-m');
            const bx = el('div', 'ck-box ck-eng-lt');
            const fire = U.ann('FIRE', 'red');
            const flt = U.ann('FAULT', 'amber');
            bx.append(fire, flt);
            g.append(t.el, bx);
            refs.engLt.push({ fire, flt });
            body.append(g);
        });
        const lv = el('p', 'ck-live caption-5');
        refs.live.eng = lv;
        body.append(lv);

        // 依容器寬度縮放舞台
        const fit = () => {
            const w = wrap.clientWidth;
            if (w < 50) return;
            const sc = Math.max(0.62, Math.min(1.5, w / STAGE_W));
            stage.style.transform = `scale(${sc})`;
            box.style.width = STAGE_W * sc + 'px';
            box.style.height = STAGE_H * sc + 'px';
        };
        if (root.ResizeObserver) new ResizeObserver(fit).observe(wrap);
        else root.addEventListener('resize', fit);
        fit();
        sys.fitOverhead = fit;   // a320.js：切到頂板視角時先縮好，再量整個駕駛艙
    }

    sys.build = build;

    // 電池電壓：充電中約 28 V；沒在充電時看電量（滿電約 26 V），供電中再低一點
    function batVolts(i) {
        const on = i ? st.pb.bat2 : st.pb.bat1, bs = st.buses;
        if (on && (bs.dc1 || bs.dc2)) return 27.9;   // 充電中
        // 沒在充電（PRO-NOR-SOP-04）：25.5 V 約等於 50 % 電量，充飽約 26.5 V；50 % 以下掉得比較快
        const c = st.bat[i];
        const v = c >= 50 ? 25.5 + (c - 50) / 50 : 22 + 3.5 * c / 50;
        return Math.max(0, v - (on && bs.batOnly ? 0.3 : 0));
    }
    sys.batVolts = (i) => batVolts(i);

    // ---------- 更新畫面 ----------
    sys.refresh = function () {
        if (!st) return;
        const pw = st.buses.dcbat;
        for (const id in refs.pb) {
            const x = refs.pb[id];
            const r = x.lt(st);
            if (A.fault && A.fault.lit(id)) r[0] = true;
            if (x.top) x.top.set(pw && !!r[0], r[0] === 'blink');
            if (x.bot) x.bot.set(pw && !!r[1], r[1] === 'blink');
            x.btn.setAttribute('aria-pressed', String(!!st.pb[id]));
            x.btn.setAttribute('aria-label', `${x.el.querySelector('.ck-pb-label').textContent}，目前${st.pb[id] ? '按下' : '放開'}`);
        }
        for (const id in refs.guard) if (st.pb[id] && !refs.guard[id].isOpen()) refs.guard[id].setOpen(true);
        refs.extra.forEach((f) => f(pw));
        for (const id in refs.sel) refs.sel[id].set(st.sel[id]);
        for (const id in refs.tg) refs.tg[id].set(st.sel[id]);
        st.ir.forEach((r, i) => {
            const m = st.sel['ir' + (i + 1)];
            refs.ir[i].set(pw && ((m === 'NAV' && r.p < 1) || (m === 'ATT' && r.p < 1)), false);
        });
        refs.onbat.set(pw && st.buses.batOnly, false);
        const fireTest = (st.flash.fireTest || 0) > st.t;
        (refs.engLt || []).forEach((x, i) => {
            x.fire.set(pw && (fireDet(st, i + 1) || fireTest), false);
            x.flt.set(pw && engFaultLt(i), false);
        });
        const lv = refs.live;
        if (lv.adirs) lv.adirs.textContent = pw ? 'IR ' + [0, 1, 2].map((i) => (st.sel['ir' + (i + 1)] === 'NAV' ? (st.ir[i].p >= 1 ? 'OK' : Math.round(st.ir[i].p * 100) + '%') : st.sel['ir' + (i + 1)] === 'ATT' ? 'ATT' : '--')).join(' ') : '';
        const bs = st.buses;
        const setBox = (node, on2) => { if (node) node.classList.toggle('on', !!on2); };
        setBox(lv.ac1, bs.ac1); setBox(lv.ac2, bs.ac2); setBox(lv.acEss, bs.acess);
        // 電壓表接在熱匯流排：BAT 關著也看得到（開機前檢查 25.5 V 以上）
        if (lv.bat1v) lv.bat1v.textContent = batVolts(0).toFixed(1) + ' V';
        if (lv.bat2v) lv.bat2v.textContent = batVolts(1).toFixed(1) + ' V';
        if (lv.apu) lv.apu.textContent = pw ? `APU N ${Math.round(st.apu.n)}%　EGT ${Math.round(st.apu.egt)}°C` : '';
        if (lv.air) lv.air.textContent = pw ? `引氣壓力 左 ${Math.round(st.air.L)}　右 ${Math.round(st.air.R)} psi` : '';
        if (lv.cab) {
            const alt = (A.fcu && A.fcu.state.alt) || 0;
            const cab = st.cabAlt === null ? alt : st.cabAlt;
            const pr = (h) => 14.7 * Math.pow(1 - 6.8756e-6 * h, 5.2559);
            lv.cab.textContent = pw ? `客艙高度 ${Math.round(cab / 50) * 50} 呎　壓差 ${Math.max(0, pr(cab) - pr(alt)).toFixed(1)} psi` : '';
        }
        if (lv.eng) {
            const ph = (i) => { const s2 = sys.engStart(i); return s2.phase ? ` ${s2.phase}${s2.ign ? ' IGN ' + s2.ign.split('').join('+') : ''}` : ''; };
            lv.eng.textContent = `N2 ${st.eng[0].n2.toFixed(0)}%${ph(0)} / ${st.eng[1].n2.toFixed(0)}%${ph(1)}`;
        }
    };

    // ---------- 情境 ----------
    sys.apply = function (name) {
        st = fresh();
        sys.state = st;
        for (const id in refs.guard) refs.guard[id].setOpen(false);
        if (name !== 'cold') {
            st.pb.bat1 = st.pb.bat2 = true;
            st.sel.ir1 = st.sel.ir2 = st.sel.ir3 = 'NAV';
            st.ir.forEach((r) => { r.p = 1; });
            st.eng.forEach((e) => { e.s = 'run'; e.n2 = 92; e.n1 = 84; e.egt = 750; e.ff = 1250; });
            st.sel.m1 = st.sel.m2 = 'ON';
            st.sel.beacon = 'ON';
            st.sel.navlogo = '1';
            st.sel.strobe = 'ON';
            st.sel.seat = 'AUTO';
            st.sel.nosmk = 'AUTO';
            st.hyd = { g: 3000, b: 3000, y: 3000 };
            st.air = { L: 35, R: 35 };
            st.fuel = name === 'ils' ? { L: 2100, C: 0, R: 2100 } : { L: 5200, C: 1800, R: 5200 };
            st.extAvail = false;
            if (name === 'ils') { st.sel.landl = st.sel.landr = 'ON'; st.sel.nose = 'TAXI'; }
        }
        sys.step(0.05);
        // 這一步用的還是上一個情境的飛行狀態（A.fcu.apply 在後面）：不要留下 RAT 放出和客艙高度
        st.rat = false;
        st.cabAlt = null;
        sys.refresh();
    };

    // 給 ECAM 和流程表用的小工具
    sys.ref = refs;
    sys.extAvailNow = extAvailNow;
    sys.cabAlt = () => (st.cabAlt === null ? 0 : st.cabAlt);
    sys.pumpsOK = pumpsOK;
    // 和頂板按鈕、選擇開關一樣的操作（自動測試用）
    sys.press = press;
    sys.setSel = setSel;
})(window);
