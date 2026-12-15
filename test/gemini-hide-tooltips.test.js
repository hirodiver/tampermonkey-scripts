const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

// gemini-hide-tooltips.user.js の検証用ハーネス。
//
// Gemini（Angular Material）の .cdk-overlay-container を模したDOMを組み、
// ヘッドレスChromium に document-start 相当（addInitScript）でスクリプトを流し込んで確認する。
// GM_addStyle と unsafeWindow は Tampermonkey の代わりに簡単な代用品を置く。
//
//   NODE_PATH=$(npm root -g) node test/gemini-hide-tooltips.test.js
//
// クラス名は Angular Material の公開されている実装（mat-tooltip-component など）に合わせた。
// Gemini の実DOMそのものではないので、これに通ることは実機で動くことを保証しない。

const SCRIPT = fs.readFileSync(
  process.env.SCRIPT_PATH ||
    path.join(__dirname, '..', 'gemini-hide-tooltips.user.js'),
  'utf8'
);

// Tampermonkey の GM_addStyle の代用品（<style> を入れて返す）
const GM_STUB = `
window.__gmAddStyleCalls = 0;
window.GM_addStyle = function (css) {
  window.__gmAddStyleCalls++;
  const style = document.createElement('style');
  style.textContent = css;
  (document.head || document.documentElement).appendChild(style);
  return style;
};
window.unsafeWindow = window;
`;

// 読み込み時点では本文だけ。オーバーレイはマウスを乗せたときに作られる（実際も同じ）
const HTML = `<!doctype html><meta charset="utf-8"><title>gemini-mock</title>
<body>
<main>
  <button id="hostButton" class="mat-mdc-tooltip-trigger" aria-label="プロンプトを編集">✎</button>
  <div id="answer">回答の本文</div>
</main>
</body>`;

