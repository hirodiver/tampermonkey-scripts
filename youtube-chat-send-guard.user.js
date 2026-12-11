// ==UserScript==
// @name         YouTube 送信前チェック v1.0.0
// @namespace    local.hiro.tools
// @version      1.0.0
// @description  ライブチャットで送る直前（Enter・送信ボタン）に、自分で登録した語（変換ミスで出る卑猥な語など）が入っていないかを調べ、入っていたら送信を止めて知らせる。打った文字・貼った文字のどちらも対象。文は消さずに残すので、自分で直して送り直す。語はチャット上部の「送信NG」ボタンから登録する（この端末にだけ保存）
// @match        https://www.youtube.com/live_chat*
// @grant        none
// @run-at       document-start
// @homepageURL  https://github.com/hirodiver/tampermonkey-scripts
// @supportURL   https://github.com/hirodiver/tampermonkey-scripts/issues
// @downloadURL  https://raw.githubusercontent.com/hirodiver/tampermonkey-scripts/main/youtube-chat-send-guard.user.js
// @updateURL    https://raw.githubusercontent.com/hirodiver/tampermonkey-scripts/main/youtube-chat-send-guard.user.js
// ==/UserScript==

(function () {
    'use strict';

    /*
     * YouTube のライブチャットは watch ページ内の iframe（/live_chat）で動く。
     * ポップアウトすると同じURLが単独のウィンドウになる。どちらも @match に一致する。
     *
     * 送信は「入力欄で Enter」か「送信ボタン」。どちらも YouTube より先に
     * 捕捉段階で受け取り、登録した語が入っていたら止める。
     *
     * 送信ボタンは YouTube の部品（Polymer）なので、click より前の
     * pointerdown・mousedown・touchend などで送ることがある。そこで
     * ボタンに届く押す系のイベントを全部まとめて止める。
     *
     * 登録した語はこの端末の localStorage にだけ置く。スクリプトには書かない
     * （このリポジトリは公開されている）。
     */

    // ============================================================
    // 設定
    // ============================================================

    // 登録した語の保存先（localStorage のキー）
    const STORE_KEY = 'tm-yt-chat-send-ng-words';

    // 送信を止めた知らせを出しておく時間（ms）。文を直し始めたらすぐ消す
    const NOTICE_MS = 8000;

    // 登録ボタンの見張り間隔（ms）。チャットが作り直されても付け直す
    const SWEEP_MS = 1000;

    // ============================================================
    // 要素探し（構造で狙い、ID・クラスは新旧を順に試す）
    // ============================================================

    // 文字を打つ枠
    const inputSelectors = [
        'yt-live-chat-text-input-field-renderer [contenteditable]',
        'yt-live-chat-message-input-renderer [contenteditable]',
        '#input-panel [contenteditable]'
    ];

    // 入力帯（送信ボタンを探す範囲）
    const inputBarSelectors = [
        'yt-live-chat-message-input-renderer',
        '#input-panel'
    ];

    // 送信ボタン
    const sendButtonSelectors = [
        '#send-button',
        'yt-button-renderer#send-button',
        '[aria-label="送信"]',
        '[aria-label="Send"]'
    ];

    // 送信ボタンの最終手段: id・aria-label に send / 送信 を含む
    const SEND_HINT = /send|送信/i;

    // 自作スクリプトの入力欄は対象外
    const OWN_UI_SELECTOR = '[id^="tm-"], [class^="tm-"]';

    // 上部のボタン（強調ワード・非表示リスト）の並びに入る
    const HEADER_SELECTOR = [
        'yt-live-chat-header-renderer',
        '#chat-header'
    ].join(',');
    const NEIGHBOR_SELECTORS = [
        '.tm-ychl-open',     // 強調ワード
        '.tm-ychide-open'    // 非表示リスト
    ];
    const OPEN_GAP = 6;
    const OPEN_RIGHT = 8;
    const OPEN_FALLBACK_TOP = 56;
    const OPEN_MAX_RATIO = 0.3;
    const HEADER_MAX_RATIO = 0.4;

    // YouTube チャット高さ調整が見出しを細い帯にしているときの目印
    const COMPACT_ATTR = 'data-tm-chat-compact';
    const COMPACT_TOP = 4;

    function findChatInput(target) {
        if (!(target instanceof Element)) {
            target = target && target.parentElement;
        }

        if (!target) {
            return null;
        }

        for (const selector of inputSelectors) {
            const el = target.closest(selector);

            if (el && !el.closest(OWN_UI_SELECTOR)) {
                return el;
            }
        }

        return null;
    }

    function findInputBar(from) {
        for (const selector of inputBarSelectors) {
            const el = from ? from.closest(selector) : document.querySelector(selector);

            if (el) {
                return el;
            }
        }

        return null;
    }

    // 押された要素が送信ボタン（の中）なら、その入力帯を返す
    function sendButtonBar(target) {
        if (!(target instanceof Element)) {
            return null;
        }

        const bar = findInputBar(target);

        if (!bar) {
            return null;
        }

        for (const selector of sendButtonSelectors) {
            const btn = target.closest(selector);

            if (btn && bar.contains(btn)) {
                return bar;
            }
        }

        // 最終手段: 押した所から入力帯までのどこかに send / 送信 の手がかり
        for (let el = target; el && el !== bar; el = el.parentElement) {
            const hint = (el.id || '') + ' ' + (el.getAttribute('aria-label') || '');

            if (SEND_HINT.test(hint)) {
                return bar;
            }
        }

        return null;
    }

    function chatInputIn(bar) {
        for (const selector of inputSelectors) {
            const el = (bar || document).querySelector(selector);

            if (el) {
                return el;
            }
        }

        return null;
    }

    // ============================================================
    // 登録した語と照合
    // ============================================================

    let wordsText = loadWordsText();
    let terms = parseTerms(wordsText);

    function loadWordsText() {
        try {
            return localStorage.getItem(STORE_KEY) || '';
        } catch (e) {
            return '';
        }
    }

    function saveWordsText(value) {
        try {
            localStorage.setItem(STORE_KEY, value);
        } catch (e) {
            // 保存できなくても、このページの間は効く
        }
    }

    /*
     * 比べる前に揃える。
     *   全角・半角（NFKC）、大文字・小文字、カタカナ・ひらがなを同じに扱い、
     *   空白は取る（間に空白を入れて書いても引っかける）
     */
    function normalize(text) {
        let out = String(text || '');

        try {
            out = out.normalize('NFKC');
        } catch (e) {
            // そのまま
        }

        return out
            .toLowerCase()
            .replace(/[ァ-ヶ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
            .replace(/\s+/g, '');
    }

    function parseTerms(text) {
        return String(text || '')
            .split(/\r?\n/)
            .map((line) => normalize(line.trim()))
            .filter(Boolean);
    }

    function setWords(value) {
        wordsText = value;
        terms = parseTerms(value);
        saveWordsText(value);
        updateCount();
    }

    // 文に入っている登録語（元の書き方の行）を返す
    function findHits(text) {
        const target = normalize(text);
        const lines = String(wordsText || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

        return lines.filter((line) => {
            const term = normalize(line);

            return term && target.includes(term);
        });
    }

    // 入力欄の文。スタンプは画像なので alt の文字で数える
    function inputText(input) {
        let out = '';

        const walk = (node) => {
            for (const child of node.childNodes) {
                if (child.nodeType === Node.TEXT_NODE) {
                    out += child.nodeValue;
                } else if (child.nodeName === 'IMG') {
                    out += ' ';
                } else if (child.nodeType === Node.ELEMENT_NODE) {
                    walk(child);
                }
            }
        };

        walk(input);

        return out;
    }

    // ============================================================
    // 送信の横取り
    // ============================================================

    // 診断用: 直近の判定（文の中身は残さない）
    const history = [];

    function record(result, hitCount) {
        history.unshift({
            time: new Date().toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo' }),
            result,
            hits: hitCount
        });

        history.length = Math.min(history.length, 20);
    }

    // 送ってよければ true。だめなら知らせて false
    function allowSend(input, how) {
        if (!input || terms.length === 0) {
            return true;
        }

        const hits = findHits(inputText(input));

        if (hits.length === 0) {
            record(`${how}: 送った`, 0);
            return true;
        }

        record(`${how}: 止めた`, hits.length);
        showNotice(hits, input);

        return false;
    }

    function block(e) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
    }

    // Enter で送る
    window.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) {
            return;
        }

        const input = findChatInput(e.target);

        if (input && !allowSend(input, 'Enter')) {
            block(e);
        }
    }, true);

    // 送信ボタン。押す系のイベントは全部見て、最初の 1 回だけ知らせる
    const PRESS_EVENTS = [
        'pointerdown',
        'mousedown',
        'touchstart',
        'pointerup',
        'mouseup',
        'touchend',
        'click'
    ];

    // 1 回の押し込みで何度も知らせないよう、止めた押し込みの続きは黙って止める（最長 800ms）
    let pressBlockedUntil = 0;

    for (const type of PRESS_EVENTS) {
        window.addEventListener(type, (e) => {
            const bar = sendButtonBar(e.target);

            if (!bar) {
                return;
            }

            // 止めた押し込みの続き（up・click）は黙って止める。click で押し込みは終わり
            if (Date.now() < pressBlockedUntil) {
                block(e);

                if (type === 'click') {
                    pressBlockedUntil = 0;
                }

                return;
            }

            if (type !== 'pointerdown' && type !== 'mousedown' && type !== 'touchstart' && type !== 'click') {
                return;
            }

            const input = chatInputIn(bar);

            if (!allowSend(input, '送信ボタン')) {
                pressBlockedUntil = Date.now() + 800;
                block(e);
            }
        }, true);
    }

    // ============================================================
    // 知らせ
    // ============================================================

    const STYLE_ID = 'tm-ychng-style';
    const NOTICE_ID = 'tm-ychng-notice';
    const PANEL_ID = 'tm-ychng-panel';
    const OPEN_CLASS = 'tm-ychng-open';

    let noticeTimer = null;
    let noticeInput = null;

    function injectStyle() {
        if (document.getElementById(STYLE_ID)) {
            return;
        }

        const style = document.createElement('style');

        style.id = STYLE_ID;
        style.textContent = `
            #${NOTICE_ID} {
                position: fixed;
                left: 8px;
                right: 8px;
                bottom: 72px;
                z-index: 2147483647;
                padding: 10px 12px;
                border-radius: 8px;
                border: 2px solid #d93025;
                background: var(--yt-live-chat-background-color, #fff);
                color: var(--yt-live-chat-primary-text-color, #0f0f0f);
                box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
                font-size: 13px;
                line-height: 1.5;
                pointer-events: none;
            }

            #${NOTICE_ID} .tm-ychng-title {
                font-weight: 700;
            }

            .${OPEN_CLASS} {
                position: fixed;
                right: ${OPEN_RIGHT}px;
                top: ${OPEN_FALLBACK_TOP}px;
                z-index: 9999;
                padding: 3px 10px;
                border-radius: 18px;
                border: 1px solid rgba(0,0,0,.1);
                background: #f2f2f2;
                color: #0f0f0f;
                font-family: Roboto, Arial, sans-serif;
                font-size: 12px;
                font-weight: 600;
                cursor: pointer;
                white-space: nowrap;
            }

            .${OPEN_CLASS}[data-active="true"] {
                box-shadow: inset 3px 0 0 0 #d93025;
            }

            #${PANEL_ID} {
                position: fixed;
                right: ${OPEN_RIGHT}px;
                top: ${OPEN_FALLBACK_TOP + 30}px;
                z-index: 9999;
                box-sizing: border-box;
                width: min(300px, calc(100vw - 16px));
                padding: 12px 14px;
                border-radius: 12px;
                border: 1px solid rgba(0,0,0,.1);
                background: #fff;
                color: #0f0f0f;
                font-family: Roboto, Arial, sans-serif;
                box-shadow: 0 2px 10px rgba(0,0,0,.25);
            }

            #${PANEL_ID}[hidden] {
                display: none;
            }

            #${PANEL_ID} .tm-ychng-label,
            #${PANEL_ID} .tm-ychng-count {
                font-size: 12px;
                opacity: .7;
                line-height: 1.5;
            }

            #${PANEL_ID} .tm-ychng-label {
                margin-bottom: 6px;
            }

            #${PANEL_ID} .tm-ychng-count {
                margin-top: 6px;
            }

            #${PANEL_ID} textarea {
                width: 100%;
                box-sizing: border-box;
                padding: 8px 10px;
                border-radius: 8px;
                border: 1px solid rgba(0,0,0,.1);
                background: #f2f2f2;
                color: #0f0f0f;
                font-family: inherit;
                font-size: 14px;
                line-height: 1.6;
                resize: vertical;
            }

            html[dark] .${OPEN_CLASS} {
                background: #272727;
                color: #f1f1f1;
                border-color: rgba(255,255,255,.1);
            }

            html[dark] #${PANEL_ID} {
                background: #0f0f0f;
                color: #f1f1f1;
                border-color: rgba(255,255,255,.1);
            }

            html[dark] #${PANEL_ID} textarea {
                background: #272727;
                color: #f1f1f1;
                border-color: rgba(255,255,255,.1);
            }
        `;

        (document.head || document.documentElement).appendChild(style);
    }

    function showNotice(hits, input) {
        closeNotice();
        injectStyle();

        const notice = document.createElement('div');

        notice.id = NOTICE_ID;
        notice.setAttribute('role', 'alert');

        const title = document.createElement('div');

        title.className = 'tm-ychng-title';
        title.textContent = '送信を止めました（まだ送っていません）';

        const body = document.createElement('div');

        body.textContent = `登録した語が入っています: ${hits.map((w) => `「${w}」`).join('')}。直してから送ってください`;

        notice.append(title, body);
        (document.body || document.documentElement).appendChild(notice);

        // 文を直し始めたら消す
        noticeInput = input;
        input.addEventListener('input', closeNotice, { once: true });

        noticeTimer = setTimeout(closeNotice, NOTICE_MS);
    }

    function closeNotice() {
        clearTimeout(noticeTimer);
        noticeTimer = null;

        if (noticeInput) {
            noticeInput.removeEventListener('input', closeNotice);
            noticeInput = null;
        }

        const old = document.getElementById(NOTICE_ID);

        if (old) {
            old.remove();
        }
    }

    // ============================================================
    // 登録欄（チャット上部の「送信NG」ボタン）
    // ============================================================

    let openBtn = null;
    let panel = null;
    let textarea = null;
    let countLabel = null;

    function updateCount() {
        if (openBtn) {
            openBtn.dataset.active = terms.length ? 'true' : 'false';
        }

        if (countLabel) {
            const text = terms.length
                ? `${terms.length} 語を登録中。入っていたら送信を止めます`
                : '空のときは何も止めません';

            if (countLabel.textContent !== text) {
                countLabel.textContent = text;
            }
        }
    }

    function buildPanel() {
        if (document.getElementById(PANEL_ID) || !document.body) {
            return;
        }

        injectStyle();

        openBtn = document.createElement('button');
        openBtn.className = OPEN_CLASS;
        openBtn.type = 'button';
        openBtn.textContent = '送信NG';
        openBtn.setAttribute('aria-expanded', 'false');
        openBtn.addEventListener('click', () => {
            panel.hidden = !panel.hidden;
            openBtn.setAttribute('aria-expanded', panel.hidden ? 'false' : 'true');
            positionPanel();

            if (!panel.hidden) {
                textarea.focus();
            }
        });

        panel = document.createElement('div');
        panel.id = PANEL_ID;
        panel.hidden = true;

        const label = document.createElement('div');

        label.className = 'tm-ychng-label';
        label.textContent = '送ってはいけない語を改行区切りで（部分一致。ひらがな・カタカナ、全角・半角、大文字・小文字は同じに扱う）。この端末にだけ保存';

        textarea = document.createElement('textarea');
        textarea.rows = 4;
        textarea.spellcheck = false;
        textarea.value = wordsText;
        textarea.addEventListener('input', () => setWords(textarea.value));

        // 入力中のキーをチャット側へ渡さない
        textarea.addEventListener('keydown', (e) => e.stopPropagation());

        countLabel = document.createElement('div');
        countLabel.className = 'tm-ychng-count';

        panel.append(label, textarea, countLabel);
        document.body.append(openBtn, panel);

        updateCount();
        positionPanel();
    }

    /*
     * 強調ワード・非表示リストのボタンの左隣に並べる。
     * 縦位置は見出し帯の下（細い帯のときは帯の中）
     */
    function positionPanel() {
        if (!openBtn || !panel) {
            return;
        }

        const viewport = window.innerHeight || 0;
        const width = window.innerWidth || 0;
        let top = OPEN_FALLBACK_TOP;

        for (const header of document.querySelectorAll(HEADER_SELECTOR)) {
            const rect = header.getBoundingClientRect();

            if (rect.height <= 0 || (viewport && rect.height > viewport * HEADER_MAX_RATIO)) {
                continue;
            }

            top = Math.max(top, rect.bottom + OPEN_GAP);
        }

        if (document.documentElement.hasAttribute(COMPACT_ATTR)) {
            top = COMPACT_TOP;
        }

        if (viewport) {
            top = Math.min(top, viewport * OPEN_MAX_RATIO);
        }

        top = Math.max(top, 0);

        // 一番左にいる隣のボタンの、さらに左
        let right = OPEN_RIGHT;

        for (const selector of NEIGHBOR_SELECTORS) {
            const neighbor = document.querySelector(selector);

            if (!neighbor || !width) {
                continue;
            }

            const rect = neighbor.getBoundingClientRect();

            if (rect.width > 0) {
                right = Math.max(right, width - rect.left + OPEN_GAP);
            }
        }

        const topPx = top + 'px';
        const rightPx = right + 'px';

        // 同じ値を書き直さない（隣のスクリプトの MutationObserver を無駄に動かさない）
        if (openBtn.style.top !== topPx) {
            openBtn.style.top = topPx;
        }

        if (openBtn.style.right !== rightPx) {
            openBtn.style.right = rightPx;
        }

        const panelTop = (top + 30) + 'px';

        if (panel.style.top !== panelTop) {
            panel.style.top = panelTop;
        }
    }

    function start() {
        buildPanel();

        setInterval(() => {
            buildPanel();
            positionPanel();
        }, SWEEP_MS);

        window.addEventListener('resize', positionPanel);

        // ポップアウトしたチャットなど、別ウィンドウで変えた分を反映する
        window.addEventListener('storage', (e) => {
            if (e.key !== STORE_KEY) {
                return;
            }

            wordsText = loadWordsText();
            terms = parseTerms(wordsText);

            if (textarea && document.activeElement !== textarea) {
                textarea.value = wordsText;
            }

            updateCount();
        });
    }

    if (document.body) {
        start();
    } else {
        document.addEventListener('DOMContentLoaded', start, { once: true });
    }

    // ============================================================
    // 診断
    // ============================================================

    window.__tmYtChatSendGuard = {
        // 直近の判定と、登録語の数（語そのもの・文の中身は出さない）
        dump() {
            const input = chatInputIn(findInputBar());
            const bar = findInputBar();
            const sendBtn = bar
                ? sendButtonSelectors.map((s) => bar.querySelector(s)).find(Boolean)
                : null;

            const report = {
                terms: terms.length,
                input: input ? '見つけた' : '見つからない',
                sendButton: sendBtn ? '見つけた' : '見つからない（押した所の手がかりで判定）'
            };

            console.table([report]);
            console.table(history);

            return { report, history: history.slice() };
        },

        // 文を渡すと、引っかかる語の数だけ返す（送らない）
        check(text) {
            return findHits(text).length;
        },

        set: (value) => {
            setWords(value);

            if (textarea) {
                textarea.value = value;
            }
        }
    };
})();
