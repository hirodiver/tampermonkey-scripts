// ==UserScript==
// @name         X 字幕オフ v1.0.0
// @namespace    local.hiro.tools
// @version      1.0.0
// @description  X の動画の字幕を最初はオフにする（字幕ボタンを押した動画だけ表示する）
// @match        https://x.com/*
// @match        https://twitter.com/*
// @match        https://mobile.x.com/*
// @match        https://mobile.twitter.com/*
// @grant        none
// @run-at       document-start
// @noframes
// @homepageURL  https://github.com/hirodiver/tampermonkey-scripts
// @supportURL   https://github.com/hirodiver/tampermonkey-scripts/issues
// @downloadURL  https://raw.githubusercontent.com/hirodiver/tampermonkey-scripts/main/x-captions-off.user.js
// @updateURL    https://raw.githubusercontent.com/hirodiver/tampermonkey-scripts/main/x-captions-off.user.js
// ==/UserScript==

/*
 * X の動画の字幕を、最初はオフにする。
 *
 * X には「字幕を最初からオフにする」設定が無い（Web版は動画ごとの CC ボタンだけ）。
 * そこで、ブラウザ標準の字幕の仕組み（<video> の textTracks）を押さえる。
 *
 *   - 字幕・キャプションのトラック（kind が captions / subtitles）は、
 *     X が表示に切り替えようとしても（mode = 'showing' / 'hidden'）、
 *     ブラウザが自動で選んでも、すぐ 'disabled' に戻す
 *   - 字幕ボタン（名前に「字幕」「キャプション」「CC」などを含むボタン）を
 *     押した動画だけは、X の切り替えをそのまま通す
 *   - 動画の中身が入れ替わったら（emptied）、許可は消える
 *
 * Xの data-testid には依存しない。X の作りが変わっても、
 * 字幕を <video> の textTracks で出している限り効く。
 *
 * ■ 診断（iPhone でも使える）
 *   URL の末尾に #tmcaptions を付けて開くと、画面下に診断パネルが出る。
 *   （例: https://x.com/home#tmcaptions ）
 *   「コピー」を押すとレポートがクリップボードに入る。
 *   コンソールが使える環境なら __tmXCaptionsOff.dump() でも同じものが出る。
 */

