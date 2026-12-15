// ==UserScript==
// @name         Gemini ツールチップ非表示 v1.0.0
// @namespace    local.hiro.tools
// @version      1.0.0
// @description  Gemini（gemini.google.com）でボタンにマウスを乗せたときに出る黒い吹き出し（「テキストを開く」「プロンプトを編集」などのツールチップ）を非表示にする。メニューやダイアログは消さない
// @match        https://gemini.google.com/app*
// @grant        GM_addStyle
// @grant        unsafeWindow
// @run-at       document-start
// @noframes
// @homepageURL  https://github.com/hirodiver/tampermonkey-scripts
// @supportURL   https://github.com/hirodiver/tampermonkey-scripts/issues
// @downloadURL  https://raw.githubusercontent.com/hirodiver/tampermonkey-scripts/main/gemini-hide-tooltips.user.js
// @updateURL    https://raw.githubusercontent.com/hirodiver/tampermonkey-scripts/main/gemini-hide-tooltips.user.js
// ==/UserScript==

/*
 * Gemini のツールチップ（マウスを乗せると出る黒い吹き出し）を隠す。
 *
 * Gemini は Angular Material で作られていて、ツールチップは
 * ページ末尾の .cdk-overlay-container の中に、マウスを乗せるたびに生成される。
 * メニュー（…ボタンの中身）やダイアログも同じ入れ物に出るので、
 * 「入れ物ごと消す」はしない。ツールチップだけを狙う。
 *
 * 消し方は2段構え。
 *
 * 1. CSS（GM_addStyle、document-start で注入）… 主役
 *    Angular Material のツールチップの印（mat-tooltip-component、
 *    .mat-mdc-tooltip、.mat-mdc-tooltip-panel など）を最初から消す。
 *    CSS は「これから生まれる要素」にも自動で効くので、
 *    ツールチップが生成された瞬間から見えない（一瞬見えてから消える、が起きない）。
 *    MutationObserver が無くても、ここだけでほとんど足りる。
 *
 * 2. JS（MutationObserver）… 保険
 *    Google がクラス名を変えると CSS が外れる。それに備えて、
 *    オーバーレイに新しく出た要素を構造で判定し、
 *    「ツールチップらしい」ものに data-tm-gemini-tooltip="hidden" の印を付ける。
 *    印の付いたものは 1. の CSS が消す。
 *    ツールチップらしい ＝ 次をすべて満たす:
 *      - role="tooltip"、またはタグ名・クラス名に "tooltip" を含む
 *      - ボタン・リンク・入力欄を含まない（操作できるものは消さない）
 *      - 文字が短い（説明文1行程度）
 *      - メニュー・ダイアログ・リストの中ではない
 *    要素が使い回されて中身が変わったら、判定し直して印を外す。
 *
 * ■ 診断
 *   コンソール（F12）で __tmGeminiTooltip.dump() を実行すると、
 *   オーバーレイの中身と判定結果が console.table で出る。
 *   __tmGeminiTooltip.watch() でマウスを乗せたときに出た要素を記録する。
 *   __tmGeminiTooltip.off() / on() で一時的に無効・有効を切り替えられる。
 */

