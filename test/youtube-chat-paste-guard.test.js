const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

// youtube-chat-paste-guard.user.js の検証用ハーネス。
//
// ライブチャット下部の入力欄を模したDOMにスクリプトを流し込み、
// 貼り付けを起こして「ふつうの文字は止まる／弾幕（絵文字・スタンプ・記号・繰り返し）は通る／
// 確認で貼れる・やめられる／反射の Enter では貼られない」を確かめる。
// 模擬の YouTube 側にも貼り付け処理を置き、止めたときにそこまで届かないことを見る。
// 住所・電話番号は作り物。
//
//   NODE_PATH=$(npm root -g) node test/youtube-chat-paste-guard.test.js
//
// YouTube の実DOMそのものではないため、実機確認の代わりにはならない。

const SCRIPT = fs.readFileSync(
    path.join(__dirname, '..', 'youtube-chat-paste-guard.user.js'),
    'utf8'
);

const HTML = `<!doctype html><html><meta charset="utf-8"><body style="margin:0;height:600px;">
<div style="height:400px;overflow:auto;">コメント</div>
<input id="tm-ychl-input" placeholder="強調ワード（自作スクリプトの入力欄）">
<yt-live-chat-message-input-renderer style="display:block">
  <yt-live-chat-text-input-field-renderer style="display:block">
    <div id="input" contenteditable="" style="min-height:24px;border:1px solid #ccc;"></div>
  </yt-live-chat-text-input-field-renderer>
</yt-live-chat-message-input-renderer>
<script>
  // 模擬の YouTube: 貼り付けを自前で受け取り、文字として入れる
  window.ytPasteCount = 0;
  window.inputEvents = 0;
  const input = document.getElementById('input');
  input.addEventListener('paste', (e) => {
    window.ytPasteCount++;
    e.preventDefault();
    document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
  });
  input.addEventListener('input', () => { window.inputEvents++; });
</script>
</body></html>`;

let failures = 0;

function check(label, ok, detail) {
    console.log(`${ok ? 'OK  ' : 'NG  '}${label}${detail ? '  ' + detail : ''}`);

    if (!ok) {
        failures++;
    }
}

async function openPage(browser) {
    const context = await browser.newContext();

    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://www.youtube.com' });

    const page = await context.newPage();

    await page.route('https://www.youtube.com/**', (route) => route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: HTML
    }));

    await page.goto('https://www.youtube.com/live_chat?v=abc');
    await page.evaluate(SCRIPT);

    return page;
}

// 入力欄にカーソルを置き、貼り付けを起こす
async function paste(page, text, options) {
    const opts = options || {};

    await page.evaluate(({ text, opts }) => {
        const target = document.querySelector(opts.selector || '#input');

        target.focus();

        const dt = new DataTransfer();

        if (text !== null) {
            dt.setData('text/plain', text);
        }

        if (opts.html) {
            dt.setData('text/html', opts.html);
        }

        const event = opts.drop
            ? new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })
            : new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });

        target.dispatchEvent(event);
    }, { text, opts });

    await page.waitForTimeout(50);
}

async function state(page) {
    return page.evaluate(() => ({
        text: document.getElementById('input').textContent,
        yt: window.ytPasteCount,
        inputs: window.inputEvents,
        dialog: !!document.getElementById('tm-ycpg-dialog'),
        preview: (document.querySelector('#tm-ycpg-dialog .tm-ycpg-preview') || {}).textContent || '',
        focused: document.activeElement ? (document.activeElement.className || document.activeElement.id) : ''
    }));
}

async function reset(page) {
    await page.evaluate(() => {
        document.getElementById('input').textContent = '';
        window.ytPasteCount = 0;
        window.inputEvents = 0;
    });
}

