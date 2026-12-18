const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

// page-font-tweak.user.js の検証用ハーネス。
//
//   NODE_PATH=$(npm root -g) node test/page-font-tweak.test.js
//
// 掲示板のレス一覧を模したページ（作り物）に流し込み、
// 狙った文字が変わる／狙っていないもの（アイコン・パネル）は変わらない／
// 後から増えたレス・使い回しの要素にも効く／元に戻る／再読み込みで設定が残る、を確かめる。

const SCRIPT = fs.readFileSync(
  process.env.SCRIPT_PATH ||
    path.join(__dirname, '..', 'page-font-tweak.user.js'),
  'utf8'
);

// Tampermonkey の保存の代わり（再読み込みをまたいで残るよう localStorage に置く）
const GM_STUB = `
  window.GM_getValue = (key, fallback) => {
    const raw = localStorage.getItem('gm:' + key);
    return raw === null ? fallback : JSON.parse(raw);
  };
  window.GM_setValue = (key, value) => localStorage.setItem('gm:' + key, JSON.stringify(value));
  window.GM_deleteValue = (key) => localStorage.removeItem('gm:' + key);
  window.GM_listValues = () => Object.keys(localStorage).filter((k) => k.startsWith('gm:')).map((k) => k.slice(3));
  window.GM_registerMenuCommand = () => {};
`;

const HTML = `<!doctype html><meta charset="utf-8"><title>mock board</title>
<style>
  body { font-size: 16px; font-weight: 400; font-family: serif; }
  h1 { font-size: 32px; font-weight: 700; }
  .res-head { font-size: 13px; }
  .res-body { font-size: 1em; }
  .small { font-size: 0.8em; }
  .icon { font-family: "Material Icons"; font-size: 20px; }
</style>
<body>
<h1 id="title">スレッドの題名</h1>
<div id="list">
  <div class="res" id="res-1">
    <div class="res-head"><span class="num">1</span> <span class="name">名無しさん</span></div>
    <div class="res-body" id="body-1">本文その1です<span class="small" id="small-1">小さい注記</span><strong id="strong-1">強調</strong></div>
  </div>
  <div class="res" id="res-2">
    <div class="res-head"><span class="num">2</span> <i class="icon" id="icon-1">reply</i></div>
    <div class="res-body" id="body-2">本文その2です</div>
  </div>
</div>
<div id="empty-box"><img alt="" width="10" height="10"></div>
<textarea id="reply">返信欄</textarea>
</body>`;

const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: !!cond });
  console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (extra !== undefined && !cond ? '  -> ' + JSON.stringify(extra) : ''));
}

const style = (page, selector) => page.evaluate((sel) => {
  const el = document.querySelector(sel);
  const cs = getComputedStyle(el);
  return {
    size: parseFloat(cs.fontSize),
    weight: Number(cs.fontWeight),
    family: cs.fontFamily,
    stroke: cs.webkitTextStrokeWidth,
    lineHeight: cs.lineHeight,
    spacing: cs.letterSpacing
  };
}, selector);

