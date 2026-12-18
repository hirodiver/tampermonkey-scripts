// ==UserScript==
// @name         フォント調整 v1.0.0
// @namespace    local.hiro.tools
// @version      1.0.0
// @description  開いているサイトの文字のフォント・大きさ・太さ・縁取り・行間・文字間隔をその場で変える。Alt+Shift+F（または Tampermonkey のメニュー）で調整パネルを開く。設定はサイトごとに保存され、次に開いたときも効く
// @match        *://*/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @run-at       document-start
// @noframes
// @homepageURL  https://github.com/hirodiver/tampermonkey-scripts
// @supportURL   https://github.com/hirodiver/tampermonkey-scripts/issues
// @downloadURL  https://raw.githubusercontent.com/hirodiver/tampermonkey-scripts/main/page-font-tweak.user.js
// @updateURL    https://raw.githubusercontent.com/hirodiver/tampermonkey-scripts/main/page-font-tweak.user.js
// ==/UserScript==

/*
 * 開いているサイトの文字の見た目を、その場で変える。
 *
 * 使い方:
 *   - Alt+Shift+F（または Tampermonkey のメニュー「フォント調整パネルを開く」）でパネルを開く
 *   - つまみを動かすと、その場でページに反映される。設定はサイト（ドメイン）ごとに自動で保存
 *   - 「元に戻す」でそのサイトの設定を消し、サイト本来の見た目に戻す
 *
 * 仕組み:
 *   - 文字を直接持っている要素（と入力欄・ボタン）に data-tmfs 印を付け、
 *     サイト本来の文字の大きさ・太さを CSS 変数（--tmfs-size / --tmfs-weight）として控える
 *   - 書き換えは注入した <style> 1つで行う。大きさは「本来の大きさ × 倍率」、
 *     太さは「本来の太さと設定値の大きい方」。入れ子でも倍率が掛け重ならない
 *   - 本来の値は、注入した CSS を一瞬外した状態で読む（変更後の値を本来の値と取り違えない）
 *   - 後から増えた文字（掲示板の新着・SPA の画面切替）は MutationObserver で拾う
 *   - アイコン用のフォント（Font Awesome・Material Icons など）は、フォントと縁取りを変えない
 *
 * 診断:
 *   DevTools のコンソールで window.__tmFontTweak.dump()
 */

