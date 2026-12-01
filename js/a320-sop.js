// A320 標準作業程序（SOP flows）、正常檢查表（challenge／response）、頂板「暗艙」掃描。
// 依 FCOM PRO-NOR-SOP-03～23 的順序和 PF／PM 分工（PRO-NOR-TSK），每一項對照模擬的真實狀態
// （a320-sys.js 的頂板、a320-fcu.js 的操縱桿和 FCU、a320-mcdu.js 的 MCDU、a320-fault.js／a320-ecam.js 的 ECAM）：
// 綠勾＝和 FCOM 要求的位置相同，琥珀色＝不同；模擬感測不到的項目要使用者點一下確認（標成「手動」）。
// 文字只用駕駛艙上的簡短英文標籤；說明是自己寫的中文（教學模式才顯示）。
(function (root) {
    'use strict';

    const A = root.A320;
    if (!A) return;
    const sop = A.sop = {};

    const S = () => (A.sys && A.sys.state) || null;
    const F = () => (A.fcu && A.fcu.state) || {};
    const MS = () => (A.mcdu && A.mcdu.state) || {};
    const MD = () => MS().d || {};
    const esc = (t) => String(t === undefined || t === null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const num = (v) => typeof v === 'number' && isFinite(v);
    const fmtKg = (v) => `${Math.round(v / 10) * 10} KG`;

    // ---------- 執行中的狀態（換情境就重來）----------
    // ev：鎖住的事件（測試按過、看過某個 SD 頁……）＝模擬時間；conf：使用者確認的項目；snap：完成時凍結的流程結果
    let R = null;
    const ui = { tab: 'flow', flow: 0, cl: 0, scanPoint: 'prep', read: false, open: true };
    function freshRun() {
        return { st: null, ev: {}, conf: {}, snap: {}, clConf: {}, clSaid: {}, clDone: {}, clLine: {}, scan: null, prevBat: null, lastSay: '' };
    }
    R = freshRun();

    const ev = (k) => R.ev[k] !== undefined;
    const mark = (k) => { if (R.ev[k] === undefined) R.ev[k] = S() ? S().t : 0; };
    const latch = (k, cond) => { if (cond) mark(k); return ev(k); };
    // 看過某一頁（SD 或 MCDU）是在某事件之後
    const seenAfter = (k, after) => ev(k) && (!after || (ev(after) && R.ev[k] >= R.ev[after]));

    // ---------- 共用的狀態判斷 ----------
    const det = (i) => (A.fcu && typeof A.fcu.tlaDetent === 'function' ? A.fcu.tlaDetent(i) : '');
    const bothDet = (...d) => [0, 1].every((i) => d.includes(det(i)));
    const guarded = (id) => { const g = A.sys.ref && A.sys.ref.guard && A.sys.ref.guard[id]; return !g || !g.isOpen(); };
    const extAvail = () => (typeof A.sys.extAvailNow === 'function' ? A.sys.extAvailNow() : false);
    const volts = (i) => (typeof A.sys.batVolts === 'function' ? A.sys.batVolts(i) : 0);
    const fob = (s) => s.fuel.L + s.fuel.C + s.fuel.R;
    const allIr = (s, v) => ['ir1', 'ir2', 'ir3'].every((k) => s.sel[k] === v);
    const fuelPumps = ['fL1', 'fL2', 'fC1', 'fC2', 'fR1', 'fR2'];
    const agents = ['ag1a', 'ag1b', 'ag2a', 'ag2b'];
    const air = () => F().phase === 'AIR';
    const agl = () => (F().alt || 0) - (F().elev || 0);
    // FD／LS／TRK-FPA：EFIS 控制面板（EFI 代理人）提供時才感測，沒有就由使用者確認
    function fdOn() {
        const f = F();
        if (typeof f.fd1 === 'boolean') return f.fd1 && (typeof f.fd2 !== 'boolean' || f.fd2);
        if (typeof f.fd === 'boolean') return f.fd;
        return undefined;
    }
    const memo = () => (A.ecam && typeof A.ecam.memoCheck === 'function' ? A.ecam.memoCheck() : null);
    const allTrue = (o, keys) => !!o && keys.every((k) => o[k]);
    const toMemoOk = () => { const m = memo(); return !!m && allTrue(m.to, ['autoBrk', 'signs', 'cabin', 'splrs', 'flaps', 'toConfig']); };
    const ldgMemoOk = () => { const m = memo(); return !!m && allTrue(m.ldg, ['gear', 'signs', 'cabin', 'splrs', 'flaps']); };
    const flapTxt = (L) => ['0', '1', '2', '3', 'FULL'][L] || '?';
    // 最低高度：DH（數字或 'NO'）或 MDA
    const hasDh = (f) => f.dh !== null && f.dh !== undefined;
    const hasMin = (f) => hasDh(f) || num(f.mda);
    // E/WD 沒有 STS 提醒（STATUS 頁沒有內容）時不用按 STS（PRO-NOR-SOP-09／-16）
    const noSts = () => { try { const st = A.fault.ecp.view().status; return st.empty && !st.canc.length; } catch (e) { return false; } };
    // 落地時的自動煞車設定（沒選自動煞車落地：自動煞車的項目不適用）
    const abOffLdg = (f) => (R.tdAb !== undefined ? R.tdAb === 'OFF' : f.autoBrk === 'OFF');
    // 反推慢車：推力桿在 REV IDLE 檔附近
    const revIdle = (f) => (f.tla || [0, 0]).every((t) => t < -3 && t > -10);
    // 氣壓：地面設 STD 不對；QNH 值模擬沒有 ATIS 可比，由使用者確認
    /* BAR：BARO REF（PRO-NOR-SOP：撥 QNH、過渡高度撥 STD、過渡高度層撥回 QNH、互相核對） */
    // 撥的 QNH 和 ATIS（情境的實際 QNH，A.fcu.qnhMatch）比：相同＝相符、不同或 STD＝不符；沒有 fcu.qnhMatch 時由使用者確認
    const baroChk = (f) => (f.baroStd ? false : A.fcu && typeof A.fcu.qnhMatch === 'function' ? A.fcu.qnhMatch() : undefined);
    const altInd = (f) => (typeof f.altInd === 'number' ? f.altInd : f.alt || 0);
    // 顯示：目前撥的值（inHg 時用 inHg），不符時後面帶 ATIS 的值
    function baroVal(f) {
        if (f.baroStd) return 'STD';
        const inHg = !!(A.fcu && A.fcu.efis && A.fcu.efis.inHg);
        const cur = inHg ? ((f.qnhIn || 2992) / 100).toFixed(2) : String(f.qnh);
        const q = A.fcu && typeof A.fcu.atisQnh === 'function' ? A.fcu.atisQnh() : null;
        const atis = q ? (inHg ? q.inHg : String(q.hpa)) : '';
        return 'QNH ' + cur + (q && baroChk(f) === false ? '（ATIS ' + atis + '）' : '');
    }
    /* /BAR */
    const flapsForTo = () => {
        const f = F(), want = ((MD().f || {}).flaps || '').match(/^([123])/);
        const L = f.flapLever;
        if (!(L >= 1 && L <= 3)) return false;
        return !want || Number(want[1]) === L;
    };
    const speedsSet = () => { const d = MD(); return num(d.v1) && num(d.vr) && num(d.v2) && d.v1 <= d.vr && d.vr <= d.v2; };
    const lt = (s, k, v) => s.sel[k] === v;

    // ---------- 標準作業程序（SOP flows）----------
    // 每一項：t 項目、v 位置／動作、w PF／PM／CM1／CM2／BOTH、c(s, f) → true（相符）、false（不符）、null（不適用）、
    // undefined（感測不到 → 使用者確認）；沒有 c 也是使用者確認。val 顯示目前的值；h 教學說明。asrq＝AS RQRD（只顯示目前位置）。
    const ASRQ = (fn) => ({ c: () => true, val: fn, asrq: true });
    const FLOWS = [
        {
            id: 'ext', title: 'SAFETY EXTERIOR INSPECTION', code: 'PRO-NOR-SOP-03',
            h: '上飛機前先繞到飛機旁邊看一下安全：輪擋、起落架艙門、APU 進排氣口。模擬裡沒有外部，看過就點一下確認。',
            items: [
                { t: 'WHEEL CHOCKS', v: 'CHECK', w: 'CM2', h: '輪擋有沒有放好；沒有輪擋就要確認停留煞車拉著、蓄壓器有壓力。' },
                { t: 'L/G DOORS', v: 'CHECK POSITION', w: 'CM2', h: '起落架艙門開著時，地勤沒同意前不能給液壓系統加壓。' },
                { t: 'APU AREA', v: 'CHECK', w: 'CM2', h: 'APU 進氣口、排氣口沒有東西擋著。' }
            ]
        },
        {
            id: 'prelim', title: 'PRELIMINARY COCKPIT PREPARATION', code: 'PRO-NOR-SOP-04',
            h: '第一次給飛機上電：先確認發動機和起落架手柄的位置，再檢查電池電壓、接電、做 APU 火警測試、啟動 APU、對準 ADIRS。',
            items: [
                { t: 'ENG 1, 2 MASTER', v: 'OFF', w: 'CM2', c: (s) => lt(s, 'm1', 'OFF') && lt(s, 'm2', 'OFF'), h: '中央座 ENGINE：兩個 MASTER 都在 OFF，免得一接電就開始啟動。' },
                { t: 'ENG MODE', v: 'NORM', w: 'CM2', c: (s) => lt(s, 'mode', 'NORM') },
                { t: 'L/G LEVER', v: 'DOWN', w: 'CM2', c: (s, f) => f.gearLever === undefined || f.gearLever === 'DOWN', h: 'FCU 分頁下方的起落架手柄。' },
                { t: 'WIPERS', v: 'OFF', w: 'CM2', c: (s) => lt(s, 'wipC', 'OFF') && lt(s, 'wipF', 'OFF'), h: '頂板左下和右下的 WIPER 旋鈕都在 OFF。' },
                {
                    t: 'BAT 1 + 2 VOLTAGE', v: 'CHECK OFF, > 25.5 V', w: 'CM2', key: 'batCheck',
                    c: () => (ev('batCheck') ? true : false),
                    val: () => `${volts(0).toFixed(1)} / ${volts(1).toFixed(1)} V`,
                    h: 'BAT 還沒按下時，看 ELEC 面板上 BAT 1、BAT 2 的電壓表都高於 25.5 V（電量超過一半）。BAT 已經開了的話，先關掉再看。電壓不夠要先接地面電源充電約 20 分鐘。'
                },
                { t: 'BAT 1 + 2', v: 'AUTO', w: 'CM2', c: (s) => s.pb.bat1 && s.pb.bat2, h: '按下 BAT 1、BAT 2（OFF 白燈熄滅）。只有電池時顯示器不亮，要等接上交流電。' },
                { t: 'EXT PWR', v: 'ON (IF AVAIL)', w: 'CM2', c: (s) => (extAvail() ? !!s.pb.ext : null), val: (s) => (extAvail() ? (s.pb.ext ? 'ON' : 'AVAIL') : '—'), h: 'EXT PWR 上綠色 AVAIL 亮著就按下（變藍色 ON），交流電上線，ECAM 和 PFD／ND 會亮。' },
                { t: 'RMP / ACP', v: 'CHECK ON, SET', w: 'CM2', h: '無線電面板開著、頻率設好、INT 音量開大（模擬沒有做 RMP）。' },
                { t: 'APU FIRE pb', v: 'IN & GUARDED', w: 'CM2', c: (s) => !s.pb.fireapu && guarded('fireapu'), h: '頂板 FIRE 面板中間的 APU FIRE 按鈕沒有按下、護蓋蓋著。' },
                { t: 'APU AGENT', v: 'CHECK OFF', w: 'CM2', c: (s) => !s.pb.agapu },
                { t: 'APU FIRE TEST', v: 'PRESS', w: 'CM2', c: () => ev('btn:fireTestB'), h: '按 APU FIRE 旁邊的 TEST：APU FIRE 燈、SQUIB、DISCH 都要亮（有交流電時還有 ECAM APU FIRE、連續鈴聲、MASTER WARN）。本模擬只亮燈 3 秒。' },
                { t: 'APU MASTER SW', v: 'ON', w: 'CM2', c: (s) => !!s.pb.apumaster || s.apu.s === 'run' },
                { t: 'APU START', v: 'ON → AVAIL', w: 'CM2', c: (s) => s.apu.s === 'run', val: (s) => (s.apu.s === 'run' ? 'AVAIL' : `N ${Math.round(s.apu.n)} %`), h: 'MASTER SW 按下後等 3 秒再按 START；APU 轉速到了 START 下方的 AVAIL 亮綠燈（本模擬約 15 秒）。' },
                { t: 'APU BLEED', v: 'ON', w: 'CM2', c: (s) => !!s.pb.apubleed, h: 'APU AVAIL 之後按下 APU BLEED（藍色 ON），給空調和發動機啟動用的引氣。' },
                { t: 'X BLEED', v: 'AUTO', w: 'CM2', c: (s) => lt(s, 'xbleed', 'AUTO') },
                { t: 'ALL IR MODE', v: 'NAV', w: 'CM2', c: (s) => allIr(s, 'NAV'), val: () => `${A.sys.navAligned()}/3 ALIGNED`, h: '三個 IR 旋鈕轉到 NAV，開始對準（實機約 10 分鐘，本模擬 25 秒）。對準時飛機不能動。' },
                { t: 'COCKPIT LIGHTS', v: 'AS RQRD', w: 'BOTH', h: '駕駛艙燈光照需要調整。' },
                { t: 'RCL', v: 'PRESS 3 s', w: 'CM1', c: () => ev('rclLong'), h: 'ECAM 控制面板的 RCL 按住 3 秒以上：叫回之前被 EMER CANC 取消的警戒，檢查飛機接收時的狀況。' },
                { t: 'LOGBOOK / MEL', v: 'CHECK', w: 'BOTH', h: '看技術日誌和最低設備清單（模擬沒有）。' },
                { t: 'OXY PRESS (DOOR SD)', v: 'CHECK', w: 'PM', c: () => ev('sd:DOOR'), h: 'ECAM 控制面板按 DOOR，看組員氧氣壓力（本模擬的 DOOR 頁只做了一部分：叫出來就算看過）。' },
                { t: 'HYD QTY (HYD SD)', v: 'CHECK', w: 'PM', c: () => ev('sd:HYD'), h: '按 HYD，看三個液壓油箱的油量在正常範圍。' },
                { t: 'ENG OIL QTY (ENG SD)', v: 'CHECK', w: 'PM', c: () => ev('sd:ENG'), h: '按 ENG，看兩具發動機的滑油量。' },
                { t: 'FLAPS', v: 'CHECK POSITION', w: 'PM', c: (s, f) => (num(f.flapLever) ? f.flapLever !== 0 || ((f.flapPos || 0) < 1 && (f.slatPos || 0) < 1) : undefined), val: (s, f) => (num(f.flapLever) ? 'LEVER ' + flapTxt(f.flapLever) : '') },
                { t: 'SPEEDBRAKE LEVER', v: 'RET & DISARMED', w: 'PM', c: (s, f) => (num(f.spdBrk) ? f.spdBrk < 0.05 && !f.spdArm : undefined) },
                { t: 'PARK BRK', v: 'ON', w: 'PM', c: (s, f) => f.parkBrk === true },
                { t: 'ACCU / BRAKES PRESS', v: 'CHECK', w: 'PM', h: '剎車蓄壓器和剎車壓力表在綠區（模擬沒有這個指示器）。' },
                { t: 'Y ELEC PUMP', v: 'CHECK OFF', w: 'PM', c: (s) => !s.pb.hydYel },
                { t: 'GEAR PINS', v: 'ONBOARD & STOWED', w: 'PM' }
            ]
        },
        {
            id: 'prep', title: 'COCKPIT PREPARATION', code: 'PRO-NOR-SOP-06', cl: 'cprep',
            h: 'PF 照順序掃頂板（左欄由上到下、中欄、右欄），再做中央儀表板、中央座、FMGS（MCDU）和遮光板。暗艙原則：正常位置時按鈕都不亮。',
            items: [
                { t: 'OVHD WHITE LIGHTS', v: 'ALL OFF', w: 'PF', key: 'white', c: () => scanList('prep').filter((d) => d.light).length === 0, val: () => { const n = scanList('prep').filter((d) => d.light).length; return n ? `${n} LIT` : ''; }, h: '頂板上亮白燈（OFF、MAN、ALTN、OVRD…）或琥珀燈的按鈕都不在正常位置；只允許 GEN FAULT。點這一項或到「頂板掃描」看是哪些。', scan: true },
                { t: 'RCDR GND CTL', v: 'ON', w: 'PF', c: (s) => !!s.pb.rcdr },
                { t: 'LOUDSPEAKERS', v: 'OFF', w: 'PF' },
                { t: 'ACP INT/RAD', v: 'INT', w: 'PF', c: (s) => lt(s, 'audioIntRad', 'INT') },
                { t: 'INT VOLUME', v: 'RELEASE', w: 'PF' },
                { t: 'CVR TEST', v: 'PRESS', w: 'PF', c: () => ev('btn:cvrTest'), h: 'RCDR 面板的 CVR TEST（停留煞車要拉著）；真機會從喇叭聽到測試音。' },
                { t: 'EVAC CAPT & PURS', v: 'AS RQRD', w: 'PF', ...ASRQ((s) => s.sel.evacCapt) },
                { t: 'STROBE', v: 'AUTO', w: 'PF', c: (s) => lt(s, 'strobe', 'AUTO') },
                { t: 'BEACON', v: 'OFF', w: 'PF', c: (s) => lt(s, 'beacon', 'OFF'), h: 'BEACON 要等到推出或開車許可才打開。' },
                { t: 'NAV & LOGO', v: 'AS RQRD', w: 'PF', ...ASRQ((s) => s.sel.navlogo) },
                { t: 'SIGNS', v: 'SET (EMER EXIT LT ARM)', w: 'PF', c: (s) => lt(s, 'emer', 'ARM') && s.sel.nosmk !== 'OFF', val: (s) => `SEAT ${s.sel.seat} / NO SMK ${s.sel.nosmk}`, h: 'EMER EXIT LT 在 ARM；加油完成後 SEAT BELTS 才撥到 ON，其他開關照需要。' },
                { t: 'PROBE/WINDOW HEAT', v: 'AUTO', w: 'PF', c: (s) => !s.pb.probe },
                { t: 'LDG ELEV', v: 'AUTO', w: 'PF', c: (s) => lt(s, 'ldgElev', 'AUTO') },
                { t: 'PACK FLOW', v: 'AS RQRD', w: 'PF', ...ASRQ((s) => s.sel.flow) },
                { t: 'ELEC SD PAGE', v: 'PRESS', w: 'PF', c: () => ev('sd:ELEC'), h: 'ECAM 控制面板按 ELEC 叫出電力頁。' },
                { t: 'BAT 1 + 2', v: 'OFF THEN AUTO', w: 'PF', c: () => ev('batCycle'), h: '已經有交流電（EXT PWR 或 APU GEN）時把兩個 BAT 按掉再按回 AUTO，開始一次充電循環（真機 10 秒後在 ELEC 頁看充電電流低於 60 A）。' },
                { t: 'FUEL MODE SEL', v: 'AUTO', w: 'PF', c: (s) => !s.pb.fuelMode },
                { t: 'ENG FIRE pb', v: 'IN & GUARDED', w: 'PF', c: (s) => !s.pb.fire1 && !s.pb.fire2 && guarded('fire1') && guarded('fire2') },
                { t: 'AGENT LIGHTS', v: 'CHECK OFF', w: 'PF', c: (s) => agents.every((k) => !s.pb[k]) },
                { t: 'ENG 1 FIRE TEST', v: 'PRESS', w: 'PF', c: () => ev('btn:fireTest'), h: 'ENG 1 FIRE 左下的 TEST：FIRE 按鈕、SQUIB、DISCH、MASTER 旁的 FIRE 燈都要亮。' },
                { t: 'ENG 2 FIRE TEST', v: 'PRESS', w: 'PF', c: () => ev('btn:fireTestC') },
                { t: 'AUDIO SWITCHING', v: 'NORM', w: 'PF' },
                { t: 'CARGO HEAT', v: 'AS RQRD', w: 'PF', ...ASRQ((s) => s.sel.cargoAft) },
                { t: 'ISIS / CLOCK', v: 'CHECK', w: 'PF' },
                { t: 'A/SKID & N/W STRG', v: 'ON', w: 'PF' },
                { t: 'ANN LT', v: 'TEST → BRT (IF RQRD)', w: 'PF', c: (s) => (s.sel.ann === 'TEST' ? false : ev('annTest') ? true : undefined), h: '照當地規定需要時：INT LT 面板的 ANN LT 撥到 TEST（燈全亮），再回 BRT。不需要就點一下確認。' },
                { t: 'COCKPIT DOOR', v: 'NORM', w: 'PF', c: (s) => lt(s, 'door', 'NORM') },
                { t: 'SWITCHING PANEL', v: 'NORM', w: 'PF' },
                { t: 'THRUST LEVERS', v: 'IDLE', w: 'PF', c: () => bothDet('IDLE') },
                { t: 'ENG MASTER / MODE', v: 'OFF / NORM', w: 'PF', c: (s) => lt(s, 'm1', 'OFF') && lt(s, 'm2', 'OFF') && lt(s, 'mode', 'NORM') },
                { t: 'PARK BRK', v: 'CHECK ON', w: 'PF', c: (s, f) => f.parkBrk === true },
                { t: 'GRAVITY GEAR EXTN', v: 'STOWED', w: 'PF' },
                { t: 'ATC / TCAS', v: 'STBY', w: 'PF' },
                { t: 'MCDU INIT FROM/TO', v: 'INSERT', w: 'PF', c: () => !!(MD().from && MD().to), val: () => (MD().from ? `${MD().from}/${MD().to}` : ''), h: 'MCDU 按 INIT，在暫存列打 RCTP/RCKH 這樣的格式，再按左 1 鍵。' },
                { t: 'FLT NBR', v: 'INSERT', w: 'PF', c: () => !!MD().flt, val: () => MD().flt || '' },
                { t: 'IRS INIT', v: 'AS APPROPRIATE', w: 'PF', h: '確認 IRS 起始位置（本模擬對準時自動用機場位置）。' },
                { t: 'COST INDEX / CRZ FL', v: 'INSERT', w: 'PF', c: () => MD().ci !== null && MD().ci !== undefined && MD().crz !== null && MD().crz !== undefined, val: () => (MD().crz ? `CI ${MD().ci} / FL${MD().crz}` : '') },
                { t: 'F-PLN', v: 'COMPLETE & CHECK', w: 'PF', c: () => ev('mcdu:FPLN'), h: '按 F-PLN 頁看航路和離場跑道（本模擬已經有航路）。' },
                { t: 'RAD NAV', v: 'CHECK', w: 'PF', c: () => ev('mcdu:RADNAV') },
                { t: 'INIT B ZFW/ZFWCG', v: 'INSERT', w: 'PF', c: () => num(MD().zfw), val: () => (num(MD().zfw) ? `${MD().zfw.toFixed(1)}/${(MD().zfwcg || 27).toFixed(1)}` : ''), h: 'INIT 頁按右邊的 ↔（或 NEXT PAGE）到 INIT B，打 60.5/27.5 再按右 1 鍵。' },
                { t: 'BLOCK FUEL', v: 'INSERT', w: 'PF', c: () => ev('mcdu:INITB'), val: (s) => fmtKg(fob(s)), h: '本模擬的 INIT B 直接用機上燃油當 BLOCK，不能輸入：叫出 INIT B 核對就算完成。' },
                { t: 'PERF TO V1, VR, V2', v: 'INSERT', w: 'PF', c: () => speedsSet(), val: () => { const d = MD(); return num(d.v1) ? `${d.v1}/${d.vr}/${d.v2}` : ''; }, h: 'PERF TAKE OFF 頁左 1、2、3 鍵輸入 V1、VR、V2（V1 ≤ VR ≤ V2）。沒有 V2 就沒有 SRS。' },
                { t: 'FLX TO TEMP', v: 'INSERT (IF FLX)', w: 'PF', c: () => (num(MD().flex) ? true : undefined), val: () => (num(MD().flex) ? `${MD().flex}°` : 'TOGA'), h: '右 4 鍵輸入減推力起飛的假設溫度；不輸入就是 TOGA 起飛。' },
                { t: 'FLAPS/THS', v: 'INSERT', w: 'PF', c: () => !!(MD().f && MD().f.flaps), val: () => (MD().f && MD().f.flaps) || '' },
                { t: 'FMS PREPARATION', v: 'CROSSCHECK', w: 'PM' },
                { t: 'BARO REF', v: 'SET', w: 'BOTH', c: (s, f) => baroChk(f), val: (s, f) => baroVal(f), h: '到「進場設定」看 ATIS 的 QNH，轉 EFIS 控制面板的氣壓旋鈕撥好（推入＝QNH）；地面上 PFD 的高度應該等於機場標高。' },
                { t: 'FD', v: 'CHECK ON', w: 'PF-PM', c: () => fdOn() },
                { t: 'SPD/MACH WINDOW', v: 'DASHED', w: 'PF', c: (s, f) => !!f.spdMgd, h: 'FCU 速度旋鈕推入（管理速度），速度窗顯示 ---。' },
                { t: 'HDG-V/S / TRK-FPA', v: 'HDG-V/S', w: 'PF', c: (s, f) => (typeof f.trkFpa === 'boolean' ? !f.trkFpa : undefined) },
                { t: 'ALT WINDOW', v: 'INITIAL CLEARED ALT', w: 'PF', val: (s, f) => String(f.altSel) },
                { t: 'PRESS SD PAGE', v: 'PRESS', w: 'PF', c: () => ev('sd:PRESS') },
                { t: 'STS', v: 'PRESS', w: 'PF', c: () => ev('sts'), h: 'ECAM 控制面板按 STS 看 STATUS 頁（沒有內容時顯示 NORMAL）。' },
                { t: 'IRS ALIGN', v: 'CHECK', w: 'PM', c: () => A.sys.navAligned() === 3, val: () => `${A.sys.navAligned()}/3` },
                { t: 'FUEL ON BOARD', v: 'CHECK', w: 'PF-PM', c: () => ev('sd:FUEL'), val: (s) => fmtKg(fob(s)), h: '按 FUEL 叫出燃油頁，核對 FOB。' },
                { t: 'DEPARTURE BRIEFING', v: 'PERFORM', w: 'BOTH' }
            ]
        },
        {
            id: 'push', title: 'BEFORE PUSHBACK OR START', code: 'PRO-NOR-SOP-07', cl: 'bstart',
            h: '拿到最後的載重表、確認起飛資料，接著拿推出／開車許可、打開 BEACON、推力桿在 IDLE。',
            items: [
                { t: 'FINAL LOADSHEET ZFW', v: 'CHECK', w: 'PF-PM', c: () => num(MD().zfw), val: () => (num(MD().zfw) ? `ZFW ${MD().zfw.toFixed(1)}` : '') },
                { t: 'FUEL ON BOARD', v: 'CHECK', w: 'PF-PM', val: (s) => fmtKg(fob(s)) },
                { t: 'TAKEOFF DATA', v: 'CHECK', w: 'PF', c: () => speedsSet() },
                { t: 'MCDU PERF TO PAGE', v: 'SELECT', w: 'PF', c: () => ev('mcdu:PERF:TAKE OFF') },
                { t: 'EXT PWR', v: 'OFF (DISCONNECT)', w: 'PM', c: (s) => (s.pb.ext && extAvail() ? false : true), h: 'APU GEN 在供電後把 EXT PWR 按掉（變回 AVAIL），再請地勤拔掉電源。' },
                { t: 'PUSHBACK / START CLEARANCE', v: 'OBTAIN', w: 'PM' },
                { t: 'BEACON', v: 'ON', w: 'PF', c: (s) => lt(s, 'beacon', 'ON') },
                { t: 'ATC', v: 'SET', w: 'PM' },
                { t: 'WINDOWS / DOORS', v: 'CHECK CLOSED', w: 'PF-PM' },
                { t: 'SLIDES', v: 'CHECK ARMED', w: 'PF-PM' },
                { t: 'THRUST LEVERS', v: 'IDLE', w: 'PF', c: () => bothDet('IDLE') },
                { t: 'PARK BRK', v: 'ON (IF NO PUSHBACK)', w: 'PF', c: (s, f) => (f.parkBrk === true ? true : undefined), h: '不推出時拉著停留煞車。要推出時停留煞車放開，推完再拉上（推出時點一下確認）。' }
            ]
        },
        {
            id: 'start', title: 'ENGINE START', code: 'PRO-NOR-SOP-08',
            h: '自動啟動：推力桿 IDLE、ENG MODE 撥 IGN/START，這一版 FCOM 先開 1 號，等 AVAIL 再開 2 號。',
            items: [
                { t: 'THRUST LEVERS', v: 'IDLE', w: 'PF', c: () => bothDet('IDLE') },
                { t: 'ENG MODE', v: 'IGN/START', w: 'PF', c: (s) => latch('modeIgn', lt(s, 'mode', 'IGN/START')), h: 'PACK 閥自動關閉，SD 自動換到 ENG 頁。' },
                { t: 'ENG 1 MASTER', v: 'ON', w: 'PF', c: (s) => lt(s, 'm1', 'ON'), h: '等 E/WD 上的琥珀色叉號都消失再撥。16 % N2 點火、22 % 開燃油、50 % 啟動閥關、到慢車出現 AVAIL。' },
                { t: 'ENG 1 IDLE PARAMETERS', v: 'CHECK', w: 'PF', c: (s) => s.eng[0].s === 'run', val: (s) => `N1 ${s.eng[0].n1.toFixed(1)} N2 ${s.eng[0].n2.toFixed(0)} EGT ${Math.round(s.eng[0].egt)}` },
                { t: 'ENG 2 MASTER', v: 'ON', w: 'PF', c: (s) => lt(s, 'm2', 'ON') },
                { t: 'ENG 2 IDLE PARAMETERS', v: 'CHECK', w: 'PF', c: (s) => s.eng[1].s === 'run', val: (s) => `N1 ${s.eng[1].n1.toFixed(1)} N2 ${s.eng[1].n2.toFixed(0)} EGT ${Math.round(s.eng[1].egt)}` }
            ]
        },
        {
            id: 'after', title: 'AFTER START', code: 'PRO-NOR-SOP-09', cl: 'astart',
            h: '兩具都啟動後：ENG MODE 回 NORM（PACK 恢復）、關 APU BLEED、預位地面擾流板、放起飛襟翼。',
            items: [
                { t: 'ENG MODE', v: 'NORM', w: 'PF', c: (s) => lt(s, 'mode', 'NORM') && A.sys.enginesRunning() === 2 },
                { t: 'APU BLEED', v: 'OFF', w: 'PF', c: (s) => !s.pb.apubleed },
                { t: 'ENG / WING ANTI ICE', v: 'AS RQRD', w: 'PF', ...ASRQ((s) => (s.pb.eai1 || s.pb.eai2 || s.pb.wai ? 'ON' : 'OFF')) },
                { t: 'APU MASTER SW', v: 'AS RQRD', w: 'PF', ...ASRQ((s) => (s.pb.apumaster ? 'ON' : 'OFF')) },
                { t: 'GND SPLRS', v: 'ARM', w: 'PM', c: (s, f) => !!f.spdArm, h: '減速板手柄收在 RET 時往上拉（ARM 鈕或 Shift＋B）。' },
                { t: 'RUD TRIM', v: 'RESET / NEUTRAL', w: 'PM' },
                { t: 'FLAPS', v: 'SET FOR TAKEOFF', w: 'PM', c: () => flapsForTo(), val: (s, f) => 'CONF ' + flapTxt(f.flapLever), h: '照 MCDU PERF TAKE OFF 的 FLAPS/THS 放襟翼（1、2 或 3）。' },
                { t: 'PITCH TRIM', v: 'SET', w: 'PM' },
                { t: 'ECAM STATUS', v: 'CHECK', w: 'BOTH', c: () => ev('stsEng') || noSts(), h: 'E/WD 出現 STS 提醒時，按 STS 看 STATUS 頁；沒有 STS 就不用按。' },
                { t: 'NW STRG DISC MEMO', v: 'NOT DISPLAYED', w: 'PF', c: () => true },
                { t: 'THRUST SETTING', v: 'CROSSCHECK', w: 'PF', val: () => { const l = A.fcu.thrLimit ? A.fcu.thrLimit() : null; return l ? `${l.mode}${l.flexT ? ' ' + l.flexT + '°' : ''} ${l.n1.toFixed(1)}` : ''; } },
                { t: 'CLEAR TO DISCONNECT', v: 'ANNOUNCE', w: 'PF' }
            ]
        },
        {
            id: 'taxi', title: 'TAXI', code: 'PRO-NOR-SOP-10', cl: 'taxi',
            h: '拿滑行許可、開滑行燈、放開停留煞車；檢查操縱面、FD、AUTO BRK MAX，最後做 T.O CONFIG 測試，T.O 備忘不能有藍字。',
            items: [
                { t: 'TAXI CLEARANCE', v: 'OBTAIN', w: 'PM' },
                { t: 'NOSE', v: 'TAXI', w: 'PF', c: (s) => lt(s, 'nose', 'TAXI') },
                { t: 'RWY TURN OFF', v: 'ON', w: 'PF', c: (s) => lt(s, 'rwyto', 'ON') },
                { t: 'PARK BRK', v: 'OFF', w: 'PF', c: (s, f) => f.parkBrk === false },
                { t: 'BRAKES', v: 'CHECK', w: 'PF' },
                { t: 'FLIGHT CONTROLS', v: 'CHECK', w: 'BOTH', c: () => ev('fctl'), h: '本模擬沒有側桿和方向舵踏板：發動機運轉（液壓有壓力）時按 ECAM 的 F/CTL 叫出操縱面頁檢查。' },
                { t: 'ATC CLEARANCE', v: 'CONFIRM', w: 'PM' },
                { t: 'FCU ALT', v: 'CHECK', w: 'PM', val: (s, f) => String(f.altSel) },
                { t: 'BOTH FD', v: 'CHECK ON', w: 'PM', c: () => fdOn() },
                { t: 'AUTO BRK', v: 'MAX', w: 'PM', c: (s, f) => f.autoBrk === 'MAX', val: (s, f) => f.autoBrk || '' },
                { t: 'TERR ON ND', v: 'AS RQRD', w: 'PF-PM', ...ASRQ(() => '') },
                { t: 'ENG MODE', v: 'AS RQRD', w: 'PM', ...ASRQ((s) => s.sel.mode) },
                { t: 'WX RADAR / PWS', v: 'ON / AUTO', w: 'PM' },
                { t: 'T.O CONFIG', v: 'TEST', w: 'PM', c: () => ev('toNormal'), h: 'ECAM 控制面板的 T.O CONFIG：設定都對就在 T.O 備忘顯示 T.O CONFIG NORMAL；不對會出 CONFIG 警告。' },
                { t: 'T.O MEMO', v: 'NO BLUE', w: 'PM', c: () => toMemoOk(), val: () => { const m = memo(); if (!m) return ''; const miss = Object.keys(m.to).filter((k) => !m.to[k]); return miss.length ? miss.join(' ').toUpperCase() : ''; } },
                { t: 'CABIN REPORT', v: 'RECEIVE', w: 'PF-PM', c: () => { const m = memo(); return !!m && m.cabin; }, h: '本模擬用「安全帶燈亮了 30 秒」代表客艙準備好（CABIN READY）。' }
            ]
        },
        {
            id: 'lineup', title: 'BEFORE TAKEOFF (LINE-UP)', code: 'PRO-NOR-SOP-11', cl: 'lineup',
            h: '進跑道前：確認跑道、進場航道沒有飛機、STROBE ON、告知客艙組員。',
            items: [
                { t: 'BRAKE TEMP', v: 'CHECK', w: 'PM' },
                { t: 'LINE-UP CLEARANCE', v: 'OBTAIN', w: 'PM' },
                { t: 'TCAS', v: 'TA OR TA/RA', w: 'PM' },
                { t: 'TAKEOFF RWY', v: 'CONFIRM', w: 'BOTH', val: () => { try { return 'RWY ' + A.fcu.api.runway().rwy; } catch (e) { return ''; } } },
                { t: 'APPROACH PATH', v: 'CLEAR OF TRAFFIC', w: 'PF-PM' },
                { t: 'STROBE', v: 'ON', w: 'PF', c: (s) => lt(s, 'strobe', 'ON') },
                { t: 'PACKS', v: 'AS RQRD', w: 'PM', ...ASRQ((s) => (s.pb.pack1 && s.pb.pack2 ? 'ON' : 'OFF')) },
                { t: 'CABIN CREW', v: 'ADVISE', w: 'PM' }
            ]
        },
        {
            id: 'to', title: 'TAKEOFF', code: 'PRO-NOR-SOP-12',
            h: '推力桿推到 FLX 或 TOGA（或按「起飛」），PM 喊 THRUST SET、100 KT、V1，PF 抬頭；正爬升收起落架，減推力高度收到 CL，F 速度收 1、S 速度收 0。',
            items: [
                { t: 'TAKEOFF CLEARANCE', v: 'OBTAIN', w: 'PM' },
                { t: 'NOSE', v: 'T.O', w: 'PF', c: (s) => latch('noseTo', lt(s, 'nose', 'T.O')) },
                { t: 'RWY TURN OFF', v: 'ON', w: 'PF', c: (s) => latch('rwyToOn', lt(s, 'rwyto', 'ON')) },
                { t: 'LAND', v: 'ON', w: 'PF', c: (s) => latch('landOn', lt(s, 'landl', 'ON') && lt(s, 'landr', 'ON')) },
                { t: 'TAKEOFF', v: 'ANNOUNCE', w: 'PF' },
                { t: 'THRUST', v: '50 % N1', w: 'PF', c: (s, f) => latch('n150', (f.phase === 'GND' || f.phase === 'TO') && s.eng.every((e) => e.s === 'run' && e.n1 >= 45)) || ev('toThr'), val: (s) => `N1 ${s.eng[0].n1.toFixed(1)} / ${s.eng[1].n1.toFixed(1)}`, h: '先把推力桿推到 N1 約 50 %，兩具發動機穩定了再放開剎車、推到 FLX 或 TOGA。' },
                { t: 'BRAKES', v: 'RELEASE', w: 'PF', c: (s, f) => latch('brkRel', f.parkBrk === false && (ev('n150') || ev('toThr'))) },
                { t: 'THRUST LEVERS', v: 'FLX OR TOGA', w: 'PF', c: (s, f) => latch('toThr', bothDet('FLX', 'TOGA', 'MCT') || f.phase === 'TO' || f.phase === 'AIR') },
                { t: 'THRUST SET', v: 'ANNOUNCE', w: 'PM', c: (s, f) => latch('thrSet', ev('toThr') && s.eng.every((e) => e.n1 > 75)), val: (s) => `N1 ${s.eng[0].n1.toFixed(1)} / ${s.eng[1].n1.toFixed(1)}` },
                { t: 'ONE HUNDRED KNOTS', v: 'ANNOUNCE / CROSSCHECK', w: 'PM-PF', c: (s, f) => latch('kt100', ev('toThr') && f.ias >= 100) },
                { t: 'V1', v: 'ANNOUNCE', w: 'PM', c: (s, f) => (num(MD().v1) ? latch('v1', ev('toThr') && f.ias >= MD().v1) : null) },
                { t: 'ROTATION', v: 'PERFORM', w: 'PF', c: (s, f) => latch('airborne', f.phase === 'AIR') },
                { t: 'L/G', v: 'UP', w: 'PM', c: (s, f) => latch('gearUp', f.phase === 'AIR' && f.gearLever === 'UP'), h: '正爬升（POSITIVE CLIMB）後 PF 下令，PM 把起落架手柄收上（G 鍵）。' },
                { t: 'AP', v: 'AS RQRD', w: 'PF', ...ASRQ((s, f) => (f.ap1 || f.ap2 ? 'ON' : 'OFF')) },
                { t: 'THRUST LEVERS (THR RED)', v: 'CL', w: 'PF', c: (s, f) => latch('thrCl', f.phase === 'AIR' && bothDet('CL')), h: 'PFD 上 LVR CLB 閃：把推力桿收到 CL，A/THR 開始作動。' },
                { t: 'PACK 1 + 2', v: 'ON (IF APPLICABLE)', w: 'PM', c: (s, f) => (ev('thrCl') ? latch('packsOn', s.pb.pack1 && s.pb.pack2) : null) },
                { t: 'FLAPS', v: '1 AT F, 0 AT S', w: 'PM', c: (s, f) => latch('flaps0', f.phase === 'AIR' && f.flapLever === 0) }
            ]
        },
        {
            id: 'climb', title: 'AFTER TAKEOFF / CLIMB', code: 'PRO-NOR-SOP-13/14',
            h: '收襟翼後解除地面擾流板預位、關滑行／跑道脫離燈；過渡高度把氣壓設 STD；10000 呎收著陸燈。',
            items: [
                { t: 'GND SPLRS', v: 'DISARM', w: 'PM', c: (s, f) => (air() ? !f.spdArm : null) },
                { t: 'L/G', v: 'CHECK UP', w: 'PM', c: (s, f) => (air() ? f.gearLever === 'UP' && (f.gearPos || 0) < 0.01 : null) },
                { t: 'NOSE / RWY TURN OFF', v: 'OFF', w: 'PM', c: (s) => (air() ? lt(s, 'nose', 'OFF') && lt(s, 'rwyto', 'OFF') : null) },
                { t: 'APU BLEED / MASTER', v: 'OFF (IF USED FOR T.O)', w: 'PM', c: (s) => (air() && R.apuAtTo ? !s.pb.apubleed && !s.pb.apumaster : null) },
                { t: 'ENG MODE', v: 'AS RQRD', w: 'PM', ...ASRQ((s) => s.sel.mode) },
                { t: 'BARO REF (TRANS ALT)', v: 'STD', w: 'BOTH', c: (s, f) => (air() && altInd(f) > (f.transAlt || 11000) + 200 ? !!f.baroStd : null), val: (s, f) => baroVal(f), h: '過了過渡高度，按 FCU 旁的氣壓旋鈕改成 STD。' },
                { t: 'LAND (10 000 FT)', v: 'RETRACT', w: 'PM', c: (s) => (air() && agl() > 10000 ? lt(s, 'landl', 'RETR') && lt(s, 'landr', 'RETR') : null) },
                { t: 'SEAT BELTS', v: 'AS RQRD', w: 'PM', ...ASRQ((s) => s.sel.seat) }
            ]
        },
        {
            id: 'crz', title: 'CRUISE', code: 'PRO-NOR-SOP-15',
            h: '巡航中定期看 ECAM 備忘和各系統頁，檢查飛行進度和燃油。',
            items: [
                { t: 'ECAM MEMO', v: 'REVIEW', w: 'PM' },
                { t: 'SD PAGES', v: 'REVIEW', w: 'BOTH' },
                { t: 'FLIGHT PROGRESS (PROG)', v: 'CHECK', w: 'BOTH', c: () => (air() ? seenAfter('mcdu:PROG', 'airborne') || ev('mcdu:PROG') && !ev('airborne') : null) },
                { t: 'FUEL (FUEL SD)', v: 'CHECK', w: 'BOTH', c: () => (air() ? seenAfter('sd:FUEL', 'airborne') || (ev('sd:FUEL') && !ev('airborne')) : null), val: (s) => fmtKg(fob(s)) }
            ]
        },
        {
            id: 'desprep', title: 'DESCENT PREPARATION', code: 'PRO-NOR-SOP-16',
            h: '下降前準備：拿天氣、預設氣壓、看 STATUS，MCDU 的 F-PLN、RAD NAV、PERF APPR（DH／MDA）都要設好，再做進場提示。',
            items: [
                { t: 'WEATHER / LANDING INFO', v: 'OBTAIN', w: 'PM' },
                { t: 'BARO REF', v: 'PRESET', w: 'PM', val: () => (MD().qnh ? 'QNH ' + MD().qnh : 'QNH ----（PERF APPR 未輸入）') },
                { t: 'ECAM STATUS', v: 'CHECK', w: 'PM', c: () => ev('stsAir') || noSts() },
                { t: 'F-PLN', v: 'CHECK', w: 'PF', c: () => ev('mcdu:FPLN') },
                { t: 'RAD NAV', v: 'CHECK', w: 'PF', c: () => ev('mcdu:RADNAV') },
                { t: 'PERF APPR', v: 'COMPLETE', w: 'PF', c: (s, f) => ev('mcdu:PERF:APPR') && (hasMin(f)), val: (s, f) => (hasDh(f) ? `DH ${f.dh}` : num(f.mda) ? `MDA ${f.mda}` : ''), h: 'PERF 頁翻到 APPR，輸入 QNH、溫度、風和 DH（或 MDA）。' },
                { t: 'GPWS LDG FLAP 3', v: 'AS RQRD', w: 'PF', ...ASRQ((s) => (s.pb.gpwsLdg ? 'ON' : 'OFF')) },
                { t: 'LDG ELEV', v: 'AUTO', w: 'PF', c: (s) => lt(s, 'ldgElev', 'AUTO') },
                { t: 'AUTO BRK', v: 'AS RQRD', w: 'PF', c: (s, f) => f.autoBrk !== 'MAX', val: (s, f) => f.autoBrk || '', h: '進場用 LO 或 MED（或不用）；MAX 只用在起飛。' },
                { t: 'ARRIVAL BRIEFING', v: 'PERFORM', w: 'BOTH' }
            ]
        },
        {
            id: 'des', title: 'DESCENT', code: 'PRO-NOR-SOP-17', cl: 'appr',
            h: '拿到下降許可後設 FCU 高度、開始下降；過渡高度層改回 QNH；10000 呎開著陸燈和安全帶燈。',
            items: [
                { t: 'DESCENT CLEARANCE', v: 'OBTAIN', w: 'PM' },
                { t: 'FCU ALT', v: 'SET', w: 'PF', c: (s, f) => (air() ? f.altSel < altInd(f) - 200 || ev('desInit') : null), val: (s, f) => String(f.altSel) },
                { t: 'DESCENT', v: 'INITIATE', w: 'PF', c: (s, f) => (air() ? latch('desInit', f.vs < -300 || ['DES', 'OP DES'].includes(f.vert)) : null) },
                { t: 'BARO REF (TRANS LVL)', v: 'SET QNH', w: 'BOTH', c: (s, f) => (air() && altInd(f) < (f.transFl || 110) * 100 - 200 ? baroChk(f) : null), val: (s, f) => baroVal(f) },
                { t: 'LAND (10 000 FT)', v: 'ON', w: 'PM', c: (s) => (air() && agl() < 10000 ? lt(s, 'landl', 'ON') && lt(s, 'landr', 'ON') : null) },
                { t: 'SEAT BELTS', v: 'ON', w: 'PM', c: (s) => (air() && agl() < 10000 ? lt(s, 'seat', 'ON') : null) },
                { t: 'LS', v: 'AS RQRD', w: 'PF-PM', ...ASRQ((s, f) => (typeof f.ls1 === 'boolean' ? (f.ls1 ? 'ON' : 'OFF') : '')) },
                { t: 'ENG MODE', v: 'AS RQRD', w: 'PM', ...ASRQ((s) => s.sel.mode) }
            ]
        },
        {
            id: 'appr', title: 'APPROACH (ILS)', code: 'PRO-NOR-SOP-18', cl: 'ldg',
            h: '啟動進場階段（管理速度減速），按 APPR 武裝 LOC 和 G/S；綠點收 1、2000 呎前收 2、放輪、預位擾流板，再放 3 和 FULL，LDG 備忘不能有藍字。',
            items: [
                { t: 'APPROACH PHASE', v: 'ACTIVATE', w: 'BOTH', c: () => { try { return A.fcu.api.phase() === 'APPR'; } catch (e) { return undefined; } } },
                { t: 'MANAGED SPEED', v: 'CHECK', w: 'PF', c: (s, f) => (f.spdMgd ? true : undefined), h: 'ATC 要求時可以用選定速度：那時點一下確認。' },
                { t: 'APPR pb', v: 'PRESS', w: 'PF', c: (s, f) => latch('appr', !!(f.apprArm || f.locArm || f.lat === 'LOC' || ['G/S', 'LAND', 'FLARE'].includes(f.vert))) },
                { t: 'BOTH AP', v: 'ENGAGE', w: 'PF', c: (s, f) => (latch('bothAp', ev('appr') && f.ap1 && f.ap2) ? true : ev('appr') ? false : null), val: (s, f) => (f.ap1 && f.ap2 ? 'AP 1+2' : f.ap1 ? 'AP 1' : f.ap2 ? 'AP 2' : 'OFF'), h: '按了 APPR 之後接上 AP1 和 AP2（FMA 顯示 CAT 3 能力需要兩個 AP）。' },
                { t: 'LOC / G/S', v: 'CAPTURE', w: 'PF', c: (s, f) => latch('locGs', f.lat === 'LOC' && ['G/S', 'LAND', 'FLARE'].includes(f.vert)), val: (s, f) => `${f.lat || '-'} / ${f.vert || '-'}` },
                { t: 'FLAPS 1 (GREEN DOT)', v: 'SELECT', w: 'PM', c: (s, f) => f.flapLever >= 1 },
                { t: 'FLAPS 2', v: 'SELECT', w: 'PM', c: (s, f) => f.flapLever >= 2 },
                { t: 'L/G', v: 'DOWN', w: 'PM', c: (s, f) => f.gearLever === 'DOWN', h: '襟翼 2 之後放起落架（G 鍵）。' },
                { t: 'AUTO BRK', v: 'CONFIRM', w: 'PM', c: (s, f) => f.autoBrk !== 'MAX', val: (s, f) => f.autoBrk || '' },
                { t: 'GND SPLRS', v: 'ARM', w: 'PM', c: (s, f) => !!f.spdArm },
                { t: 'NOSE / RWY TURN OFF', v: 'T.O / ON', w: 'PM', c: (s) => lt(s, 'nose', 'T.O') && lt(s, 'rwyto', 'ON') },
                { t: 'FLAPS 3', v: 'SELECT', w: 'PM', c: (s, f) => f.flapLever >= 3 },
                { t: 'FLAPS FULL', v: 'SELECT', w: 'PM', c: (s, f) => f.flapLever === 4 || ((s.pb.gpwsLdg || f.ldgConf3) && f.flapLever === 3), val: (s, f) => 'CONF ' + flapTxt(f.flapLever) },
                { t: 'A/THR', v: 'SPEED OR OFF', w: 'PM', c: (s, f) => !f.athr || f.athrMode === 'SPEED', val: (s, f) => (f.athr ? f.athrMode || 'ARMED' : 'OFF') },
                { t: 'WING ANTI ICE', v: 'OFF', w: 'PM', c: (s) => !s.pb.wai },
                { t: 'GO-AROUND ALT', v: 'SET', w: 'BOTH', c: (s, f) => (f.vert === 'G/S' || f.vert === 'LAND' ? f.altSel > altInd(f) || ev('gaAlt') : null), val: (s, f) => String(f.altSel) },
                { t: 'LDG MEMO', v: 'NO BLUE', w: 'PF-PM', c: () => ldgMemoOk(), val: () => { const m = memo(); if (!m) return ''; const miss = ['gear', 'signs', 'cabin', 'splrs', 'flaps'].filter((k) => !m.ldg[k]); return miss.length ? miss.join(' ').toUpperCase() : ''; } },
                { t: 'CABIN REPORT', v: 'RECEIVE', w: 'PF-PM', c: () => { const m = memo(); return !!m && m.cabin; } }
            ]
        },
        {
            id: 'land', title: 'LANDING', code: 'PRO-NOR-SOP-19',
            h: '350 呎 FMA 出現 LAND、40 呎 FLARE、RETARD 時推力桿收 IDLE；接地後反推、看地面擾流板和自動煞車，70 節反推慢車，20 節前解除自動煞車。',
            items: [
                { t: 'LAND (FMA, 350 FT)', v: 'CHECK', w: 'PF', c: (s, f) => latch('fmaLand', ['LAND', 'FLARE'].includes(f.vert) || f.lat === 'ROLL OUT') },
                { t: 'FLARE (FMA, 40 FT)', v: 'CHECK', w: 'PM', c: (s, f) => latch('fmaFlare', f.vert === 'FLARE' || f.lat === 'ROLL OUT') },
                { t: 'THRUST LEVERS', v: 'IDLE (RETARD)', w: 'PF', c: (s, f) => latch('retardIdle', ((f.phase === 'AIR' && agl() < 60) || f.phase === 'ROLL') && [0, 1].every((i) => ['IDLE', 'REV'].includes(det(i)))) },
                { t: 'REVERSERS', v: 'REV MAX / IDLE', w: 'PF', c: (s, f) => latch('rev', (f.rev || [0, 0]).some((r) => r > 0.5)) },
                { t: 'GND SPLRS', v: 'CHECK EXTENDED', w: 'PM', c: (s, f) => latch('gndSpl', (f.gndSpl || 0) > 0.5) },
                { t: 'AUTO BRK', v: 'MONITOR (DECEL)', w: 'PM', c: (s, f) => (latch('decel', !!(f.abDecel || f.abActive)) ? true : abOffLdg(f) ? null : false) },
                { t: 'SEVENTY KNOTS: THR LEVERS', v: 'REV IDLE', w: 'PF', c: (s, f) => (latch('revIdle70', f.phase === 'ROLL' && f.ias < 72 && ev('rev') && revIdle(f)) ? true : ev('rev') ? false : null), h: '70 節時把推力桿收到反推慢車（REV IDLE），到滑行速度再收回反推。' },
                { t: 'REVERSERS (TAXI SPEED)', v: 'STOW', w: 'PF', c: (s, f) => (latch('revStow', ev('rev') && f.ias < 40 && (f.rev || [0, 0]).every((r) => r < 0.1)) ? true : ev('rev') ? false : null) },
                { t: 'AUTO BRK (< 20 KT)', v: 'DISENGAGE', w: 'PF', c: (s, f) => (latch('abOff', ev('decel') && f.autoBrk === 'OFF') ? true : abOffLdg(f) ? null : false) },
                { t: 'AP', v: 'OFF', w: 'PF', c: (s, f) => latch('apOffLdg', (f.phase === 'ROLL' || ev('fmaFlare')) && !f.ap1 && !f.ap2) }
            ]
        },
        {
            id: 'aldg', title: 'AFTER LANDING', code: 'PRO-NOR-SOP-21', cl: 'aldg',
            h: '脫離跑道後：解除地面擾流板、收著陸燈、STROBE AUTO、NOSE TAXI、收襟翼，照需要啟動 APU。',
            items: [
                { t: 'GND SPLRS', v: 'DISARM', w: 'PF', c: (s, f) => !f.spdArm },
                { t: 'LAND', v: 'RETRACT', w: 'PF', c: (s) => lt(s, 'landl', 'RETR') && lt(s, 'landr', 'RETR') },
                { t: 'STROBE', v: 'AUTO', w: 'PF', c: (s) => lt(s, 'strobe', 'AUTO') },
                { t: 'NOSE', v: 'TAXI', w: 'PF', c: (s) => lt(s, 'nose', 'TAXI') },
                { t: 'RADAR / PWS', v: 'OFF', w: 'PM' },
                { t: 'ENG MODE', v: 'NORM', w: 'PM', c: (s) => lt(s, 'mode', 'NORM') },
                { t: 'FLAPS', v: 'RETRACT', w: 'PM', c: (s, f) => f.flapLever === 0 },
                { t: 'TCAS', v: 'STBY', w: 'PM' },
                { t: 'APU', v: 'START (AS RQRD)', w: 'PM', ...ASRQ((s) => (s.apu.s === 'run' ? 'AVAIL' : s.apu.s === 'start' ? 'START' : 'OFF')) },
                { t: 'BRAKE TEMP', v: 'MONITOR', w: 'PM' }
            ]
        },
        {
            id: 'park', title: 'PARKING', code: 'PRO-NOR-SOP-22', cl: 'park',
            h: '到機位：拉停留煞車、確認 APU 或地面電源可以接手，關發動機、BEACON、燃油泵，安全帶燈關。',
            items: [
                { t: 'PARK BRK', v: 'ON', w: 'PF', c: (s, f) => f.parkBrk === true },
                { t: 'ANTI ICE', v: 'OFF', w: 'PM', c: (s) => !s.pb.wai && !s.pb.eai1 && !s.pb.eai2 },
                { t: 'APU BLEED', v: 'AS RQRD', w: 'PM', ...ASRQ((s) => (s.pb.apubleed ? 'ON' : 'OFF')) },
                { t: 'Y ELEC PUMP', v: 'OFF', w: 'PF', c: (s) => !s.pb.hydYel },
                { t: 'EXT PWR / APU', v: 'ON / AVAIL', w: 'PF', c: (s) => s.apu.s === 'run' || (s.pb.ext && extAvail()) },
                { t: 'ENG MASTERS', v: 'OFF', w: 'PF', c: (s) => lt(s, 'm1', 'OFF') && lt(s, 'm2', 'OFF') },
                { t: 'WING / BEACON', v: 'OFF', w: 'PF', c: (s) => lt(s, 'wing', 'OFF') && lt(s, 'beacon', 'OFF') },
                { t: 'FUEL PUMPS', v: 'OFF', w: 'PM', c: (s) => fuelPumps.every((k) => !s.pb[k]) },
                { t: 'SLIDES', v: 'CHECK DISARMED', w: 'PF' },
                { t: 'SEAT BELTS', v: 'OFF', w: 'PF', c: (s) => lt(s, 'seat', 'OFF') },
                { t: 'IRS PERFORMANCE', v: 'CHECK', w: 'PM' },
                { t: 'STATUS', v: 'CHECK', w: 'CM1', c: () => ev('stsPark') }
            ]
        },
        {
            id: 'secure', title: 'SECURING THE AIRCRAFT', code: 'PRO-NOR-SOP-23', cl: 'secure',
            h: '最後離開飛機：關組員氧氣、ADIRS、外部燈、APU、緊急出口燈、標誌燈，最後關電池。',
            items: [
                { t: 'PARK BRK', v: 'CHECK ON', w: 'CM1', c: (s, f) => f.parkBrk === true },
                { t: 'OXYGEN CREW SUPPLY', v: 'OFF', w: 'CM2', c: (s) => !s.pb.oxy },
                { t: 'ALL IR MODE', v: 'OFF', w: 'CM1', c: (s) => allIr(s, 'OFF') },
                { t: 'EXT LT', v: 'OFF', w: 'CM2', c: (s) => ['strobe', 'beacon', 'wing', 'navlogo', 'rwyto', 'nose'].every((k) => s.sel[k] === 'OFF') && s.sel.landl !== 'ON' && s.sel.landr !== 'ON' },
                { t: 'APU BLEED', v: 'OFF', w: 'CM2', c: (s) => !s.pb.apubleed },
                { t: 'EXT PWR', v: 'AS RQRD', w: 'CM2', ...ASRQ((s) => (s.pb.ext ? 'ON' : 'OFF')) },
                { t: 'APU MASTER SW', v: 'OFF', w: 'CM2', c: (s) => !s.pb.apumaster },
                { t: 'EMER EXIT LT', v: 'OFF', w: 'CM2', c: (s) => lt(s, 'emer', 'OFF') },
                { t: 'SIGNS', v: 'OFF', w: 'CM2', c: (s) => lt(s, 'seat', 'OFF') && lt(s, 'nosmk', 'OFF') },
                { t: 'BAT 1 + 2', v: 'OFF', w: 'CM2', c: (s) => !s.pb.bat1 && !s.pb.bat2, h: 'APU 還在轉時不要關電池（APU 滅火會失效）。' }
            ]
        }
    ];
    const flowIdx = (id) => FLOWS.findIndex((f) => f.id === id);

    // ---------- 正常檢查表（challenge／response，簡短的駕駛艙用語）----------
    // c 挑戰、r 回答、w 誰回答、chk 模擬能驗證時的判斷（true 才自動打勾），line＝這一項開始在「線下」
    const CLS = [
        {
            id: 'cprep', title: 'COCKPIT PREPARATION', items: [
                { c: 'GEAR PINS & COVERS', r: 'REMOVED' },
                { c: 'SIGNS', r: 'ON/AUTO', chk: (s) => s.sel.seat !== 'OFF' && s.sel.nosmk !== 'OFF' },
                { c: 'ADIRS', r: 'NAV', chk: (s) => allIr(s, 'NAV') },
                { c: 'FUEL QUANTITY', r: (s) => fmtKg(fob(s)), chk: (s) => fob(s) > 0 },
                { c: 'T.O DATA', r: 'SET', chk: () => speedsSet() },
                { c: 'BARO REF', r: (s, f) => baroVal(f) + ' SET', w: 'BOTH', chk: (s, f) => baroChk(f) }
            ]
        },
        {
            id: 'bstart', title: 'BEFORE START', items: [
                { c: 'WINDOWS / DOORS', r: 'CLOSED', w: 'BOTH' },
                { c: 'BEACON', r: 'ON', chk: (s) => lt(s, 'beacon', 'ON') },
                { c: 'THR LEVERS', r: 'IDLE', chk: () => bothDet('IDLE') },
                { c: 'PARKING BRAKE', r: (s, f) => `${f.parkBrk ? 'ON' : 'OFF'} (AS RQRD)`, chk: () => true }
            ]
        },
        {
            id: 'astart', title: 'AFTER START', items: [
                { c: 'ANTI ICE', r: (s) => `${s.pb.eai1 || s.pb.eai2 || s.pb.wai ? 'ON' : 'OFF'} (AS RQRD)`, chk: () => true },
                { c: 'ECAM STATUS', r: 'CHECKED', chk: () => ev('stsEng') || noSts() },
                { c: 'PITCH TRIM', r: '___ %' },
                { c: 'RUDDER TRIM', r: 'ZERO' }
            ]
        },
        {
            id: 'taxi', title: 'TAXI', items: [
                { c: 'FLIGHT CONTROLS', r: 'CHECKED', w: 'BOTH', chk: () => ev('fctl') || undefined },
                { c: 'FLIGHT INSTRUMENTS', r: 'CHECKED', w: 'BOTH' },
                { c: 'BRIEFING', r: 'CONFIRMED' },
                { c: 'FLAP SETTING', r: (s, f) => 'CONF ' + flapTxt(f.flapLever), w: 'BOTH', chk: () => flapsForTo() },
                { c: 'V1, VR, V2 / FLX TEMP', r: () => { const d = MD(); return num(d.v1) ? `${d.v1}, ${d.vr}, ${d.v2} / ${num(d.flex) ? d.flex + '°' : 'TOGA'}` : '___'; }, w: 'BOTH', chk: () => speedsSet() },
                { c: 'ATC', r: 'SET' },
                { c: 'ECAM MEMO', r: 'T.O NO BLUE', chk: () => toMemoOk() }
            ]
        },
        {
            id: 'lineup', title: 'LINE-UP', items: [
                { c: 'TAKEOFF RWY', r: () => { try { return A.fcu.api.runway().rwy; } catch (e) { return '___'; } }, w: 'BOTH' },
                { c: 'CABIN CREW', r: 'ADVISED' },
                { c: 'TCAS', r: 'TA OR TA/RA' },
                { c: 'ENG MODE SEL', r: (s) => `${s.sel.mode} (AS RQRD)`, chk: () => true },
                { c: 'PACKS', r: (s) => `${s.pb.pack1 && s.pb.pack2 ? 'ON' : 'OFF'} (AS RQRD)`, chk: () => true }
            ]
        },
        {
            id: 'appr', title: 'APPROACH', items: [
                { c: 'BRIEFING', r: 'CONFIRMED' },
                { c: 'ECAM STATUS', r: 'CHECKED', chk: () => ev('stsAir') || noSts() || undefined },
                { c: 'SEAT BELTS', r: 'ON', chk: (s) => lt(s, 'seat', 'ON') },
                { c: 'BARO REF', r: (s, f) => baroVal(f) + ' SET', w: 'BOTH', chk: (s, f) => baroChk(f) },
                { c: 'MINIMUM', r: (s, f) => (hasDh(f) ? `DH ${f.dh}` : num(f.mda) ? `MDA ${f.mda}` : '___') + ' SET', chk: (s, f) => hasMin(f) },
                { c: 'ENG MODE SEL', r: (s) => `${s.sel.mode} (AS RQRD)`, chk: () => true }
            ]
        },
        {
            id: 'ldg', title: 'LANDING', items: [
                { c: 'CABIN CREW', r: 'ADVISED' },
                { c: 'A/THR', r: 'SPEED / OFF', chk: (s, f) => !f.athr || f.athrMode === 'SPEED' },
                { c: 'AUTO BRAKE', r: (s, f) => `${f.autoBrk || 'OFF'} (AS RQRD)`, chk: () => true },
                { c: 'ECAM MEMO', r: 'LDG NO BLUE', chk: () => ldgMemoOk() }
            ]
        },
        {
            id: 'aldg', title: 'AFTER LANDING', items: [
                { c: 'FLAPS', r: 'RETRACTED', chk: (s, f) => f.flapLever === 0 },
                { c: 'SPOILERS', r: 'DISARMED', chk: (s, f) => !f.spdArm },
                { c: 'APU', r: (s) => `${s.apu.s === 'run' ? 'AVAIL' : s.apu.s === 'start' ? 'START' : 'OFF'} (AS RQRD)`, chk: () => true },
                { c: 'RADAR', r: 'OFF' },
                { c: 'PRED W/S', r: 'OFF' }
            ]
        },
        {
            id: 'park', title: 'PARKING', items: [
                { c: 'APU BLEED', r: (s) => `${s.pb.apubleed ? 'ON' : 'OFF'} (AS RQRD)`, chk: () => true },
                { c: 'ENGINES', r: 'OFF', chk: (s) => lt(s, 'm1', 'OFF') && lt(s, 'm2', 'OFF') },
                { c: 'SEAT BELTS', r: 'OFF', chk: (s) => lt(s, 'seat', 'OFF') },
                { c: 'EXT LT', r: 'AS RQRD', chk: () => true },
                { c: 'FUEL PUMPS', r: 'OFF', chk: (s) => fuelPumps.every((k) => !s.pb[k]) },
                { c: 'PARK BRK & CHOCKS', r: (s, f) => `${f.parkBrk ? 'ON' : 'OFF'} (AS RQRD)`, chk: () => true }
            ]
        },
        {
            id: 'secure', title: 'SECURING THE AIRCRAFT', items: [
                { c: 'OXYGEN', r: 'OFF', chk: (s) => !s.pb.oxy },
                { c: 'EMER EXIT LT', r: 'OFF', chk: (s) => lt(s, 'emer', 'OFF') },
                { c: 'EFB', r: 'OFF' },
                { c: 'BATTERIES', r: 'OFF', chk: (s) => !s.pb.bat1 && !s.pb.bat2 }
            ]
        }
    ];
    // 「線上」／「線下」：BEFORE TAKEOFF 的線上部分在 TAXI 流程後做，線下在 LINE-UP；bto2＝同一張表的線下
    const clIdx = (id) => { const i = CLS.findIndex((c) => c.id === id); return i < 0 ? 0 : i; };

    // ---------- 頂板「暗艙」掃描（flow scan grader）----------
    // 1. 每個頂板按鈕：亮白燈、琥珀燈或紅燈＝不在正常位置（只允許發動機沒在轉時的 GEN FAULT；綠色 AVAIL、藍色 ON 是正常的暫時狀態）
    // 2. 選擇開關、旋鈕、亮藍燈但應該關的按鈕、護蓋：照掃描時機（point）比對 FCOM 的正常位置
    const POINTS = {
        prep: { t: 'COCKPIT PREPARATION 完成（開車前）', sub: 'PRO-NOR-SOP-06' },
        start: { t: 'AFTER START 完成（滑行前）', sub: 'PRO-NOR-SOP-09' },
        crz: { t: 'CRUISE（巡航）', sub: 'PRO-NOR-SOP-15' }
    };
    const NAMES = {
        fL1: 'L TK PUMP 1', fL2: 'L TK PUMP 2', fR1: 'R TK PUMP 1', fR2: 'R TK PUMP 2', fC1: 'CTR TK L XFR', fC2: 'CTR TK R XFR', fuelMode: 'FUEL MODE SEL', xfeed: 'FUEL X FEED',
        bat1: 'BAT 1', bat2: 'BAT 2', ptu: 'HYD PTU', hydBlue: 'BLUE ELEC PUMP', hydYel: 'YELLOW ELEC PUMP', hydEng1: 'ENG 1 PUMP', hydEng2: 'ENG 2 PUMP',
        probe: 'PROBE/WINDOW HEAT', wai: 'WING ANTI ICE', eai1: 'ENG 1 ANTI ICE', eai2: 'ENG 2 ANTI ICE', manStart1: 'MAN START 1', manStart2: 'MAN START 2',
        apumaster: 'APU MASTER SW', apustart: 'APU START', apubleed: 'APU BLEED', apugen: 'APU GEN', ext: 'EXT PWR', cargoHot: 'CARGO HOT AIR', hotAir: 'AIR COND HOT AIR',
        gpwsSys: 'GPWS SYS', gpwsTerr: 'GPWS TERR', gpwsGs: 'GPWS G/S MODE', gpwsFlap: 'GPWS FLAP MODE', gpwsLdg: 'GPWS LDG FLAP 3', oxy: 'OXY CREW SUPPLY', paxOxy: 'OXY PASSENGER',
        rcdr: 'RCDR GND CTL', emerLt: 'EMER EXIT LT', ram: 'RAM AIR', ditch: 'DITCHING', evacCmd: 'EVAC COMMAND', fire1: 'ENG 1 FIRE', fire2: 'ENG 2 FIRE', fireapu: 'APU FIRE',
        ir1: 'IR 1', ir2: 'IR 2', ir3: 'IR 3', xbleed: 'X BLEED', mode: 'ENG MODE', m1: 'ENG MASTER 1', m2: 'ENG MASTER 2', strobe: 'STROBE', beacon: 'BEACON', wing: 'WING LT',
        navlogo: 'NAV & LOGO', rwyto: 'RWY TURN OFF', landl: 'LAND L', landr: 'LAND R', nose: 'NOSE', seat: 'SEAT BELTS', nosmk: 'NO SMOKING', emer: 'EMER EXIT LT',
        door: 'COCKPIT DOOR', ldgElev: 'LDG ELEV', cabMode: 'CAB PRESS MODE SEL', wipC: 'WIPER (CAPT)', wipF: 'WIPER (F/O)', ann: 'ANN LT', audioIntRad: 'ACP INT/RAD', blower: 'BLOWER', extract: 'EXTRACT', cabFans: 'CAB FANS'
    };
    const PANELS = [
        [/^(ir\d|adr\d)$/, 'ADIRS'], [/^(elac|sec|fac)\d$/, 'FLT CTL'], [/^evac/, 'EVAC'], [/^(emerTest|gen1Line|ratEmer|emerMan)$/, 'EMER ELEC PWR'], [/^gpws/, 'GPWS'], [/^(rcdr|cvr)/, 'RCDR'],
        [/^(hiAlt|maskMan|paxOxy|oxy)$/, 'OXYGEN'], [/^wipC$/, 'WIPER'], [/^door/, 'CKPT DOOR'], [/^(fire|ag)/, 'FIRE'], [/^(hyd|ptu|ratMan)/, 'HYD'], [/^(f[LCR]\d|fuelMode|xfeed)$/, 'FUEL'],
        [/^(bat\d|commercial|galy|acess|bustie|ext|idg\d|gen\d|apugen)$/, 'ELEC'], [/^(flow|temp[CFA]|hotAir|pack\d|bleed\d|ram|apubleed|xbleed)$/, 'AIR COND'], [/^(wai|eai\d)$/, 'ANTI ICE'], [/^probe$/, 'PROBE/WINDOW HEAT'],
        [/^(cabVs|cabMode|ldgElev|ditch)$/, 'CABIN PRESS'], [/^(strobe|beacon|wing|navlogo|rwyto|landl|landr|nose)$/, 'EXT LT'], [/^apu(master|start)$/, 'APU'], [/^(ovhd|iceInd|dome|ann)$/, 'INT LT'],
        [/^(seat|nosmk|emerLt|emer)$/, 'SIGNS'], [/^audio/, 'AUDIO'], [/^(cargo|aftIsol)/, 'CARGO HEAT'], [/^(smoke|disch)/, 'CARGO SMOKE'], [/^(blower|extract|cabFans)$/, 'VENTILATION'],
        [/^manStart/, 'ENG MAN START'], [/^wipF$/, 'WIPER'], [/^(mode|m1|m2)$/, 'ENGINE（中央座）'], [/^call/, 'CALLS']
    ];
    const panelOf = (id) => { const p = PANELS.find(([re]) => re.test(id)); return p ? p[1] : ''; };
    function labelOf(id) {
        if (NAMES[id]) return NAMES[id];
        const r = A.sys.ref && A.sys.ref.pb[id];
        const t = r && r.el.querySelector('.ck-pb-label');
        const txt = t ? t.textContent.replace(/\s+/g, ' ').trim() : '';
        return txt || id;
    }
    // 頂板上的位置（給「由左到右」排序）：照片座標換算後的 style.left／top
    function posOf(node, id) {
        if (!node && id) { const b = document.querySelector(`#overhead [data-id="${id}"]`); node = b && b.closest('.ck-at'); }
        if (!node) return [9, 9e9];
        const x = parseFloat(node.style.left), y = parseFloat(node.style.top);
        if (!isFinite(x)) return [3, 0];
        return [x < 280 ? 0 : x < 870 ? 1 : 2, y * 10000 + x];
    }
    // 明確的期望值：[id, 'pb'|'sel', 期望（值、陣列或函式）, 適用的掃描時機（省略＝全部）, 說明]
    const EXPECT = [
        ['ir1', 'sel', 'NAV'], ['ir2', 'sel', 'NAV'], ['ir3', 'sel', 'NAV'],
        ['xbleed', 'sel', 'AUTO'], ['door', 'sel', 'NORM'], ['ldgElev', 'sel', 'AUTO'], ['cabMode', 'sel', 'AUTO'], ['emer', 'sel', 'ARM'],
        ['wipC', 'sel', 'OFF', 'prep start'], ['wipF', 'sel', 'OFF', 'prep start'], ['ann', 'sel', ['BRT', 'DIM']], ['audioIntRad', 'sel', 'INT', 'prep'],
        ['nosmk', 'sel', ['ON', 'AUTO']], ['seat', 'sel', 'ON', 'start'],
        ['strobe', 'sel', 'AUTO', 'prep start'], ['strobe', 'sel', ['ON', 'AUTO'], 'crz'],
        ['beacon', 'sel', 'OFF', 'prep'], ['beacon', 'sel', 'ON', 'start crz'], ['navlogo', 'sel', ['1', '2'], 'start crz'],
        ['landl', 'sel', 'RETR', 'prep crz'], ['landr', 'sel', 'RETR', 'prep crz'], ['nose', 'sel', 'OFF', 'prep crz'], ['rwyto', 'sel', 'OFF', 'prep crz'],
        ['mode', 'sel', 'NORM', 'prep start'], ['m1', 'sel', 'OFF', 'prep'], ['m2', 'sel', 'OFF', 'prep'], ['m1', 'sel', 'ON', 'start crz'], ['m2', 'sel', 'ON', 'start crz'],
        ['fire1', 'pb', false], ['fire2', 'pb', false], ['fireapu', 'pb', false], ['xfeed', 'pb', false], ['hydYel', 'pb', false], ['ram', 'pb', false], ['ditch', 'pb', false],
        ['manStart1', 'pb', false], ['manStart2', 'pb', false], ['probe', 'pb', false, 'prep start'], ['rcdr', 'pb', true, 'prep'],
        ['apubleed', 'pb', false, 'start crz'], ['apumaster', 'pb', false, 'crz'], ['bat1', 'pb', true], ['bat2', 'pb', true]
    ];
    const show = (v) => (v === true ? 'ON' : v === false ? 'OFF' : String(v));
    const pbShow = (id, v) => {
        // 按鈕「按下」的意思照按鈕種類：預設按下的（OFF 燈那種）＝ON／AUTO，預設放開的＝ON
        if (/^(fire|ag)/.test(id)) return v ? 'PUSHED' : 'IN';
        if (/^probe$/.test(id)) return v ? 'ON' : 'AUTO';
        return v ? 'ON' : 'OFF';
    };
    let scanCache = { key: '', st: null, list: [] };
    function scanList(point) {
        const s = S();
        if (!s || !A.sys.ref) return [];
        const ck = point + ':' + s.t;
        if (scanCache.key === ck && scanCache.st === s) return scanCache.list;
        const list = scanNow(point, s);
        scanCache = { key: ck, st: s, list };
        return list;
    }
    function scanNow(point, s) {
        const ref = A.sys.ref;
        const out = [];
        const seen = {};
        const run = (i) => s.eng[i].s === 'run';
        for (const id in ref.pb) {
            const x = ref.pb[id];
            if (typeof x.lt !== 'function') continue;
            if (/^(call|fireTest|smokeTest|cvrTest|emerTest)/.test(id)) continue;
            let r;
            try { r = x.lt(s).slice(); } catch (e) { continue; }
            if (A.fault && A.fault.lit && A.fault.lit(id)) r[0] = true;
            [[x.top, r[0]], [x.bot, r[1]]].forEach(([ann, on]) => {
                if (!ann || !on) return;
                const c = ann.dataset.c;
                if (!['white', 'amber', 'red'].includes(c)) return;
                const word = (ann.querySelector('.ck-ann-lit') || ann).textContent;
                // GEN FAULT：發動機沒在轉時是正常的（FCOM 允許的唯一琥珀燈）
                if (/^gen[12]$/.test(id) && c === 'amber' && !run(Number(id[3]) - 1)) return;
                seen[id] = true;
                out.push({ id, light: true, panel: panelOf(id), label: labelOf(id), now: `${word} LT ON`, want: 'DARK (LT OFF)', col: c, pos: posOf(x.el),
                    h: c === 'white' ? '白燈表示按鈕不在正常位置（例如 OFF、MAN、ALTN、OVRD），按一下讓它回到正常位置。' : '琥珀色／紅色燈＝故障或不正常，查 ECAM。' });
            });
        }
        EXPECT.forEach(([id, kind, want, pts, h]) => {
            if (pts && !pts.split(' ').includes(point)) return;
            if (seen[id]) return;
            const now = kind === 'pb' ? !!s.pb[id] : s.sel[id];
            if (now === undefined) return;
            const ok = Array.isArray(want) ? want.includes(now) : now === want;
            if (ok) return;
            seen[id] = true;
            const node = kind === 'pb' ? ref.pb[id] && ref.pb[id].el : (ref.sel[id] || ref.tg[id] || {}).el;
            out.push({ id, panel: panelOf(id), label: labelOf(id), now: kind === 'pb' ? pbShow(id, now) : show(now),
                want: Array.isArray(want) ? want.join(' / ') : kind === 'pb' ? pbShow(id, want) : show(want), pos: posOf(node, id), h: h || '' });
        });
        // 護蓋：沒按下的按鈕護蓋要蓋好
        for (const id in ref.guard) {
            if (seen[id] || s.pb[id] || !ref.guard[id].isOpen()) continue;
            out.push({ id, panel: panelOf(id), label: labelOf(id), now: 'GUARD OPEN', want: 'GUARDED', pos: posOf(ref.pb[id] && ref.pb[id].el), h: '有護蓋的按鈕平常要蓋好，免得誤按。' });
        }
        out.sort((a, b) => a.pos[0] - b.pos[0] || a.pos[1] - b.pos[1]);
        return out;
    }
    sop.scan = (point) => scanList(point || ui.scanPoint);

    // ---------- 每一項的狀態 ----------
    // 'ok' 相符、'bad' 不符、'na' 不適用、'man' 待確認（感測不到）、'conf' 使用者確認過
    function itemState(fl, i) {
        const it = fl.items[i];
        const key = fl.id + ':' + i;
        const s = S(), f = F();
        let v;
        if (it.c) { try { v = it.c(s, f); } catch (e) { v = undefined; } }
        if (v === true) return 'ok';
        if (v === false) return 'bad';
        if (v === null) return 'na';
        return R.conf[key] ? 'conf' : 'man';
    }
    function flowStates(fi) {
        const fl = FLOWS[fi];
        if (R.snap[fl.id]) return R.snap[fl.id].st;
        return fl.items.map((x, i) => itemState(fl, i));
    }
    const doneSt = (st) => st === 'ok' || st === 'conf' || st === 'na';
    function flowDone(id) {
        const i = flowIdx(id);
        if (i < 0) return false;
        return !!R.snap[id] || flowStates(i).every(doneSt);
    }
    sop.flowDone = flowDone;

    function clStates(ci) {
        const cl = CLS[ci];
        const s = S(), f = F();
        return cl.items.map((it, i) => {
            if (R.clConf[cl.id + ':' + i]) return 'conf';
            let v;
            if (it.chk) { try { v = it.chk(s, f); } catch (e) { v = undefined; } }
            if (v === true) return 'ok';
            if (v === false) return 'bad';
            return 'man';
        });
    }
    // 目前項目；有「線」的檢查表做完線上的部分就停在線上（atLine），要使用者按「繼續線下」才往下
    function clPos(ci) {
        const cl = CLS[ci];
        const st = clStates(ci);
        let cur = st.findIndex((x) => !doneSt(x));
        const lineAt = cl.items.findIndex((x) => x.line);
        const upDone = lineAt > 0 && st.slice(0, lineAt).every(doneSt);
        const atLine = upDone && !R.clLine[cl.id];
        if (atLine) cur = -1;
        return { st, cur, lineAt, atLine };
    }
    const resp = (it) => { const s = S(), f = F(); try { return typeof it.r === 'function' ? it.r(s, f) : it.r; } catch (e) { return '___'; } };

    // ---------- 事件和看過的頁面 ----------
    function noteBtn(id) {
        if (!id) return;
        mark('btn:' + id);
    }
    let hooked = false;
    function hook() {
        if (hooked) return;
        if (!A.fault || !A.fault.ecp || !A.sys) return;
        hooked = true;
        const e = A.fault.ecp;
        const wrap = (name, fn) => { const o = e[name]; if (typeof o !== 'function') return; e[name] = function (...a) { try { fn(...a); } catch (x) { /* 只是記錄 */ } return o.apply(this, a); }; };
        wrap('rcl', (long) => { mark('rcl'); if (long) mark('rclLong'); });
        wrap('sts', () => {
            mark('sts');
            const run = A.sys.enginesRunning();
            const fa = F();
            if (run === 2 && fa.phase !== 'AIR') mark('stsEng');
            if (fa.phase === 'AIR') mark('stsAir');
            if (run === 0 && R.ev.airborne !== undefined) mark('stsPark');
        });
        wrap('toConfig', () => mark('toCfgPress'));
        // 自動測試用的 sys.press 也記一下（頂板的按鈕直接呼叫內部的 press，靠下面的點擊監聽）
        const op = A.sys.press;
        if (typeof op === 'function') A.sys.press = function (id) { noteBtn(id); return op.apply(this, arguments); };
        const ov = document.getElementById('overhead');
        (ov || document).addEventListener('click', (ev2) => {
            const b = ev2.target && ev2.target.closest && ev2.target.closest('.ck-pb-btn[data-id]');
            if (b) noteBtn(b.dataset.id);
        }, true);
    }

    function observe() {
        const s = S(), f = F();
        if (!s) return;
        // 換情境：sys.state 是新的物件
        if (R.st !== s) {
            const keepRead = ui.read;
            R = freshRun();
            R.st = s;
            ui.read = keepRead;
            const scn = f.scenario || 'cruise';
            ui.flow = flowIdx(scn === 'cold' ? 'ext' : scn === 'ils' ? 'appr' : 'crz');
            ui.cl = clIdx(scn === 'cold' ? 'cprep' : 'appr');
            if (scn !== 'cold') mark('airborne');
            lastHtml = {};
        }
        // 電池電壓檢查：兩個 BAT 都關著時電壓都高於 25.5 V
        if (!s.pb.bat1 && !s.pb.bat2 && volts(0) > 25.5 && volts(1) > 25.5) mark('batCheck');
        // 充電循環：有交流電時 BAT 從關變開
        const bats = !!(s.pb.bat1 && s.pb.bat2);
        if (R.prevBat !== null && !R.prevBat && bats && (s.buses.ac1 || s.buses.ac2)) mark('batCycle');
        R.prevBat = bats;
        if (s.sel.ann === 'TEST') mark('annTest');
        // SD 頁（有電、SD 亮著才算看過）
        if (A.ecam && A.ecam.page && s.buses.dcbat && A.sys.dispPower('sd')) {
            const p = A.ecam.page();
            if (p) mark('sd:' + p);
            if (p === 'F/CTL' && A.sys.enginesRunning() === 2) mark('fctl');
        }
        // MCDU 頁
        const m = MS();
        if (m.page && A.sys.dispPower('mcdu1')) {
            mark('mcdu:' + m.page);
            if (m.page === 'INIT' && m.sub === 1) mark('mcdu:INITB');
            if (m.page === 'PERF') {
                let p = m.perf;
                if (!p) { try { const ph = A.fcu.api.phase(); p = ph === 'PREFLIGHT' || ph === 'DONE' ? 'TAKE OFF' : ph; } catch (e) { p = ''; } }
                mark('mcdu:PERF:' + p);
            }
        }
        const v = A.fault && A.fault.ecp ? A.fault.ecp.view() : null;
        if (v && v.toNormal) mark('toNormal');
        if (f.phase === 'AIR') mark('airborne');
        if (f.phase === 'ROLL' && R.tdAb === undefined) R.tdAb = f.autoBrk;
        if (f.phase === 'AIR' && R.tdAb !== undefined) R.tdAb = undefined;
        if (R.apuAtTo === undefined && (ev('toThr') || f.phase === 'TO')) R.apuAtTo = s.apu.s === 'run' || !!s.pb.apubleed;
        // 所有流程的判斷都跑一次：裡面的 latch 才會在沒顯示的時候也記下來
        // （頂板掃描那一項沒有 latch，又要掃整片頂板：只在顯示時才算）
        FLOWS.forEach((fl) => { if (!R.snap[fl.id]) fl.items.forEach((x, i) => { if (!x.scan) itemState(fl, i); }); });
    }

    // ---------- 畫面 ----------
    let host = null, body = null;
    let lastHtml = {};
    const tut = () => !A.realistic;
    const WHO = { PF: 'PF', PM: 'PM', CM1: 'CM1', CM2: 'CM2', BOTH: 'BOTH', 'PF-PM': 'PF/PM', 'PM-PF': 'PM→PF' };
    const ST_TXT = { ok: '相符', bad: '不符', na: '不適用', man: '待確認', conf: '已確認' };

    function dotsLine(a, b) { return `<span class="sop-ch">${esc(a)}</span><span class="sop-dots" aria-hidden="true"></span><span class="sop-rs">${esc(b)}</span>`; }

    function flowHtml() {
        const fi = ui.flow;
        const fl = FLOWS[fi];
        const st = flowStates(fi);
        const frozen = !!R.snap[fl.id];
        const s = S(), f = F();
        const nDone = st.filter(doneSt).length;
        let h = '<div class="sop-chips" role="tablist" aria-label="SOP 流程">';
        FLOWS.forEach((x, i) => {
            const d = !!R.snap[x.id];
            h += `<button type="button" class="sop-chip${i === fi ? ' on' : ''}${d ? ' done' : ''}" data-act="flow" data-i="${i}" role="tab" aria-selected="${i === fi}">${d ? '<span class="sop-tk" aria-hidden="true"></span>' : ''}${i + 1}. ${esc(x.title)}</button>`;
        });
        h += '</div>';
        h += `<div class="sop-head"><div><h3 class="sop-title">${esc(fl.title)}</h3><p class="sop-code caption-5">${esc(fl.code)} · ${nDone}/${st.length}${frozen ? ' · 已完成（凍結在完成時的狀態）' : ''}</p></div><div class="sop-btns">`;
        if (frozen) h += '<button type="button" class="sop-btn" data-act="reopen">重新檢查</button>';
        else h += `<button type="button" class="sop-btn sop-pri" data-act="done">${st.every(doneSt) ? '完成，下一個' : '標記完成，下一個'}</button>`;
        h += '</div></div>';
        if (tut() && fl.h) h += `<p class="sop-intro caption-5">${esc(fl.h)}</p>`;
        h += '<ul class="sop-list">';
        fl.items.forEach((it, i) => {
            const k = st[i];
            const manual = !it.c || k === 'man' || k === 'conf';
            let val = '';
            if (it.val) { try { val = it.val(s, f); } catch (e) { val = ''; } }
            const tap = manual && !frozen;
            const tag = tap || it.scan ? 'button' : 'div';
            const attr = it.scan ? ' type="button" data-act="goscan"' : tap ? ` type="button" data-act="conf" data-i="${i}" aria-pressed="${k === 'conf'}"` : '';
            h += `<li class="sop-it st-${k}${it.asrq ? ' asrq' : ''}"><${tag} class="sop-row"${attr}>` +
                `<span class="sop-mk" aria-hidden="true"></span><span class="sr-only">${ST_TXT[k]}：</span>` +
                `<span class="sop-tx">${dotsLine(it.t, it.v)}</span>` +
                `<span class="sop-who">${esc(WHO[it.w] || it.w || '')}</span>` +
                `</${tag}>`;
            const sub = [];
            if (val) sub.push(`<span class="sop-val">${esc(val)}</span>`);
            if (manual) sub.push(`<span class="sop-man">${k === 'conf' ? '使用者確認' : '模擬感測不到：點一下確認'}</span>`);
            if (tut() && it.h) sub.push(`<span class="sop-hint">${esc(it.h)}</span>`);
            if (sub.length) h += `<p class="sop-sub caption-5">${sub.join('')}</p>`;
            h += '</li>';
        });
        h += '</ul>';
        if (fl.cl) {
            const c = CLS[clIdx(fl.cl)];
            h += `<p class="sop-next"><button type="button" class="sop-btn" data-act="gocl" data-cl="${fl.cl}">接著做 ${esc(c.title)} 檢查表</button></p>`;
        }
        return h;
    }

    function clHtml() {
        const ci = ui.cl;
        const cl = CLS[ci];
        const { st, cur, lineAt, atLine } = clPos(ci);
        let h = '<div class="sop-chips" role="tablist" aria-label="檢查表">';
        CLS.forEach((x, i) => {
            const d = clStates(i).every(doneSt);
            h += `<button type="button" class="sop-chip${i === ci ? ' on' : ''}${d ? ' done' : ''}" data-act="cl" data-i="${i}" role="tab" aria-selected="${i === ci}">${d ? '<span class="sop-tk" aria-hidden="true"></span>' : ''}${esc(x.title)}</button>`;
        });
        h += '</div>';
        const upDone = lineAt > 0 && st.slice(0, lineAt).every(doneSt);
        const allDone = cur < 0 && !atLine;
        h += `<div class="sop-head"><div><h3 class="sop-title">${esc(cl.title)} C/L</h3><p class="sop-code caption-5">${allDone ? `${esc(cl.title)} CHECKLIST COMPLETE` : lineAt > 0 && upDone ? `${esc(cl.title)} CHECKLIST COMPLETE DOWN TO THE LINE` : `${st.filter(doneSt).length}/${st.length}`}</p></div><div class="sop-btns">` +
            `<button type="button" class="sop-btn sop-pri" data-act="checked"${allDone ? ' disabled' : ''}>${atLine ? '繼續線下' : 'CHECKED'}</button>` +
            `<button type="button" class="sop-btn" data-act="clreset">重來</button>` +
            `<label class="sop-say"><input type="checkbox" data-act="read"${ui.read ? ' checked' : ''}${A.snd && A.snd.speechSupported ? '' : ' disabled'}> 朗讀</label></div></div>`;
        if (tut()) h += `<p class="sop-intro caption-5">PM 唸挑戰（左邊），PF 回答（右邊）。模擬能驗證的項目狀態對了會自動打勾；其他項目確認後按 CHECKED（或點那一行）。狀態不對的項目按 CHECKED 不會過。${lineAt > 0 ? '線上的項目在滑行時做，線下的項目等進跑道前（LINE-UP）再做。' : ''}</p>`;
        h += '<ol class="sop-list sop-cl">';
        cl.items.forEach((it, i) => {
            if (i === lineAt && lineAt > 0) h += '<li class="sop-line" aria-label="線下項目"><span>— — —</span></li>';
            const k = st[i];
            h += `<li class="sop-it st-${k}${i === cur ? ' cur' : ''}"${i === cur ? ' aria-current="step"' : ''}><button type="button" class="sop-row" data-act="clitem" data-i="${i}">` +
                `<span class="sop-mk" aria-hidden="true"></span><span class="sr-only">${ST_TXT[k]}：</span><span class="sop-tx">${dotsLine(it.c, resp(it))}</span><span class="sop-who">${esc(WHO[it.w] || '')}</span></button>`;
            if (k === 'bad' && i === cur && tut()) h += '<p class="sop-sub caption-5"><span class="sop-hint">狀態和回答不符，先改好再確認。</span></p>';
            h += '</li>';
        });
        h += '</ol>';
        return h;
    }

    function scanHtml() {
        let h = '<div class="sop-scan-ctl"><label class="caption-1">掃描時機 <select data-act="point">';
        for (const k in POINTS) h += `<option value="${k}"${k === ui.scanPoint ? ' selected' : ''}>${esc(POINTS[k].t)}</option>`;
        h += '</select></label><button type="button" class="sop-btn sop-pri" data-act="scan">掃描頂板</button></div>';
        if (tut()) h += '<p class="sop-intro caption-5">暗艙原則：正常位置時頂板按鈕都不亮。這裡列出亮白燈／琥珀燈的按鈕、不在 FCOM 正常位置的開關和沒蓋好的護蓋（頂板由左到右、由上到下）。</p>';
        const r = R.scan;
        if (!r) return h + '<p class="sop-empty caption-5">還沒掃描。</p>';
        h += `<p class="sop-code caption-5">${esc(POINTS[r.point].t)} · ${esc(POINTS[r.point].sub)} · 模擬時間 ${Math.round(r.t)} 秒</p>`;
        if (!r.list.length) return h + '<p class="sop-clean">頂板在正常位置（暗艙），沒有偏差。</p>';
        h += `<p class="sop-bad-n">${r.list.length} 個偏差</p><ul class="sop-list sop-scan">`;
        r.list.forEach((d) => {
            h += `<li class="sop-it st-bad"><div class="sop-row"><span class="sop-mk" aria-hidden="true"></span><span class="sop-tx"><span class="sop-pn">${esc(d.panel)}</span> ${dotsLine(d.label, d.want)}</span><span class="sop-who sop-now">${esc(d.now)}</span></div>` +
                (tut() && d.h ? `<p class="sop-sub caption-5"><span class="sop-hint">${esc(d.h)}</span></p>` : '') + '</li>';
        });
        return h + '</ul>';
    }

    function render(force) {
        if (!body || !S()) return;
        const html = ui.tab === 'flow' ? flowHtml() : ui.tab === 'cl' ? clHtml() : scanHtml();
        const key = ui.tab + (A.realistic ? 'R' : 'T');
        if (lastHtml[key] !== html || lastHtml.tab !== key) {
            // 保留捲動位置（流程按鈕列）和鍵盤焦點（重建後找回同一個按鈕）
            const chips = body.querySelector('.sop-chips');
            const sl = chips ? chips.scrollLeft : 0;
            const fe = document.activeElement;
            let fsel = '';
            if (fe && fe !== body && body.contains(fe) && fe.dataset && fe.dataset.act) {
                fsel = `[data-act="${fe.dataset.act}"]`;
                if (fe.dataset.i !== undefined) fsel += `[data-i="${fe.dataset.i}"]`;
                if (fe.dataset.cl !== undefined) fsel += `[data-cl="${fe.dataset.cl}"]`;
            }
            body.innerHTML = html;
            lastHtml[key] = html; lastHtml.tab = key;
            if (fsel) { const nf = body.querySelector(fsel); if (nf) nf.focus({ preventScroll: true }); }
            const c2 = body.querySelector('.sop-chips');
            if (c2) c2.scrollLeft = sl;
        }
        if (force) {
            // 換了流程／檢查表：選中的按鈕捲進看得到的範圍
            const c2 = body.querySelector('.sop-chips');
            const on = c2 && c2.querySelector('.on');
            if (on) {
                const a = on.getBoundingClientRect(), b = c2.getBoundingClientRect();
                if (a.left < b.left || a.right > b.right) c2.scrollLeft += a.left - b.left - 8;
            }
        }
        host.querySelectorAll('.sop-tab').forEach((b) => {
            const on = b.dataset.tab === ui.tab;
            b.setAttribute('aria-selected', String(on));
            b.tabIndex = on ? 0 : -1;
        });
    }

    // ---------- 朗讀（用 a320-snd.js 的語音佇列）----------
    function say(text) {
        if (!ui.read || !A.snd || typeof A.snd.say !== 'function') return;
        if (text === R.lastSay) return;
        R.lastSay = text;
        A.snd.say(text);
    }
    // 檢查表：目前項目換了就唸挑戰；全部完成時唸 COMPLETE
    function clVoice() {
        if (ui.tab !== 'cl' || !ui.read) return;
        const cl = CLS[ui.cl];
        const { cur, atLine } = clPos(ui.cl);
        if (atLine) {
            if (!R.clSaid[cl.id + ':line']) { R.clSaid[cl.id + ':line'] = true; say(`${cl.title} checklist complete down to the line`); }
            return;
        }
        if (cur < 0) { if (!R.clDone[cl.id]) { R.clDone[cl.id] = true; say(`${cl.title} checklist complete`); } return; }
        const k = cl.id + ':' + cur;
        if (!R.clSaid[k]) { R.clSaid[k] = true; say(cl.items[cur].c.replace(/\//g, ' ')); }
    }

    function confirmCl(i) {
        const cl = CLS[ui.cl];
        const { st, cur, atLine } = clPos(ui.cl);
        if (i === undefined) {
            // 停在線上：CHECKED（繼續線下）開始線下的項目
            if (atLine) { R.clLine[cl.id] = true; return; }
            i = cur;
        }
        if (i < 0) return;
        const k = st[i];
        if (k === 'bad') {
            A.toast(`${cl.items[i].c}：狀態和「${resp(cl.items[i])}」不符，先改好。`);
            return;
        }
        if (k === 'conf') { delete R.clConf[cl.id + ':' + i]; R.clDone[cl.id] = false; return; }
        R.clConf[cl.id + ':' + i] = true;
        if (ui.read) { R.lastSay = ''; say(String(resp(cl.items[i])).replace(/\//g, ' ')); }
    }

    function onClick(e) {
        const t = e.target.closest('[data-act]');
        if (!t || !host.contains(t)) return;
        const act = t.dataset.act;
        const i = Number(t.dataset.i);
        if (act === 'flow') ui.flow = i;
        else if (act === 'conf') {
            const fl = FLOWS[ui.flow];
            const k = fl.id + ':' + i;
            if (R.conf[k]) delete R.conf[k]; else R.conf[k] = true;
        } else if (act === 'goscan') { ui.tab = 'scan'; ui.scanPoint = 'prep'; doScan(); }
        else if (act === 'done') {
            const fl = FLOWS[ui.flow];
            R.snap[fl.id] = { st: fl.items.map((x, j) => itemState(fl, j)) };
            // COCKPIT PREPARATION 完成：順便做一次頂板掃描
            if (fl.id === 'prep') { ui.scanPoint = 'prep'; R.scan = { point: 'prep', t: S().t, list: scanList('prep') }; }
            if (fl.id === 'after') { R.scan = { point: 'start', t: S().t, list: scanList('start') }; }
            if (ui.flow < FLOWS.length - 1) ui.flow++;
        } else if (act === 'reopen') delete R.snap[FLOWS[ui.flow].id];
        else if (act === 'gocl') { ui.tab = 'cl'; ui.cl = clIdx(t.dataset.cl); }
        else if (act === 'cl') ui.cl = i;
        else if (act === 'checked') confirmCl();
        else if (act === 'clitem') confirmCl(i);
        else if (act === 'clreset') {
            const cl = CLS[ui.cl];
            Object.keys(R.clConf).forEach((k) => { if (k.startsWith(cl.id + ':')) delete R.clConf[k]; });
            Object.keys(R.clSaid).forEach((k) => { if (k.startsWith(cl.id + ':')) delete R.clSaid[k]; });
            R.clDone[cl.id] = false; R.clLine[cl.id] = false; R.lastSay = '';
        } else if (act === 'scan') doScan();
        else if (act === 'read') return;
        else return;
        render(true);
    }
    function doScan() { scanCache.key = ''; R.scan = { point: ui.scanPoint, t: S() ? S().t : 0, list: scanList(ui.scanPoint) }; }

    function build() {
        if (host) return;
        hook();
        let slot = document.getElementById('a320-sop-slot');
        if (!slot) {
            // 版面還沒有 SOP 的位置：用舊的「冷艙啟動流程」卡片的位置（換掉它的內容），再不然放在 ECAM 下面
            const old = document.getElementById('steps');
            const card = old && old.closest('.ck-card');
            slot = document.createElement('div');
            slot.id = 'a320-sop-slot';
            if (card) card.replaceWith(slot);
            else {
                const lower = document.querySelector('.ck-lower') || document.querySelector('.ck-wrap') || document.body;
                lower.append(slot);
            }
        }
        host = document.createElement('section');
        host.className = 'sop ck-card';
        host.setAttribute('aria-label', '標準作業程序與檢查表');
        host.innerHTML = '<div class="sop-top"><h2 class="title-4">程序與檢查表 <span class="sop-src caption-5">FCOM PRO-NOR-SOP</span></h2>' +
            '<button type="button" class="sop-btn sop-fold" data-act2="fold" aria-expanded="true">收起</button></div>' +
            '<div class="sop-in"><div class="sop-tabs" role="tablist" aria-label="程序、檢查表、頂板掃描">' +
            '<button type="button" class="sop-tab" role="tab" data-tab="flow">流程（SOP）</button>' +
            '<button type="button" class="sop-tab" role="tab" data-tab="cl">檢查表（C/L）</button>' +
            '<button type="button" class="sop-tab" role="tab" data-tab="scan">頂板掃描</button></div>' +
            '<div class="sop-body" role="tabpanel"></div></div>';
        slot.append(host);
        body = host.querySelector('.sop-body');
        const fold = host.querySelector('.sop-fold');
        try { ui.open = localStorage.getItem('a320-sop-open') !== '0'; } catch (e) { ui.open = true; }
        const setOpen = (o) => {
            ui.open = o;
            host.classList.toggle('closed', !o);
            fold.setAttribute('aria-expanded', String(o));
            fold.textContent = o ? '收起' : '展開';
            try { localStorage.setItem('a320-sop-open', o ? '1' : '0'); } catch (e) { /* 無痕模式 */ }
        };
        setOpen(ui.open);
        fold.addEventListener('click', () => { setOpen(!ui.open); if (ui.open) render(true); });
        host.querySelectorAll('.sop-tab').forEach((b) => b.addEventListener('click', () => { ui.tab = b.dataset.tab; if (ui.tab === 'scan' && !R.scan) doScan(); render(true); }));
        host.querySelector('.sop-tabs').addEventListener('keydown', (e) => {
            const tabs = ['flow', 'cl', 'scan'];
            const k = tabs.indexOf(ui.tab);
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                e.preventDefault();
                ui.tab = tabs[(k + (e.key === 'ArrowRight' ? 1 : 2)) % 3];
                render(true);
                const b = host.querySelector(`.sop-tab[data-tab="${ui.tab}"]`);
                if (b) b.focus();
            }
        });
        body.addEventListener('click', onClick);
        body.addEventListener('change', (e) => {
            const t = e.target;
            if (t.dataset.act === 'read') { ui.read = t.checked; R.lastSay = ''; R.clSaid = {}; render(true); }
            else if (t.dataset.act === 'point') { ui.scanPoint = t.value; doScan(); render(true); }
        });
        sop.tick(true);
    }

    let lastReal = null;
    // a320-ecam.js 的 render 每 0.1 秒呼叫一次
    sop.tick = function (force) {
        if (!host) return;
        if (!S()) return;
        hook();
        observe();
        const rf = A.realistic !== lastReal;
        lastReal = A.realistic;
        clVoice();
        if (!ui.open && !force) return;
        render(force || rf);
    };

    // 給自動測試
    sop.FLOWS = FLOWS;
    sop.CLS = CLS;
    sop.ui = ui;
    sop.state = () => R;
    sop.flowStates = (id) => flowStates(typeof id === 'number' ? id : flowIdx(id));
    sop.clStates = (id) => clStates(typeof id === 'number' ? id : clIdx(id));
    sop.confirmFlowItem = (id, i) => { const fl = FLOWS[flowIdx(id)]; R.conf[fl.id + ':' + i] = true; };
    sop.confirmAllManual = (id) => { const fi = flowIdx(id); const st = flowStates(fi); st.forEach((k, i) => { if (k === 'man') R.conf[FLOWS[fi].id + ':' + i] = true; }); };
    sop.show = (tab, idx) => { ui.tab = tab; if (tab === 'flow' && idx !== undefined) ui.flow = typeof idx === 'number' ? idx : flowIdx(idx); if (tab === 'cl' && idx !== undefined) ui.cl = typeof idx === 'number' ? idx : clIdx(idx); render(true); };
    sop.build = build;

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
    else build();
})(window);