const settle = (page) => page.waitForTimeout(250);

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();

  await page.route('https://board.example.com/**', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: HTML }));
  await page.addInitScript(GM_STUB);
  await page.addInitScript(SCRIPT);
  await page.goto('https://board.example.com/thread/1');
  await settle(page);

  check('起動: 診断の口が出る', await page.evaluate(() =>
    typeof window.__tmFontTweak?.dump === 'function' && window.__tmFontTweak.version === '1.0.0'));

  // --- 0. 設定が無いときは何もしない ---
  let s = await style(page, '#body-1');
  check('未設定: 本文は本来の太さ 400 のまま', s.weight === 400, s);
  check('未設定: 印を付けない（無駄な処理をしない）',
    await page.evaluate(() => document.querySelectorAll('[data-tmfs]').length === 0));

  // --- 1. パネルをキーで開く ---
  await page.keyboard.press('Alt+Shift+KeyF');
  check('Alt+Shift+F: パネルが開く', await page.evaluate(() => !!document.getElementById('tmfs-panel-host')?.isConnected));

  // パネルの「太さ」を 700 にする（実際の選択操作）
  await page.evaluate(() => {
    const root = document.getElementById('tmfs-panel-host').shadowRoot;
    const select = root.querySelector('select[data-key="weight"]');
    select.value = '700';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settle(page);

  s = await style(page, '#body-1');
  check('太さ 700: 本文が太字になる', s.weight === 700, s);
  s = await style(page, '.name');
  check('太さ 700: 名前欄も太字になる', s.weight === 700, s);
  s = await style(page, '#reply');
  check('太さ 700: 入力欄も太字になる', s.weight === 700, s);

  // 太さ 600 にしても、元から 700 の見出し・強調は細くならない
  await page.evaluate(() => window.__tmFontTweak.set({ weight: 600 }));
  await settle(page);
  s = await style(page, '#body-1');
  check('太さ 600: 本文は 600', s.weight === 600, s);
  s = await style(page, '#title');
  check('太さ 600: 元から 700 の見出しは 700 のまま（細くしない）', s.weight === 700, s);
  s = await style(page, '#strong-1');
  check('太さ 600: <strong> も 700 のまま', s.weight >= 700, s);

  // パネル自身は変わらない
  const panelWeight = await page.evaluate(() => {
    const root = document.getElementById('tmfs-panel-host').shadowRoot;
    return Number(getComputedStyle(root.querySelector('.sub')).fontWeight);
  });
  check('パネル: 自分の文字は太くならない', panelWeight === 400, panelWeight);

  // 文字を持たない箱には印を付けない
  check('対象外: 文字を持たない箱には印を付けない',
    await page.evaluate(() => !document.getElementById('empty-box').hasAttribute('data-tmfs')));

  // --- 2. 大きさ（入れ子で倍率が重ならない） ---
  await page.evaluate(() => window.__tmFontTweak.set({ size: 150 }));
  await settle(page);
  s = await style(page, '#body-1');
  check('大きさ 150%: 本文 16px → 24px', Math.abs(s.size - 24) < 0.1, s);
  s = await style(page, '#small-1');
  check('大きさ 150%: 入れ子の 0.8em も 12.8px → 19.2px（掛け重ならない）', Math.abs(s.size - 19.2) < 0.1, s);
  s = await style(page, '#title');
  check('大きさ 150%: 見出し 32px → 48px', Math.abs(s.size - 48) < 0.1, s);

  // 倍率を変えても本来の値から計算し直す（積み上がらない）
  await page.evaluate(() => window.__tmFontTweak.set({ size: 120 }));
  await settle(page);
  s = await style(page, '#body-1');
  check('大きさ 120% に変更: 16px → 19.2px（150% の上に重ねない）', Math.abs(s.size - 19.2) < 0.1, s);

  // --- 3. フォント・縁取り・行間・文字間隔 と アイコン ---
  await page.evaluate(() => window.__tmFontTweak.set({
    font: 'custom', customFont: 'Meiryo; } body { display:none', stroke: 0.4, lineHeight: 1.7, spacing: 0.05
  }));
  await settle(page);
  s = await style(page, '#body-1');
  check('フォント: 指定したフォント名が入る', /Meiryo/.test(s.family), s);
  check('フォント: 入力の記号は取り除かれ、ページを壊さない',
    await page.evaluate(() => getComputedStyle(document.body).display !== 'none'));
  check('縁取り: 0.4px が付く', s.stroke === '0.4px', s);
  check('行間: 1.7 倍', Math.abs(parseFloat(s.lineHeight) - 19.2 * 1.7) < 0.2, s);
  check('文字間隔: 0.05em', Math.abs(parseFloat(s.spacing) - 19.2 * 0.05) < 0.05, s);

  s = await style(page, '#icon-1');
  check('アイコン: アイコン用フォントは書き換えない', /Material Icons/.test(s.family), s);
  check('アイコン: 縁取りも付けない', s.stroke === '0px', s);

  // --- 4. 後から増えたレス・使い回し ---
  await page.evaluate(() => {
    const res = document.createElement('div');
    res.className = 'res';
    res.innerHTML = '<div class="res-head"><span class="num">3</span></div><div class="res-body" id="body-3">新着の本文</div>';
    document.getElementById('list').appendChild(res);
  });
  await settle(page);
  s = await style(page, '#body-3');
  check('新着: 後から増えたレスも太く・大きくなる', s.weight === 600 && Math.abs(s.size - 19.2) < 0.1, s);

  await page.evaluate(() => {
    const body = document.getElementById('body-2');
    body.replaceChildren(document.createTextNode('差し替えた本文'), Object.assign(document.createElement('em'), { id: 'em-2', textContent: '新しい子' }));
  });
  await settle(page);
  s = await style(page, '#body-2');
  check('使い回し: 中身を差し替えた要素も設定のまま', s.weight === 600 && Math.abs(s.size - 19.2) < 0.1, s);
  s = await style(page, '#em-2');
  check('使い回し: 差し込まれた子要素も 19.2px（重ならない）', s.weight === 600 && Math.abs(s.size - 19.2) < 0.1, s);

  // --- 5. 再読み込みで設定が残る ---
  await page.waitForTimeout(600); // 保存の待ち時間を越える
  await page.reload();
  await settle(page);
  s = await style(page, '#body-1');
  check('再読み込み: 太さ・大きさが残る', s.weight === 600 && Math.abs(s.size - 19.2) < 0.1, s);
  check('再読み込み: パネルは閉じている', await page.evaluate(() => !document.getElementById('tmfs-panel-host')));

  // 別のサイトには効かない
  const other = await browser.newPage();
  await other.route('https://other.example.com/**', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: HTML }));
  await other.addInitScript(GM_STUB);
  await other.addInitScript(SCRIPT);
  await other.goto('https://other.example.com/');
  await settle(other);
  s = await style(other, '#body-1');
  check('別サイト: 設定はサイトごと（他のサイトは変わらない）', s.weight === 400 && s.size === 16, s);

  // --- 6. 元に戻す ---
  await page.keyboard.press('Alt+Shift+KeyF');
  await page.evaluate(() => {
    const root = document.getElementById('tmfs-panel-host').shadowRoot;
    [...root.querySelectorAll('button')].find((b) => b.textContent === '元に戻す').click();
  });
  await settle(page);
  s = await style(page, '#body-1');
  check('元に戻す: 本来の太さ・大きさ・フォントに戻る', s.weight === 400 && s.size === 16 && /serif/.test(s.family) && !/Meiryo/.test(s.family), s);
  check('元に戻す: 保存も消える', await page.evaluate(() => localStorage.getItem('gm:site:board.example.com') === null));

  // 「太字にする」ボタン
  await page.evaluate(() => {
    const root = document.getElementById('tmfs-panel-host').shadowRoot;
    [...root.querySelectorAll('button')].find((b) => b.textContent === '太字にする').click();
  });
  await settle(page);
  s = await style(page, '#body-1');
  check('太字にするボタン: 本文が 700 になる', s.weight === 700, s);

  // Esc で閉じる
  await page.evaluate(() => document.getElementById('tmfs-panel-host').shadowRoot.querySelector('select').focus());
  await page.keyboard.press('Escape');
  check('Esc: パネルが閉じる', await page.evaluate(() => !document.getElementById('tmfs-panel-host')?.isConnected));

  // 診断が落ちない
  const dumpOk = await page.evaluate(() => { try { window.__tmFontTweak.dump(); return true; } catch (e) { return String(e); } });
  check('診断: dump() が動く', dumpOk === true, dumpOk);

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