(function () {
    'use strict';

    // ============================================================
    // 設定
    // ============================================================

    const VERSION = '1.0.0';

    /*
     * CSS で消すもの。1行ずつ別のルールとして注入する
     * （1つが無効なセレクタでも、ほかを巻き込まないため）
     */
    const CSS_RULES = [

        // Angular Material（MDC 版）のツールチップ本体
        'mat-tooltip-component',
        '.mat-mdc-tooltip',
        '.mdc-tooltip',

        // ツールチップを載せているオーバーレイの枠（残すと空の枠が残ることがある）
        '.cdk-overlay-pane.mat-mdc-tooltip-panel',
        '.cdk-overlay-pane:has(> mat-tooltip-component)',

        // 旧 Angular Material（MDC 化前）のツールチップ
        '.mat-tooltip',
        '.mat-tooltip-panel',

        // オーバーレイに出た role="tooltip" で、操作できる部品を含まないもの
        '.cdk-overlay-container [role="tooltip"]:not(:has(a, button, input, textarea, select, [role="button"], [role="link"]))',

        // JS が構造で見つけて印を付けたもの
        '[data-tm-gemini-tooltip="hidden"]'
    ];

    /*
     * JS の保険の判定でオーバーレイとみなす入れ物。
     * 新旧のクラス名を順に試す
     */
    const OVERLAY_SELECTORS = [
        '.cdk-overlay-container',
        '[class*="overlay-container"]'
    ];

    // 「ツールチップらしい」の手がかり（タグ名・クラス名・role）
    const TOOLTIP_HINT_PATTERN = /tooltip/i;

    // これを含むものは操作できる部品なので消さない
    const INTERACTIVE_SELECTOR = [
        'a[href]',
        'button',
        'input',
        'textarea',
        'select',
        '[role="button"]',
        '[role="link"]',
        '[role="menuitem"]',
        '[contenteditable="true"]'
    ].join(', ');

    // この中にあるものは消さない（メニュー・ダイアログ・リスト）
    const PROTECTED_SELECTOR = [
        '[role="dialog"]',
        '[role="alertdialog"]',
        '[role="menu"]',
        '[role="listbox"]',
        'mat-dialog-container',
        '.mat-mdc-dialog-container',
        '.mat-mdc-menu-panel',
        '.mat-menu-panel',
        '.mat-mdc-select-panel',
        '.mat-mdc-autocomplete-panel'
    ].join(', ');

    // ツールチップとみなす文字数の上限（説明文1行程度）
    const MAX_TOOLTIP_TEXT_LENGTH = 80;

    // 印に使う属性
    const MARK_ATTR = 'data-tm-gemini-tooltip';

    // GM_addStyle が使えないときに自前で入れる <style> の id
    const STYLE_ID = 'tm-gemini-hide-tooltips-style';

    // DOM の変化から判定し直すまでの待ち時間（ミリ秒）
    const SCAN_DEBOUNCE_MS = 30;

    // watch() で記録する件数の上限
    const WATCH_LOG_LIMIT = 30;


    // ============================================================
    // 状態
    // ============================================================

    // 注入した <style>
    let styleElement = null;

    // いま印を付けている要素
    let marked = new Set();

    let scanTimer = null;

    // 一時的に無効にしているか（off() / on()）
    let disabled = false;

    // watch() の記録
    let watching = false;

    const watchLog = [];


    // ============================================================
    // CSS
    // ============================================================

    function buildCss() {

        return CSS_RULES
            .map(rule => `${rule} {\n    display: none !important;\n}`)
            .join('\n\n') + '\n';
    }


    function injectStyle() {

        if (styleElement && styleElement.isConnected) {
            return;
        }


        /*
         * 基本は GM_addStyle。document-start でも Tampermonkey が
         * 適切な場所に入れてくれる
         */
        if (typeof GM_addStyle === 'function') {

            try {

                const result =
                    GM_addStyle(buildCss());

                if (result instanceof Element) {

                    result.id = STYLE_ID;

                    styleElement = result;

                    return;
                }

            } catch {

                /*
                 * 失敗したら自前で入れる
                 */
            }
        }


        const root =
            document.head ||
            document.documentElement;

        if (!root) {
            return;
        }


        const style =
            document.createElement('style');

        style.id = STYLE_ID;

        /*
         * innerHTML は Trusted Types で弾かれるため使わない
         */
        style.textContent = buildCss();

        root.appendChild(style);

        styleElement = style;
    }


    function removeStyle() {

        styleElement?.remove();

        styleElement = null;
    }


    // ============================================================
    // 判定: 小物
    // ============================================================

    function textOf(element) {

        return (element.textContent || '')
            .replace(/\s+/g, ' ')
            .trim();
    }


    function classText(element) {

        const value =
            element.getAttribute('class');

        return value || '';
    }


    function findOverlays() {

        const found = new Set();

        for (const selector of OVERLAY_SELECTORS) {

            try {

                for (const element of document.querySelectorAll(selector)) {
                    found.add(element);
                }

            } catch {

                /*
                 * 無効なセレクタは飛ばす
                 */
            }
        }


        return [...found];
    }


    /*
     * 要素そのものに「ツールチップ」の手がかりがあるか
     */
    function hasTooltipHint(element) {

        if (element.getAttribute('role') === 'tooltip') {
            return true;
        }

        if (TOOLTIP_HINT_PATTERN.test(element.tagName)) {
            return true;
        }

        return TOOLTIP_HINT_PATTERN.test(classText(element));
    }


    /*
     * ツールチップらしいかを判定し、理由を返す。
     * 消さない場合は ok: false と、その理由
     */
    function judge(element) {

        if (!hasTooltipHint(element)) {
            return { ok: false, reason: '手がかりなし' };
        }

        if (element.closest(PROTECTED_SELECTOR)) {
            return { ok: false, reason: 'メニュー・ダイアログの中' };
        }

        if (element.matches(INTERACTIVE_SELECTOR) ||
            element.querySelector(INTERACTIVE_SELECTOR)) {
            return { ok: false, reason: '操作できる部品を含む' };
        }

        if (textOf(element).length > MAX_TOOLTIP_TEXT_LENGTH) {
            return { ok: false, reason: '文字が長い' };
        }


        return { ok: true, reason: 'ツールチップ' };
    }


    // ============================================================
    // 判定: 本体（JS の保険）
    // ============================================================

    /*
     * オーバーレイの中を見て、ツールチップらしい要素に印を付ける。
     * 手がかりを持つ要素の中で一番外側のものに印を付ける
     * （中の小要素にだけ付けると、黒い背景の枠が残ることがあるため）
     */
    function scan() {

        scanTimer = null;


        const next = new Set();

        if (!disabled) {

            for (const overlay of findOverlays()) {

                for (const element of overlay.querySelectorAll('*')) {

                    if (!judge(element).ok) {
                        continue;
                    }


                    /*
                     * 外側がすでに印の対象なら、内側には付けない
                     */
                    const outer =
                        [...next].some(
                            other => other !== element && other.contains(element)
                        );

                    if (!outer) {
                        next.add(element);
                    }
                }
            }
        }


        /*
         * 前回印を付けたが今回は当たらなかった要素から印を外す。
         * 要素が使い回されて別の中身（メニューなど）になった場合に、消したままにしない
         */
        for (const element of marked) {

            if (!next.has(element)) {
                element.removeAttribute(MARK_ATTR);
            }
        }


        for (const element of next) {

            if (element.getAttribute(MARK_ATTR) !== 'hidden') {
                element.setAttribute(MARK_ATTR, 'hidden');
            }
        }


        marked = next;
    }


    function scheduleScan(delay = SCAN_DEBOUNCE_MS) {

        if (scanTimer !== null) {
            return;
        }


        scanTimer =
            setTimeout(
                scan,
                delay
            );
    }


    // ============================================================
    // 監視
    // ============================================================

    function isInsideOverlay(node) {

        const element =
            node.nodeType === Node.ELEMENT_NODE ?
                node :
                node.parentElement;

        if (!element) {
            return false;
        }


        return OVERLAY_SELECTORS.some(selector => {

            try {

                return !!element.closest(selector) ||
                    !!element.querySelector?.(selector);

            } catch {

                return false;
            }
        });
    }


    function recordWatch(mutations) {

        for (const mutation of mutations) {

            for (const node of mutation.addedNodes) {

                if (node.nodeType !== Node.ELEMENT_NODE) {
                    continue;
                }

                if (!isInsideOverlay(node)) {
                    continue;
                }


                watchLog.push({
                    時刻: new Date().toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo' }),
                    要素: describe(node),
                    文字: textOf(node).slice(0, 40),
                    判定: judge(node).reason
                });

                if (watchLog.length > WATCH_LOG_LIMIT) {
                    watchLog.shift();
                }

                console.log(
                    '[Gemini ツールチップ非表示] 追加:',
                    describe(node),
                    textOf(node).slice(0, 40),
                    node
                );
            }
        }
    }


    function startObserver() {

        const observer =
            new MutationObserver(mutations => {

                if (watching) {
                    recordWatch(mutations);
                }


                /*
                 * オーバーレイに関係する変化だけで判定し直す。
                 * 自分で付けた印（属性）の変化は attributes を見ていないので拾わない
                 * （無限ループ防止）
                 */
                const relevant =
                    mutations.some(
                        mutation => isInsideOverlay(mutation.target)
                    );

                if (relevant) {
                    scheduleScan();
                }


                /*
                 * サイト側の作り直しで <style> が消えたら入れ直す
                 */
                if (!disabled && styleElement && !styleElement.isConnected) {

                    styleElement = null;

                    injectStyle();
                }
            });


        /*
         * document-start では <body> がまだ無い。
         * document 自体を見ておけば、あとから作られるオーバーレイも拾える
         */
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
    // 診断
    // ============================================================

    function describe(element) {

        if (!element || !element.tagName) {
            return '(なし)';
        }


        const id =
            element.id ? `#${element.id}` : '';

        const classes =
            [...element.classList]
                .slice(0, 4)
                .map(name => `.${name}`)
                .join('');

        const role =
            element.getAttribute('role');


        return (
            element.tagName.toLowerCase() +
            id +
            classes +
            (role ? `[role=${role}]` : '')
        );
    }


    function isShown(element) {

        try {

            return getComputedStyle(element).display !== 'none' &&
                element.getClientRects().length > 0;

        } catch {

            return false;
        }
    }


    function dump() {

        scan();


        console.log(`Gemini ツールチップ非表示 v${VERSION}`);
        console.log(`無効中: ${disabled ? 'はい' : 'いいえ'}`);
        console.log(`style 注入: ${styleElement?.isConnected ? 'あり' : 'なし'}`);


        const ruleRows =
            CSS_RULES.map(rule => {

                let count;

                try {

                    count = document.querySelectorAll(rule).length;

                } catch {

                    count = '無効';
                }

                return { 一致数: count, CSSルール: rule };
            });

        console.log('■ CSS ルールごとの一致数');
        console.table(ruleRows);


        const overlayRows = [];

        for (const overlay of findOverlays()) {

            for (const element of overlay.querySelectorAll('*')) {

                /*
                 * 手がかりのある要素と、オーバーレイ直下の枠だけを出す
                 */
                if (!hasTooltipHint(element) &&
                    element.parentElement !== overlay) {
                    continue;
                }


                overlayRows.push({
                    要素: describe(element),
                    文字: textOf(element).slice(0, 40),
                    判定: judge(element).reason,
                    印: element.getAttribute(MARK_ATTR) || '',
                    表示中: isShown(element) ? 'はい' : 'いいえ'
                });
            }
        }

        console.log(`■ オーバーレイの中身（${overlayRows.length} 件）`);

        if (overlayRows.length > 0) {

            console.table(overlayRows);

        } else {

            console.log('  なし。ツールチップを出したまま実行するか、watch() を使う。');
        }


        if (watchLog.length > 0) {

            console.log('■ watch() の記録');
            console.table(watchLog);
        }


        return { rules: ruleRows, overlay: overlayRows, watch: [...watchLog] };
    }


    function watch() {

        watching = true;

        console.log(
            '[Gemini ツールチップ非表示] 記録を始めた。消えないツールチップの出るボタンに' +
            'マウスを乗せてから __tmGeminiTooltip.dump() を実行する。' +
            '止めるには __tmGeminiTooltip.unwatch()'
        );
    }


    function unwatch() {

        watching = false;
    }


    function off() {

        disabled = true;

        removeStyle();

        scan();

        console.log('[Gemini ツールチップ非表示] 一時的に無効にした（再読み込みで戻る）');
    }


    function on() {

        disabled = false;

        injectStyle();

        scan();

        console.log('[Gemini ツールチップ非表示] 有効にした');
    }


    /*
     * @grant を使うとスクリプトは隔離された環境で動くため、
     * ページのコンソールから呼べるよう unsafeWindow に置く
     */
    try {

        const target =
            typeof unsafeWindow !== 'undefined' ?
                unsafeWindow :
                window;

        target.__tmGeminiTooltip = {
            dump,
            watch,
            unwatch,
            off,
            on,
            scan,
            css: buildCss
        };

    } catch {

        /*
         * 参照できない環境では諦める
         */
    }


    // ============================================================
    // 起動
    // ============================================================

    injectStyle();

    startObserver();


    document.addEventListener(
        'DOMContentLoaded',
        () => {

            injectStyle();

            scan();
        },
        { once: true }
    );


    if (document.readyState !== 'loading') {
        scan();
    }

})();
