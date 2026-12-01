// A320 頁入口：分頁、情境、模擬速度、主迴圈。
(function (root) {
    'use strict';

    const A = root.A320;
    const $ = (id) => document.getElementById(id);
    const ALWAYS = { always: true };   // 模擬器設定的訊息：擬真模式也顯示

    let speed = 1;
    let scenario = 'cruise';
    let last = 0;
    let slowAcc = 0;

    const INTRO = {
        cruise: '巡航：FL350、M.78，AP1 和 A/THR 已接上，沿航線飛。試試把 ALT 轉到 10000，再拉出旋鈕。',
        ils: '進場：離地約 3000 呎，正從側面切入最後進場航道。按 APPR（ILS 會同時武裝 LOC 和 G/S），讓飛機自己截獲。右邊可以換跑道、天氣、風和故障。',
        cold: '冷艙：電池關閉，所有燈都是暗的。照程序面板一步一步開，到「頂板」分頁操作。'
    };

    function applyScenario(name, quiet) {
        scenario = name;
        A.sys.apply(name);
        A.fcu.apply(name);
        if (A.mcdu) A.mcdu.reset(name);
        A.sys.step(0.02);
        A.sys.refresh();
        // 先清掉上一輪的聲音和 FWC／ECP 狀態：ecam.render(true) 會叫 sop.tick(true)，SOP 要看到的是新情境的狀態，
        // 檢查表朗讀的第一句也不能被 snd.reset() 取消
        if (A.snd) A.snd.reset();
        A.fault.reset();
        A.ecam.render(true);
        A.fcu.renderSlow();
        if (!quiet) A.toast(INTRO[name]);
    }

    let lastFrame = 0;
    function frame(ts) {
        lastFrame = performance.now();
        const dt = Math.min(0.1, (ts - last) / 1000 || 0);
        last = ts;
        const sim = dt * speed;
        if (sim > 0) {
            const n = Math.max(1, Math.ceil(sim / 0.05));
            const h = sim / n;
            for (let i = 0; i < n; i++) { A.sys.step(h); A.fcu.step(h); }
        }
        A.fcu.renderFast();
        slowAcc += dt;
        if (slowAcc >= 0.1) {
            slowAcc = 0;
            A.sys.refresh();
            A.fcu.renderSlow();
            if (A.mcdu) A.mcdu.render();
            A.ecam.render();
            if (A.snd) A.snd.update(A.sys.state, A.fcu.state);
            A.fault.tick();
        }
        root.requestAnimationFrame(frame);
    }

    // 分頁（LAY）：駕駛艙／頂板／故障。
    // 桌機：「頂板」是駕駛艙的另一個視角（data-view="oh"：頂板換掉遮光板、PFD／ND 和中央座，ECAM 留在右邊），
    // 手機：頂板是可以滑到的最後一個畫面，「頂板」分頁直接滑過去。「故障」分頁把整個駕駛艙藏起來。
    function setupTabs() {
        const ids = ['Fcu', 'Oh', 'Flt'];
        const tabs = ids.map((n) => $('tab' + n));
        const ck = $('paneFcu');
        const row = $('ckStageRow');
        const show = (i, focus) => {
            // 手機：「頂板」分頁按鈕藏起來了，只是滑到頂板畫面，選中的分頁還是「駕駛艙」
            const sel = L.phone() && i === 1 ? 0 : i;
            tabs.forEach((t, j) => {
                t.setAttribute('aria-selected', String(sel === j));
                t.tabIndex = sel === j ? 0 : -1;
            });
            row.hidden = i === 2;
            $('paneFlt').hidden = i !== 2;
            if (L.phone()) {
                ck.dataset.view = 'fcu';
                if (i === 1) L.goSlide('頂板');
            } else {
                ck.dataset.view = i === 1 ? 'oh' : 'fcu';
                // 頂板原本藏著（沒縮放過）：先讓它照現在的寬度縮好，L.fit() 量到的才是對的高度
                if (i === 1 && A.sys.fitOverhead) A.sys.fitOverhead();
            }
            if (focus) tabs[sel].focus();
            try { localStorage.setItem('a320-tab', String(i)); } catch (e) { /* 無痕模式等情況，忽略 */ }
            L.fit();
        };
        // 方向鍵：手機跳過藏起來的「頂板」
        const next = (i, d) => { let j = i; do { j = (j + d + tabs.length) % tabs.length; } while (L.phone() && j === 1); return j; };
        tabs.forEach((t, i) => {
            t.addEventListener('click', () => show(i));
            t.addEventListener('keydown', (e) => {
                if (e.key === 'ArrowRight') { e.preventDefault(); show(next(i, 1), true); }
                else if (e.key === 'ArrowLeft') { e.preventDefault(); show(next(i, -1), true); }
            });
        });
        let saved = null;
        try { saved = localStorage.getItem('a320-tab'); } catch (e) { saved = null; }
        const params = new URLSearchParams(location.search);
        const want = params.get('tab');
        if (want === 'oh') show(1);
        else if (want === 'flt') show(2);
        else if (saved === '1') show(1);
        else if (saved === '2') show(2);
        return show;
    }

    // ================= 版面（LAY）=================
    // 桌機（≥ 900px 寬）：整個駕駛艙是固定設計尺寸的格線，用 CSS zoom 等比例縮放到剛好塞進視窗（不用捲動）；
    // 手機（< 900px）：遮光板變成黏在上方的迷你 FCU 列，下面是左右滑動的畫面（PFD／ND／ECAM／MCDU／中央座／頂板）。
    const L = (function () {
        const mqPhone = root.matchMedia('(max-width: 899px)');
        const phone = () => mqPhone.matches;
        let slides = null, pager = null, slideEls = [], active = 0, ro = null, pending = null, pendingAt = 0;

        // 等比例縮放：先用 zoom 1 量出設計尺寸，再算出塞得進視窗的倍率
        function fit() {
            const ck = $('paneFcu'), row = $('ckStageRow');
            if (!ck || !row) return;
            if (phone() || row.hidden) {
                ck.style.zoom = '';
                row.classList.remove('ck-docked');
                row.style.removeProperty('--ck-h');
                A.ui.zoom = 1;
                syncHeight();
                A.emit('fit');
                return;
            }
            ck.style.zoom = '1';
            const w = ck.offsetWidth, h = ck.offsetHeight;
            const aside = $('ckAside');
            const docked = root.innerWidth >= 1200;
            row.classList.toggle('ck-docked', docked);
            const sideW = docked && aside ? aside.offsetWidth + 16 : 0;
            const availW = row.clientWidth - sideW;
            const top = row.getBoundingClientRect().top + root.scrollY;
            const availH = root.innerHeight - top - 10;
            const zw = availW / w, zh = availH / h;
            // 高度太矮時不要縮到看不清楚（最小 0.58），寧可讓頁面捲動
            const z = Math.max(0.45, Math.min(1.35, zw, Math.max(zh, 0.58)));
            ck.style.zoom = z.toFixed(4);
            row.style.setProperty('--ck-h', Math.round(h * z) + 'px');
            A.ui.zoom = z;
            // PFD／ND 畫布的像素大小跟著 zoom 重量（容器的版面大小沒變，ResizeObserver 不會通知）
            A.emit('fit');
        }

        // ---------- 手機：左右滑動的畫面 ----------
        function setupSlides() {
            slides = $('ckSlides');
            pager = $('ckPager');
            slideEls = Array.from(slides.querySelectorAll('.ck-sl'));
            slideEls.forEach((s, i) => {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'ck-pg caption-1';
                b.textContent = s.dataset.slide;
                b.addEventListener('click', () => goSlide(i, true));
                pager.append(b);
            });
            let t = 0;
            slides.addEventListener('scroll', () => {
                if (!phone()) return;
                clearTimeout(t);
                t = setTimeout(() => {
                    // 按切換列捲過去的途中不要改目前畫面（平滑捲動會經過中間的畫面）
                    if (pending !== null) {
                        if (Math.abs(slides.scrollLeft - pending * slides.clientWidth) > 2 && performance.now() - pendingAt < 1500) return;
                        pending = null;
                    }
                    const i = Math.round(slides.scrollLeft / Math.max(1, slides.clientWidth));
                    if (i !== active) setActive(i);
                }, 90);
            }, { passive: true });
            if (root.ResizeObserver) { ro = new ResizeObserver(() => syncHeight()); slideEls.forEach((s) => ro.observe(s)); }
            let saved = 0;
            try { saved = parseInt(localStorage.getItem('a320-slide'), 10) || 0; } catch (e) { saved = 0; }
            setActive(Math.max(0, Math.min(slideEls.length - 1, saved)), true);
            // 手機：真的捲到記住的畫面（不然看到的是 PFD，切換列卻標著別的畫面）
            if (phone() && active > 0) slides.scrollLeft = active * slides.clientWidth;
        }
        function setActive(i, noSave) {
            active = i;
            Array.from(pager.children).forEach((b, j) => b.setAttribute('aria-current', j === i ? 'true' : 'false'));
            slideEls.forEach((s, j) => s.classList.toggle('ck-sl-on', j === i));
            if (!noSave) { try { localStorage.setItem('a320-slide', String(i)); } catch (e) { /* 忽略 */ } }
            syncHeight();
            const cur = pager.children[i];
            if (cur && phone() && cur.scrollIntoView) pager.scrollTo({ left: cur.offsetLeft - pager.clientWidth / 2 + cur.offsetWidth / 2, behavior: 'smooth' });
        }
        function goSlide(i, smooth) {
            if (typeof i === 'string') i = slideEls.findIndex((s) => s.dataset.slide === i);
            if (i < 0 || !slides) return;
            setActive(i);
            if (!phone()) return;
            pending = i;
            pendingAt = performance.now();
            const reduce = root.matchMedia('(prefers-reduced-motion: reduce)').matches;
            slides.scrollTo({ left: i * slides.clientWidth, behavior: smooth && !reduce ? 'smooth' : 'auto' });
        }
        // 滑動容器的高度跟著目前的畫面，不然短的畫面下面會留一大片空白
        function syncHeight() {
            if (!slides) return;
            if (!phone()) { slides.style.height = ''; return; }
            const s = slideEls[active];
            if (s) slides.style.height = s.offsetHeight + 'px';
        }

        // EFIS 控制面板：桌機在遮光板上（FCU 左邊），手機搬到 ND 畫面下面
        function placeEfis() {
            const box = $('ckEfisBox');
            if (!box) return;
            const home = phone() ? $('ckEfisHome') : $('ckGs');
            if (!home) return;
            if (phone()) { if (box.parentNode !== home) home.append(box); }
            else if (box.parentNode !== home) home.insertBefore(box, home.querySelector('.ck-glare'));
        }

        function onMode() {
            placeEfis();
            const ck = $('paneFcu');
            const ohTab = $('tabOh');
            if (phone() && ck.dataset.view === 'oh') { ck.dataset.view = 'fcu'; goSlide('頂板'); }
            else if (!phone() && ohTab && ohTab.getAttribute('aria-selected') === 'true') ck.dataset.view = 'oh';
            // 手機的「頂板」分頁按鈕是藏起來的：選中狀態和 Tab 鍵的停點交給「駕駛艙」
            const fcuTab = $('tabFcu');
            if (phone() && ohTab && fcuTab && ohTab.getAttribute('aria-selected') === 'true') {
                ohTab.setAttribute('aria-selected', 'false'); ohTab.tabIndex = -1;
                fcuTab.setAttribute('aria-selected', 'true'); fcuTab.tabIndex = 0;
                if (document.activeElement === ohTab) fcuTab.focus();
            }
            if (phone()) goSlide(active);
            fit();
        }

        function setup() {
            setupSlides();
            placeEfis();
            const onChange = () => onMode();
            if (mqPhone.addEventListener) mqPhone.addEventListener('change', onChange); else mqPhone.addListener(onChange);
            // rAF 在背景分頁可能不會跑，所以再補一次計時器
            let rt = 0;
            root.addEventListener('resize', () => { clearTimeout(rt); fit(); rt = setTimeout(fit, 150); });
            if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit);
            // 手機：畫面切換列黏在迷你 FCU 下面，要知道 FCU 列有多高
            const gs = $('ckGs'), ck = $('paneFcu');
            if (!gs || !ck) return;
            const gsH = () => ck.style.setProperty('--gs-h', gs.offsetHeight + 'px');
            if (root.ResizeObserver) new ResizeObserver(gsH).observe(gs);
            gsH();
        }
        return { phone, fit, goSlide, setup, syncHeight };
    })();
    A.layout = L;   // 除錯和自動測試：A320.layout.fit()、A320.layout.goSlide('ECAM')

    // 遮光板／中央座的零件搬家：引擎 MASTER、ENG MODE 原本由 a320-sys.js 畫在頂板下面，真機在中央座
    function movePedestalParts() {
        const eng = document.querySelector('#overhead .ck-oh-ped');
        const host = $('ckPedEng');
        if (eng && host) host.append(eng);
    }

    // 螢幕亮度旋鈕和「照明與亮度」面板
    function setupLighting() {
        const U = A.ui;
        const ck = $('paneFcu');
        U.applyBrightness();
        document.querySelectorAll('.ck-brt[data-brt]').forEach((h) => h.append(U.brtKnob(h.dataset.brt)));

        // 面板照明（FCOM DSC-33-10-30：OVHD INTEG LT、INTEG LT MAIN PNL & PED、遮光板 INTEG LT、FLOOD LT MAIN PNL、FLOOD LT PED）
        const LIGHTS = [['oh', 'OVHD INTEG LT（頂板字燈）'], ['main', 'INTEG LT MAIN PNL & PED（主面板、中央座字燈）'], ['gs', 'GLARESHIELD INTEG LT（遮光板字燈）'],
            ['fmain', 'FLOOD LT MAIN PNL（主面板泛光燈）'], ['fped', 'FLOOD LT PED（中央座泛光燈）']];
        const lt = { amb: 'day', oh: 0.7, main: 0.7, gs: 0.7, fmain: 0.35, fped: 0.35 };
        // 記住的設定：只收合法的值（壞掉的資料會寫進 CSS 變數，讓面板照明失效）
        try {
            const sv = JSON.parse(localStorage.getItem('a320-light') || '{}');
            if (sv && typeof sv === 'object' && !Array.isArray(sv)) {
                if (sv.amb === 'day' || sv.amb === 'night') lt.amb = sv.amb;
                LIGHTS.forEach(([k]) => { const v = sv[k]; if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1) lt[k] = v; });
            }
        } catch (e) { /* 忽略 */ }
        const applyLt = () => {
            ck.dataset.light = lt.amb === 'night' ? 'night' : 'day';
            LIGHTS.forEach(([k]) => ck.style.setProperty('--lt-' + k, String(lt[k])));
            try { localStorage.setItem('a320-light', JSON.stringify(lt)); } catch (e) { /* 忽略 */ }
        };
        const rows = $('ckLightRows');
        const range = (label, val, onInput) => {
            const lab = document.createElement('label');
            lab.className = 'ck-pop-r caption-5';
            const sp = document.createElement('span');
            sp.textContent = label;
            const inp = document.createElement('input');
            inp.type = 'range'; inp.min = '0'; inp.max = '100'; inp.value = String(Math.round(val * 100));
            inp.addEventListener('input', () => onInput(Number(inp.value) / 100));
            lab.append(sp, inp);
            return { lab, inp };
        };
        LIGHTS.forEach(([k, label]) => rows.append(range(label, lt[k], (v) => { lt[k] = v; applyLt(); }).lab));
        const amb = document.querySelector(`input[name="ckAmb"][value="${lt.amb === 'night' ? 'night' : 'day'}"]`);
        if (amb) amb.checked = true;
        document.querySelectorAll('input[name="ckAmb"]').forEach((r) => r.addEventListener('change', () => { if (r.checked) { lt.amb = r.value; applyLt(); } }));
        applyLt();

        const brt = $('ckBrtRows');
        U.DUS.forEach((du) => {
            const r = range(U.DU_NAME[du], U.brightness(du), (v) => U.setBrightness(du, v));
            A.on('brightness', (x) => { if (x.du === du) r.inp.value = String(Math.round(x.v * 100)); });
            brt.append(r.lab);
        });

        // 彈出面板：點按鈕開關，點外面或 Esc 關
        const btn = $('ckLightBtn'), pop = $('ckLightPop');
        const open = (on) => { pop.hidden = !on; btn.setAttribute('aria-expanded', String(on)); };
        btn.addEventListener('click', () => open(pop.hidden));
        document.addEventListener('pointerdown', (e) => { if (!pop.hidden && !pop.contains(e.target) && !btn.contains(e.target)) open(false); });
        return { close: () => { if (pop.hidden) return false; open(false); btn.focus(); return true; } };
    }

    // 駕駛艙全螢幕：藏起網站的導覽列、頁尾和回到頂部按鈕，只留駕駛艙；按鈕或 Esc 離開
    function setupChrome(light) {
        const html = document.documentElement;
        const fsBtn = $('ckFs');
        const setFs = (on) => {
            html.classList.toggle('ck-fs', on);
            fsBtn.setAttribute('aria-pressed', String(on));
            fsBtn.setAttribute('aria-label', on ? '離開駕駛艙全螢幕（Esc）' : '駕駛艙全螢幕：藏起網站導覽列');
            if (on) root.scrollTo(0, 0);
            L.fit();
        };
        fsBtn.addEventListener('click', () => setFs(!html.classList.contains('ck-fs')));
        // 網站的手機選單（site.js）也用 Esc 關，但不會 preventDefault：在捕獲階段記下選單是不是開著，同一次 Esc 不要再關別的
        let navEsc = false;
        document.addEventListener('keydown', (e) => { navEsc = e.key === 'Escape' && !!document.querySelector('#nav-panel.is-open'); }, true);
        const TEXTISH = /^(text|search|number|email|url|tel|password|date|time|datetime-local|month|week)$/;
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || navEsc) return;
            // 在下拉選單、文字／數字欄位裡按 Esc 是取消輸入，不是離開全螢幕（照明面板裡的滑桿除外：照樣關面板）
            const tg = e.target;
            const field = tg && (tg.isContentEditable || /^(SELECT|TEXTAREA)$/.test(tg.tagName) || (tg.tagName === 'INPUT' && TEXTISH.test(tg.type)));
            if (field) return;
            if (light.close()) { e.preventDefault(); return; }
            if (html.classList.contains('ck-fs')) { e.preventDefault(); setFs(false); fsBtn.focus(); }
        });
        setFs(false);

        // 手機：情境、速度等設定收在「設定」按鈕後面
        const more = $('ckMore'), ctl = $('ckCtl');
        more.addEventListener('click', () => {
            const on = more.getAttribute('aria-expanded') !== 'true';
            more.setAttribute('aria-expanded', String(on));
            ctl.classList.toggle('open', on);
        });
        // 手機：迷你 FCU 可以收起來（只剩四個視窗）
        const gs = $('ckGs'), fold = $('ckGsFold');
        fold.addEventListener('click', () => {
            const folded = !gs.classList.contains('folded');
            gs.classList.toggle('folded', folded);
            fold.setAttribute('aria-expanded', String(!folded));
            fold.textContent = folded ? '展開 FCU' : '收起 FCU';
            L.syncHeight();
        });

        // 回到頂部的初音按鈕：駕駛艙在畫面上時藏起來，不要蓋住螢幕和中央座
        const ck = $('paneFcu');
        if (root.IntersectionObserver && ck) {
            new IntersectionObserver((es) => es.forEach((en) => html.classList.toggle('ck-in-view', en.isIntersecting)), { threshold: 0.02 }).observe(ck);
        }
    }

    function init() {
        A.sys.build($('overhead'));
        movePedestalParts();
        A.fault.build($('faults'));
        A.ecam.build({ pages: $('ecamPages'), sd: $('sd'), ewd: $('ewd'), list: $('steps') });
        A.fcu.build({
            fcu: $('fcu'), fma: $('fma'), pfd: $('pfd'), map: $('ckMap'),
            help: $('modeHelp'), readout: $('readout')
        });
        if (A.mcdu) A.mcdu.build($('mcdu'));
        L.setup();
        setupTabs();
        setupChrome(setupLighting());

        const params = new URLSearchParams(location.search);
        const wanted = params.get('s');
        const start = ['cruise', 'ils', 'cold'].includes(wanted) ? wanted : 'cruise';
        const radio = document.querySelector(`input[name="scn"][value="${start}"]`);
        if (radio) radio.checked = true;
        applyScenario(start, true);

        document.querySelectorAll('input[name="scn"]').forEach((r) => r.addEventListener('change', () => { if (r.checked) applyScenario(r.value); }));
        document.querySelectorAll('input[name="spd"]').forEach((r) => r.addEventListener('change', () => {
            if (r.checked) { speed = Number(r.value); A.toast(`模擬速度 ${speed}×`, ALWAYS); }
        }));
        $('ckReset').addEventListener('click', () => applyScenario(scenario));
        $('btnTo').addEventListener('click', () => A.fcu.takeoff());
        $('btnGa').addEventListener('click', () => A.fcu.goAround());
        if ($('btnTko')) $('btnTko').addEventListener('click', () => A.fcu.takeover());
        if ($('btnAthrDisc')) $('btnAthrDisc').addEventListener('click', () => A.fcu.athrDisc());
        setupApproach();
        setupRealism();

        setupSound();
        L.fit();
        root.requestAnimationFrame(frame);
    }

    // 進場設定：跑道、進場方式、天氣、風、ILS 故障
    function setupApproach() {
        const fcu = A.fcu;
        const cfg = fcu.cfg;
        const rw = $('apRwy'), wx = $('apWx');
        fcu.RUNWAYS.forEach((r) => rw.append(new Option(`${r.name}（航向 ${String(r.hdg).padStart(3, '0')}，標高 ${r.elev} 呎）`, r.id)));
        Object.keys(fcu.WX).forEach((k) => wx.append(new Option(fcu.WX[k].name, k)));
        rw.value = cfg.rwy;
        wx.value = cfg.wx;
        const windTxt = () => {
            const c = fcu.windComp();
            const t = cfg.windSpd > 0
                ? `對這條跑道：${c.head >= 0 ? '逆風' : '順風'} ${Math.abs(c.head)} 節，${c.cross ? `${c.from}側風 ${c.cross} 節` : '沒有側風'}。自動降落上限：側風 20、順風 10、逆風 30 節。`
                : '無風。';
            $('apWindTxt').textContent = t;
        };
        rw.addEventListener('change', () => { cfg.rwy = rw.value; applyScenario(scenario); windTxt(); });
        wx.addEventListener('change', () => { fcu.setCfg('wx', wx.value); A.toast('天氣：' + fcu.WX[wx.value].name + '。', ALWAYS); });
        document.querySelectorAll('input[name="apType"]').forEach((r) => r.addEventListener('change', () => {
            if (!r.checked) return;
            fcu.setCfg('type', r.value);
            A.toast(r.value === 'rnav' ? 'RNAV（GPS）進場：按 APPR，截獲 APP NAV 和 FINAL。不能自動降落，最低高度 350 呎。' : 'ILS 進場：按 APPR，截獲 LOC 和 G/S，可以自動降落。', ALWAYS);
        }));
        const num = (id, key, lo, hi) => {
            const inp = $(id);
            inp.addEventListener('change', () => {
                let v = Math.round(Number(inp.value) || 0);
                v = key === 'windDir' ? ((v % 360) + 360) % 360 : Math.max(lo, Math.min(hi, v));
                inp.value = String(v);
                fcu.setCfg(key, v);
                windTxt();
            });
        };
        num('apWdir', 'windDir', 0, 360);
        num('apWspd', 'windSpd', 0, 60);
        num('apGust', 'gust', 0, 25);
        $('apFail').addEventListener('change', (e) => fcu.setCfg('ilsFail', e.target.value));
        windTxt();
    }

    // 擬真模式：關（預設）＝教學模式，有中文說明的提示和操作提示；開＝只有駕駛艙本身的提示（ECAM、FMA、聲音、語音報讀）。
    // 飛行員一定要看到的警告都在 ECAM／FMA 上，不靠提示訊息。選擇記在 localStorage。
    function setupRealism() {
        const wrap = document.querySelector('.ck-wrap');
        const apply = (on) => {
            A.realistic = !!on;
            if (wrap) wrap.classList.toggle('ck-real', A.realistic);
            if (A.ecam) A.ecam.render(true);
            L.fit();   // 教學模式的「推／拉」按鈕和說明會改變遮光板高度
        };
        let saved = false;
        try { saved = localStorage.getItem('a320-real') === '1'; } catch (e) { saved = false; }
        const radio = document.querySelector(`input[name="real"][value="${saved ? 'on' : 'off'}"]`);
        if (radio) radio.checked = true;
        apply(saved);
        document.querySelectorAll('input[name="real"]').forEach((r) => r.addEventListener('change', () => {
            if (!r.checked) return;
            apply(r.value === 'on');
            try { localStorage.setItem('a320-real', A.realistic ? '1' : '0'); } catch (e) { /* 無痕模式等情況，忽略 */ }
            A.toast(A.realistic ? '擬真模式：不再顯示教學說明，只看 ECAM、FMA 和聽聲音、語音報讀。' : '教學模式：會顯示中文說明和操作提示。', ALWAYS);
        }));
    }

    function setupSound() {
        const S = A.snd;
        const row = $('sndRow');
        if (!S || !row) return;
        if (!S.supported) { row.closest('fieldset').hidden = true; return; }
        const vol = $('sndVol');
        vol.value = String(Math.round(S.getVolume() * 100));
        const radio = document.querySelector(`input[name="snd"][value="${S.isOn() ? 'on' : 'off'}"]`);
        if (radio) radio.checked = true;
        document.querySelectorAll('input[name="snd"]').forEach((r) => r.addEventListener('change', () => {
            if (r.checked) { S.setEnabled(r.value === 'on'); A.toast(r.value === 'on' ? '聲音開啟。' : '聲音關閉。', ALWAYS); }
        }));
        vol.addEventListener('input', () => {
            S.setVolume(Number(vol.value) / 100);
            if (!S.isOn()) { S.setEnabled(true); const on = document.querySelector('input[name="snd"][value="on"]'); if (on) on.checked = true; }
        });
        vol.addEventListener('change', () => { if (S.click) S.click(); });
        S.init();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

    // 方便除錯和自動測試
    // kick：換掉 requestAnimationFrame 之後（例如背景分頁沒有 rAF 的測試環境）用它重新排下一幀
    A.testing = { apply: applyScenario, setSpeed: (v) => { speed = v; }, get speed() { return speed; }, kick: () => { if (performance.now() - lastFrame > 500) root.requestAnimationFrame(frame); } };
})(window);