(function () {
    'use strict';

    // ============================================================
    // 設定
    // ============================================================

    const VERSION = '1.0.0';

    // 止める字幕トラックの種類（metadata などは触らない）
    const CAPTION_KINDS = [
        'captions',
        'subtitles'
    ];

    /*
     * 字幕ボタンとみなす名前（aria-label・title・短い文字列）。
     * X のボタン名は確認できていないので、ありそうな語を広めに入れる
     */
    const CAPTION_LABEL_PATTERN =
        /字幕|キャプション|caption|subtitle|(^|[^A-Za-z])CC([^A-Za-z]|$)/i;

    // ボタンの文字列をラベルとして見る上限（長い文は投稿本文なので見ない）
    const MAX_LABEL_TEXT_LENGTH = 30;

    // ボタンらしい要素
    const BUTTON_SELECTORS = [
        'button',
        '[role="button"]',
        '[role="menuitem"]',
        '[role="menuitemcheckbox"]',
        '[role="menuitemradio"]',
        '[role="switch"]',
        '[role="checkbox"]'
    ];

    // 字幕ボタンから動画を探して祖先を遡る上限
    const MAX_PLAYER_ANCESTORS = 15;

    // 字幕を許可した動画に付ける印（CSS の保険で使う）
    const ALLOWED_ATTRIBUTE = 'data-tm-captions-allowed';

    // 注入する <style> の id
    const STYLE_ID = 'tm-x-captions-off-style';

    // 診断パネル
    const DIAGNOSTIC_HASH = 'tmcaptions';

    const PANEL_ID = 'tm-x-captions-off-panel';

    // 診断パネルを開いている間の更新間隔（ミリ秒）
    const PANEL_REFRESH_MS = 1500;

    // 診断用に残す出来事の数
    const MAX_EVENTS = 30;


    // ============================================================
    // 状態
    // ============================================================

    // 字幕を許可した動画
    const allowedVideos = new WeakSet();

    // textTracks に見張りを付けた動画
    const watchedVideos = new WeakSet();

    // 診断用の記録
    const events = [];

    let blockedCount = 0;

    let panelTimer = null;


    // ============================================================
    // 小物
    // ============================================================

    function record(message) {

        const time =
            new Intl.DateTimeFormat('ja-JP', {
                timeZone: 'Asia/Tokyo',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit'
            }).format(new Date());


        events.push(`${time} ${message}`);

        if (events.length > MAX_EVENTS) {
            events.shift();
        }
    }


    function isCaptionTrack(track) {

        return (
            !!track &&
            CAPTION_KINDS.includes(track.kind)
        );
    }


    function trackName(track) {

        return (
            `${track.kind}` +
            `:${track.language || '?'}` +
            `:${track.label || '名前なし'}`
        );
    }


    function allVideos() {

        return [...document.querySelectorAll('video')];
    }


    function captionTracksOf(video) {

        return [...video.textTracks]
            .filter(isCaptionTrack);
    }


    /*
     * トラックがどの動画のものかを探す。
     * 画面上の動画は多くないので、全部の textTracks を見る
     */
    function findVideoOf(track) {

        for (const video of allVideos()) {

            for (const candidate of video.textTracks) {

                if (candidate === track) {
                    return video;
                }
            }
        }

        return null;
    }


    function isAllowed(video) {

        return (
            !!video &&
            allowedVideos.has(video)
        );
    }


    function setAllowed(video, allowed) {

        if (allowed) {

            allowedVideos.add(video);

            video.setAttribute(ALLOWED_ATTRIBUTE, '');

        } else {

            allowedVideos.delete(video);

            video.removeAttribute(ALLOWED_ATTRIBUTE);
        }
    }


    // ============================================================
    // 字幕トラックの mode を押さえる
    // ============================================================

    /*
     * TextTrack.prototype.mode の setter を差し替える。
     * X が字幕を出そうとして mode を変えた瞬間に止めるので、一瞬も出ない
     */
    const modeDescriptor =
        typeof TextTrack !== 'undefined' ?
            Object.getOwnPropertyDescriptor(TextTrack.prototype, 'mode') :
            undefined;


    function setModeRaw(track, value) {

        if (modeDescriptor && modeDescriptor.set) {

            modeDescriptor.set.call(track, value);

        } else {

            track.mode = value;
        }
    }


    function getModeRaw(track) {

        if (modeDescriptor && modeDescriptor.get) {
            return modeDescriptor.get.call(track);
        }

        return track.mode;
    }


    function shouldBlock(track, value) {

        if (value === 'disabled') {
            return false;
        }

        if (!isCaptionTrack(track)) {
            return false;
        }


        /*
         * 動画が見つからないトラック（まだ画面に無い動画）は止める。
         * 最初はオフ、が目的なので、迷ったら止める側に倒す
         */
        return !isAllowed(findVideoOf(track));
    }


    function patchModeSetter() {

        if (!modeDescriptor || !modeDescriptor.set) {

            record('TextTrack.mode を差し替えられない（textTracks の見張りだけで動く）');

            return;
        }


        Object.defineProperty(TextTrack.prototype, 'mode', {
            configurable: true,
            enumerable: modeDescriptor.enumerable,

            get() {
                return modeDescriptor.get.call(this);
            },

            set(value) {

                if (shouldBlock(this, value)) {

                    blockedCount++;

                    record(`X が字幕を ${value} にしようとしたので止めた（${trackName(this)}）`);

                    modeDescriptor.set.call(this, 'disabled');

                    return;
                }


                modeDescriptor.set.call(this, value);
            }
        });
    }


    /*
     * ブラウザが自動で字幕を選んだ場合（setter を通らない）の対処。
     * 動画の字幕トラックを見て、許可していなければ消す
     */
    function enforceVideo(video) {

        if (isAllowed(video)) {
            return;
        }


        for (const track of captionTracksOf(video)) {

            const mode =
                getModeRaw(track);

            if (mode === 'disabled') {
                continue;
            }


            blockedCount++;

            record(`字幕が ${mode} になっていたので消した（${trackName(track)}）`);

            setModeRaw(track, 'disabled');
        }
    }


    function watchVideo(video) {

        if (watchedVideos.has(video)) {

            enforceVideo(video);

            return;
        }


        watchedVideos.add(video);


        video.textTracks.addEventListener(
            'addtrack',
            () => enforceVideo(video)
        );

        video.textTracks.addEventListener(
            'change',
            () => enforceVideo(video)
        );


        enforceVideo(video);
    }


    function watchAllVideos() {

        allVideos().forEach(watchVideo);
    }


    // ============================================================
    // 動画の見つけ方
    // ============================================================

    /*
     * メディアのイベントは泡立たないが、capture なら document で拾える。
     * 動画が読み込まれた・再生された時点で必ず見張りを付ける
     */
    function listenMediaEvents() {

        const mediaEvents = [
            'loadstart',
            'loadedmetadata',
            'loadeddata',
            'play',
            'playing'
        ];


        for (const type of mediaEvents) {

            document.addEventListener(
                type,
                event => {

                    if (event.target instanceof HTMLVideoElement) {
                        watchVideo(event.target);
                    }
                },
                true
            );
        }


        /*
         * 動画の中身が入れ替わったら（X は動画要素を使い回すことがある）、
         * 前の動画で押した字幕の許可は消す
         */
        document.addEventListener(
            'emptied',
            event => {

                const video = event.target;

                if (!(video instanceof HTMLVideoElement)) {
                    return;
                }


                if (isAllowed(video)) {

                    record('動画の中身が入れ替わったので、字幕の許可を外した');

                    setAllowed(video, false);
                }


                watchVideo(video);
            },
            true
        );
    }


    function observeVideos() {

        const observer =
            new MutationObserver(mutations => {

                for (const mutation of mutations) {

                    for (const node of mutation.addedNodes) {

                        if (!(node instanceof Element)) {
                            continue;
                        }


                        /*
                         * 自作の診断パネルの変更は無視する
                         */
                        if (node.closest(`#${PANEL_ID}`)) {
                            continue;
                        }


                        if (node instanceof HTMLVideoElement) {

                            watchVideo(node);

                        } else if (node.querySelector) {

                            node.querySelectorAll('video')
                                .forEach(watchVideo);
                        }
                    }
                }
            });


        observer.observe(document, {
            childList: true,
            subtree: true
        });
    }


    // ============================================================
    // 字幕ボタン（ユーザーが自分で字幕を出す）
    // ============================================================

    function labelOf(button) {

        const parts = [
            button.getAttribute('aria-label') || '',
            button.getAttribute('title') || ''
        ];


        const text =
            (button.textContent || '')
                .replace(/\s+/g, ' ')
                .trim();

        if (text.length <= MAX_LABEL_TEXT_LENGTH) {
            parts.push(text);
        }


        return parts
            .filter(Boolean)
            .join(' / ');
    }


    function findCaptionButton(target) {

        if (!(target instanceof Element)) {
            return null;
        }


        const button =
            target.closest(BUTTON_SELECTORS.join(','));

        if (!button) {
            return null;
        }


        return CAPTION_LABEL_PATTERN.test(labelOf(button)) ?
            button :
            null;
    }


    /*
     * 字幕ボタンの近くにある動画（同じプレイヤーの中）を探す
     */
    function findPlayerVideo(button) {

        let current = button.parentElement;

        for (
            let depth = 0;
            depth < MAX_PLAYER_ANCESTORS && current;
            depth++
        ) {

            const video =
                current.querySelector('video');

            if (video) {
                return video;
            }


            current = current.parentElement;
        }


        return null;
    }


    /*
     * ボタンがプレイヤーの外（設定メニューなど）にある場合は、
     * 再生中の動画、無ければ画面に一番大きく出ている動画を対象にする
     */
    function pickActiveVideo() {

        const videos = allVideos();


        const playing =
            videos.find(video => !video.paused && !video.ended);

        if (playing) {
            return playing;
        }


        let best = null;
        let bestArea = 0;

        for (const video of videos) {

            const rect =
                video.getBoundingClientRect();

            const visibleHeight =
                Math.min(rect.bottom, innerHeight) -
                Math.max(rect.top, 0);

            const area =
                Math.max(0, visibleHeight) *
                Math.max(0, rect.width);

            if (area > bestArea) {

                best = video;

                bestArea = area;
            }
        }


        return best;
    }


    /*
     * 押した時点で許可していなければ「出したい」、
     * 許可していれば「消したい」とみなす（X の処理より先に決める）
     */
    function onPointer(event) {

        const button =
            findCaptionButton(event.target);

        if (!button) {
            return;
        }


        const video =
            findPlayerVideo(button) ||
            pickActiveVideo();

        if (!video) {

            record(`字幕ボタン「${labelOf(button)}」を押したが、動画が見つからない`);

            return;
        }


        watchVideo(video);


        const next =
            !isAllowed(video);

        setAllowed(video, next);


        record(
            `字幕ボタン「${labelOf(button)}」を押した → ` +
            (next ? '字幕を許可' : '字幕の許可を外した')
        );


        if (!next) {
            enforceVideo(video);
        }
    }


    /*
     * タップ（pointerdown）とキーボード（Enter / Space の click）の両方で拾う。
     * 1回の操作で2回数えないよう、直前に pointerdown で数えた click は捨てる
     */
    let lastPointerTarget = null;

    function listenCaptionButtons() {

        document.addEventListener(
            'pointerdown',
            event => {

                lastPointerTarget = event.target;

                onPointer(event);
            },
            true
        );


        document.addEventListener(
            'click',
            event => {

                if (event.detail > 0 && event.target === lastPointerTarget) {

                    lastPointerTarget = null;

                    return;
                }


                lastPointerTarget = null;

                onPointer(event);
            },
            true
        );
    }


    // ============================================================
    // CSS の保険
    // ============================================================

    /*
     * ブラウザ標準の字幕表示（::cue）を、許可していない動画では透明にする。
     * textTracks を消し損ねたときの保険
     */
    function ensureStyle() {

        if (document.getElementById(STYLE_ID)) {
            return;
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
        style.textContent =
            `video:not([${ALLOWED_ATTRIBUTE}])::cue {\n` +
            '    color: transparent !important;\n' +
            '    background-color: transparent !important;\n' +
            '    text-shadow: none !important;\n' +
            '}\n';


        root.appendChild(style);
    }


    // ============================================================
    // 診断
    // ============================================================

    function buildRows() {

        return allVideos().map((video, index) => {

            const tracks =
                [...video.textTracks]
                    .map(track => `${trackName(track)}=${getModeRaw(track)}`)
                    .join(', ');


            const rect =
                video.getBoundingClientRect();


            return {
                番号:
                    index,

                再生中:
                    !video.paused && !video.ended,

                字幕許可:
                    isAllowed(video),

                トラック:
                    tracks || '（なし）',

                大きさ:
                    `${Math.round(rect.width)}×${Math.round(rect.height)} @y${Math.round(rect.top)}`
            };
        });
    }


    /*
     * 動画の近くにあるボタンの名前。
     * 字幕ボタンが CAPTION_LABEL_PATTERN に当たっていないときの手がかり
     */
    function buildButtonRows() {

        const rows = [];

        for (const [index, video] of allVideos().entries()) {

            let container = video;

            for (let depth = 0; depth < 6 && container.parentElement; depth++) {
                container = container.parentElement;
            }


            for (const button of container.querySelectorAll(BUTTON_SELECTORS.join(','))) {

                const label =
                    labelOf(button);

                if (!label) {
                    continue;
                }


                rows.push({
                    動画:
                        index,

                    ボタン:
                        label,

                    字幕ボタン扱い:
                        CAPTION_LABEL_PATTERN.test(label)
                });
            }
        }


        return rows;
    }


    function buildReport() {

        const lines = [
            `X 字幕オフ v${VERSION}`,
            `URL: ${location.href}`,
            `UA: ${navigator.userAgent}`,
            `mode の差し替え: ${modeDescriptor && modeDescriptor.set ? 'あり' : 'なし'}`,
            `止めた回数: ${blockedCount}`,
            '',
            '■ 動画'
        ];


        const rows = buildRows();

        if (rows.length === 0) {
            lines.push('（動画なし）');
        }

        for (const row of rows) {
            lines.push(JSON.stringify(row));
        }


        lines.push('', '■ 動画の近くのボタン');

        for (const row of buildButtonRows()) {
            lines.push(JSON.stringify(row));
        }


        lines.push('', '■ 出来事（新しい順）');

        for (const event of [...events].reverse()) {
            lines.push(event);
        }


        return lines.join('\n');
    }


    function dump() {

        console.log(`X 字幕オフ v${VERSION} 止めた回数: ${blockedCount}`);

        console.table(buildRows());

        console.table(buildButtonRows());

        console.log([...events].reverse().join('\n'));


        return buildReport();
    }


    function isPanelRequested() {

        return location.hash
            .replace(/^#/, '')
            .includes(DIAGNOSTIC_HASH);
    }


    function renderPanel() {

        if (!document.body) {
            return;
        }


        let panel =
            document.getElementById(PANEL_ID);

        if (!panel) {

            panel = document.createElement('div');

            panel.id = PANEL_ID;

            Object.assign(panel.style, {
                position: 'fixed',
                left: '0',
                right: '0',
                bottom: '0',
                zIndex: '2147483647',
                maxHeight: '45vh',
                overflow: 'auto',
                background: 'rgba(0, 0, 0, 0.88)',
                color: '#fff',
                font: '11px/1.4 monospace',
                padding: '8px',
                boxSizing: 'border-box'
            });


            const copyButton =
                document.createElement('button');

            copyButton.textContent = 'コピー';

            Object.assign(copyButton.style, {
                marginBottom: '6px',
                padding: '4px 12px',
                fontSize: '13px'
            });

            copyButton.addEventListener('click', async () => {

                try {

                    await navigator.clipboard
                        .writeText(buildReport());

                    copyButton.textContent = 'コピーした';

                } catch {

                    copyButton.textContent = 'コピーできない';
                }
            });


            const pre =
                document.createElement('pre');

            pre.className = 'tm-report';

            Object.assign(pre.style, {
                margin: '0',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-all'
            });


            panel.append(copyButton, pre);

            document.body.appendChild(panel);
        }


        panel.querySelector('.tm-report').textContent =
            buildReport();
    }


    function updatePanel() {

        if (!isPanelRequested()) {

            clearInterval(panelTimer);

            panelTimer = null;

            document.getElementById(PANEL_ID)?.remove();

            return;
        }


        renderPanel();


        if (!panelTimer) {

            panelTimer =
                setInterval(renderPanel, PANEL_REFRESH_MS);
        }
    }


    // ============================================================
    // 起動
    // ============================================================

    patchModeSetter();

    listenMediaEvents();

    listenCaptionButtons();

    observeVideos();

    ensureStyle();

    if (!document.getElementById(STYLE_ID)) {

        document.addEventListener(
            'DOMContentLoaded',
            ensureStyle,
            { once: true }
        );
    }


    document.addEventListener(
        'DOMContentLoaded',
        () => {

            watchAllVideos();

            updatePanel();
        },
        { once: true }
    );

    if (document.readyState !== 'loading') {

        watchAllVideos();

        updatePanel();
    }


    window.addEventListener('hashchange', updatePanel);


    window.__tmXCaptionsOff = {
        version: VERSION,
        dump
    };

})();
