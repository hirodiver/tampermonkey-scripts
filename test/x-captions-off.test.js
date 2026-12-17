const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

// x-captions-off.user.js の検証用ハーネス。
//
// X の動画プレイヤーを模した DOM（<video> + 字幕トラック + 字幕ボタン）を
// ヘッドレスChromium（iPhone相当の幅）に組み、スクリプトを流し込んで確認する。
//
//   NODE_PATH=$(npm root -g) node test/x-captions-off.test.js
//
// X の実DOMそのものではない。字幕ボタンの名前は確認できていないので「字幕」で模している。

const SCRIPT = fs.readFileSync(
  process.env.SCRIPT_PATH ||
    path.join(__dirname, '..', 'x-captions-off.user.js'),
  'utf8'
);

const VTT = 'data:text/vtt;charset=utf-8,' +
  encodeURIComponent('WEBVTT\n\n00:00.000 --> 00:10.000\nこんにちは\n');

const HTML = `<!doctype html><meta charset="utf-8"><title>x-mock</title>
<body>
<main>
  <article id="post1">
    <div class="player" id="player1">
      <div><div><video id="v1" muted playsinline>
        <track id="t1" kind="subtitles" srclang="ja" label="日本語" default src="${VTT}">
      </video></div></div>
      <div class="controls">
        <button id="play1" aria-label="再生">▶</button>
        <button id="cc1" aria-label="字幕">CC</button>
      </div>
    </div>
  </article>
</main>
</body>`;

