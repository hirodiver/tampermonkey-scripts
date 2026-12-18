# ページ本文を「参考記事アーカイブ」へ保存する設定

保存先: https://drive.google.com/drive/folders/1WFV1mV24vc2ZwXxBhS2EjhKMhgiRNVRl

ボタンを押したときに本文または選択範囲をMarkdownでコピーし、このフォルダへ `.md` として保存する。AI・APIキーは不要。タイトル・元URL・取得日時を本文の先頭に残す。未設定なら従来どおりコピーだけ使える。

## 1. 受け口を一度だけ作る（PC推奨）

1. 保存先フォルダを使えるGoogleアカウントで https://script.google.com/ を開き、「新しいプロジェクト」を作る。名前は「参考記事アーカイブ受け口」。経費処理のプロジェクトとは別にする。
2. `コード.gs` の中身を [page-markdown-receiver.gs](page-markdown-receiver.gs) の全文に置き換えて保存する。保存先IDは設定済み。
3. 上部の関数一覧で `setup` を選び「実行」。Googleの権限画面でDriveへのアクセスを許可する。自作の未審査アプリとして警告される場合は、作成したプロジェクトであることを確認して進む。
4. 実行ログに「保存先: 参考記事アーカイブ」と、64文字のトークンが出る。そのトークンをコピーして手元に控える。GitHub・チャットには貼らない。`setup` を再実行しても同じ値が出る。
5. 「デプロイ」→「新しいデプロイ」→種類の歯車から「ウェブアプリ」。実行するユーザーを「自分」、アクセスできるユーザーを「全員」にしてデプロイする。「全員」が選べないWorkspaceでは管理者の設定変更または利用できるアカウントが必要。
6. 表示された `/exec` で終わるウェブアプリURLをコピーする。`/dev` は使わない。

## 2. Tampermonkeyへ設定する（端末ごと）

