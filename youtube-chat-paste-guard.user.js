// ==UserScript==
// @name         YouTube 貼り付け確認 v1.1.0
// @namespace    local.hiro.tools
// @version      1.1.0
// @description  ライブチャットの入力欄への貼り付けを調べ、うっかり住所などを貼って送る事故を防ぐ。27 文字を超えるものは貼らずにクリップボードを丸ごと空にする。27 文字までで、ふつうの文字（かな・漢字・英字・数字）が混ざるものは貼る前に止め、中身を見せて「貼る／やめる」を聞く。絵文字・YouTube のスタンプ・記号と、「888」「wwww」「KPKP」のような5字までの並びの繰り返しだけなら、そのまま貼る（歌枠の弾幕はそのまま使える）
// @match        https://www.youtube.com/live_chat*
// @grant        none
// @run-at       document-start
// @homepageURL  https://github.com/hirodiver/tampermonkey-scripts
// @supportURL   https://github.com/hirodiver/tampermonkey-scripts/issues
// @downloadURL  https://raw.githubusercontent.com/hirodiver/tampermonkey-scripts/main/youtube-chat-paste-guard.user.js
// @updateURL    https://raw.githubusercontent.com/hirodiver/tampermonkey-scripts/main/youtube-chat-paste-guard.user.js
// ==/UserScript==

