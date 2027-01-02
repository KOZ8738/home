// 777F 頁入口：情境、模擬速度、聲音和主迴圈。
(function (root) {
    'use strict';

    const B = root.B777F;
    const $ = (id) => document.getElementById(id);

    let speed = 1;
    let scenario = 'cold';
    let last = 0;
    let slowAcc = 0;

    const INTRO = {
        cold: '冷艙：電池和外部電源都關著，燃油開關在 CUTOFF，APU 和 ADIRU 也是關的。先開電池，燈才會亮。',
        cruise: '巡航：兩台發動機在巡航推力，ADIRU 已經是 NAV。這一頁沒有油門，推力會停在這個情境。',
        approach: '進場：推力比巡航低，落地高度已設，SEAT BELTS 開著。這一頁沒有油門，推力會停在這個情境。'
    };

    function applyScenario(name, quiet) {
        scenario = name;
        B.sys.apply(name);
        B.sys.step(0.02);
        B.sys.refresh();
        B.eicas.render();
        if (!quiet) B.toast(INTRO[name] || '');
    }

    function frame(ts) {
        const dt = Math.min(0.1, (ts - last) / 1000 || 0);
        last = ts;
        const sim = dt * speed;
        if (sim > 0) {
            const n = Math.max(1, Math.ceil(sim / 0.05));
            const h = sim / n;
            for (let i = 0; i < n; i++) B.sys.step(h);
        }
        slowAcc += dt;
        if (slowAcc >= 0.1) {
            slowAcc = 0;
            B.sys.refresh();
            B.eicas.render();
            if (B.sys.takeBeep() && B.ui.snd) B.ui.snd.warn();
        }
        root.requestAnimationFrame(frame);
    }

    function setupSound() {
        const S = B.ui.snd;
        const row = $('sndRow');
        if (!S || !row) return;
        if (!S.supported) { row.closest('fieldset').hidden = true; return; }
        const vol = $('sndVol');
        vol.value = String(Math.round(S.getVolume() * 100));
        const radio = document.querySelector('input[name="snd"][value="' + (S.isOn() ? 'on' : 'off') + '"]');
        if (radio) radio.checked = true;
        document.querySelectorAll('input[name="snd"]').forEach((r) => r.addEventListener('change', () => {
            if (!r.checked) return;
            S.setEnabled(r.value === 'on');
            B.toast(r.value === 'on' ? '聲音開啟。' : '聲音關閉。');
        }));
        vol.addEventListener('input', () => {
            S.setVolume(Number(vol.value) / 100);
            if (!S.isOn()) {
                S.setEnabled(true);
                const on = document.querySelector('input[name="snd"][value="on"]');
                if (on) on.checked = true;
            }
        });
        vol.addEventListener('change', () => { if (S.click) S.click(); });
    }

    function init() {
        B.sys.build($('overhead'));
        B.eicas.build({
            eng: $('b7Eng'),
            msg: $('b7Msg'),
            syn: $('b7Syn'),
            pages: $('b7Pages'),
            steps: $('b7Steps'),
            screen: $('b7Screen'),
            warn: $('mwWarn'),
            caut: $('mwCaut')
        });

        const params = new URLSearchParams(location.search);
        const wanted = params.get('s');
        const start = ['cold', 'cruise', 'approach'].indexOf(wanted) >= 0 ? wanted : 'cold';
        const radio = document.querySelector('input[name="scn"][value="' + start + '"]');
        if (radio) radio.checked = true;
        applyScenario(start, true);

        document.querySelectorAll('input[name="scn"]').forEach((r) => r.addEventListener('change', () => {
            if (r.checked) applyScenario(r.value);
        }));
        document.querySelectorAll('input[name="spd"]').forEach((r) => r.addEventListener('change', () => {
            if (!r.checked) return;
            speed = Number(r.value) || 1;
            B.toast('模擬速度 ' + speed + '×');
        }));
        $('b7Reset').addEventListener('click', () => applyScenario(scenario));
        setupSound();

        const unlock = () => { if (B.ui.snd) B.ui.snd.unlock(); };
        document.addEventListener('pointerdown', unlock, { once: false });
        root.requestAnimationFrame(frame);
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

    B.testing = {
        apply: applyScenario,
        setSpeed: (v) => { speed = v; },
        get speed() { return speed; }
    };
})(window);
