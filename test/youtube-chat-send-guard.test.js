const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

// youtube-chat-send-guard.user.js の検証用ハーネス。
//
// ライブチャットの見出し・入力欄・送信ボタンを模したDOMに、強調ワード・非表示リスト・
// このスクリプトを流し込み、「登録した語が入っていると Enter でも送信ボタンでも送れない／
// 入っていなければ送れる／文は消えない／揃え方（かな・全角・大小・空白）が効く／
// 登録欄がボタンの並びに入る」を確かめる。
// 登録語は作り物（実際の卑猥な語はリポジトリに書かない）。
//
//   NODE_PATH=$(npm root -g) node test/youtube-chat-send-guard.test.js
//
// YouTube の実DOMそのものではないため、実機確認の代わりにはならない。

const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

const SCRIPT = read('youtube-chat-send-guard.user.js');
const HIGHLIGHT = read('youtube-chat-highlight.user.js');
const HIDE_USERS = read('youtube-hide-chat-users.user.js');

const HTML = `<!doctype html><html><meta charset="utf-8"><body style="margin:0;height:600px;display:flex;flex-direction:column;">
<yt-live-chat-header-renderer style="display:flex;height:48px;align-items:center;">チャット</yt-live-chat-header-renderer>
<div style="flex:1;overflow:auto;"><yt-live-chat-text-message-renderer>コメント</yt-live-chat-text-message-renderer></div>
<yt-live-chat-message-input-renderer style="display:flex;align-items:center;">
  <yt-live-chat-text-input-field-renderer style="display:block;flex:1;">
    <div id="input" contenteditable="" style="min-height:24px;border:1px solid #ccc;"></div>
  </yt-live-chat-text-input-field-renderer>
  <div id="send-button"><yt-button-renderer><button id="send-btn" aria-label="送信" style="width:40px;height:30px;">▶</button></yt-button-renderer></div>
  <div id="other"><button id="heart-btn" aria-label="ハート">♡</button></div>
</yt-live-chat-message-input-renderer>
<script>
  // 模擬の YouTube: Enter・送信ボタン（押した瞬間）で送り、入力欄を空にする
  window.sent = [];
  const input = document.getElementById('input');
  const send = () => { window.sent.push(input.textContent); input.textContent = ''; };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
  document.getElementById('send-btn').addEventListener('pointerdown', send);
  document.getElementById('send-btn').addEventListener('click', () => window.clicked = (window.clicked || 0) + 1);
</script>
</body></html>`;

let failures = 0;

function check(label, ok, detail) {
    console.log(`${ok ? 'OK  ' : 'NG  '}${label}${detail ? '  ' + detail : ''}`);

    if (!ok) {
        failures++;
    }
}

