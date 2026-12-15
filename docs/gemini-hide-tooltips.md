# Gemini ツールチップ非表示 について（ファイル: `gemini-hide-tooltips.user.js`）

Gemini（`https://gemini.google.com/app…`）で、ボタンにマウスを乗せたときに出る黒い吹き出し
（「テキストを開く」「プロンプトを編集」などのツールチップ）を非表示にする。
メニュー（… ボタンの中身）・ダイアログ・ボタン入りの案内は消さない。

## 作りの要点

- Gemini は Angular Material で作られていて、ツールチップはマウスを乗せるたびに
  ページ末尾の `.cdk-overlay-container` の中へ生成される。メニューやダイアログも
  同じ入れ物に出るので、**入れ物ごとは消さず、ツールチップだけを狙う**。
- **CSS が主役。** `GM_addStyle` で document-start に注入する。
  `mat-tooltip-component`・`.mat-mdc-tooltip`・`.mdc-tooltip`・`.mat-mdc-tooltip-panel`
  （旧版の `.mat-tooltip` も）と、オーバーレイ内の `role="tooltip"` のうち
  操作できる部品を含まないものを消す。CSS はあとから生まれる要素にも効くので、
  一瞬見えてから消える、が起きない。
- **JS（MutationObserver）は保険。** クラス名が変わって CSS が外れた場合に備え、
  オーバーレイに出た要素を構造で判定し、ツールチップらしいものに
  `data-tm-gemini-tooltip="hidden"` の印を付ける（印の付いたものを CSS が消す）。
  ツールチップらしい ＝ `role="tooltip"` かタグ名・クラス名に `tooltip` を含み、
  ボタン・リンク・入力欄を含まず、80字以内で、メニュー・ダイアログの中ではない。
- 印は毎回付け直す。要素が使い回されて中身が変わったら、印を外して表示に戻す。

## 限界

- ブラウザ標準の `title` 属性の吹き出し（OS の見た目の白っぽいもの）は対象外。
- 対象は `/app` 配下だけ。Gem の画面（`/gem/…`）などでも消したければ `@match` を足す。

## 効かなかったとき（デベロッパーツールでの調べ方）

1. Gemini を開き、**F12**（Mac は ⌘+Option+I）でデベロッパーツールを開く。
2. まず「コンソール」で `__tmGeminiTooltip.dump()` を実行する。
   CSS ルールごとの一致数と、オーバーレイの中身・判定結果が表で出る。
   スクリプトが動いていなければ「未定義」のエラーになる（Tampermonkey で有効か確認）。
3. ツールチップは**マウスを離すと消える**ので、要素を捕まえるには次のどちらかを使う。
   - `__tmGeminiTooltip.watch()` を実行 → 消えない吹き出しの出るボタンにマウスを乗せる →
     もう一度 `dump()`。乗せたときに追加された要素が「watch() の記録」に出る。
   - または `__tmGeminiTooltip.off()` で一時的に無効にし、吹き出しを出したまま
     「要素」タブで `Ctrl+F` → `cdk-overlay-container` を検索して中身を見る。
     （吹き出しが消えてしまう場合は、コンソールで `setTimeout(() => { debugger; }, 3000)` を
     実行し、3秒以内にマウスを乗せると、表示したまま止まる）
4. 見つけた要素の**タグ名・クラス名・role** を控え、`CSS_RULES` に1行足す
   （または報告する）。`dump()` の表をそのまま貼れば、それで直せる。
5. `__tmGeminiTooltip.on()` で元に戻る（再読み込みでも戻る）。

## 検証

```bash
NODE_PATH=$(npm root -g) node test/gemini-hide-tooltips.test.js
```

Angular Material のオーバーレイを模した DOM で、ツールチップが生まれた瞬間から枠ごと消える、
元のボタン・本文・メニュー・ダイアログ・ボタン入りの `role="tooltip"` は残る、
クラス名が変わったツールチップも JS の保険で消える、使い回しで操作できる中身になったら戻る、
`dump()`・`off()`・`on()` が動く、を確かめる。模擬DOMは Gemini の実DOMそのものではない。
