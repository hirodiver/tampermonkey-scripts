// Drive通信はモック化し、実際のDOM・クリック・クリップボード処理を検証する。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('playwright');
const script = fs.readFileSync(path.join(__dirname, '../page-to-markdown.user.js'), 'utf8');
const receiver = fs.readFileSync(path.join(__dirname, '../page-markdown-receiver.gs'), 'utf8');
const token = 'a'.repeat(64);
const url = 'https://script.google.com/macros/s/test-deployment/exec';
let passed = 0;

async function main() {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
    async function test(name, fn, options = {}) {
        const page = await context.newPage();
        try {
            const pageUrl = options.pageUrl || 'https://example.com/article';
            await page.route(new URL(pageUrl).origin + '/**', route => route.fulfill({
                contentType: 'text/html; charset=utf-8',
                body: (options.head || '') + '<title>' + (options.title || '保存テスト') + '</title><article><p id="text">' + '本文のテストです。'.repeat(100) + '</p></article>'
            }));
            await page.goto(pageUrl);
            await page.evaluate(({ token, url, options }) => {
                window.sent = [];
                window.menus = {};
                window.settings = options.unconfigured ? null : { token, url };
                // 拡張機能の保存領域。設定以外（未保存の控え）は store に入る
                window.store = options.store ? JSON.parse(JSON.stringify(options.store)) : {};
                // 除外の一覧・判定の控えは sites に入る
                window.sites = options.sites ? JSON.parse(JSON.stringify(options.sites)) : {};
                const configKey = 'tm-copy-text-drive-config';
                const area = key => /^tm-copy-text-(blocked-sites|allowed-sites|site-checks|hidden-pages)$/.test(key) ? window.sites : window.store;
                window.GM_getValue = (key, fallback) => key === configKey
                    ? window.settings
                    : (key in area(key) ? JSON.parse(JSON.stringify(area(key)[key])) : fallback);
                window.GM_setValue = (key, value) => {
                    if (key === configKey) window.settings = value;
                    else area(key)[key] = JSON.parse(JSON.stringify(value));
                };
                window.GM_listValues = () => [configKey, ...Object.keys(window.store), ...Object.keys(window.sites)];
                window.GM_deleteValue = key => { delete area(key)[key]; };
                window.GM_registerMenuCommand = (name, fn) => { window.menus[name] = fn; };
                // 家族向け DNS。dnsAdult のホストは 0.0.0.0、dnsMode が hold なら答えを保留する
                window.dnsAsked = [];
                window.dnsAdult = options.dnsAdult || [];
                window.dnsMode = options.dnsMode || 'answer';
                window.answerDns = request => {
                    const name = new URL(request.url).searchParams.get('name');
                    if (window.dnsMode === 'error') { request.onerror(); return; }
                    request.onload({ status: 200, responseText: JSON.stringify({ Status: 0, Answer: [{ type: 1, data: window.dnsAdult.includes(name) ? '0.0.0.0' : '93.184.215.14' }] }) });
                };
                window.GM_xmlhttpRequest = request => {
                    if (request.url.startsWith('https://family.cloudflare-dns.com/dns-query?')) {
                        window.dnsAsked.push(request);
                        if (window.dnsMode === 'hold') { window.heldDns = request; return; }
                        window.answerDns(request);
                        return;
                    }
                    window.sent.push({ ...request, payload: JSON.parse(request.data) });
                    if (window.mode === 'hold') { window.pending = request; return; }
                    if (window.mode === 'error') { request.onerror(); return; }
                    if (window.mode === 'timeout') { request.ontimeout(); return; }
                    // 受け口の答えを送信内容ごとに決める（断る・保存済みのものと比べる など）
                    if (window.respond) { request.onload({ status: 200, responseText: JSON.stringify(window.respond(JSON.parse(request.data))) }); return; }
                    request.onload({ status: 200, responseText: window.mode === 'html'
                        ? '<html>login</html>'
                        : JSON.stringify({ ok: true, fileId: 'test-file' }) });
                };
                window.mode = options.mode || 'success';
                if (options.copyFail) {
                    Object.defineProperty(navigator, 'clipboard', { value: {
                        writeText: () => Promise.reject(new Error('denied'))
                    } });
                    document.execCommand = () => false;
                }
            }, { token, url, options });
            await page.addScriptTag({ content: script });
            await fn(page);
            passed++;
            console.log('ok ' + name);
        } finally { await page.close(); }
    }
    const toast = page => page.evaluate(() => document.getElementById('tm-copy-text-host').shadowRoot.querySelector('div').textContent);
    await test('初期表示・診断で送信しない', async page => {
        await page.evaluate(() => window.__tmCopyText.extract());
        assert.equal(await page.evaluate(() => window.sent.length), 0);
        assert.equal(await page.evaluate(() => Object.keys(window.menus).length), 9);
    });
    await test('ボタンで保存とコピー・限定URLと匿名送信', async page => {
        await page.locator('#tm-copy-text-host button').click();
        await page.waitForFunction(() => window.sent.length === 1);
        assert.match(await toast(page), /Driveに保存し、コピー/);
        const data = await page.evaluate(() => ({ r: window.sent[0] }));
        const request = data.r;
        assert.equal(request.url, url);
        assert.equal(request.anonymous, true);
        assert.equal(request.payload.token, token);
        assert.match(request.payload.markdown, /^# 保存テスト/);
        assert.match(request.payload.requestId, /^[a-f0-9-]{36}$/);
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), request.payload.markdown);
        assert.equal(await page.evaluate(() => localStorage.getItem('tm-copy-text-drive-config')), null);
    });
    for (const mode of ['error', 'timeout', 'html']) {
        await test(mode + 'でもコピーを残し保存成功と表示しない', async page => {
            await page.evaluate(() => window.__tmCopyText.copy());
            assert.match(await toast(page), /コピー済み/);
            assert.doesNotMatch(await toast(page), /Driveに保存し/);
            assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^# 保存テスト/);
        }, { mode });
    }
    await test('コピー失敗でもDrive保存を実行', async page => {
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.equal(await page.evaluate(() => window.sent.length), 1);
        assert.match(await toast(page), /Driveに保存しました。コピーは失敗/);
    }, { copyFail: true });
    await test('未設定ではコピーだけ', async page => {
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.equal(await page.evaluate(() => window.sent.length), 0);
        assert.match(await toast(page), /文字をコピー/);
    }, { unconfigured: true });
    await test('通信中の連打は送信1回・再送IDを再利用', async page => {
        await page.evaluate(() => { window.first = window.__tmCopyText.copy(); });
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.equal(await page.evaluate(() => window.sent.length), 1);
        await page.evaluate(async () => { window.pending.onerror(); await window.first; window.mode = 'success'; await window.__tmCopyText.copy(); });
        const ids = await page.evaluate(() => window.sent.map(x => x.payload.requestId));
        assert.equal(ids[0], ids[1]);
    }, { mode: 'hold' });
    await test('Google以外のURLへは送信しない', async page => {
        await page.evaluate(async () => { window.settings.url = 'https://example.com/receiver'; await window.__tmCopyText.copy(); });
        assert.equal(await page.evaluate(() => window.sent.length), 0);
        assert.match(await toast(page), /設定をやり直し/);
    });
    await test('設定のキャンセル・登録・停止', async page => {
        await page.evaluate(({ url, token }) => {
            window.prompt = () => null;
            window.menus['Drive保存を設定／停止']();
            if (window.settings !== null) throw new Error('キャンセルで設定が変わった');
            const answers = [url, token];
            window.prompt = () => answers.shift();
            window.menus['Drive保存を設定／停止']();
        }, { url, token });
        assert.deepEqual(await page.evaluate(() => window.settings), { url, token });
        await page.evaluate(() => { window.prompt = () => ''; window.menus['Drive保存を設定／停止'](); });
        assert.equal(await page.evaluate(() => window.settings), null);
        assert.equal(await page.evaluate(() => window.sent.length), 0);
    }, { unconfigured: true });

    // ---- 届かなかった保存の控えと再送 ----
    const badge = page => page.evaluate(() => {
        const el = document.getElementById('tm-copy-text-host').shadowRoot.querySelectorAll('div')[1];
        return el.style.display === 'none' ? '' : el.textContent;
    });
    const pendingKeys = page => page.evaluate(() => Object.keys(window.store).filter(key => key.startsWith('tm-copy-text-pending:')));
    const mapStore = (store, change) => Object.fromEntries(Object.entries(store).map(([key, value]) => [key, { ...value, ...change(value) }]));
    let leftBehind = null;
    await test('送信中は控えを持ち、コピー完了をDrive応答前に知らせる', async page => {
        await page.locator('#tm-copy-text-host button').click();
        await page.waitForFunction(() => window.sent.length === 1);
        await page.waitForFunction(() => /コピーしました。Driveへ送信中/.test(
            document.getElementById('tm-copy-text-host').shadowRoot.querySelector('div').textContent));
        assert.match(await toast(page), /移動して大丈夫/);
        assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^# 保存テスト/);
        assert.equal((await pendingKeys(page)).length, 1);
        assert.equal(await badge(page), '1');
        leftBehind = await page.evaluate(() => window.store);
    }, { mode: 'hold' });
    await test('移動先では待ち時間の前に送らず、件数だけ出す', async page => {
        await page.waitForTimeout(800);
        assert.equal(await page.evaluate(() => window.sent.length), 0);
        assert.equal(await badge(page), '1');
    }, { store: leftBehind });
    await test('移動先で待ち時間を過ぎたら同じIDで送り直し、控えを消す', async page => {
        await page.waitForFunction(() => window.sent.length === 1, null, { timeout: 3000 });
        await page.waitForFunction(() => Object.keys(window.store).length === 0);
        const payload = await page.evaluate(() => window.sent[0].payload);
        assert.equal(payload.requestId, Object.values(leftBehind)[0].requestId);
        assert.deepEqual(Object.keys(payload).sort(), ['capturedAt', 'markdown', 'requestId', 'title', 'token', 'url']);
        assert.match(await toast(page), /未保存だった1件をDriveに保存/);
        assert.equal(await badge(page), '');
    }, { store: mapStore(leftBehind, value => ({ lastTriedAt: value.lastTriedAt - 20000 })) });
    await test('失敗は理由つきで控え、次の成功でまとめて送る', async page => {
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.match(await toast(page), /控えたので、あとで自動で送り直します/);
        assert.equal(await page.evaluate(() => Object.values(window.store)[0].lastError), '通信に失敗しました');
        assert.equal(await badge(page), '1');
        await page.evaluate(async () => {
            window.mode = 'success';
            document.getElementById('text').textContent = '別の本文です。'.repeat(100);
            await window.__tmCopyText.copy();
        });
        await page.waitForFunction(() => Object.keys(window.store).length === 0);
        const ids = await page.evaluate(() => window.sent.map(x => x.payload.requestId));
        assert.equal(ids.length, 3);
        assert.notEqual(ids[1], ids[0]);
        assert.equal(ids[2], ids[0]);
        assert.match(await toast(page), /未保存だった1件をDriveに保存/);
        assert.equal(await badge(page), '');
    }, { mode: 'error' });
    await test('メニューで一覧を確かめて手動で送り直す・キャンセルでは送らない', async page => {
        await page.evaluate(() => { window.confirm = text => { window.confirmText = text; return false; }; });
        await page.evaluate(() => window.menus['未保存を一覧・再送']());
        assert.match(await page.evaluate(() => window.confirmText),
            /未保存 1件[\s\S]*保存テスト[\s\S]*https:\/\/example\.com\/article[\s\S]*理由: 通信に失敗しました/);
        assert.equal(await page.evaluate(() => window.sent.length), 0);
        await page.evaluate(async () => { window.confirm = () => true; await window.menus['未保存を一覧・再送'](); });
        assert.equal(await page.evaluate(() => window.sent.length), 1);
        assert.equal((await pendingKeys(page)).length, 0);
        assert.match(await toast(page), /未保存だった1件をDriveに保存/);
    }, { store: mapStore(leftBehind, () => ({ lastError: '通信に失敗しました' })) });
    await test('手動の送り直しが失敗したら理由を出し、控えは残す', async page => {
        await page.evaluate(async () => { window.confirm = () => true; window.mode = 'error'; await window.menus['未保存を一覧・再送'](); });
        assert.match(await toast(page), /送り直せませんでした: 通信に失敗しました/);
        assert.equal((await pendingKeys(page)).length, 1);
        assert.equal(await page.evaluate(() => Object.values(window.store)[0].attempts), 2);
        assert.equal(await badge(page), '1');
    }, { store: leftBehind });
    await test('未保存がないときの手動送り直し', async page => {
        await page.evaluate(() => window.menus['未保存を一覧・再送']());
        assert.match(await toast(page), /未保存はありません/);
        assert.equal(await page.evaluate(() => window.sent.length), 0);
    });
    await test('メニューで控えを削除', async page => {
        await page.evaluate(() => { window.confirm = () => true; window.menus['未保存の控えを削除'](); });
        assert.equal((await pendingKeys(page)).length, 0);
        assert.equal(await badge(page), '');
        assert.equal(await page.evaluate(() => window.sent.length), 0);
    }, { store: leftBehind });
    const full = {};
    for (let i = 0; i < 20; i++) {
        const record = { ...Object.values(leftBehind)[0], requestId: '00000000-0000-4000-8000-' + String(i).padStart(12, '0') };
        full['tm-copy-text-pending:' + record.requestId] = record;
    }
    await test('控えが上限なら新しい分は控えず、コピーは残す', async page => {
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.equal((await pendingKeys(page)).length, 20);
        assert.match(await toast(page), /コピー済み/);
        assert.doesNotMatch(await toast(page), /控えた/);
        assert.equal(await badge(page), '20');
    }, { mode: 'error', store: full });
    await test('未設定では控えを送らない', async page => {
        await page.waitForTimeout(800);
        assert.equal(await page.evaluate(() => window.sent.length), 0);
        assert.equal(await badge(page), '1');
    }, { unconfigured: true, store: mapStore(leftBehind, value => ({ lastTriedAt: value.lastTriedAt - 20000 })) });

    // ---- 受け口に断られた控え ----
    const stuck = mapStore(leftBehind, value => ({ lastTriedAt: value.lastTriedAt - 3600000, attempts: 3, lastError: 'Drive保存を確認できません。URL・公開設定・トークンを確認してください' }));
    const dupReceiver = () => {
        // 1回目の送信IDは保存済み（中身違い）として断り、新しいIDなら保存する
        window.respond = payload => window.seenIds && window.seenIds.includes(payload.requestId)
            ? { ok: false, message: '送信IDが重複しています。ページを再読み込みしてください' }
            : { ok: true, fileId: 'saved-' + payload.requestId };
    };
    await test('同じIDで断られた控えは新しいIDで送り直し、バッジを消す', async page => {
        await page.evaluate(ids => { window.seenIds = ids; }, Object.values(stuck).map(value => value.requestId));
        await page.evaluate(dupReceiver);
        await page.waitForFunction(() => Object.keys(window.store).length === 0, null, { timeout: 5000 });
        const ids = await page.evaluate(() => window.sent.map(x => x.payload.requestId));
        assert.equal(ids.length, 2);
        assert.equal(ids[0], Object.values(stuck)[0].requestId);
        assert.notEqual(ids[1], ids[0]);
        assert.match(ids[1], /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
        const payloads = await page.evaluate(() => window.sent.map(x => x.payload.markdown));
        assert.equal(payloads[1], payloads[0]);
        assert.match(await toast(page), /未保存だった1件をDriveに保存/);
        assert.equal(await badge(page), '');
    }, { store: stuck });
    await test('押した直後に同じIDで断られても、新しいIDで保存する', async page => {
        await page.evaluate(() => { window.seenIds = []; window.respond = payload => {
            if (!window.seenIds.length) { window.seenIds.push(payload.requestId); return { ok: false, message: '送信IDが重複しています。ページを再読み込みしてください' }; }
            return { ok: true, fileId: 'saved' };
        }; });
        await page.evaluate(() => window.__tmCopyText.copy());
        await page.waitForFunction(() => window.sent.length === 2);
        const ids = await page.evaluate(() => window.sent.map(x => x.payload.requestId));
        assert.notEqual(ids[1], ids[0]);
        assert.match(await toast(page), /Driveに保存し、コピーしました/);
        assert.equal((await pendingKeys(page)).length, 0);
        assert.equal(await badge(page), '');
        // もう一度押しても、断られたIDは使わない
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.equal(await page.evaluate(() => window.sent[2].payload.requestId), ids[1]);
    });
    await test('中身を受け付けないと断られたら理由を出し、自動では送り直さず、ほかの控えは送る', async page => {
        const [first] = Object.values(stuck);
        await page.evaluate(id => { window.respond = payload => payload.requestId === id
            ? { ok: false, message: '本文・タイトル・送信IDが不正です' }
            : { ok: true, fileId: 'saved' }; }, first.requestId);
        await page.waitForFunction(() => window.sent.length === 2, null, { timeout: 5000 });
        await page.waitForFunction(() => /保存できない控えが1件あります: 本文・タイトル・送信IDが不正です/.test(
            document.getElementById('tm-copy-text-host').shadowRoot.querySelector('div').textContent));
        assert.match(await toast(page), /未保存の控えを削除/);
        const left = await page.evaluate(() => Object.values(window.store));
        assert.equal(left.length, 1);
        assert.equal(left[0].requestId, first.requestId);
        assert.equal(left[0].rejected, true);
        assert.equal(await badge(page), '1');
        // 自動では送り直さない（待ち時間を過ぎても送らない）
        await page.evaluate(() => { window.store[Object.keys(window.store)[0]].lastTriedAt -= 3600000; });
        await page.evaluate(() => window.__tmCopyText.copy());
        await page.waitForTimeout(800);
        assert.deepEqual(await page.evaluate(() => window.sent.map(x => x.payload.requestId)).then(ids => ids.filter(id => id === first.requestId).length), 1);
        // メニューの一覧には理由が出る。手動なら送ってみる
        await page.evaluate(() => { window.confirm = text => { window.confirmText = text; return true; }; });
        await page.evaluate(() => window.menus['未保存を一覧・再送']());
        assert.match(await page.evaluate(() => window.confirmText), /理由: 本文・タイトル・送信IDが不正です（自動では送り直しません）/);
        assert.equal(await page.evaluate(id => window.sent.filter(x => x.payload.requestId === id).length, first.requestId), 2);
    }, { store: { ...stuck, ['tm-copy-text-pending:00000000-0000-4000-8000-000000000099']: { ...Object.values(stuck)[0], requestId: '00000000-0000-4000-8000-000000000099', capturedAt: '2099-01-01T00:00:00.000Z' } } });
    await test('受け口の断りの理由を、共通の文言に置き換えずに出す', async page => {
        await page.evaluate(() => { window.respond = () => ({ ok: false, message: '保存処理が混み合っています。再度押してください' }); });
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.match(await toast(page), /混み合っています[\s\S]*あとで自動で送り直します/);
        assert.equal(await page.evaluate(() => Object.values(window.store)[0].rejected), false);
    });
    await test('切れた絵文字は送る前に置き換える', async page => {
        await page.evaluate(() => { document.title = '切れた絵文字\uD83D'; document.getElementById('text').textContent = '本文\uDE00の途中😀正常'.repeat(30); });
        await page.evaluate(() => window.__tmCopyText.copy());
        const payload = await page.evaluate(() => window.sent[0].payload);
        assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(payload.markdown + payload.title));
        assert.match(payload.markdown, /本文�の途中😀正常/);
        assert.match(payload.title, /切れた絵文字�/);
    });
    // ---- 本文の画像 ----
    const addImages = page => page.evaluate(() => {
        const article = document.querySelector('article');
        article.insertAdjacentHTML('beforeend', [
            // 後から読み込む作り（src は仮の画像、本物は data-src）
            '<p><img id="lazy" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="/img/chart.png" alt="売上の推移" width="800" height="400"></p>',
            // srcset のいちばん大きいもの
            '<p><img src="https://cdn.example.com/a-small.jpg" srcset="https://cdn.example.com/a-small.jpg 400w, https://cdn.example.com/a-large.jpg 1200w" alt="画像" width="600" height="300"></p>',
            // アイコン（小さい）は保存しない
            '<p>著者 <img src="/icon.png" alt="アイコン" width="24" height="24"> さん</p>',
            // 同じ画像の2回目は同じ番号
            '<p><img src="/img/chart.png" alt="売上の推移" width="800" height="400"></p>'
        ].join(''));
    });
    await test('本文の画像を番号と元のURLで残し、保存対象として送る', async page => {
        await page.route('https://cdn.example.com/**', route => route.abort());
        await addImages(page);
        await page.evaluate(() => { window.respond = () => ({ ok: true, fileId: 'f', images: { saved: 2, failed: 0 } }); });
        await page.evaluate(() => window.__tmCopyText.copy());
        const payload = await page.evaluate(() => window.sent[0].payload);
        assert.deepEqual(payload.images, [
            { n: 1, url: 'https://example.com/img/chart.png', alt: '売上の推移' },
            { n: 2, url: 'https://cdn.example.com/a-large.jpg', alt: '' }
        ]);
        assert.match(payload.markdown, /!\[画像1: 売上の推移\]\(https:\/\/example\.com\/img\/chart\.png\)/);
        assert.match(payload.markdown, /!\[画像2\]\(https:\/\/cdn\.example\.com\/a-large\.jpg\)/);
        assert.match(payload.markdown, /\[画像: アイコン\]/);
        assert.equal((payload.markdown.match(/!\[画像1: /g) || []).length, 2);
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), payload.markdown);
        assert.match(await toast(page), /Driveに保存し、コピーしました（画像2枚）/);
    });
    await test('保存できなかった画像の枚数も出す', async page => {
        await page.route('https://cdn.example.com/**', route => route.abort());
        await addImages(page);
        await page.evaluate(() => { window.respond = () => ({ ok: true, fileId: 'f', images: { saved: 1, failed: 1 } }); });
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.match(await toast(page), /（画像1枚、保存できなかった画像1枚）/);
    });
    await test('画像が20枚を超えたら、21枚目以降は送らずaltだけ残す', async page => {
        await page.evaluate(() => {
            const html = Array.from({ length: 22 }, (_, i) => '<p><img src="/img/p' + i + '.png" alt="図' + i + '" width="300" height="200"></p>').join('');
            document.querySelector('article').insertAdjacentHTML('beforeend', html);
        });
        await page.evaluate(() => window.__tmCopyText.copy());
        const payload = await page.evaluate(() => window.sent[0].payload);
        assert.equal(payload.images.length, 20);
        assert.match(payload.markdown, /!\[画像20: 図19\]/);
        assert.match(payload.markdown, /\[画像: 図20\]/);
    });
    await test('リンクの先が画像なら、その大きい画像を使う（読み込み前で src が無い画像も拾う）', async page => {
        await page.evaluate(() => {
            document.querySelector('article').insertAdjacentHTML('beforeend', [
                '<p><a href="/img/big.png?width=4000&format=jpg"><img src="/img/small.png?width=1200" alt="画像" width="600" height="400"></a></p>',
                '<p><a href="https://cdn.example.com/full.jpeg"><img alt="画像" width="600" height="400"></a></p>',
                // 画像でないページへのリンクは使わない
                '<p><a href="/article/next"><img src="/img/thumb.png" alt="次の記事" width="300" height="200"></a></p>'
            ].join(''));
        });
        await page.evaluate(() => window.__tmCopyText.copy());
        const payload = await page.evaluate(() => window.sent[0].payload);
        assert.deepEqual(payload.images.map(image => image.url), [
            'https://example.com/img/big.png?width=4000&format=jpg',
            'https://cdn.example.com/full.jpeg',
            'https://example.com/img/thumb.png'
        ]);
        assert.doesNotMatch(payload.markdown, /\[画像: 画像\]/);
    });
    await test('読み込み前の仮の画像（1px）は小さいとみなさず、リンク先の画像を拾う', async page => {
        await page.evaluate(() => {
            const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
            document.querySelector('article').insertAdjacentHTML('beforeend', [
                // note の読み込み前: 仮の1px画像、リンクの先が本物
                '<p><a href="/img/lazy-figure.png?width=4000"><img src="' + gif + '" alt="画像"></a></p>',
                // リンクなし・読み込み前で大きさ不明の画像も残す
                '<p><img src="' + gif + '" data-src="/img/lazy-plain.png" alt="図"></p>',
                // 本当に小さいアイコン（属性で分かる）は今までどおり除く
                '<p><img src="/img/icon2.png" alt="アイコン" width="32" height="32"></p>'
            ].join(''));
        });
        await page.waitForFunction(() => [...document.querySelectorAll('article img')].every(img => img.complete));
        await page.evaluate(() => window.__tmCopyText.copy());
        const payload = await page.evaluate(() => window.sent[0].payload);
        assert.deepEqual(payload.images.map(image => image.url), [
            'https://example.com/img/lazy-figure.png?width=4000',
            'https://example.com/img/lazy-plain.png'
        ]);
        assert.match(payload.markdown, /\[画像: アイコン\]/);
    });
    await test('画像のないページでは画像の一覧を送らない', async page => {
        await page.evaluate(() => window.__tmCopyText.copy());
        const payload = await page.evaluate(() => window.sent[0].payload);
        assert.equal('images' in payload, false);
    });

    // ---- 成人向けのサイト（文章だけ保存・コピーだけ） ----
    const hasButton = page => page.evaluate(() => Boolean(document.getElementById('tm-copy-text-host')));
    const buttonMode = page => page.evaluate(() => document.getElementById('tm-copy-text-host').shadowRoot.querySelector('button').dataset.mode);
    const buttonColor = page => page.evaluate(() => document.getElementById('tm-copy-text-host').shadowRoot.querySelector('button').style.background);
    const waitMode = (page, mode) => page.waitForFunction(m => document.getElementById('tm-copy-text-host').shadowRoot.querySelector('button').dataset.mode === m, mode);
    const blockedSites = page => page.evaluate(() => window.sites['tm-copy-text-blocked-sites'] || {});
    const pressHotkey = page => page.keyboard.press('Alt+Shift+KeyC');
    const clipboardText = page => page.evaluate(() => navigator.clipboard.readText());
    const clearClipboard = page => page.evaluate(() => navigator.clipboard.writeText(''));
    const lastPayload = page => page.evaluate(() => window.sent[window.sent.length - 1].payload);
    const addMinorText = page => page.evaluate(() => document.querySelector('article').insertAdjacentHTML('beforeend', '<p>女子高生が出てくる話です。</p>'));
    // 押して、文章だけ Drive に送ったことを確かめる
    async function assertTextOnly(page, how = 'copy') {
        const before = await page.evaluate(() => window.sent.length);
        if (how === 'hotkey') {
            await pressHotkey(page);
            await page.waitForFunction(n => window.sent.length > n, before);
            await page.waitForFunction(() => /文章だけ保存/.test(document.getElementById('tm-copy-text-host').shadowRoot.querySelector('div').textContent));
        } else {
            await page.evaluate(() => window.__tmCopyText.copy());
        }
        assert.equal(await page.evaluate(() => window.sent.length), before + 1);
        const payload = await lastPayload(page);
        assert.equal(payload.textOnly, true);
        assert.equal('images' in payload, false);
        assert.equal((await pendingKeys(page)).length, 0);
        assert.match(await toast(page), /Driveに文章だけ保存し、コピーしました（成人向けと判定したので、画像は送っていません）/);
        return payload;
    }
    // コピーだけで、Drive には送っていないことを確かめる
    async function assertCopyOnly(page) {
        await clearClipboard(page);
        const before = await page.evaluate(() => window.sent.length);
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.match(await clipboardText(page), /本文のテストです。/);
        assert.equal(await page.evaluate(() => window.sent.length), before);
        assert.equal((await pendingKeys(page)).length, 0);
        assert.match(await toast(page), /文字をコピーしました.*未成年を示す語があるので、Driveには送っていません/);
    }
    await test('ふつうのサイトは家族向けDNSで確かめ、ふつうの色のボタンで保存する', async page => {
        await page.waitForFunction(() => window.dnsAsked.length === 1);
        assert.equal(await page.evaluate(() => new URL(window.dnsAsked[0].url).searchParams.get('name')), 'example.com');
        assert.equal(await page.evaluate(() => window.dnsAsked[0].anonymous), true);
        assert.equal(await buttonMode(page), 'normal');
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.equal(await page.evaluate(() => window.sent.length), 1);
        assert.equal('textOnly' in await lastPayload(page), false);
        // 判定は控えて使い回す
        assert.equal(await page.evaluate(() => window.dnsAsked.length), 1);
        assert.equal(await page.evaluate(() => window.sites['tm-copy-text-site-checks']['example.com'].adult), false);
    });
    await test('家族向けDNSが成人向けとしたサイトでは、ボタンを黄にして文章だけ送り、除外の一覧に足す', async page => {
        await waitMode(page, 'text-only');
        assert.notEqual(await buttonColor(page), 'rgb(31, 41, 51)');
        assert.equal((await blockedSites(page))['example.com'].reason, '家族向けDNSが成人向けと判定');
        await assertTextOnly(page, 'hotkey');
        assert.match(await clipboardText(page), /本文のテストです。/);
        assert.equal(await page.evaluate(() => document.querySelectorAll('#tm-copy-text-host').length), 1);
    }, { dnsAdult: ['example.com'] });
    await test('除外の一覧にあるサイトでは、問い合わせずに最初から文章だけにする（下のホストも）', async page => {
        await page.waitForTimeout(300);
        assert.equal(await buttonMode(page), 'text-only');
        assert.equal(await page.evaluate(() => window.dnsAsked.length), 0);
        await assertTextOnly(page);
        assert.equal(await page.evaluate(() => window.dnsAsked.length), 0);
    }, { pageUrl: 'https://sub.blocked.example/a', sites: { 'tm-copy-text-blocked-sites': { 'blocked.example': { reason: '手動で除外', at: 1 } } } });
    await test('ドメイン名の語や末尾で分かるサイトは、文章だけにして一覧へ足す', async page => {
        assert.equal(await buttonMode(page), 'text-only');
        assert.equal((await blockedSites(page))['free-porn.example'].reason, 'ドメイン名の語');
        assert.equal(await page.evaluate(() => window.dnsAsked.length), 0);
        await assertTextOnly(page);
    }, { pageUrl: 'https://www.free-porn.example/a' });
    await test('.xxx のサイトも文章だけにする', async page => {
        assert.equal(await buttonMode(page), 'text-only');
        assert.equal((await blockedSites(page))['site.xxx'].reason, 'ドメインの末尾');
    }, { pageUrl: 'https://site.xxx/a' });
    await test('タイトルの語があるページは、そのページだけ文章だけにする（サイトは除外しない）', async page => {
        assert.equal(await buttonMode(page), 'text-only');
        await assertTextOnly(page);
        assert.deepEqual(await blockedSites(page), {});
    }, { title: '【R-18】作品' });
    await test('年齢区分の meta があるページも文章だけにする', async page => {
        assert.equal(await buttonMode(page), 'text-only');
        await assertTextOnly(page);
    }, { head: '<meta name="rating" content="RTA-5042-1996-1400-1577-RTA">' });
    await test('文章だけのときは、本文の画像のURLを外し、画像の一覧を送らない（コピーには残す）', async page => {
        await page.evaluate(() => {
            document.querySelector('article').insertAdjacentHTML('beforeend', '<p><img src="/img/big.png" alt="図" width="800" height="400"></p>');
        });
        const payload = await assertTextOnly(page);
        assert.match(payload.markdown, /\[画像1: 図\]/);
        assert.doesNotMatch(payload.markdown, /big\.png/);
        assert.match(await clipboardText(page), /!\[画像1: 図\]\(https:\/\/example\.com\/img\/big\.png\)/);
    }, { title: '【R-18】作品' });
    await test('成人向けで未成年を示す語があるページは、ボタンを橙にしてコピーだけにする', async page => {
        assert.equal(await buttonMode(page), 'copy-only');
        await assertCopyOnly(page);
        assert.deepEqual(await blockedSites(page), {});
    }, { title: '【R-18】女子高生もの' });
    await test('除外したサイトでも、本文に未成年を示す語があればコピーだけにする', async page => {
        await addMinorText(page);
        await page.evaluate(() => { document.title = '別の記事'; });
        await waitMode(page, 'copy-only');
        await assertCopyOnly(page);
    }, { pageUrl: 'https://blocked.example/a', sites: { 'tm-copy-text-blocked-sites': { 'blocked.example': { reason: '手動で除外', at: 1 } } } });
    await test('ふつうのページでは、未成年を示す語があっても画像ごと保存する', async page => {
        await addMinorText(page);
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.equal(await page.evaluate(() => window.sent.length), 1);
        assert.equal('textOnly' in await lastPayload(page), false);
        assert.equal(await buttonMode(page), 'normal');
    }, { title: '小学生の算数の教え方' });
    await test('カタカナ語の一部の「アダルト」「エロ」では判定しない', async page => {
        assert.equal(await buttonMode(page), 'normal');
        for (const title of ['ヒエログリフ入門', 'エロージョンの対策', 'アダルトラーニングの実践', 'PR-180の仕様']) {
            await page.evaluate(t => { document.title = t; }, title);
            await page.waitForTimeout(500);
            assert.equal(await buttonMode(page), 'normal', title);
        }
        for (const title of ['エロ漫画のまとめ', 'アダルト動画', 'エロゲの話']) {
            await page.evaluate(t => { document.title = t; }, title);
            await waitMode(page, 'text-only');
            await page.evaluate(() => { document.title = '普通の記事'; });
            await waitMode(page, 'normal');
        }
    }, { title: 'アダルトチルドレンと向き合う｜note' });
    await test('SPA で別の記事に移ったら、ページ単位の判定をやり直す', async page => {
        assert.equal(await buttonMode(page), 'text-only');
        await page.evaluate(() => { history.pushState({}, '', '/n/normal'); document.title = '普通の記事｜note'; });
        await waitMode(page, 'normal');
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.equal('textOnly' in await lastPayload(page), false);
        // 成人向けの記事に移ったら文章だけになり、サイト全体は除外しない
        await page.evaluate(() => { history.pushState({}, '', '/n/adult'); document.title = '【R-18】作品｜note'; });
        await waitMode(page, 'text-only');
        await assertTextOnly(page, 'hotkey');
        assert.deepEqual(await blockedSites(page), {});
        await page.evaluate(() => { history.pushState({}, '', '/n/minor'); document.title = '【R-18】JKもの｜note'; });
        await waitMode(page, 'copy-only');
        await page.evaluate(() => { history.pushState({}, '', '/n/next'); document.title = '次の記事｜note'; });
        await waitMode(page, 'normal');
    }, { title: '【R-18】作品' });
    await test('押したあとに成人向けと分かったら、画像を外して文章だけ送り、ボタンを黄にする', async page => {
        await page.evaluate(() => {
            document.querySelector('article').insertAdjacentHTML('beforeend', '<p><img src="/img/big.png" alt="図" width="800" height="400"></p>');
            window.__tmCopyText.copy().then(() => { window.done = true; });
        });
        await page.waitForFunction(() => Object.keys(window.store).some(key => key.startsWith('tm-copy-text-pending:')));
        await page.evaluate(() => { window.dnsAdult = ['example.com']; window.answerDns(window.dnsAsked[0]); });
        await page.waitForFunction(() => window.done);
        assert.equal(await page.evaluate(() => window.sent.length), 1);
        const payload = await lastPayload(page);
        assert.equal(payload.textOnly, true);
        assert.equal('images' in payload, false);
        assert.doesNotMatch(payload.markdown, /big\.png/);
        assert.equal((await pendingKeys(page)).length, 0);
        assert.match(await toast(page), /文章だけ保存/);
        assert.ok((await blockedSites(page))['example.com']);
        assert.equal(await buttonMode(page), 'text-only');
    }, { dnsMode: 'hold' });
    await test('古い受け口に成人向けと断られたら、控えを消してサイトを除外し、黄にする', async page => {
        await page.evaluate(() => { window.respond = () => ({ ok: false, message: '成人向けのサイトと判定したので、保存しません' }); });
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.equal(await page.evaluate(() => window.sent.length), 1);
        assert.equal((await pendingKeys(page)).length, 0);
        assert.equal((await blockedSites(page))['example.com'].reason, '受け口が成人向けと判定');
        assert.match(await toast(page), /成人向け/);
        assert.equal(await buttonMode(page), 'text-only');
    });
    await test('受け口に未成年を示す語で断られたら、控えを消すがサイトは除外しない', async page => {
        await page.evaluate(() => { window.respond = () => ({ ok: false, message: '未成年を示す語があるので、保存しません（成人向けのページ）' }); });
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.equal(await page.evaluate(() => window.sent.length), 1);
        assert.equal((await pendingKeys(page)).length, 0);
        assert.deepEqual(await blockedSites(page), {});
        assert.match(await toast(page), /コピーはしましたが、未成年を示す語があるので、Driveには保存しません/);
    }, { title: '【R-18】作品' });
    await test('除外したサイトの控えは、画像を外して文章だけ送り直す', async page => {
        await page.waitForFunction(() => window.sent.length === 1, null, { timeout: 5000 });
        const payload = await lastPayload(page);
        assert.equal(payload.textOnly, true);
        assert.equal('images' in payload, false);
        assert.equal(payload.markdown, '# 記事\n\n[画像1: 図]\n');
        await page.waitForFunction(() => !Object.keys(window.store).some(key => key.startsWith('tm-copy-text-pending:')), null, { timeout: 5000 });
    }, {
        store: mapStore(leftBehind, value => ({ url: 'https://adult.example/x', markdown: '# 記事\n\n![画像1: 図](https://adult.example/a.png)\n', images: [{ n: 1, url: 'https://adult.example/a.png', alt: '図' }], lastTriedAt: value.lastTriedAt - 20000 })),
        sites: { 'tm-copy-text-blocked-sites': { 'adult.example': { reason: '手動で除外', at: 1 } } }
    });
    await test('除外したサイトの控えに未成年を示す語があれば、送らずに消す', async page => {
        await page.waitForFunction(() => !Object.keys(window.store).some(key => key.startsWith('tm-copy-text-pending:')), null, { timeout: 5000 });
        assert.equal(await page.evaluate(() => window.sent.length), 0);
        assert.match(await toast(page), /成人向けのため保存できない控えを1件、送らずに消しました/);
    }, {
        store: mapStore(leftBehind, value => ({ url: 'https://adult.example/x', markdown: '# ロリ\n\n本文\n', lastTriedAt: value.lastTriedAt - 20000 })),
        sites: { 'tm-copy-text-blocked-sites': { 'adult.example': { reason: '手動で除外', at: 1 } } }
    });
    await test('X の控えは画像の一覧を送らない', async page => {
        await page.waitForFunction(() => window.sent.length === 1, null, { timeout: 5000 });
        assert.equal('images' in await page.evaluate(() => window.sent[0].payload), false);
    }, { store: mapStore(leftBehind, value => ({ url: 'https://x.com/user/status/1', images: [{ n: 1, url: 'https://pbs.twimg.com/media/a.jpg', alt: '' }], lastTriedAt: value.lastTriedAt - 20000 })) });
    await test('除外したサイトの画像は送らない', async page => {
        await page.evaluate(() => {
            document.querySelector('article').insertAdjacentHTML('beforeend',
                '<p><img src="https://cdn.porn-host.example/a.png" alt="" width="800" height="400"></p>' +
                '<p><img src="https://example.com/img/ok.png" alt="" width="800" height="400"></p>');
        });
        await page.route('https://cdn.porn-host.example/**', route => route.abort());
        await page.evaluate(() => window.__tmCopyText.copy());
        const payload = await page.evaluate(() => window.sent[0].payload);
        assert.deepEqual(payload.images.map(image => image.url), ['https://example.com/img/ok.png']);
    });
    await test('メニューでサイトを除外すると文章だけになり、一覧から外せる', async page => {
        await page.evaluate(() => { window.confirm = text => { window.confirmText = text; return true; }; window.alert = text => { window.alerted = text; }; window.menus['このサイトを除外'](); });
        assert.match(await page.evaluate(() => window.confirmText), /文章だけ保存/);
        assert.equal(await buttonMode(page), 'text-only');
        assert.equal((await blockedSites(page))['example.com'].reason, '手動で除外');
        await page.evaluate(() => { window.prompt = text => { window.promptText = text; return '1'; }; window.menus['除外したサイトを一覧・解除'](); });
        assert.match(await page.evaluate(() => window.promptText), /1\. example\.com（手動で除外）/);
        assert.deepEqual(await blockedSites(page), {});
        assert.ok(await page.evaluate(() => window.sites['tm-copy-text-allowed-sites']['example.com']));
        assert.equal(await page.evaluate(() => 'example.com' in (window.sites['tm-copy-text-site-checks'] || {})), false);
    });
    await test('一覧から外したサイトは、ドメイン名の語では除外しない', async page => {
        assert.equal(await buttonMode(page), 'normal');
        await page.waitForFunction(() => window.dnsAsked.length === 1);
    }, { pageUrl: 'https://www.free-porn.example/a', sites: { 'tm-copy-text-allowed-sites': { 'free-porn.example': 1 } } });
    await test('家族向けDNSに問い合わせられなくても、ふつうのボタンにして受け口の判定に任せる', async page => {
        await page.waitForFunction(() => window.dnsAsked.length === 1);
        assert.equal(await buttonMode(page), 'normal');
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.equal(await page.evaluate(() => window.sent.length), 1);
    }, { dnsMode: 'error' });
    await test('メニュー「ボタンの色・保存の判定を確認」は、サイトの除外なら理由と解除の場所を出す', async page => {
        await page.evaluate(() => { window.alert = text => { window.alerted = text; }; window.menus['ボタンの色・保存の判定を確認'](); });
        assert.match(await page.evaluate(() => window.alerted), /blocked\.example.*手動で除外[\s\S]*黄[\s\S]*文章だけ[\s\S]*除外したサイトを一覧・解除/);
    }, { pageUrl: 'https://blocked.example/a', sites: { 'tm-copy-text-blocked-sites': { 'blocked.example': { reason: '手動で除外', at: 1 } } } });
    await test('メニュー「ボタンの色・保存の判定を確認」は、ページ単位の判定なら理由とタイトルを出す', async page => {
        await page.evaluate(() => { window.alert = text => { window.alerted = text; }; window.menus['ボタンの色・保存の判定を確認'](); });
        assert.match(await page.evaluate(() => window.alerted), /タイトルの語[\s\S]*【R-18】ロリもの[\s\S]*橙[\s\S]*コピーだけ/);
    }, { title: '【R-18】ロリもの' });
    await test('メニュー「ボタンの色・保存の判定を確認」は、判定していなければ位置を初期に戻せる', async page => {
        await page.evaluate(() => { localStorage.setItem('tm-copy-text-position', JSON.stringify({ x: 0.1, y: 0.9 })); window.confirm = text => { window.confirmText = text; return true; }; window.menus['ボタンの色・保存の判定を確認'](); });
        assert.match(await page.evaluate(() => window.confirmText), /判定していません/);
        assert.equal(await page.evaluate(() => localStorage.getItem('tm-copy-text-position')), null);
        assert.equal(await hasButton(page), true);
    });
    // ---- X のタイムライン・ボタンを隠すページ ----
    const isHidden = page => page.evaluate(() => {
        const host = document.getElementById('tm-copy-text-host');
        return host.style.visibility === 'hidden' && host.style.pointerEvents === 'none';
    });
    await test('X のタイムラインでは、ボタンを隠し、Alt+Shift+C はコピーだけにする', async page => {
        assert.equal(await buttonMode(page), 'no-save');
        assert.equal(await isHidden(page), true);
        await clearClipboard(page);
        await pressHotkey(page);
        await page.waitForFunction(() => /文字をコピーしました/.test(document.getElementById('tm-copy-text-host').shadowRoot.querySelector('div').textContent));
        assert.match(await clipboardText(page), /本文のテストです。/);
        assert.equal(await page.evaluate(() => window.sent.length), 0);
        assert.equal((await pendingKeys(page)).length, 0);
        assert.match(await toast(page), /X はポストのページだけ Drive に保存します/);
        await page.evaluate(() => { window.alert = text => { window.alerted = text; }; window.menus['ボタンの色・保存の判定を確認'](); });
        assert.match(await page.evaluate(() => window.alerted), /ボタンを隠しています。Drive には保存しません/);
    }, { pageUrl: 'https://x.com/home' });
    await test('X のリプライ・リポストや引用の一覧・リスト・検索でも、隠して保存しない', async page => {
        for (const path of [
            '/someone', '/someone/with_replies', '/search?q=test', '/i/lists/123',
            '/someone/status/1234567890/retweets', '/someone/status/1234567890/quotes', '/someone/status/1234567890/likes'
        ]) {
            await page.evaluate(p => { history.pushState({}, '', p); document.title = p; }, path);
            await waitMode(page, 'no-save');
            assert.equal(await isHidden(page), true, path);
            await page.evaluate(() => window.__tmCopyText.copy());
            assert.equal(await page.evaluate(() => window.sent.length), 0, path);
        }
    }, { pageUrl: 'https://x.com/home' });
    await test('X のポストのページではボタンを出して保存する（タイムラインから移っても・写真を開いても）', async page => {
        await page.evaluate(() => { history.pushState({}, '', '/someone/status/1234567890'); document.title = 'ポスト'; });
        await waitMode(page, 'normal');
        assert.equal(await isHidden(page), false);
        await page.evaluate(() => window.__tmCopyText.copy());
        assert.equal(await page.evaluate(() => window.sent.length), 1);
        assert.equal(await page.evaluate(() => window.sent[0].payload.url), 'https://x.com/someone/status/1234567890');
        await page.evaluate(() => { history.pushState({}, '', '/someone/status/1234567890/photo/1'); document.title = '写真'; });
        await page.waitForTimeout(500);
        assert.equal(await buttonMode(page), 'normal');
        assert.equal(await isHidden(page), false);
        await page.evaluate(() => { history.pushState({}, '', '/home'); document.title = 'ホーム'; });
        await waitMode(page, 'no-save');
        assert.equal(await isHidden(page), true);
    }, { pageUrl: 'https://x.com/home' });
    await test('メニューでボタンを隠せる。隠しても Alt+Shift+C は使え、トーストは出る', async page => {
        assert.equal(await isHidden(page), false);
        await page.evaluate(() => { window.prompt = (text, value) => { window.promptText = text; window.promptValue = value; return value; }; window.alert = text => { window.alerted = text; }; window.menus['このページでボタンを隠す'](); });
        assert.equal(await page.evaluate(() => window.promptValue), 'https://example.com/article');
        assert.deepEqual(await page.evaluate(() => window.sites['tm-copy-text-hidden-pages']), ['https://example.com/article']);
        assert.equal(await isHidden(page), true);
        // ボタンの下のページを押せる
        assert.equal(await page.evaluate(() => {
            const rect = document.getElementById('tm-copy-text-host').getBoundingClientRect();
            return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2).id;
        }) !== 'tm-copy-text-host', true);
        await pressHotkey(page);
        await page.waitForFunction(() => window.sent.length === 1);
        await page.waitForFunction(() => /Driveに保存し、コピーしました/.test(document.getElementById('tm-copy-text-host').shadowRoot.querySelector('div').textContent));
        assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('tm-copy-text-host').shadowRoot.querySelector('div')).visibility), 'visible');
        // サイトの再描画で消えても、隠したまま作り直す
        await page.evaluate(() => document.getElementById('tm-copy-text-host').remove());
        await page.waitForFunction(() => Boolean(document.getElementById('tm-copy-text-host')));
        assert.equal(await isHidden(page), true);
        // 一覧から外すと戻る
        await page.evaluate(() => { window.prompt = text => { window.promptText = text; return '1'; }; window.menus['ボタンを隠したページを一覧・解除'](); });
        assert.match(await page.evaluate(() => window.promptText), /1\. https:\/\/example\.com\/article/);
        assert.deepEqual(await page.evaluate(() => window.sites['tm-copy-text-hidden-pages']), []);
        assert.equal(await isHidden(page), false);
    });
    await test('* を使った型で隠し、SPA で当たらないページに移れば戻る', async page => {
        assert.equal(await isHidden(page), true);
        await page.evaluate(() => { history.pushState({}, '', '/other'); document.title = '別のページ'; });
        await page.waitForFunction(() => document.getElementById('tm-copy-text-host').style.visibility === 'visible');
        await page.evaluate(() => { history.pushState({}, '', '/art/2?x=1'); document.title = '記事2'; });
        await page.waitForFunction(() => document.getElementById('tm-copy-text-host').style.visibility === 'hidden');
        await page.evaluate(() => { window.alert = text => { window.alerted = text; }; window.menus['ボタンの色・保存の判定を確認'](); });
        assert.match(await page.evaluate(() => window.alerted), /ボタンを隠しています（「https:\/\/example\.com\/art\*」）/);
    }, { sites: { 'tm-copy-text-hidden-pages': ['https://example.com/art*'] } });
    await test('Kindle のブラウザー版（設定の前方一致）では、一覧に入れなくてもボタンを隠す', async page => {
        assert.equal(await isHidden(page), true);
        await page.evaluate(() => { window.alert = text => { window.alerted = text; }; window.menus['ボタンの色・保存の判定を確認'](); });
        assert.match(await page.evaluate(() => window.alerted), /「https:\/\/read\.amazon\.co\.jp\/」[\s\S]*HIDDEN_URL_PREFIXES/);
        // メニューの一覧には出ない
        await page.evaluate(() => { window.menus['ボタンを隠したページを一覧・解除'](); });
        assert.match(await page.evaluate(() => window.alerted), /ボタンを隠したページはありません/);
        // 隠しても Alt+Shift+C は使える
        await clearClipboard(page);
        await pressHotkey(page);
        await page.waitForFunction(() => window.sent.length === 1);
    }, { pageUrl: 'https://read.amazon.co.jp/manga/B000TEST01?ref_=kwl' });
    await test('前方一致に当たらない Amazon のページ（www.amazon.co.jp）ではボタンを出す', async page => {
        assert.equal(await isHidden(page), false);
    }, { pageUrl: 'https://www.amazon.co.jp/dp/B000TEST01' });
    await browser.close();

    // GASのサービス境界をモック化し、認証・作成・再送・例外時ロック解放を確認する。
    const files = new Map();
    const properties = new Map();
    let creations = 0;
    let released = 0;
    let busy = false;
    const folder = {
        getName: () => '参考記事アーカイブ',
        getFilesByName: name => ({ hasNext: () => files.has(name), next: () => files.get(name) }),
        createFile: blob => {
            creations++;
            let content = blob.content;
            const file = { blob, getId: () => String(creations), getName: () => blob.name, getUrl: () => 'https://drive.google.com/file/d/test', getBlob: () => ({ getDataAsString: () => content }), setContent: value => { content = value; }, setDescription: value => { file.description = value; } };
            files.set(blob.name, file);
            return file;
        },
        // 記事ごとの画像フォルダ
        getFoldersByName: name => ({ hasNext: () => imageFolders.has(name), next: () => imageFolders.get(name) }),
        createFolder: name => {
            const saved = [];
            const created = { name, saved, createFile: blob => { saved.push(blob.name); return { getUrl: () => 'https://drive.google.com/file/d/img-' + saved.length + '/view' }; } };
            imageFolders.set(name, created);
            return created;
        }
    };
    const imageFolders = new Map();
    // 画像の取得。URLごとに応答を決め、取得した回数と送ったヘッダーを記録する
    const fetched = [];
    let fetchAllThrows = false;
    // 家族向け DNS の模擬。adultHosts は 0.0.0.0、dnsDown なら 503
    const dnsAsked = [];
    const adultHosts = new Set(['nudity.testcategory.com', 'adult.test', 'adultcdn.test']);
    let dnsDown = false;
    const dnsResponse = url => {
        const name = new URL(url).searchParams.get('name');
        dnsAsked.push(name);
        const body = JSON.stringify({ Status: 0, Answer: [{ type: 1, data: adultHosts.has(name) ? '0.0.0.0' : '93.184.215.14' }] });
        return { getResponseCode: () => dnsDown ? 503 : 200, getContentText: () => body };
    };
    const isDns = url => url.startsWith('https://family.cloudflare-dns.com/dns-query?');
    const imageResponse = url => {
        // 転送の模擬
        const redirect = {
            'https://img.test/redir-ok.png': 'https://img2.test/d.jpg',
            'https://img.test/redir-bad.png': 'https://adultcdn.test/x.png',
            'https://img.test/redir-rel.png': '/d.jpg'
        }[url];
        if (redirect) {
            return { getResponseCode: () => 302, getHeaders: () => ({ Location: redirect }), getContent: () => [], getBlob: () => ({}) };
        }
        const route = {
            'https://img.test/a.png': [200, 'image/png'],
            'https://img.test/b.html': [200, 'text/html; charset=utf-8'],
            'https://img.test/d.jpg': [200, 'image/jpeg'],
            // 正式でない種類名・汎用の種類名
            'https://img.test/alias.jpg': [200, 'image/jpg'],
            'https://img.test/raw.png?w=1': [200, 'application/octet-stream'],
            'https://img.test/raw-noext': [200, 'application/octet-stream'],
            'https://img2.test/d.jpg': [200, 'image/jpeg']
        }[url] || [404, 'text/html'];
        return {
            getResponseCode: () => route[0],
            getHeaders: () => ({ 'Content-Type': route[1] }),
            getContent: () => [1, 2, 3],
            getBlob: () => ({ setName(name) { this.name = name; return this; } })
        };
    };
    const logs = [];
    const cacheStore = new Map();
    const sandbox = {
        console: { log: text => logs.push(text) },
        CacheService: { getScriptCache: () => ({
            getAll: keys => Object.fromEntries(keys.filter(key => cacheStore.has(key)).map(key => [key, cacheStore.get(key)])),
            putAll: values => Object.entries(values).forEach(([key, value]) => cacheStore.set(key, value))
        }) },
        DriveApp: { getFolderById: id => { assert.equal(id, '1WFV1mV24vc2ZwXxBhS2EjhKMhgiRNVRl'); return folder; } },
        PropertiesService: { getScriptProperties: () => ({ getProperty: key => properties.get(key), setProperty: (key, value) => properties.set(key, value) }) },
        Utilities: { getUuid: () => '12345678-1234-4234-8234-123456789abc', formatDate: () => '20260930_050000000', newBlob: (content, type, name) => ({ content, type, name }), base64Decode: text => Array.from(Buffer.from(text, 'base64'), byte => (byte << 24) >> 24) },
        ContentService: { MimeType: { JSON: 'json' }, createTextOutput: text => ({ setMimeType: () => JSON.parse(text) }) },
        LockService: { getScriptLock: () => ({ tryLock: () => !busy, hasLock: () => !busy, releaseLock: () => { released++; } }) },
        UrlFetchApp: {
            fetchAll: requests => {
                if (fetchAllThrows) throw new Error('DNS error');
                return requests.map(request => {
                    if (isDns(request.url)) return dnsResponse(request.url);
                    fetched.push(request);
                    return imageResponse(request.url);
                });
            },
            fetch: (url, request) => {
                if (isDns(url)) return dnsResponse(url);
                if (url === 'https://img.test/dns-fail.png') throw new Error('DNS error');
                fetched.push(request);
                return imageResponse(url);
            }
        }
    };
    vm.createContext(sandbox);
    vm.runInContext(receiver, sandbox);
    function check(name, fn) { fn(); passed++; console.log('ok ' + name); }
    sandbox.setup();
    const originalToken = properties.get('ARCHIVE_TOKEN');
    check('setup再実行でトークンを変えない', () => { sandbox.setup(); assert.equal(properties.get('ARCHIVE_TOKEN'), originalToken); assert.match(originalToken, /^[a-f0-9]{64}$/); });
    check('setupで成人向けの判定が働くかをログに出す', () => {
        assert.ok(logs.includes('成人向けの判定の確認: nudity.testcategory.com → 成人向け（「成人向け」なら正常）'));
        assert.ok(logs.includes('成人向けの判定の確認: example.com → 問題なし（「問題なし」なら正常）'));
    });
    const input = { token: originalToken, requestId: '12345678-1234-4234-8234-123456789abc', capturedAt: '2026-09-29T20:00:00.000Z', title: '記事:/タイトル', url: 'https://example.com/article', markdown: '# 記事\n\n本文\n' };
    const send = body => sandbox.doPost({ postData: { contents: JSON.stringify(body) } });
    check('トークン不一致でファイル作成なし', () => { assert.equal(send({ ...input, token: 'bad' }).ok, false); assert.equal(creations, 0); });
    check('正しい入力でmd作成・危険なファイル名文字を除去', () => { const r = send(input); assert.equal(r.ok, true); assert.match(r.name, /^20260930_050000000_記事__タイトル_/); assert.match(r.name, /\.md$/); assert.equal(creations, 1); assert.equal(released, 1); });
    check('同じリクエスト再送は1ファイル', () => { assert.equal(send(input).fileId, '1'); assert.equal(creations, 1); });
    check('同じIDの異なる内容は上書きしない', () => { assert.equal(send({ ...input, markdown: '異なる本文' }).ok, false); assert.equal(creations, 1); });
    check('不正・巨大データは作成しない', () => {
        for (const change of [{ markdown: '' }, { markdown: 'a'.repeat(500001) }, { requestId: '../id' }, { capturedAt: 'bad' }, { url: 'javascript:alert(1)' }]) assert.equal(send({ ...input, ...change }).ok, false);
        assert.equal(sandbox.doPost({ postData: { contents: 'not json' } }).ok, false);
        assert.equal(send(null).ok, false);
        assert.equal(creations, 1);
    });
    check('ロック取得失敗時に作成しない', () => { busy = true; assert.equal(send(input).ok, false); busy = false; assert.equal(creations, 1); });
    const withImages = { ...input, requestId: 'aaaaaaaa-1234-4234-8234-123456789abc', markdown: '# 図表\n\n![画像1: 売上の推移](https://img.test/a.png)\n', images: [
        { n: 1, url: 'https://img.test/a.png', alt: '売上の推移' },
        { n: 2, url: 'https://img.test/b.html', alt: '' },
        { n: 3, url: 'https://img.test/missing.png', alt: '' }
    ] };
    let imageFile = null;
    check('画像を取りに行き、記事ごとのフォルダに保存して.mdの末尾に一覧を付ける', () => {
        const r = send(withImages);
        assert.equal(r.ok, true);
        assert.deepEqual({ ...r.images }, { saved: 1, failed: 2 });
        imageFile = files.get(r.name);
        const content = imageFile.getBlob().getDataAsString();
        assert.ok(content.startsWith(withImages.markdown + '\n\n---\n\n## 画像（Driveに保存）\n'));
        assert.match(content, /- 画像1: 売上の推移 → https:\/\/drive\.google\.com\/file\/d\/img-1\/view（元: https:\/\/img\.test\/a\.png）/);
        assert.match(content, /- 画像2 → 保存できませんでした（画像ではありません（text\/html））/);
        assert.match(content, /- 画像3 → 保存できませんでした（HTTP 404）/);
        const imageFolder = imageFolders.get(r.name.replace(/\.md$/, '') + '_画像');
        assert.deepEqual([...imageFolder.saved], ['01_売上の推移.png']);
        assert.equal(fetched.length, 3);
        assert.equal(fetched[0].headers.Referer, input.url);
    });
    check('送り直しでは画像を取り直さず、一覧つきの.mdを同じ送信として扱う', () => {
        const r = send(withImages);
        assert.equal(r.ok, true);
        assert.equal(r.images, undefined);
        assert.equal(fetched.length, 3);
        assert.equal(send({ ...withImages, markdown: '# 別の本文\n' }).ok, false);
    });
    check('名前解決の失敗で一括取得が止まっても、1枚ずつ取り直す', () => {
        fetchAllThrows = true;
        const r = send({ ...withImages, requestId: 'bbbbbbbb-1234-4234-8234-123456789abc', images: [
            { n: 1, url: 'https://img.test/dns-fail.png', alt: '' },
            { n: 2, url: 'https://img.test/d.jpg', alt: '図/2' }
        ] });
        fetchAllThrows = false;
        assert.deepEqual({ ...r.images }, { saved: 1, failed: 1 });
        const imageFolder = imageFolders.get(r.name.replace(/\.md$/, '') + '_画像');
        assert.deepEqual([...imageFolder.saved], ['02_図_2.jpg']);
        assert.match(files.get(r.name).getBlob().getDataAsString(), /- 画像1 → 保存できませんでした（取得できませんでした）/);
    });
    check('image/jpg などの別名や、汎用の種類名でもURLが画像なら保存する', () => {
        const r = send({ ...withImages, requestId: 'eeeeeeee-1234-4234-8234-123456789abc', images: [
            { n: 1, url: 'https://img.test/alias.jpg', alt: '' },
            { n: 2, url: 'https://img.test/raw.png?w=1', alt: '' },
            { n: 3, url: 'https://img.test/raw-noext', alt: '' }
        ] });
        assert.deepEqual({ ...r.images }, { saved: 2, failed: 1 });
        const imageFolder = imageFolders.get(r.name.replace(/\.md$/, '') + '_画像');
        assert.deepEqual([...imageFolder.saved], ['01.jpg', '02.png']);
        assert.match(files.get(r.name).getBlob().getDataAsString(), /- 画像3 → 保存できませんでした（画像ではありません（application\/octet-stream））/);
    });
    check('画像のない送信は今までどおり（一覧もフォルダも作らない）', () => {
        const before = imageFolders.size;
        const r = send({ ...input, requestId: 'cccccccc-1234-4234-8234-123456789abc' });
        assert.equal(r.ok, true);
        assert.equal(r.images, undefined);
        assert.equal(files.get(r.name).getBlob().getDataAsString(), input.markdown);
        assert.equal(imageFolders.size, before);
    });
    check('画像の一覧が不正なら保存しない', () => {
        const before = creations;
        for (const images of [
            'x',
            [{ n: 1, url: 'javascript:alert(1)' }],
            [{ n: '1', url: 'https://img.test/a.png' }],
            [{ n: 1, url: 'https://img.test/a.png', alt: 3 }],
            Array.from({ length: 21 }, (_, i) => ({ n: i + 1, url: 'https://img.test/a.png' }))
        ]) {
            assert.equal(send({ ...input, requestId: 'dddddddd-1234-4234-8234-123456789abc', images }).ok, false);
        }
        assert.equal(creations, before);
    });
    // ---- 成人向けのサイト ----
    check('家族向けDNSが成人向けとしたサイトのページは保存しない', () => {
        const before = creations;
        const r = send({ ...input, requestId: 'f0000000-1234-4234-8234-123456789abc', url: 'https://adult.test/a' });
        assert.equal(r.ok, false);
        assert.match(r.message, /成人向け/);
        assert.equal(creations, before);
    });
    check('ドメイン名の語や末尾で分かるサイトは、問い合わせずに保存しない', () => {
        const before = creations;
        const asked = dnsAsked.length;
        for (const url of ['https://www.free-porn.example/a', 'https://site.xxx/a', 'https://user@video.xvideos.com:443/a']) {
            assert.match(send({ ...input, requestId: 'f1000000-1234-4234-8234-123456789abc', url }).message, /成人向け/);
        }
        assert.equal(dnsAsked.length, asked);
        assert.equal(creations, before);
    });
    check('判定できないときは保存せず、送り直してもらう（「不正」とは言わない）', () => {
        dnsDown = true;
        const before = creations;
        const r = send({ ...input, requestId: 'f2000000-1234-4234-8234-123456789abc', url: 'https://unknown-site.test/a' });
        dnsDown = false;
        assert.equal(r.ok, false);
        assert.doesNotMatch(r.message, /不正|成人向け/);
        assert.equal(creations, before);
    });
    check('判定はキャッシュして使い回す', () => {
        const asked = dnsAsked.length;
        send({ ...input, requestId: 'f3000000-1234-4234-8234-123456789abc' });
        assert.equal(dnsAsked.length, asked);
    });
    check('成人向けの配信元の画像は取りに行かず、転送先も確かめる', () => {
        const before = fetched.length;
        const r = send({ ...withImages, requestId: 'f4000000-1234-4234-8234-123456789abc', images: [
            { n: 1, url: 'https://adultcdn.test/a.png', alt: '' },
            { n: 2, url: 'https://img.test/redir-bad.png', alt: '' },
            { n: 3, url: 'https://img.test/redir-ok.png', alt: '' },
            { n: 4, url: 'https://img.test/redir-rel.png', alt: '' },
            { n: 5, url: 'https://img.test/d.jpg', alt: '' }
        ] });
        assert.equal(r.ok, true);
        assert.deepEqual({ ...r.images }, { saved: 3, failed: 2 });
        const urls = fetched.slice(before).map(request => request.url);
        assert.ok(!urls.some(url => /adultcdn/.test(url)));
        assert.ok(fetched.slice(before).every(request => request.followRedirects === false));
        const content = files.get(r.name).getBlob().getDataAsString();
        assert.match(content, /- 画像1 → 保存できませんでした（成人向けのサイトの画像なので保存しません）/);
        assert.match(content, /- 画像2 → 保存できませんでした（成人向けのサイトの画像なので保存しません）/);
        const imageFolder = imageFolders.get(r.name.replace(/\.md$/, '') + '_画像');
        // 相対の転送先（/d.jpg）も同じサイトとして解決する
        assert.deepEqual([...imageFolder.saved], ['03.jpg', '04.jpg', '05.jpg']);
    });
    check('文章だけ（textOnly）なら、成人向けのサイトでも問い合わせずに本文を保存する', () => {
        const before = creations;
        const asked = dnsAsked.length;
        const r = send({ ...input, requestId: 'f5000000-1234-4234-8234-123456789abc', url: 'https://adult.test/a', textOnly: true });
        assert.equal(r.ok, true);
        assert.equal(r.textOnly, true);
        assert.equal(creations, before + 1);
        assert.equal(dnsAsked.length, asked);
        assert.equal(send({ ...input, requestId: 'f5100000-1234-4234-8234-123456789abc', url: 'https://site.xxx/a', textOnly: true }).ok, true);
    });
    check('判定できないサイトでも、文章だけなら保存する', () => {
        dnsDown = true;
        const r = send({ ...input, requestId: 'f5200000-1234-4234-8234-123456789abc', url: 'https://unknown-site2.test/a', textOnly: true });
        dnsDown = false;
        assert.equal(r.ok, true);
    });
    check('文章だけでも、未成年を示す語があれば保存しない', () => {
        const before = creations;
        for (const change of [{ markdown: '# 記事\n\n女子高生の話\n' }, { title: 'JKもの' }, { markdown: '# 記事\n\n15歳の\n' }]) {
            const r = send({ ...input, requestId: 'f5300000-1234-4234-8234-123456789abc', url: 'https://adult.test/a', textOnly: true, ...change });
            assert.equal(r.ok, false);
            assert.match(r.message, /未成年を示す語/);
        }
        // 18歳未満の注意書き・ふつうの送信は断らない
        assert.equal(send({ ...input, requestId: 'f5400000-1234-4234-8234-123456789abc', url: 'https://adult.test/a', textOnly: true, markdown: '# 記事\n\n18歳未満の方は閲覧できません\n' }).ok, true);
        assert.equal(send({ ...input, requestId: 'f5500000-1234-4234-8234-123456789abc', markdown: '# 小学生の算数\n' }).ok, true);
        assert.equal(creations, before + 2);
    });
    check('文章だけに画像の一覧が付いていたら受け付けない', () => {
        const r = send({ ...withImages, requestId: 'f5600000-1234-4234-8234-123456789abc', textOnly: true });
        assert.equal(r.ok, false);
        assert.match(r.message, /不正/);
        assert.equal(send({ ...input, requestId: 'f5700000-1234-4234-8234-123456789abc', textOnly: 'yes' }).ok, false);
    });
    // ---- PDF ----
    const pdfText = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj << >> endobj\n%%EOF\n';
    const withPdf = { ...input, requestId: 'cccccccc-1234-4234-8234-123456789abc', title: '決算資料', markdown: '# 決算資料\n\n- URL: https://example.com/a.pdf\n- 種類: PDF', url: 'https://example.com/a.pdf', pdf: Buffer.from(pdfText, 'latin1').toString('base64') };
    check('PDFは.pdfとして保存し、説明に元URLを残す', () => {
        const before = creations;
        const r = send(withPdf);
        assert.equal(r.ok, true);
        assert.equal(r.pdf, true);
        assert.match(r.name, /_決算資料_cccccccc-1234-4234-8234-123456789abc\.pdf$/);
        assert.equal(creations, before + 1);
        const file = files.get(r.name);
        assert.equal(file.blob.type, 'application/pdf');
        assert.equal(Buffer.from(file.blob.content.map(byte => byte & 255)).toString('latin1'), pdfText);
        assert.match(file.description, /URL: https:\/\/example\.com\/a\.pdf/);
    });
    check('PDFの送り直しは保存済みのファイルを返す', () => {
        const before = creations;
        const r = send(withPdf);
        assert.equal(r.ok, true);
        assert.equal(r.pdf, true);
        assert.equal(creations, before);
    });
    check('PDFでない中身・壊れたbase64・文章だけや画像との組み合わせは保存しない', () => {
        const before = creations;
        const other = { ...withPdf, requestId: 'dddddddd-1234-4234-8234-123456789abc' };
        assert.match(send({ ...other, pdf: Buffer.from('<html>login</html>').toString('base64') }).message, /中身がPDFではありません/);
        for (const change of [{ pdf: '' }, { pdf: '!!!' }, { pdf: 1 }, { textOnly: true }, { images: [{ n: 1, url: 'https://img.test/a.png', alt: '' }] }]) {
            assert.equal(send({ ...other, ...change }).ok, false);
        }
        assert.equal(creations, before);
    });
    check('成人向けのサイトのPDFは保存しない', () => {
        const before = creations;
        const r = send({ ...withPdf, requestId: 'eeeeeeee-1234-4234-8234-123456789abc', url: 'https://adult.test/a.pdf' });
        assert.equal(r.ok, false);
        assert.match(r.message, /成人向け/);
        assert.equal(creations, before);
    });
    check('大きな送信はPDFのときだけ受け付ける', () => {
        const big = 'a'.repeat(4000001);
        assert.equal(sandbox.doPost({ postData: { contents: JSON.stringify({ ...input, title: big.slice(0, 10), pad: big }) } }).ok, false);
        assert.equal(sandbox.doPost({ postData: { contents: 'x'.repeat(40 * 1024 * 1024) } }).message, '送信データが不正です（PDFは20MBまでです）');
    });
    check('doGet は版だけを返し、check=site で成人向けの判定の確認も返す', () => {
        assert.deepEqual(JSON.parse(JSON.stringify(sandbox.doGet({ parameter: {} }))), { ok: true, version: 'dev' });
        const checked = JSON.parse(JSON.stringify(sandbox.doGet({ parameter: { check: 'site' } })));
        assert.deepEqual(checked.siteCheck, { adultTest: 'adult', normalTest: 'ok' });
        assert.ok(!JSON.stringify(checked).includes(originalToken));
    });
    check('Drive例外でもロックを解放し秘密を返さない', () => {
        const previous = sandbox.DriveApp.getFolderById;
        sandbox.DriveApp.getFolderById = () => { throw new Error(originalToken); };
        const before = released;
        const r = send(input);
        assert.equal(r.ok, false);
        assert.equal(released, before + 1);
        assert.ok(!JSON.stringify(r).includes(originalToken));
        sandbox.DriveApp.getFolderById = previous;
    });
    console.log('\n' + passed + ' 件通過');
}
main().catch(error => { console.error(error); process.exit(1); });