(async () => {
    const browser = await chromium.launch();
    const page = await openPage(browser);

    // 1. 弾幕は止めずに通す
    const safeCases = [
        ['絵文字だけ', '🎉🎉🎉✨👏🏻❤️‍🔥🇯🇵1️⃣'],
        ['スタンプの文字形', ':_hoge::_fuga: :yt:'],
        ['記号・顔文字', '(´・ω・`) ♪～ ٩(ˊᗜˋ*)و (｀Д´)ﾉ'],
        ['同じ字の繰り返し', '8888888 ｗｗｗｗ 草 ８８８'],
        ['弾幕の混ぜ合わせ', '🎶🎶 :_clap::_clap: 8888 ✨✨'],
        ['2 字の繰り返し', 'KPKPKPKPKPKP'],
        ['かなの繰り返し', 'ｵｲｵｲｵｲｵｲ'],
        ['5 字の繰り返し', 'ありがとうありがとう'],
        ['末尾が切れた繰り返し', 'KPKPK'],
        ['区切った繰り返し', 'KP KP KP 🎉'],
        ['絵文字で区切った繰り返し', 'ｵｲ🎉ｵｲ🎉ｵｲ🎉']
    ];

    for (const [label, text] of safeCases) {
        await reset(page);
        await paste(page, text);

        const s = await state(page);

        check(`通す: ${label}`, !s.dialog && s.yt === 1 && s.text === text, JSON.stringify(s));

        await page.keyboard.press('Escape');
    }

    // 2. スタンプが画像だけで来る（文字が空）ときも通す
    {
        await reset(page);
        await paste(page, '', { html: '<img alt=":_hoge:" src="x.png">' });

        const s = await state(page);

        check('通す: 文字が空（スタンプ画像だけ）', !s.dialog && s.yt === 1, JSON.stringify(s));

        await page.keyboard.press('Escape');
    }

    // 3. ふつうの文字は止める
    const blockCases = [
        ['住所', '東京都千代田区架空町1-2-3 サンプルマンション101'],
        ['電話番号', '090-0000-1234'],
        ['郵便番号', '〒100-0000'],
        ['名前', '見本 太郎'],
        ['英文', 'password: hunter2'],
        ['弾幕に文字が混ざる', '🎉🎉 おめでとう 🎉🎉'],
        ['かなの顔文字', 'ｷﾀ━━━(ﾟ∀ﾟ)━━━!!'],
        ['繰り返しが 1 回だけ', 'KP'],
        ['6 字以上の並びの繰り返し', 'おめでとうございおめでとうござい'],
        ['数字の並びの繰り返しでない電話番号', '0312341234'],
    ];

    for (const [label, text] of blockCases) {
        await reset(page);
        await paste(page, text);

        const s = await state(page);

        check(`止める: ${label}`, s.dialog && s.yt === 0 && s.text === '', JSON.stringify({ ...s, preview: s.preview.slice(0, 30) }));

        await page.keyboard.press('Escape');
    }

    // 3b. 長さの境目: 27 文字までは中身で判定、28 文字からは貼らずに捨てる
    {
        const ok27 = '🎉'.repeat(27);
        const heart27 = '❤️‍🔥'.repeat(27);

        await reset(page);
        await paste(page, ok27);

        let s = await state(page);

        check('27 文字の弾幕は通す', !s.dialog && s.yt === 1, JSON.stringify({ dialog: s.dialog, yt: s.yt }));

        await reset(page);
        await paste(page, heart27);
        s = await state(page);

        check('合成絵文字も 1 字と数える（❤️‍🔥 27 個は通す）', !s.dialog && s.yt === 1, JSON.stringify({ dialog: s.dialog, yt: s.yt }));

        await reset(page);
        await paste(page, 'a'.repeat(27) + '　');
        s = await state(page);

        check('28 文字は貼らない', s.yt === 0 && s.text === '', JSON.stringify({ yt: s.yt, text: s.text }));
        check('28 文字は「貼る」を聞かずに知らせだけ出す',
            s.dialog && !(await page.$('#tm-ycpg-dialog button')),
            await page.evaluate(() => (document.getElementById('tm-ycpg-dialog') || {}).textContent));
    }

    // 3c. 本物の Ctrl+V: 長すぎるとクリップボードが空になる。短い弾幕は空にならない
    {
        const realPaste = async (text) => {
            await reset(page);
            await page.evaluate(() => {
                const el = document.getElementById('tm-ycpg-dialog');

                if (el) {
                    el.remove();
                }
            });
            await page.evaluate((t) => navigator.clipboard.writeText(t), text);
            await page.focus('#input');
            await page.keyboard.press('Control+V');
            await page.waitForTimeout(200);

            return {
                clip: await page.evaluate(() => navigator.clipboard.readText()),
                s: await state(page)
            };
        };

        const long = await realPaste('東京都千代田区架空町1-2-3 サンプルマンション101号室');

        check('Ctrl+V: 長すぎると貼らない', long.s.text === '' && long.s.yt === 0, JSON.stringify(long.s));
        check('Ctrl+V: 長すぎるとクリップボードが空になる', long.clip === '', JSON.stringify(long.clip));
        check('Ctrl+V: 空にしたと知らせる', long.s.dialog, '');

        const short = await realPaste('🎉🎉8888');

        check('Ctrl+V: 短い弾幕は貼れる', short.s.text === '🎉🎉8888', JSON.stringify(short.s));
        check('Ctrl+V: 短い弾幕ではクリップボードは残る', short.clip === '🎉🎉8888', JSON.stringify(short.clip));
    }

    // 4. 確認の枠: 中身が見える・最初は「やめる」にフォーカス・反射の Enter では貼られない
    {
        await reset(page);
        await paste(page, '東京都千代田区架空町1-2-3');

        const s = await state(page);

        check('確認の枠に中身が出る', s.preview.includes('東京都千代田区'), s.preview);
        check('最初は「やめる」にフォーカス', s.focused.includes('tm-ycpg-cancel'), s.focused);

        await page.keyboard.press('Enter');

        const after = await state(page);

        check('Enter を押しても貼られない', !after.dialog && after.text === '' && after.yt === 0, JSON.stringify(after));
        check('やめたら入力欄にカーソルが戻る', after.focused === 'input', after.focused);
    }

    // 5. 「貼る」を押すと貼れる（YouTube が受け取れる input イベントも出る）
    {
        await reset(page);
        await paste(page, '見本 太郎');
        await page.click('#tm-ycpg-dialog .tm-ycpg-paste');

        const s = await state(page);

        check('「貼る」で貼れる', !s.dialog && s.text === '見本 太郎', JSON.stringify(s));
        check('貼ると input イベントが出る', s.inputs > 0, JSON.stringify(s));
    }

    // 5b. 一度「貼る」を選んだ文字は、次から聞かない。違う文字はまた聞く
    {
        await reset(page);
        await paste(page, '見本 太郎');

        const again = await state(page);

        check('「貼る」を選んだ文字は次から聞かない', !again.dialog && again.yt === 1, JSON.stringify(again));

        await reset(page);
        await paste(page, '見本 花子');

        const other = await state(page);

        check('違う文字はまた聞く', other.dialog, JSON.stringify(other));

        await page.keyboard.press('Escape');
    }

    // 6. 書きかけの途中に貼る: カーソル位置に入る
    {
        await reset(page);
        await page.evaluate(() => {
            const input = document.getElementById('input');

            input.textContent = 'AAA BBB';
            input.focus();

            const range = document.createRange();

            range.setStart(input.firstChild, 4);
            range.collapse(true);
            window.getSelection().removeAllRanges();
            window.getSelection().addRange(range);
        });
        await page.evaluate(() => {
            const dt = new DataTransfer();

            dt.setData('text/plain', 'xyz ');
            document.getElementById('input').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
        });
        await page.click('#tm-ycpg-dialog .tm-ycpg-paste');

        const s = await state(page);

        check('「貼る」は元のカーソル位置に入る', s.text === 'AAA xyz BBB', JSON.stringify(s));
    }

    // 7. ドラッグで落としても止める
    {
        await reset(page);
        await paste(page, '東京都千代田区', { drop: true });

        const s = await state(page);

        check('ドラッグで落としても止める', s.dialog, JSON.stringify(s));

        await page.click('#tm-ycpg-dialog .tm-ycpg-cancel');
    }

    // 8. 自作スクリプトの入力欄（強調ワードなど）には何もしない
    {
        await reset(page);
        await paste(page, '東京都千代田区', { selector: '#tm-ychl-input' });

        const s = await state(page);

        check('自作スクリプトの入力欄は止めない', !s.dialog, JSON.stringify(s));
    }

    // 9. 診断: 中身は出さない
    {
        const dump = await page.evaluate(() => window.__tmYtChatPasteGuard.dump());
        const text = JSON.stringify(dump);
        const verdict = await page.evaluate(() => window.__tmYtChatPasteGuard.check('8888👏'));

        check('dump() に判定が並ぶ', dump.length > 0 && dump[0].result, JSON.stringify(dump[0]));
        check('dump() に貼った中身は出ない', !text.includes('千代田') && !text.includes('太郎'), '');
        check('check() で判定だけ確かめられる', verdict.safe === true, JSON.stringify(verdict));
    }

    await browser.close();

    console.log(failures === 0 ? '\nすべて通過' : `\n${failures} 件失敗`);
    process.exit(failures === 0 ? 0 : 1);
})();