(function () {
    'use strict';

    /*
     * YouTube のライブチャットは watch ページ内の iframe（/live_chat）で動く。
     * ポップアウトすると同じURLが単独のウィンドウになる。どちらも @match に一致する。
     *
     * 貼り付け（Ctrl+V・右クリックの貼り付け・ドラッグで落とす）を、YouTube より先に
     * 横取りして中身を調べる。
     *
     *   絵文字・スタンプ・記号・同じ字の繰り返しだけ → 何もしない（YouTube がふつうに貼る）
     *   それ以外の文字が混ざる                       → 止めて確認の枠を出す
     *
     * 確認の枠では「やめる」に最初からフォーカスを置く。反射で Enter を押しても
     * 貼られず、チャットにも送られない。
     */

    // ============================================================
    // 設定
    // ============================================================

    // これより長い貼り付けは、中身にかかわらず貼らず、クリップボードを丸ごと空にする（文字数）。
    // 弾幕はこれより長くならない（hirodiver の使い方から決めた値）。
    // 文字数は見た目の 1 字を 1 と数える（❤️‍🔥 も 1）
    const MAX_PASTE_LENGTH = 27;

    // 長すぎて空にしたことを知らせる表示を出しておく時間（ms）
    const NOTICE_MS = 4000;

    // 「ふつうの文字」とみなす文字。住所・名前・電話番号・メールに使う字だけ。
    // これ以外の字（顔文字に使う ω・Д・و など）は記号と同じ扱いにする
    const TEXT_CHAR = /[\p{Script=Latin}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\p{N}]/u;

    // 一度「貼る」を選んだ文字は、このページを開いている間は聞かずに貼る。
    // 同じ弾幕を何度も貼る歌枠向け。覚えるのはメモリの中だけで、再読み込みで忘れる
    const REMEMBER_CONFIRMED = true;

    // 同じ並びの繰り返しだけなら弾幕とみなして通す。その並びの最大の字数。
    // 1 字（888・wwww）から、この字数（ありがとうありがとう）まで。
    // 2 字以上の並びは 2 回以上繰り返したときだけ通す
    const MAX_REPEAT_UNIT = 5;

    // 確認の枠に出す中身の長さ（文字数）
    const PREVIEW_LENGTH = 120;

    // 確認の枠を出したまま放っておいたら、貼らずに閉じるまでの時間（ms）
    const AUTO_CANCEL_MS = 20000;

    // ============================================================
    // 要素探し（入力欄は構造で狙う）
    // ============================================================

    // 文字を打つ枠。上から順に試し、最後は「チャットの中の contenteditable」で拾う
    const inputSelectors = [
        'yt-live-chat-text-input-field-renderer [contenteditable]',
        'yt-live-chat-message-input-renderer [contenteditable]',
        '#input-panel [contenteditable]',
        '[contenteditable="true"]',
        '[contenteditable=""]'
    ];

    // 自作スクリプト（強調ワード・非表示リストなど）の入力欄は対象外
    const OWN_UI_SELECTOR = '[id^="tm-"], [class^="tm-"]';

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

    // ============================================================
    // 中身の判定
    // ============================================================

    // YouTube のスタンプ（メンバースタンプなど）を文字にしたときの形 ":_name:" ":name:"
    const STAMP_TOKEN = /:[\p{L}\p{N}_\-]+:/gu;

    // 絵文字（肌の色・合成用の見えない字・国旗・キーキャップを含む）
    const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}‍︎️⃣]/gu;

    // 記号・句読点・空白・制御文字
    const SYMBOL = /[\p{S}\p{P}\p{Z}\p{C}\s]/gu;

    /*
     * 貼ろうとしている文字を調べる。
     * 戻り値: { safe, reason, leftover }
     *   leftover … 絵文字・スタンプ・記号を除いたあとに残った「ふつうの文字」
     */
    function classify(text) {
        const raw = String(text || '');

        const length = countChars(raw);

        if (length > MAX_PASTE_LENGTH) {
            return {
                safe: false,
                tooLong: true,
                reason: `長すぎる（${length} 文字。${MAX_PASTE_LENGTH} 文字まで）`,
                leftover: ''
            };
        }

        // 全角の数字・英字（８８８ ｗｗｗ）も半角と同じに扱う
        const normalized = raw.normalize('NFKC');

        const leftover = normalized
            .replace(STAMP_TOKEN, ' ')
            .replace(EMOJI, ' ')
            .replace(SYMBOL, ' ');

        const textOnly = Array.from(leftover)
            .map((ch) => (TEXT_CHAR.test(ch) ? ch : ' '))
            .join('');

        const words = textOnly
            .split(' ')
            .filter((word) => word.length > 0);

        // 同じ並びの繰り返し（888・wwww・草・KPKP・ｵｲｵｲ）は弾幕の定番なので通す。
        // 住所・名前・電話番号は、短い並びの繰り返しだけにはならない
        const textWords = words.filter((word) => !isRepeatPattern(word));

        if (textWords.length === 0) {
            return {
                safe: true,
                reason: words.length > 0 ? '絵文字・記号と繰り返しだけ' : '絵文字・スタンプ・記号だけ',
                leftover: ''
            };
        }

        // 空白や絵文字で区切った繰り返し（KP KP KP・ｵｲ🎉ｵｲ🎉）もつなげて見る
        if (isRepeatPattern(textWords.join(''))) {
            return {
                safe: true,
                reason: '区切った繰り返しだけ',
                leftover: ''
            };
        }

        return {
            safe: false,
            reason: 'ふつうの文字が入っている',
            leftover: textWords.join(' ')
        };
    }

    // 見た目の 1 字を 1 と数える（絵文字の合成・肌の色・国旗も 1）
    function countChars(text) {
        if (typeof Intl !== 'undefined' && Intl.Segmenter) {
            let count = 0;

            for (const _ of new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(text)) {
                count++;
            }

            return count;
        }

        return Array.from(text).length;
    }

    /*
     * 短い並びの繰り返しか。末尾が途中で切れていてもよい（KPKPK）。
     *   1 字の並び … 何回でも（草 1 字も通す）
     *   2 字以上   … 2 回以上の繰り返し
     */
    function isRepeatPattern(word) {
        const chars = Array.from(word);

        for (let unit = 1; unit <= MAX_REPEAT_UNIT; unit++) {
            if (unit > 1 && chars.length < unit * 2) {
                break;
            }

            if (chars.every((ch, i) => ch === chars[i % unit])) {
                return true;
            }
        }

        return false;
    }

    // ============================================================
    // 確認の枠
    // ============================================================

    const DIALOG_ID = 'tm-ycpg-dialog';
    const STYLE_ID = 'tm-ycpg-style';

    // 確認待ちの貼り付け
    let pending = null;

    // 「貼る」を選んだ文字（REMEMBER_CONFIRMED のとき）
    const confirmedTexts = new Set();
    let autoCancelTimer = null;

    // 診断用: 直近の判定
    const history = [];

    function injectStyle() {
        if (document.getElementById(STYLE_ID)) {
            return;
        }

        const style = document.createElement('style');

        style.id = STYLE_ID;
        style.textContent = `
            #${DIALOG_ID} {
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
            }

            #${DIALOG_ID} .tm-ycpg-title {
                font-weight: 700;
                margin-bottom: 4px;
            }

            #${DIALOG_ID} .tm-ycpg-preview {
                max-height: 6.5em;
                overflow: auto;
                padding: 4px 6px;
                margin-bottom: 4px;
                border-radius: 4px;
                background: rgba(128, 128, 128, 0.15);
                white-space: pre-wrap;
                word-break: break-all;
            }

            #${DIALOG_ID} .tm-ycpg-note {
                font-size: 12px;
                opacity: 0.8;
                margin-bottom: 8px;
            }

            #${DIALOG_ID} .tm-ycpg-buttons {
                display: flex;
                gap: 8px;
                justify-content: flex-end;
            }

            #${DIALOG_ID} button {
                font: inherit;
                padding: 4px 14px;
                border-radius: 16px;
                border: 1px solid rgba(128, 128, 128, 0.6);
                background: transparent;
                color: inherit;
                cursor: pointer;
            }

            #${DIALOG_ID} button.tm-ycpg-cancel {
                font-weight: 700;
                border-color: #d93025;
            }
        `;

        (document.head || document.documentElement).appendChild(style);
    }

    function previewText(text) {
        const oneLine = String(text).replace(/\r?\n/g, '⏎');
        const chars = Array.from(oneLine);

        if (chars.length <= PREVIEW_LENGTH) {
            return oneLine;
        }

        return chars.slice(0, PREVIEW_LENGTH).join('') + ` …（ほか ${chars.length - PREVIEW_LENGTH} 文字）`;
    }

    function showDialog(text, verdict) {
        closeDialog();
        injectStyle();

        const dialog = document.createElement('div');

        dialog.id = DIALOG_ID;
        dialog.setAttribute('role', 'alertdialog');

        const title = document.createElement('div');

        title.className = 'tm-ycpg-title';
        title.textContent = 'この文字を貼りますか？（まだ貼っていません）';

        const preview = document.createElement('div');

        preview.className = 'tm-ycpg-preview';
        preview.textContent = previewText(text);

        const note = document.createElement('div');

        note.className = 'tm-ycpg-note';
        note.textContent = verdict.leftover
            ? `${verdict.reason}: ${previewText(verdict.leftover).slice(0, 40)}`
            : verdict.reason;

        const buttons = document.createElement('div');

        buttons.className = 'tm-ycpg-buttons';

        const pasteBtn = document.createElement('button');

        pasteBtn.type = 'button';
        pasteBtn.className = 'tm-ycpg-paste';
        pasteBtn.textContent = '貼る';
        pasteBtn.addEventListener('click', confirmPaste);

        const cancelBtn = document.createElement('button');

        cancelBtn.type = 'button';
        cancelBtn.className = 'tm-ycpg-cancel';
        cancelBtn.textContent = 'やめる';
        cancelBtn.addEventListener('click', cancelPaste);

        buttons.append(pasteBtn, cancelBtn);
        dialog.append(title, preview, note, buttons);

        // Esc でやめる。Enter・スペースは押したボタンの動きになる（最初は「やめる」）
        dialog.addEventListener('keydown', (e) => {
            e.stopPropagation();

            if (e.key === 'Escape') {
                e.preventDefault();
                cancelPaste();
            }
        });

        (document.body || document.documentElement).appendChild(dialog);

        // 反射の Enter で貼られないよう、「やめる」にフォーカスを置く
        cancelBtn.focus();

        autoCancelTimer = setTimeout(cancelPaste, AUTO_CANCEL_MS);
    }

    // 長すぎて空にしたことを知らせる（ボタンなし、しばらくして消える）
    function showNotice(message) {
        closeDialog();
        injectStyle();

        const dialog = document.createElement('div');

        dialog.id = DIALOG_ID;
        dialog.setAttribute('role', 'status');

        const title = document.createElement('div');

        title.className = 'tm-ycpg-title';
        title.textContent = message;

        dialog.append(title);
        (document.body || document.documentElement).appendChild(dialog);

        autoCancelTimer = setTimeout(closeDialog, NOTICE_MS);
    }

    /*
     * クリップボードを空にする。貼り付けの操作の最中（ユーザーの操作の直後）なので許される。
     * 新しい方法が使えなければ、コピー操作を起こして中身を空にする
     */
    function clearClipboard() {
        const viaCopyCommand = () => {
            const onCopy = (e) => {
                e.preventDefault();
                e.stopImmediatePropagation();
                e.clipboardData.setData('text/plain', '');
            };

            document.addEventListener('copy', onCopy, true);

            try {
                return document.execCommand('copy');
            } catch (err) {
                return false;
            } finally {
                document.removeEventListener('copy', onCopy, true);
            }
        };

        // 同期で確実に消す。消せなかったときだけ新しい方法も試す
        if (viaCopyCommand()) {
            return Promise.resolve(true);
        }

        if (navigator.clipboard && navigator.clipboard.writeText) {
            return navigator.clipboard.writeText('').then(() => true, () => false);
        }

        return Promise.resolve(false);
    }

    function closeDialog() {
        clearTimeout(autoCancelTimer);
        autoCancelTimer = null;

        const old = document.getElementById(DIALOG_ID);

        if (old) {
            old.remove();
        }
    }

    function confirmPaste() {
        const p = pending;

        pending = null;
        closeDialog();

        if (!p) {
            return;
        }

        if (REMEMBER_CONFIRMED) {
            confirmedTexts.add(p.text);
        }

        restoreCaret(p);
        insertPlainText(p.input, p.text);
        record(p.text, { safe: false, reason: '確認して貼った' });
    }

    function cancelPaste() {
        const p = pending;

        pending = null;
        closeDialog();

        if (p) {
            restoreCaret(p);
        }
    }

    // 貼る前のカーソル位置に戻す
    function restoreCaret(p) {
        if (!p.input.isConnected) {
            return;
        }

        p.input.focus();

        if (p.range) {
            const sel = window.getSelection();

            sel.removeAllRanges();
            sel.addRange(p.range);
        }
    }

    // YouTube が受け取れるよう、ふつうの文字入力として入れる（input イベントが出る）
    function insertPlainText(input, text) {
        if (!input.isConnected) {
            return;
        }

        const ok = document.execCommand('insertText', false, text);

        if (!ok) {
            // 古い方法が使えないときの保険
            input.textContent += text;
            input.dispatchEvent(new InputEvent('input', {
                bubbles: true,
                inputType: 'insertText',
                data: text
            }));
        }
    }

    // ============================================================
    // 貼り付けの横取り
    // ============================================================

    function record(text, verdict) {
        history.unshift({
            time: new Date().toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo' }),
            result: verdict.safe ? 'そのまま貼った' : verdict.reason,
            length: Array.from(String(text)).length
        });

        history.length = Math.min(history.length, 20);
    }

    function onPasteLike(e, data) {
        const input = findChatInput(e.target);

        if (!input || !data) {
            return;
        }

        // スタンプは画像（HTML）で来て、文字としては空のことがある。そのときは通す
        const text = data.getData('text/plain') || '';
        const verdict = confirmedTexts.has(text)
            ? { safe: true, reason: '前に「貼る」を選んだ文字', leftover: '' }
            : classify(text);

        if (verdict.safe) {
            record(text, verdict);
            return;
        }

        // YouTube の貼り付け処理より先に止める
        e.preventDefault();
        e.stopImmediatePropagation();

        // 長すぎるものは聞かずに捨てる（クリップボードも空にする）
        if (verdict.tooLong) {
            pending = null;
            record(text, verdict);

            clearClipboard().then((ok) => {
                showNotice(ok
                    ? `${verdict.reason}ので貼らず、クリップボードを空にしました`
                    : `${verdict.reason}ので貼りませんでした（クリップボードは空にできませんでした）`);
            });

            return;
        }

        const sel = window.getSelection();
        const range = sel && sel.rangeCount > 0 && input.contains(sel.anchorNode)
            ? sel.getRangeAt(0).cloneRange()
            : null;

        pending = { input, text, range };
        record(text, verdict);
        showDialog(text, verdict);
    }

    window.addEventListener('paste', (e) => onPasteLike(e, e.clipboardData), true);
    window.addEventListener('drop', (e) => onPasteLike(e, e.dataTransfer), true);

    // ============================================================
    // 診断
    // ============================================================

    window.__tmYtChatPasteGuard = {
        // 直近の貼り付けの判定（漏れないよう、中身は出さず文字数だけ）
        dump() {
            console.table(history);
            return history.slice();
        },

        // 文字を渡すと判定だけ返す（例: __tmYtChatPasteGuard.check('8888👏')）
        check(text) {
            const verdict = classify(text);

            console.table([verdict]);
            return verdict;
        }
    };
})();