const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: !!cond });
  console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (extra !== undefined && !cond ? '  -> ' + JSON.stringify(extra) : ''));
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });

  // document-start 相当: ページのスクリプトより先に流す
  await page.addInitScript(SCRIPT);

  await page.route('https://x.com/**', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: HTML })
  );
  await page.goto('https://x.com/home');
  await page.waitForTimeout(300);

  const modes = (videoId) =>
    page.evaluate((id) => {
      const v = document.getElementById(id);
      return [...v.textTracks].map((t) => t.kind + '=' + t.mode);
    }, videoId);

  // X が字幕を出そうとする動き（mode を showing にする）
  const xShows = (videoId) =>
    page.evaluate((id) => {
      const v = document.getElementById(id);
      for (const t of v.textTracks) {
        if (t.kind === 'subtitles' || t.kind === 'captions') t.mode = 'showing';
      }
    }, videoId);

  const xHides = (videoId) =>
    page.evaluate((id) => {
      const v = document.getElementById(id);
      for (const t of v.textTracks) {
        if (t.kind === 'subtitles' || t.kind === 'captions') t.mode = 'disabled';
      }
    }, videoId);

  // --- 1. 狙ったものが消える ---
  check('default 付きの字幕トラックは最初から disabled', (await modes('v1')).every((m) => m.endsWith('=disabled')), await modes('v1'));

  await xShows('v1');
  check('X が showing にしても disabled のまま', (await modes('v1')).every((m) => m.endsWith('=disabled')), await modes('v1'));

  await page.evaluate(() => {
    document.getElementById('t1').track.mode = 'hidden';
  });
  check('hidden（X 独自の描画用）も止める', (await modes('v1')).every((m) => m.endsWith('=disabled')), await modes('v1'));

  // 後から足された動画・トラック
  await page.evaluate(() => {
    const art = document.createElement('article');
    art.id = 'post2';
    const player = document.createElement('div');
    const v = document.createElement('video');
    v.id = 'v2';
    player.appendChild(v);
    const btn = document.createElement('button');
    btn.id = 'cc2';
    btn.setAttribute('aria-label', 'Captions');
    player.appendChild(btn);
    art.appendChild(player);
    document.querySelector('main').appendChild(art);
    const t = v.addTextTrack('captions', 'English', 'en');
    t.mode = 'showing';
  });
  await page.waitForTimeout(100);
  check('後から足された動画の captions も止める', (await modes('v2')).every((m) => m.endsWith('=disabled')), await modes('v2'));

  // --- 2. 狙っていないものが残る ---
  await page.evaluate(() => {
    const v = document.getElementById('v1');
    const meta = v.addTextTrack('metadata', 'id3');
    meta.mode = 'hidden';
  });
  check('metadata トラックは触らない', (await modes('v1')).includes('metadata=hidden'), await modes('v1'));

  await page.click('#play1');
  await xShows('v1');
  check('再生ボタンを押しても字幕は許可されない', (await modes('v1')).filter((m) => m.startsWith('subtitles')).every((m) => m.endsWith('=disabled')), await modes('v1'));

  // --- 3. 字幕ボタンを押した動画だけ出せる ---
  await page.click('#cc1');
  await xShows('v1');
  check('字幕ボタンを押した動画は showing を通す', (await modes('v1')).includes('subtitles=showing'), await modes('v1'));
  check('許可した動画には印が付く', await page.evaluate(() => document.getElementById('v1').hasAttribute('data-tm-captions-allowed')));
  check('ほかの動画は止めたまま', (await modes('v2')).every((m) => m.endsWith('=disabled')), await modes('v2'));

  // もう一度押す → 許可を外す
  await page.click('#cc1');
  await xHides('v1');
  await xShows('v1');
  check('字幕ボタンをもう一度押すと、また止める', (await modes('v1')).filter((m) => m.startsWith('subtitles')).every((m) => m.endsWith('=disabled')), await modes('v1'));

  // 英語名のボタン
  await page.click('#cc2');
  await xShows('v2');
  check('「Captions」ボタンでも許可できる', (await modes('v2')).includes('captions=showing'), await modes('v2'));

  // キーボード操作（detail 0 の click）
  await page.evaluate(() => document.getElementById('cc2').click());
  await xShows('v2');
  check('キーボードの click でも許可を外せる', (await modes('v2')).every((m) => m.endsWith('=disabled')), await modes('v2'));

  // --- 4. 要素の使い回しで戻る ---
  await page.click('#cc1');
  await xShows('v1');
  check('（準備）v1 を許可', (await modes('v1')).includes('subtitles=showing'), await modes('v1'));

  await page.evaluate(() => {
    const v = document.getElementById('v1');
    return new Promise((resolve) => {
      v.addEventListener('emptied', () => resolve(), { once: true });
      v.src = 'https://x.com/nothing.mp4';
      v.load();
      setTimeout(resolve, 1000);
    });
  });
  await page.waitForTimeout(100);
  await xShows('v1');
  check('動画が入れ替わると許可が消え、また止める', (await modes('v1')).filter((m) => m.startsWith('subtitles')).every((m) => m.endsWith('=disabled')), await modes('v1'));
  check('入れ替わると印も外れる', await page.evaluate(() => !document.getElementById('v1').hasAttribute('data-tm-captions-allowed')));

  // プレイヤーの DOM が作り直されても止まる
  await page.evaluate(() => {
    const p = document.getElementById('player1');
    const clone = p.cloneNode(true);
    clone.id = 'player1b';
    clone.querySelector('video').id = 'v3';
    p.replaceWith(clone);
  });
  await page.waitForTimeout(300);
  await xShows('v3');
  check('作り直されたプレイヤーの字幕も止める', (await modes('v3')).every((m) => m.endsWith('=disabled')), await modes('v3'));

  // --- 5. 診断 ---
  const report = await page.evaluate(() => window.__tmXCaptionsOff.dump());
  check('dump() がレポートを返す', typeof report === 'string' && report.includes('X 字幕オフ') && report.includes('止めた回数'), report);

  await page.evaluate(() => { location.hash = 'tmcaptions'; });
  await page.waitForTimeout(300);
  check('#tmcaptions で診断パネルが出る', await page.evaluate(() => !!document.getElementById('tm-x-captions-off-panel')));
  await page.evaluate(() => { location.hash = ''; });
  await page.waitForTimeout(300);
  check('ハッシュを外すとパネルが消える', await page.evaluate(() => !document.getElementById('tm-x-captions-off-panel')));

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} PASS`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
