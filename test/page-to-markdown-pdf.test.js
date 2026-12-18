// PDF を開いているページ（Chrome の PDF ビューアー）で、PDF そのものを Drive に送る動きを確かめる。
// Chrome は PDF を「本体が <embed type="application/pdf"> 1つだけのページ」として開くので、それを模す。
// ページの読み込みは HTML、スクリプトの fetch には PDF を返す。Drive への通信はモック。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const script = fs.readFileSync(path.join(__dirname, '../page-to-markdown.user.js'), 'utf8');
const token = 'a'.repeat(64);
const url = 'https://script.google.com/macros/s/test-deployment/exec';
// 作り物の小さな PDF
const pdfBody = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1');
let passed = 0;

async function main() {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });

    async function test(name, fn, options = {}) {
        const page = await context.newPage();
        try {
            const pageUrl = options.pageUrl || 'https://docs.example.com/files/%E8%B3%87%E6%96%99.pdf';
            const fetches = [];
            await page.route(new URL(pageUrl).origin + '/**', route => {
                const request = route.request();
                if (request.resourceType() === 'document') {
                    return route.fulfill({
                        contentType: 'text/html; charset=utf-8',
                        body: options.html || '<html><head><title>' + (options.title ?? '決算資料') + '</title></head>' +
                            '<body style="margin:0"><embed style="width:100%;height:100%" src="about:blank" type="application/pdf"></body></html>'
                    });
                }
                fetches.push(request.url());
                if (options.fetchStatus) return route.fulfill({ status: options.fetchStatus, body: 'error' });
                return route.fulfill({
                    contentType: options.fetchType || 'application/pdf',
                    body: options.fetchBody || pdfBody
                });
            });
            await page.goto(pageUrl);
            await page.evaluate(({ token, url, options }) => {
                window.sent = [];
                window.settings = options.unconfigured ? null : { token, url };
                window.store = {};
                const configKey = 'tm-copy-text-drive-config';
                window.GM_getValue = (key, fallback) => key === configKey
                    ? window.settings
                    : (key in window.store ? JSON.parse(JSON.stringify(window.store[key])) : fallback);
                window.GM_setValue = (key, value) => {
                    if (key === configKey) window.settings = value;
                    else window.store[key] = JSON.parse(JSON.stringify(value));
                };
                window.GM_listValues = () => [configKey, ...Object.keys(window.store)];
                window.GM_deleteValue = key => { delete window.store[key]; };
                window.GM_registerMenuCommand = () => {};
                window.dnsAdult = options.dnsAdult || [];
                window.GM_xmlhttpRequest = request => {
                    if (request.url.startsWith('https://family.cloudflare-dns.com/dns-query?')) {
                        const name = new URL(request.url).searchParams.get('name');
                        request.onload({ status: 200, responseText: JSON.stringify({ Status: 0, Answer: [{ type: 1, data: window.dnsAdult.includes(name) ? '0.0.0.0' : '93.184.215.14' }] }) });
                        return;
                    }
                    const payload = JSON.parse(request.data);
                    window.sent.push({ ...request, payload });
                    const answer = window.respond
                        ? window.respond(payload)
                        : { ok: true, pdf: true, fileId: 'pdf-file', name: 'x.pdf' };
                    request.onload({ status: 200, responseText: JSON.stringify(answer) });
                };
                if (options.respond) window.respond = new Function('payload', options.respond);
            }, { token, url, options: { unconfigured: options.unconfigured, dnsAdult: options.dnsAdult, respond: options.respond } });
            await page.addScriptTag({ content: script });
            await fn(page, fetches);
            passed++;
            console.log('ok ' + name);
        } finally { await page.close(); }
    }

    const toast = page => page.evaluate(() => document.getElementById('tm-copy-text-host').shadowRoot.querySelector('div').textContent);
    const press = page => page.evaluate(() => window.__tmCopyText.copy());

    await test('PDFのページでボタンを押すと、PDFそのものを送り、題名とURLをコピーする', async (page, fetches) => {
        assert.ok(await page.locator('#tm-copy-text-host button').isVisible());
        await page.locator('#tm-copy-text-host button').click();
        await page.waitForFunction(() => window.sent.length === 1);
        await page.waitForFunction(() => /PDF（\d+KB）をDriveに保存し、題名とURLをコピー/.test(
            document.getElementById('tm-copy-text-host').shadowRoot.querySelector('div').textContent));
        const request = await page.evaluate(() => window.sent[0]);
        assert.equal(request.url, url);
        assert.equal(request.anonymous, true);
        assert.equal(request.timeout, 180000);
        assert.equal(Buffer.from(request.payload.pdf, 'base64').toString('latin1'), pdfBody.toString('latin1'));
        assert.equal(request.payload.title, '決算資料');
        assert.equal(request.payload.url, 'https://docs.example.com/files/%E8%B3%87%E6%96%99.pdf');
        assert.match(request.payload.markdown, /^# 決算資料\n\n- URL: https:\/\/docs\.example\.com\/files\/%E8%B3%87%E6%96%99\.pdf\n- ファイル: 資料\.pdf\n- 取得日時: .+\n- 種類: PDF$/);
        assert.equal(request.payload.images, undefined);
        assert.equal(request.payload.textOnly, undefined);
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), request.payload.markdown);
        assert.equal(fetches.length, 1);
        // 控え（送り直し）は取らない
        assert.deepEqual(await page.evaluate(() => Object.keys(window.store).filter(key => key.startsWith('tm-copy-text-pending:'))), []);
    });

    await test('押し直しは同じ送信IDで送る（受け口で二重に保存しない）', async page => {
        await press(page);
        await press(page);
        const ids = await page.evaluate(() => window.sent.map(x => x.payload.requestId));
        assert.equal(ids.length, 2);
        assert.equal(ids[0], ids[1]);
    });

    await test('題名が無ければファイル名を題名にする', async page => {
        await press(page);
        assert.equal(await page.evaluate(() => window.sent[0].payload.title), '資料.pdf');
    }, { title: '' });

    await test('Drive保存が未設定なら、題名とURLのコピーだけ', async (page, fetches) => {
        await press(page);
        assert.equal(await page.evaluate(() => window.sent.length), 0);
        assert.equal(fetches.length, 0);
        assert.match(await toast(page), /PDFの題名とURLをコピーしました（Drive保存が未設定/);
        assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^# 決算資料\n/);
    }, { unconfigured: true });

    await test('読み込んだものがPDFでなければ送らない（ログイン画面など）', async page => {
        await press(page);
        assert.equal(await page.evaluate(() => window.sent.length), 0);
        assert.match(await toast(page), /PDFは保存できませんでした: 読み込んだものがPDFではありません/);
    }, { fetchType: 'text/html', fetchBody: '<html>login</html>' });

    await test('PDFを読み込めなければ理由を出す', async page => {
        await press(page);
        assert.equal(await page.evaluate(() => window.sent.length), 0);
        assert.match(await toast(page), /PDFを読み込めませんでした（応答 403）/);
    }, { fetchStatus: 403 });

    await test('上限を超えるPDFは送らない', async page => {
        await press(page);
        assert.equal(await page.evaluate(() => window.sent.length), 0);
        assert.match(await toast(page), /PDFが大きすぎます/);
    }, { fetchBody: Buffer.concat([pdfBody, Buffer.alloc(20 * 1024 * 1024)]) });

    await test('成人向けのサイトではPDFを送らない', async (page, fetches) => {
        await press(page);
        assert.equal(await page.evaluate(() => window.sent.length), 0);
        assert.match(await toast(page), /成人向け(のサイト)?と判定したので、PDFはDriveに保存しません/);
        assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^# 決算資料\n/);
    }, { dnsAdult: ['docs.example.com'] });

    await test('受け口に断られたら理由を出す', async page => {
        await press(page);
        assert.match(await toast(page), /PDFは保存できませんでした: PDFが不正です/);
    }, { respond: "return { ok: false, message: 'PDFが不正です（中身がPDFではありません）' };" });

    await test('PDFを知らない古い受け口なら、更新を促す', async page => {
        await press(page);
        assert.match(await toast(page), /受け口がPDFに対応していません/);
    }, { respond: "return { ok: true, fileId: 'md-file' };" });

    await test('ふつうのページは今までどおり本文を送る（PDFを付けない）', async page => {
        await press(page);
        const payload = await page.evaluate(() => window.sent[0].payload);
        assert.equal(payload.pdf, undefined);
        assert.match(payload.markdown, /本文です/);
    }, {
        pageUrl: 'https://news.example.com/article',
        html: '<title>記事</title><article><p>' + '本文です。'.repeat(100) + '</p></article>',
        respond: "return { ok: true, fileId: 'md-file' };"
    });

    await browser.close();
    console.log('\n' + passed + ' 件通過');
}
main().catch(error => { console.error(error); process.exit(1); });