1. [ページ本文コピー](https://raw.githubusercontent.com/hirodiver/tampermonkey-scripts/main/page-to-markdown.user.js) を更新する。必要な版数は **v1.2.0** 以上（届かなかった保存の送り直しは **v1.3.0** から）。権限追加の確認が出たら、接続先が `script.google.com` と `script.googleusercontent.com` であることを確認して更新する。後者はGASの応答転送先。
2. 通常のWebページを開き直す。PCではTampermonkeyの拡張機能メニュー、iPhoneではSafariの拡張機能からTampermonkeyを開き、「Drive保存を設定／停止」を選ぶ。
3. 先ほどのウェブアプリURLとトークンを順に入力する。設定はその端末・ブラウザのTampermonkeyに保存される。サイトのlocalStorageやGitHubには入らない。
4. 📋 ボタンを押す。成功すると「Driveに保存し、コピーしました」と表示される。フォルダを開き、できた `.md` の本文・元URLを確認する。iPhone実機の送信はこの手順で確認する。

## 使い方と結果

- 📋 ボタンまたは Alt+Shift+C：コピーと保存。選択範囲があれば選択範囲だけ。
- ファイル名：`取得日時_ページタイトル_送信ID.md`。日時は日本時間。送信IDは同名記事や再送を識別するため。
- 通信中の連打は無視する。同じ内容の再送は、同じページ表示中・取得日時表記が変わらない間なら同じIDで送り、GAS側でも同じファイルを再利用する。ページ再読み込み後や取得日時が変わったコピーは、新しい保存として扱う。
- 通信失敗でもコピーは先に実行する。コピーの結果はDriveの応答を待たずに表示する。
- 送る前に控えを取り、届いたら消す（v1.3.0）。表示を待たずにページを移動・アプリを終了してよい。控えが残ると 📋 ボタンの右上に件数が出て、次にページを開いたとき・次に保存が成功したときに自動で送り直す。手動はメニューの「未保存を一覧・再送」、不要な控えは「未保存の控えを削除」。
- 送り直しは同じ送信IDで送るので、実は届いていた分を送り直しても二重に保存されない。
- コピーも失敗した場合はその旨を表示する。控えは最大20件で、超えた分は控えない。
- 50万文字を超える本文はDrive送信を止めるがコピーは実行する。
- 保存停止：「Drive保存を設定／停止」でURLを空欄にして確定。コードを消さずにコピーだけへ戻せる。
- GASを修正した場合：`main` の [page-markdown-receiver.gs](page-markdown-receiver.gs) が変わると、GitHub Actions（[deploy-gas-receiver.yml](.github/workflows/deploy-gas-receiver.yml)）がコードを差し替え、既存のデプロイを新バージョンで更新する。URLとトークンは変わらない。更新後に、公開中の版と成人向けの判定が働くことを確かめる（下の「受け口の自動更新」）。手で更新するときは「デプロイを管理」から該当デプロイを編集し、新バージョンで更新する。コードを保存するだけでは公開版は変わらない。
- 受け口の自動更新（一度だけ設定する）：
  1. https://script.google.com/home/usersettings を開き、「Google Apps Script API」をオンにする。
  2. Node.js の入ったPCで PowerShell を開き、`npx @google/clasp@3.4.1 login` を実行する。開いたブラウザで、受け口と同じGoogleアカウントを選んで許可する。
  3. PowerShell で `Get-Content $env:USERPROFILE\.clasprc.json -Raw | Set-Clipboard` を実行し、https://github.com/hirodiver/tampermonkey-scripts/settings/secrets/actions/new を開く。Name に `CLASPRC_JSON`、Secret に貼り付けて「Add secret」。
  - `.clasprc.json` は、Googleアカウントの Apps Script とDriveの一部を操作できる鍵。GitHub・チャットに貼らず、Secret にだけ置く。不要になったら https://myaccount.google.com/permissions で clasp の許可を外す。
  - コードが新しい種類の権限（別のGoogleサービスなど）を使うようになったときだけは、GASで `setup` を1回実行して許可する必要がある。
- 本文の画像（v1.6.0〜。ページ本文コピー側も v1.6.0 以上が必要）：受け口が画像を取りに行き、「参考記事アーカイブ」の中の「`<記事のファイル名>_画像`」フォルダへ保存する。記事の `.md` の末尾に「## 画像（Driveに保存）」の一覧が付く。
- 受け口を画像に対応させる手順（1回だけ）：`コード.gs` を [page-markdown-receiver.gs](page-markdown-receiver.gs) の全文に置き換えて保存 → 関数の一覧で `setup` を選んで「実行」し、権限の確認画面で許可する（「外部サービスへの接続」が増える）→「デプロイを管理」→ 既存のデプロイを新バージョンで更新する。URLとトークンは変わらない。
- 成人向けのサイトの除外（v1.7.0〜。ページ本文コピー側も v1.7.0 以上が必要）：受け口は Cloudflare の家族向け DNS で記事と画像のサイトを判定し、成人向けまたは判定できないものは保存しない。受け口を更新する手順（1回だけ）：`コード.gs` を [page-markdown-receiver.gs](page-markdown-receiver.gs) の全文に置き換えて保存 →「デプロイを管理」→ 既存のデプロイを新バージョンで更新 → 関数の一覧で `setup` を選んで「実行」し、ログに「nudity.testcategory.com → 成人向け」「example.com → 問題なし」と出ることを確かめる。URLとトークンは変わらない。ページ本文コピーの更新時は、接続先 `family.cloudflare-dns.com` の追加の確認が出るので許可する。
- PDF の保存（v1.13.0〜。ページ本文コピー側も v1.13.0 以上が必要）：Chrome で PDF を開いてボタンを押すと、スクリプトが PDF を読み込んで受け口へ送り、「参考記事アーカイブ」に `.pdf` で保存する。20MB まで。受け口は `main` に入ると自動で更新される（新しい種類の権限は使わないので、`setup` の実行は要らない）。
- トークンの変更：GASのプロジェクト設定→スクリプトプロパティから `ARCHIVE_TOKEN` を削除して `setup` を再実行し、各端末に新しいトークンを登録する。

## 検証の範囲

本文抽出の既存テストと、保存機能の模擬ブラウザ・GASサービスモックを使う。Googleへの実送信、ユーザーのGoogleアカウントでの認証・デプロイ、iOS Safariの拡張機能動作はこれらのテストとは別に確認が必要。

## 公式資料（2026年9月30日確認）

- https://developers.google.com/apps-script/guides/web
- https://developers.google.com/apps-script/guides/content
- https://developers.google.com/apps-script/reference/url-fetch/url-fetch-app
- https://developers.google.com/apps-script/reference/drive/folder
- https://www.tampermonkey.net/documentation.php?locale=en