const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: !!cond });
  console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (extra && !cond ? '  -> ' + JSON.stringify(extra) : ''));
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

  await page.route('https://gemini.google.com/**', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: HTML })
  );
  await page.addInitScript(GM_STUB);
  await page.addInitScript(SCRIPT);
  await page.goto('https://gemini.google.com/app/abc123');

  const shown = (sel) =>
    page.evaluate((s) => {
      const el = document.querySelector(s);
      return !!el && el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none';
    }, sel);
  const wait = (ms) => page.waitForTimeout(ms);

  check('GM_addStyle で style が注入される', await page.evaluate(() =>
    window.__gmAddStyleCalls > 0 && !!document.getElementById('tm-gemini-hide-tooltips-style')));

  // オーバーレイの入れ物（Angular CDK が body 末尾に作る）
  await page.evaluate(() => {
    const container = document.createElement('div');
    container.className = 'cdk-overlay-container';
    document.body.appendChild(container);
  });

  // --- 1. Angular Material のツールチップ（マウスを乗せたときに生成） ---
  await page.evaluate(() => {
    const pane = document.createElement('div');
    pane.className = 'cdk-overlay-pane mat-mdc-tooltip-panel';
    pane.id = 'tipPane';
    const comp = document.createElement('mat-tooltip-component');
    comp.id = 'tipComp';
    const tip = document.createElement('div');
    tip.className = 'mdc-tooltip mat-mdc-tooltip';
    tip.id = 'tip';
    const surface = document.createElement('div');
    surface.className = 'mdc-tooltip__surface';
    surface.textContent = 'テキストを開く';
    tip.appendChild(surface);
    comp.appendChild(tip);
    pane.appendChild(comp);
    document.querySelector('.cdk-overlay-container').appendChild(pane);
  });
  // CSS で消えるので待たずに見る（一瞬見えることがない）
  check('Material のツールチップが生まれた瞬間から消える', !(await shown('#tip')));
  check('ツールチップの枠（pane）ごと消える', !(await shown('#tipPane')));
  check('ツールチップの元のボタンは残る', await shown('#hostButton'));
  check('回答の本文は残る', await shown('#answer'));

  // --- 2. 消してはいけないもの: メニューとダイアログ ---
  await page.evaluate(() => {
    const container = document.querySelector('.cdk-overlay-container');

    const menuPane = document.createElement('div');
    menuPane.className = 'cdk-overlay-pane';
    menuPane.id = 'menuPane';
    const menu = document.createElement('div');
    menu.className = 'mat-mdc-menu-panel';
    menu.setAttribute('role', 'menu');
    menu.id = 'menu';
    for (const label of ['共有', '名前を変更', '削除']) {
      const item = document.createElement('button');
      item.className = 'mat-mdc-menu-item mat-mdc-tooltip-trigger';
      item.setAttribute('role', 'menuitem');
      item.textContent = label;
      menu.appendChild(item);
    }
    menuPane.appendChild(menu);

    const dialogPane = document.createElement('div');
    dialogPane.className = 'cdk-overlay-pane';
    const dialog = document.createElement('mat-dialog-container');
    dialog.className = 'mat-mdc-dialog-container';
    dialog.setAttribute('role', 'dialog');
    dialog.id = 'dialog';
    dialog.textContent = 'このチャットを削除しますか？';
    dialogPane.appendChild(dialog);

    container.append(menuPane, dialogPane);
  });
  await wait(200);
  check('メニューは残る', await shown('#menu'));
  check('ダイアログは残る', await shown('#dialog'));

  // --- 3. 操作できる部品を含む role=tooltip（リッチツールチップ）は残る ---
  await page.evaluate(() => {
    const rich = document.createElement('div');
    rich.setAttribute('role', 'tooltip');
    rich.id = 'richTip';
    rich.textContent = '新機能です ';
    const link = document.createElement('button');
    link.textContent = '詳細';
    rich.appendChild(link);
    document.querySelector('.cdk-overlay-container').appendChild(rich);
  });
  await wait(200);
  check('ボタン入りの role=tooltip は残る', await shown('#richTip'));

  // --- 4. クラス名が変わったツールチップ（CSS は外れ、JS の保険で消す） ---
  await page.evaluate(() => {
    const pane = document.createElement('div');
    pane.className = 'cdk-overlay-pane';
    const tip = document.createElement('div');
    tip.className = 'gem-tooltip-v2';
    tip.id = 'renamedTip';
    const inner = document.createElement('span');
    inner.className = 'gem-tooltip-v2__label';
    inner.textContent = 'プロンプトを編集';
    tip.appendChild(inner);
    pane.appendChild(tip);
    document.querySelector('.cdk-overlay-container').appendChild(pane);
  });
  await wait(200);
  check('クラス名が変わったツールチップも JS の保険で消える', !(await shown('#renamedTip')));
  check('印は外側の要素に付く（内側には付けない）', await page.evaluate(() =>
    document.getElementById('renamedTip').getAttribute('data-tm-gemini-tooltip') === 'hidden' &&
    !document.querySelector('.gem-tooltip-v2__label').hasAttribute('data-tm-gemini-tooltip')));

  // --- 5. 使い回しで中身が操作できるものに変わったら戻る ---
  await page.evaluate(() => {
    const tip = document.getElementById('renamedTip');
    const button = document.createElement('button');
    button.textContent = '閉じる';
    tip.appendChild(button);
  });
  await wait(200);
  check('使い回されて操作できる中身になったら表示に戻る', await shown('#renamedTip'));

  // --- 6. 診断 ---
  const report = await page.evaluate(() => window.__tmGeminiTooltip.dump());
  check('dump() が判定結果を返す', !!report && Array.isArray(report.rules) && report.overlay.length > 0,
    report);

  await page.evaluate(() => window.__tmGeminiTooltip.off());
  check('off() で一時的に表示に戻る', await shown('#tip'));
  await page.evaluate(() => window.__tmGeminiTooltip.on());
  check('on() で再び消える', !(await shown('#tip')));

  await browser.close();

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