(function () {
    'use strict';

    // ============================================================
    // 設定
    // ============================================================

    const VERSION = '1.0.0';

    // パネルを開くキー（KeyboardEvent.code と修飾キー）
    const SHORTCUT = {
        code: 'KeyF',
        ctrl: false,
        alt: true,
        shift: true,
        meta: false
    };

    // 後から増えた要素をまとめて処理するまでの待ち時間（ミリ秒）
    const SCAN_DEBOUNCE_MS = 60;

    // 設定を保存するまでの待ち時間（ミリ秒）。つまみを動かしている間は保存しない
    const SAVE_DEBOUNCE_MS = 400;

    // 保存キーの頭
    const STORAGE_PREFIX = 'site:';

    // 文字の大きさ（%）の範囲
    const SIZE_MIN = 80;
    const SIZE_MAX = 200;
    const SIZE_STEP = 5;

    // 縁取り（px）の範囲。太字よりさらに太くしたいとき用
    const STROKE_MAX = 1.0;
    const STROKE_STEP = 0.05;

    // 文字間隔（em）の範囲
    const SPACING_MAX = 0.2;
    const SPACING_STEP = 0.01;

    // 太さの選択肢（0 は「変えない」）
    const WEIGHT_CHOICES = [
        { value: 0, label: '変えない' },
        { value: 500, label: '500（やや太い）' },
        { value: 600, label: '600（中太）' },
        { value: 700, label: '700（太字）' },
        { value: 800, label: '800（極太）' },
        { value: 900, label: '900（最も太い）' }
    ];

    // 行間の選択肢（0 は「変えない」）
    const LINE_HEIGHT_CHOICES = [
        { value: 0, label: '変えない' },
        { value: 1.3, label: '1.3（詰める）' },
        { value: 1.5, label: '1.5' },
        { value: 1.7, label: '1.7' },
        { value: 1.9, label: '1.9' },
        { value: 2.2, label: '2.2（広い）' }
    ];

    // フォントの選択肢。端末に無いフォントは、次の候補（ゴシックなど）で表示される
    const FONT_CHOICES = [
        { value: '', label: '変えない' },
        { value: 'Meiryo, sans-serif', label: 'メイリオ' },
        { value: '"Yu Gothic UI", "Yu Gothic", YuGothic, sans-serif', label: '游ゴシック' },
        { value: '"BIZ UDPGothic", sans-serif', label: 'BIZ UDPゴシック' },
        { value: '"Noto Sans JP", "Noto Sans CJK JP", sans-serif', label: 'Noto Sans JP' },
        { value: '"Hiragino Sans", "Hiragino Kaku Gothic ProN", sans-serif', label: 'ヒラギノ角ゴ' },
        { value: '"MS PGothic", sans-serif', label: 'ＭＳ Ｐゴシック' },
        { value: '"Yu Mincho", YuMincho, serif', label: '游明朝' },
        { value: 'sans-serif', label: 'ゴシック（既定）' },
        { value: 'serif', label: '明朝（既定）' },
        { value: 'monospace', label: '等幅' },
        { value: 'custom', label: '自分で入力…' }
    ];

    // アイコン用フォントとみなす名前（フォントと縁取りを変えない）
    const ICON_FONT_PATTERN = /icon|awesome|material|symbol|glyph|fontello|ico-?moon|dashicons|bootstrap-icons/i;

    // 印を付けない要素
    const SKIP_TAGS = new Set([
        'SCRIPT',
        'STYLE',
        'NOSCRIPT',
        'TEMPLATE',
        'HEAD',
        'TITLE',
        'META',
        'LINK',
        'HTML'
    ]);

    // 文字を直接持たなくても対象にする要素
    const FORM_SELECTOR = 'input, textarea, select, button';

    const DEFAULT_SETTINGS = {
        font: '',
        customFont: '',
        size: 100,
        weight: 0,
        stroke: 0,
        lineHeight: 0,
        spacing: 0
    };


    // ============================================================
    // 名前（印・クラス）
    // ============================================================

    const MARK_ATTR = 'data-tmfs';

    const ICON_ATTR = 'data-tmfs-icon';

    const ROOT_CLASS = 'tmfs-on';

    const STYLE_ID = 'tmfs-style';

    const PANEL_HOST_ID = 'tmfs-panel-host';


    // ============================================================
    // 状態
    // ============================================================

    const host = location.hostname || '(ローカル)';

    let settings = loadSettings();

    let styleEl = null;

    let panelHost = null;

    let panelRefs = null;

    let pendingNodes = [];

    let fullScanRequested = true;

    let scanTimer = null;

    let saveTimer = null;

    let scanning = false;

    let rescanRequested = false;

    let markedCount = 0;

    let iconCount = 0;

    let lastScanAt = null;

    let lastScanMs = 0;


    // ============================================================
    // 保存
    // ============================================================

    function hasGm() {

        return typeof GM_getValue === 'function' &&
            typeof GM_setValue === 'function';
    }


    function storageKey() {

        return STORAGE_PREFIX + host;
    }


    function loadSettings() {

        let saved = null;

        try {
            if (hasGm()) {
                saved = GM_getValue(storageKey(), null);
            } else {
                const raw = localStorage.getItem('tmfs:' + storageKey());
                saved = raw ? JSON.parse(raw) : null;
            }
        } catch (error) {
            console.warn('[フォント調整] 設定を読めなかった', error);
        }

        return normalizeSettings(saved);
    }


    function normalizeSettings(value) {

        const merged = Object.assign({}, DEFAULT_SETTINGS, value || {});

        return {
            font: String(merged.font || ''),
            customFont: String(merged.customFont || ''),
            size: clampNumber(merged.size, SIZE_MIN, SIZE_MAX, 100),
            weight: clampNumber(merged.weight, 0, 900, 0),
            stroke: clampNumber(merged.stroke, 0, STROKE_MAX, 0),
            lineHeight: clampNumber(merged.lineHeight, 0, 3, 0),
            spacing: clampNumber(merged.spacing, 0, SPACING_MAX, 0)
        };
    }


    function clampNumber(value, min, max, fallback) {

        const number = Number(value);

        if (!Number.isFinite(number)) {
            return fallback;
        }

        return Math.min(
            max,
            Math.max(min, number)
        );
    }


    function saveSettingsSoon() {

        clearTimeout(saveTimer);

        saveTimer = setTimeout(
            saveSettingsNow,
            SAVE_DEBOUNCE_MS
        );
    }


    function saveSettingsNow() {

        clearTimeout(saveTimer);

        try {
            if (isDefault(settings)) {
                if (hasGm() && typeof GM_deleteValue === 'function') {
                    GM_deleteValue(storageKey());
                } else if (!hasGm()) {
                    localStorage.removeItem('tmfs:' + storageKey());
                }
                return;
            }

            if (hasGm()) {
                GM_setValue(storageKey(), settings);
            } else {
                localStorage.setItem('tmfs:' + storageKey(), JSON.stringify(settings));
            }
        } catch (error) {
            console.warn('[フォント調整] 設定を保存できなかった', error);
        }
    }


    function isDefault(value) {

        return resolveFontFamily(value) === '' &&
            value.size === 100 &&
            value.weight === 0 &&
            value.stroke === 0 &&
            value.lineHeight === 0 &&
            value.spacing === 0;
    }


    // ============================================================
    // CSS を組み立てる
    // ============================================================

    /*
     * 入力されたフォント名を、CSS に入れて安全な形にする。
     * 「Meiryo, "Yu Gothic"」のようなカンマ区切りを受け付け、
     * 総称名（sans-serif など）以外は引用符で囲む。最後にゴシックを足す。
     */
    function sanitizeFontList(text) {

        const generic = new Set([
            'serif',
            'sans-serif',
            'monospace',
            'cursive',
            'fantasy',
            'system-ui',
            'ui-sans-serif',
            'ui-serif',
            'ui-monospace',
            'ui-rounded'
        ]);

        const names = String(text || '')
            .split(',')
            .map((name) => name.replace(/[;{}<>\\"'`]/g, '').trim())
            .filter((name) => name.length > 0 && name.length <= 80);

        if (names.length === 0) {
            return '';
        }

        const parts = names.map((name) =>
            generic.has(name.toLowerCase()) ?
                name.toLowerCase() :
                '"' + name + '"'
        );

        const hasGeneric = names.some((name) => generic.has(name.toLowerCase()));

        if (!hasGeneric) {
            parts.push('sans-serif');
        }

        return parts.join(', ');
    }


    function resolveFontFamily(value) {

        if (value.font === 'custom') {
            return sanitizeFontList(value.customFont);
        }

        return sanitizeFontList(value.font);
    }


    function buildCss(value) {

        const target = 'html.' + ROOT_CLASS + ' [' + MARK_ATTR + ']';

        const textTarget = target + ':not([' + ICON_ATTR + '])';

        const rules = [];

        const family = resolveFontFamily(value);

        if (family) {
            rules.push(
                textTarget + ' {\n' +
                '    font-family: ' + family + ' !important;\n' +
                '}'
            );
        }

        if (value.size !== 100) {
            rules.push(
                target + ' {\n' +
                '    font-size: calc(var(--tmfs-size, 1em) * ' + (value.size / 100) + ') !important;\n' +
                '}'
            );
        }

        if (value.weight > 0) {
            rules.push(
                target + ' {\n' +
                '    font-weight: max(var(--tmfs-weight, 400), ' + value.weight + ') !important;\n' +
                '}'
            );
        }

        if (value.stroke > 0) {
            rules.push(
                textTarget + ' {\n' +
                '    -webkit-text-stroke: ' + value.stroke + 'px currentColor !important;\n' +
                '}'
            );
        }

        if (value.lineHeight > 0) {
            rules.push(
                target + ' {\n' +
                '    line-height: ' + value.lineHeight + ' !important;\n' +
                '}'
            );
        }

        if (value.spacing > 0) {
            rules.push(
                textTarget + ' {\n' +
                '    letter-spacing: ' + value.spacing + 'em !important;\n' +
                '}'
            );
        }

        return rules.join('\n\n');
    }


    // ============================================================
    // ページへ反映
    // ============================================================

    function ensureStyle() {

        if (styleEl && styleEl.isConnected) {
            return styleEl;
        }

        styleEl = document.getElementById(STYLE_ID);

        if (!styleEl) {
            styleEl = document.createElement('style');
            styleEl.id = STYLE_ID;
        }

        const parent = document.head || document.documentElement;

        if (parent) {
            parent.appendChild(styleEl);
        }

        return styleEl;
    }


    function applySettings() {

        const active = !isDefault(settings);

        const root = document.documentElement;

        ensureStyle().textContent = active ? buildCss(settings) : '';

        if (root) {
            root.classList.toggle(ROOT_CLASS, active);
        }

        if (active) {
            fullScanRequested = true;
            scheduleScan(0);
        }
    }


    // ============================================================
    // 文字を持つ要素に印を付ける
    // ============================================================

    function isOwnNode(node) {

        return !!(panelHost && (node === panelHost || panelHost.contains(node)));
    }


    function collectFrom(root, found) {

        if (!root) {
            return;
        }

        if (root.nodeType === Node.TEXT_NODE) {
            const parent = root.parentElement;
            if (parent && root.nodeValue.trim() !== '') {
                found.add(parent);
            }
            return;
        }

        if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) {
            return;
        }

        if (root.nodeType === Node.ELEMENT_NODE && root.matches(FORM_SELECTOR)) {
            found.add(root);
        }

        if (root.querySelectorAll) {
            root.querySelectorAll(FORM_SELECTOR).forEach((element) => found.add(element));
        }

        const walker = document.createTreeWalker(
            root,
            NodeFilter.SHOW_TEXT,
            {
                acceptNode(node) {
                    return node.nodeValue.trim() === '' ?
                        NodeFilter.FILTER_REJECT :
                        NodeFilter.FILTER_ACCEPT;
                }
            }
        );

        let node = walker.nextNode();

        while (node) {
            if (node.parentElement) {
                found.add(node.parentElement);
            }
            node = walker.nextNode();
        }
    }


    function isTargetElement(element) {

        return element instanceof HTMLElement &&
            !SKIP_TAGS.has(element.tagName) &&
            !element.hasAttribute(MARK_ATTR) &&
            !isOwnNode(element);
    }


    function scheduleScan(delay) {

        clearTimeout(scanTimer);

        scanTimer = setTimeout(
            runScan,
            delay === undefined ? SCAN_DEBOUNCE_MS : delay
        );
    }


    function runScan() {

        if (isDefault(settings)) {
            pendingNodes = [];
            return;
        }

        if (!document.body) {
            scheduleScan();
            return;
        }

        if (scanning) {
            rescanRequested = true;
            return;
        }

        scanning = true;

        const startedAt = performance.now();

        try {
            const found = new Set();

            if (fullScanRequested) {
                fullScanRequested = false;
                pendingNodes = [];
                collectFrom(document.body, found);
            } else {
                const nodes = pendingNodes;
                pendingNodes = [];
                nodes.forEach((node) => {
                    if (node.isConnected) {
                        collectFrom(node, found);
                    }
                });
            }

            const targets = [...found].filter(isTargetElement);

            if (targets.length > 0) {
                measureAndMark(targets);
            }
        } catch (error) {
            console.warn('[フォント調整] 印付けで失敗した', error);
        } finally {
            scanning = false;
            lastScanAt = new Date();
            lastScanMs = Math.round(performance.now() - startedAt);
        }

        if (rescanRequested) {
            rescanRequested = false;
            scheduleScan();
        }
    }


    /*
     * 本来の大きさ・太さは、注入した CSS を外した状態で読む。
     * 1回の処理で全部まとめて読み、そのあと印を付けて CSS を戻す（再計算は1回で済む）。
     */
    function measureAndMark(targets) {

        const root = document.documentElement;

        const wasOn = root.classList.contains(ROOT_CLASS);

        if (wasOn) {
            root.classList.remove(ROOT_CLASS);
        }

        const measured = targets.map((element) => {
            const style = getComputedStyle(element);
            return {
                element,
                size: style.fontSize,
                weight: style.fontWeight,
                icon: isIconElement(element, style)
            };
        });

        measured.forEach((item) => {
            item.element.style.setProperty('--tmfs-size', item.size);
            item.element.style.setProperty('--tmfs-weight', item.weight);
            item.element.setAttribute(MARK_ATTR, '');
            if (item.icon) {
                item.element.setAttribute(ICON_ATTR, '');
                iconCount += 1;
            }
            markedCount += 1;
        });

        if (wasOn) {
            root.classList.add(ROOT_CLASS);
        }
    }


    function isIconElement(element, style) {

        if (ICON_FONT_PATTERN.test(style.fontFamily)) {
            return true;
        }

        // 私用領域の文字だけでできていればアイコン（フォントアイコンの典型）
        const text = (element.textContent || '').trim();

        return text.length > 0 &&
            text.length <= 4 &&
            /^[\uE000-\uF8FF]+$/.test(text);
    }


    // ============================================================
    // 後から増えた文字を拾う
    // ============================================================

    function startObserver() {

        const observer = new MutationObserver((mutations) => {

            if (isDefault(settings)) {
                return;
            }

            let added = false;

            mutations.forEach((mutation) => {

                if (isOwnNode(mutation.target)) {
                    return;
                }

                if (mutation.type === 'characterData') {
                    pendingNodes.push(mutation.target);
                    added = true;
                    return;
                }

                mutation.addedNodes.forEach((node) => {
                    if (isOwnNode(node) || node === styleEl) {
                        return;
                    }
                    pendingNodes.push(node);
                    added = true;
                });
            });

            if (added) {
                scheduleScan();
            }

            // サイト側が <style> を消したり <html> のクラスを書き換えたら戻す
            if (!styleEl || !styleEl.isConnected) {
                ensureStyle().textContent = buildCss(settings);
            }

            if (!document.documentElement.classList.contains(ROOT_CLASS) && !scanning) {
                document.documentElement.classList.add(ROOT_CLASS);
            }
        });

        observer.observe(
            document,
            {
                childList: true,
                subtree: true,
                characterData: true
            }
        );
    }


    // ============================================================
    // 調整パネル
    // ============================================================

    const PANEL_CSS = `
        :host {
            all: initial;
        }
        .panel {
            position: fixed;
            top: 16px;
            right: 16px;
            z-index: 2147483647;
            width: 300px;
            box-sizing: border-box;
            padding: 14px 16px 12px;
            border-radius: 12px;
            background: #ffffff;
            color: #1f1f1f;
            border: 1px solid #d0d0d0;
            box-shadow: 0 8px 28px rgba(0, 0, 0, 0.22);
            font: 400 13px/1.5 system-ui, -apple-system, "Segoe UI", "Yu Gothic UI", Meiryo, sans-serif;
            -webkit-text-stroke: 0;
            letter-spacing: normal;
        }
        @media (prefers-color-scheme: dark) {
            .panel {
                background: #26272b;
                color: #ececec;
                border-color: #44464d;
            }
            select, input[type="text"] {
                background: #1b1c1f;
                color: #ececec;
                border-color: #50535a;
            }
            .sub {
                color: #a8abb3;
            }
            button {
                background: #33353b;
                color: #ececec;
                border-color: #50535a;
            }
        }
        .head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            margin-bottom: 2px;
        }
        .title {
            font-weight: 700;
            font-size: 14px;
        }
        .sub {
            color: #666a72;
            font-size: 12px;
            margin-bottom: 10px;
            overflow-wrap: anywhere;
        }
        .row {
            margin: 8px 0;
        }
        .label {
            display: flex;
            justify-content: space-between;
            margin-bottom: 3px;
        }
        .value {
            font-variant-numeric: tabular-nums;
        }
        select, input[type="text"] {
            width: 100%;
            box-sizing: border-box;
            padding: 4px 6px;
            border: 1px solid #c4c4c4;
            border-radius: 6px;
            font: inherit;
            background: #ffffff;
            color: #1f1f1f;
        }
        input[type="text"] {
            margin-top: 4px;
        }
        input[type="range"] {
            width: 100%;
            margin: 0;
        }
        .buttons {
            display: flex;
            gap: 8px;
            margin-top: 12px;
        }
        button {
            flex: 1;
            padding: 5px 8px;
            border: 1px solid #c4c4c4;
            border-radius: 6px;
            background: #f3f3f3;
            color: #1f1f1f;
            font: inherit;
            cursor: pointer;
        }
        button.close {
            flex: none;
            border: none;
            background: transparent;
            font-size: 18px;
            line-height: 1;
            padding: 2px 6px;
        }
        .hidden {
            display: none;
        }
    `;


    function createRangeRow(options) {

        const row = document.createElement('div');
        row.className = 'row';

        const label = document.createElement('div');
        label.className = 'label';

        const name = document.createElement('span');
        name.textContent = options.label;

        const value = document.createElement('span');
        value.className = 'value';

        label.append(name, value);

        const input = document.createElement('input');
        Object.assign(input, {
            type: 'range',
            min: String(options.min),
            max: String(options.max),
            step: String(options.step)
        });
        input.dataset.key = options.key;

        row.append(label, input);

        return { row, input, value };
    }


    function createSelectRow(options) {

        const row = document.createElement('div');
        row.className = 'row';

        const label = document.createElement('div');
        label.className = 'label';
        label.textContent = options.label;

        const select = document.createElement('select');
        select.dataset.key = options.key;

        options.choices.forEach((choice) => {
            const option = document.createElement('option');
            option.value = String(choice.value);
            option.textContent = choice.label;
            select.appendChild(option);
        });

        row.append(label, select);

        return { row, select };
    }


    function buildPanel() {

        panelHost = document.createElement('div');
        panelHost.id = PANEL_HOST_ID;

        const shadow = panelHost.attachShadow({ mode: 'open' });

        const style = document.createElement('style');
        style.textContent = PANEL_CSS;

        const panel = document.createElement('div');
        panel.className = 'panel';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', 'フォント調整');

        // --- 見出し ---
        const head = document.createElement('div');
        head.className = 'head';

        const title = document.createElement('div');
        title.className = 'title';
        title.textContent = 'フォント調整';

        const closeButton = document.createElement('button');
        closeButton.className = 'close';
        closeButton.textContent = '×';
        closeButton.title = '閉じる（Esc）';
        closeButton.addEventListener('click', closePanel);

        head.append(title, closeButton);

        const sub = document.createElement('div');
        sub.className = 'sub';
        sub.textContent = host + ' に保存（このサイトだけに効く）';

        // --- フォント ---
        const fontRow = createSelectRow({
            label: 'フォント',
            key: 'font',
            choices: FONT_CHOICES
        });

        const customInput = document.createElement('input');
        Object.assign(customInput, {
            type: 'text',
            placeholder: '例: Meiryo, "Yu Gothic"'
        });
        customInput.dataset.key = 'customFont';
        fontRow.row.appendChild(customInput);

        // --- 大きさ・太さ・縁取り・行間・文字間隔 ---
        const sizeRow = createRangeRow({
            label: '文字の大きさ',
            key: 'size',
            min: SIZE_MIN,
            max: SIZE_MAX,
            step: SIZE_STEP
        });

        const weightRow = createSelectRow({
            label: '太さ',
            key: 'weight',
            choices: WEIGHT_CHOICES
        });

        const strokeRow = createRangeRow({
            label: '縁取り（さらに太く）',
            key: 'stroke',
            min: 0,
            max: STROKE_MAX,
            step: STROKE_STEP
        });

        const lineHeightRow = createSelectRow({
            label: '行間',
            key: 'lineHeight',
            choices: LINE_HEIGHT_CHOICES
        });

        const spacingRow = createRangeRow({
            label: '文字間隔',
            key: 'spacing',
            min: 0,
            max: SPACING_MAX,
            step: SPACING_STEP
        });

        // --- ボタン ---
        const buttons = document.createElement('div');
        buttons.className = 'buttons';

        const boldButton = document.createElement('button');
        boldButton.textContent = '太字にする';
        boldButton.title = '太さを 700 にする';
        boldButton.addEventListener('click', () => updateSettings({ weight: 700 }));

        const resetButton = document.createElement('button');
        resetButton.textContent = '元に戻す';
        resetButton.title = 'このサイトの設定を消して、本来の見た目に戻す';
        resetButton.addEventListener('click', resetSettings);

        buttons.append(boldButton, resetButton);

        panel.append(
            head,
            sub,
            fontRow.row,
            sizeRow.row,
            weightRow.row,
            strokeRow.row,
            lineHeightRow.row,
            spacingRow.row,
            buttons
        );

        shadow.append(style, panel);

        // つまみ・選択の変更をその場で反映
        panel.addEventListener('input', onPanelInput);
        panel.addEventListener('change', onPanelInput);

        // パネル内のキー操作をサイトに渡さない（サイトのショートカットの誤作動を防ぐ）
        panel.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                closePanel();
            }
            event.stopPropagation();
        });

        panelRefs = {
            panel,
            fontSelect: fontRow.select,
            customInput,
            sizeInput: sizeRow.input,
            sizeValue: sizeRow.value,
            weightSelect: weightRow.select,
            strokeInput: strokeRow.input,
            strokeValue: strokeRow.value,
            lineHeightSelect: lineHeightRow.select,
            spacingInput: spacingRow.input,
            spacingValue: spacingRow.value
        };

        refreshPanel();
    }


    function onPanelInput(event) {

        const key = event.target && event.target.dataset ?
            event.target.dataset.key :
            '';

        if (!key) {
            return;
        }

        const raw = event.target.value;

        const patch = {};

        if (key === 'font' || key === 'customFont') {
            patch[key] = raw;
        } else {
            patch[key] = Number(raw);
        }

        updateSettings(patch);
    }


    function refreshPanel() {

        if (!panelRefs) {
            return;
        }

        const refs = panelRefs;

        const knownFont = FONT_CHOICES.some((choice) => choice.value === settings.font);

        refs.fontSelect.value = knownFont ? settings.font : 'custom';
        refs.customInput.classList.toggle('hidden', refs.fontSelect.value !== 'custom');

        if (refs.customInput !== refs.customInput.getRootNode().activeElement) {
            refs.customInput.value = settings.customFont;
        }

        refs.sizeInput.value = String(settings.size);
        refs.sizeValue.textContent = settings.size + '%';

        refs.weightSelect.value = String(settings.weight);

        refs.strokeInput.value = String(settings.stroke);
        refs.strokeValue.textContent = settings.stroke === 0 ?
            'なし' :
            settings.stroke.toFixed(2) + 'px';

        refs.lineHeightSelect.value = String(settings.lineHeight);

        refs.spacingInput.value = String(settings.spacing);
        refs.spacingValue.textContent = settings.spacing === 0 ?
            '変えない' :
            settings.spacing.toFixed(2) + 'em';
    }


    function openPanel() {

        if (!panelHost) {
            buildPanel();
        }

        refreshPanel();

        if (!panelHost.isConnected) {
            (document.body || document.documentElement).appendChild(panelHost);
        }

        const first = panelRefs.panel.querySelector('select');

        if (first) {
            first.focus();
        }
    }


    function closePanel() {

        saveSettingsNow();

        if (panelHost && panelHost.isConnected) {
            panelHost.remove();
        }
    }


    function togglePanel() {

        if (panelHost && panelHost.isConnected) {
            closePanel();
        } else {
            openPanel();
        }
    }


    // ============================================================
    // 設定の変更
    // ============================================================

    function updateSettings(patch) {

        settings = normalizeSettings(Object.assign({}, settings, patch));

        applySettings();

        refreshPanel();

        saveSettingsSoon();
    }


    function resetSettings() {

        settings = normalizeSettings(null);

        applySettings();

        refreshPanel();

        saveSettingsNow();
    }


    // ============================================================
    // キー
    // ============================================================

    function matchesShortcut(event) {

        return event.code === SHORTCUT.code &&
            event.ctrlKey === SHORTCUT.ctrl &&
            event.altKey === SHORTCUT.alt &&
            event.shiftKey === SHORTCUT.shift &&
            event.metaKey === SHORTCUT.meta;
    }


    function onKeyDown(event) {

        if (!matchesShortcut(event) || event.repeat) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();

        togglePanel();
    }


    // ============================================================
    // 診断
    // ============================================================

    function dump() {

        console.log('[フォント調整] v' + VERSION + ' / ' + host);

        console.table({
            '設定が効いている': !isDefault(settings),
            'フォント': resolveFontFamily(settings) || '変えない',
            '大きさ(%)': settings.size,
            '太さ': settings.weight || '変えない',
            '縁取り(px)': settings.stroke,
            '行間': settings.lineHeight || '変えない',
            '文字間隔(em)': settings.spacing,
            '印を付けた要素': document.querySelectorAll('[' + MARK_ATTR + ']').length,
            'うちアイコン': document.querySelectorAll('[' + ICON_ATTR + ']').length,
            '最後の処理': lastScanAt ? lastScanAt.toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo' }) : '（まだ）',
            '最後の処理時間(ms)': lastScanMs,
            'html のクラス': document.documentElement.classList.contains(ROOT_CLASS)
        });

        const sample = [...document.querySelectorAll('[' + MARK_ATTR + ']')]
            .slice(0, 20)
            .map((element) => {
                const style = getComputedStyle(element);
                return {
                    '要素': element.tagName.toLowerCase() +
                        (element.className && typeof element.className === 'string' ?
                            '.' + element.className.trim().split(/\s+/).join('.') :
                            ''),
                    '文字': (element.textContent || element.value || '').trim().slice(0, 20),
                    '本来の大きさ': element.style.getPropertyValue('--tmfs-size'),
                    'いまの大きさ': style.fontSize,
                    '本来の太さ': element.style.getPropertyValue('--tmfs-weight'),
                    'いまの太さ': style.fontWeight,
                    'アイコン': element.hasAttribute(ICON_ATTR)
                };
            });

        console.table(sample);

        console.log(buildCss(settings) || '（注入している CSS はない）');
    }


    // ============================================================
    // 起動
    // ============================================================

    window.addEventListener('keydown', onKeyDown, true);

    if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('フォント調整パネルを開く（Alt+Shift+F）', openPanel);
        GM_registerMenuCommand('このサイトの設定を元に戻す', resetSettings);
    }

    applySettings();

    startObserver();

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            fullScanRequested = true;
            scheduleScan(0);
        });
    }

    // 画像などの読み込み後に描かれる文字のため、もう一度全体を見る
    window.addEventListener('load', () => {
        fullScanRequested = true;
        scheduleScan(0);
    });


    /*
     * @grant を使うとスクリプトは隔離された環境で動くため、
     * ページのコンソールから呼べるよう unsafeWindow に置く
     */
    try {

        const target =
            typeof unsafeWindow !== 'undefined' ?
                unsafeWindow :
                window;

        target.__tmFontTweak = {
            version: VERSION,
            dump,
            open: openPanel,
            close: closePanel,
            settings: () => Object.assign({}, settings),
            set: updateSettings,
            reset: resetSettings,
            css: () => buildCss(settings)
        };
    } catch (error) {
        console.warn('[フォント調整] 診断の口を作れなかった', error);
    }
})();