(async () => {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 420, height: 600 } });

    await page.route('https://www.youtube.com/**', (route) => route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: HTML
    }));

    await page.goto('https://www.youtube.com/live_chat?v=abc');
    await page.evaluate(HIGHLIGHT);
    await page.evaluate(HIDE_USERS);
    await page.evaluate(SCRIPT);
    await page.waitForTimeout(1200);

    const typeAndSend = async (text, how) => {
        await page.evaluate(() => {
            window.sent = [];
            document.getElementById('input').textContent = '';
        });
        await page.click('#input');
        await page.keyboard.insertText(text);

        if (how === 'button') {
            await page.click('#send-btn');
        } else {
            await page.keyboard.press('Enter');
        }

        await page.waitForTimeout(50);

        return page.evaluate(() => ({
            sent: window.sent.slice(),
            left: document.getElementById('input').textContent,
            notice: (document.getElementById('tm-ychng-notice') || {}).textContent || ''
        }));
    };

    // 1. 登録が空なら何も止めない
    {
        const r = await typeAndSend('こんばんは', 'enter');

        check('登録が空なら送れる', r.sent.length === 1 && !r.notice, JSON.stringify(r));
    }

    // 2. 登録欄から語を入れる（作り物の語）
    await page.click('.tm-ychng-open');
    await page.fill('#tm-ychng-panel textarea', 'ほげ語\nFUGA');
    await page.click('.tm-ychng-open');

    {
        const r = await typeAndSend('今日もほげ語ですね', 'enter');

        check('Enter: 登録語があると送れない', r.sent.length === 0, JSON.stringify(r));
        check('Enter: 文は消えずに残る', r.left === '今日もほげ語ですね', r.left);
        check('Enter: 知らせが出て、どの語かが分かる', r.notice.includes('「ほげ語」'), r.notice);
    }

    {
        const r = await typeAndSend('ほげ語', 'button');
        const clicked = await page.evaluate(() => window.clicked || 0);

        check('送信ボタン: 登録語があると送れない', r.sent.length === 0 && r.left === 'ほげ語', JSON.stringify(r));
        check('送信ボタン: click まで届かない', clicked === 0, String(clicked));
    }

    // 3. 揃え方: カタカナ・半角カナ・全角英字・小文字・間の空白も引っかける
    for (const [label, text] of [
        ['カタカナで書く', 'ホゲ語だ'],
        ['半角カナで書く', 'ﾎｹﾞ語'],
        ['全角英字・小文字', 'ｆｕｇａ'],
        ['間に空白', 'ほ げ 語']
    ]) {
        const r = await typeAndSend(text, 'enter');

        check(`揃え方: ${label}`, r.sent.length === 0, JSON.stringify(r));
    }

    // 4. 入っていなければ送れる（Enter・ボタン）
    {
        const r1 = await typeAndSend('8888', 'enter');
        const r2 = await typeAndSend('ほげ', 'button');

        check('登録語が無ければ Enter で送れる', r1.sent[0] === '8888', JSON.stringify(r1));
        check('登録語が無ければ送信ボタンで送れる', r2.sent[0] === 'ほげ', JSON.stringify(r2));
    }

    // 5. 直し始めたら知らせが消える
    {
        await typeAndSend('ほげ語', 'enter');
        await page.keyboard.press('Backspace');
        await page.waitForTimeout(50);

        const gone = await page.evaluate(() => !document.getElementById('tm-ychng-notice'));

        check('直し始めたら知らせが消える', gone);
    }

    // 6. Shift+Enter・変換確定の Enter では判定しない
    {
        await page.evaluate(() => {
            window.sent = [];
            document.getElementById('input').textContent = '';
        });
        await page.click('#input');
        await page.keyboard.insertText('ほげ語');

        const composing = await page.evaluate(() => {
            const e = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true });

            document.getElementById('input').dispatchEvent(e);

            return !!document.getElementById('tm-ychng-notice');
        });

        check('変換確定の Enter では知らせない', !composing);
    }

    // 7. ほかのボタン（ハート）は止めない
    {
        const blocked = await page.evaluate(() => {
            let got = false;
            const btn = document.getElementById('heart-btn');

            btn.addEventListener('click', () => { got = true; }, { once: true });
            btn.click();

            return !got;
        });

        check('ほかのボタンは止めない', !blocked);
    }

    // 8. 登録欄のボタンが、強調ワード・非表示リストと重ならず並ぶ
    {
        const rects = await page.evaluate(() => {
            const r = (s) => {
                const b = document.querySelector(s).getBoundingClientRect();

                return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top) };
            };

            return { ng: r('.tm-ychng-open'), hl: r('.tm-ychl-open'), hide: r('.tm-ychide-open') };
        });

        check('「送信NG」ボタンが強調ワードの左に並ぶ', rects.ng.right <= rects.hl.left && rects.hl.right <= rects.hide.left,
            JSON.stringify(rects));
    }

    // 9. 保存: 再読み込みしても登録が残る。診断に語は出ない
    {
        await page.reload();
        await page.evaluate(SCRIPT);
        await page.waitForTimeout(200);

        const r = await typeAndSend('ほげ語', 'enter');
        const dump = await page.evaluate(() => window.__tmYtChatSendGuard.dump());

        check('再読み込みしても登録が残る', r.sent.length === 0, JSON.stringify(r));
        check('dump() に登録語の数が出る', dump.report.terms === 2 && dump.report.sendButton === '見つけた', JSON.stringify(dump.report));
        check('dump() に語・文は出ない', !JSON.stringify(dump).includes('ほげ'), '');
    }

    await browser.close();

    console.log(failures === 0 ? '\nすべて通過' : `\n${failures} 件失敗`);
    process.exit(failures === 0 ? 0 : 1);
})();
