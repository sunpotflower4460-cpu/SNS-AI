# 添削キュー（article-queue）の約束（案）

ブログ／note 記事の下書きを、生成側（SNS-AI）と編集側（Muse）の間で受け渡すための置き場。**キューに入っただけでは何も公開されない。** 公開は Muse が品質ゲート（`docs/article-quality-gate.md`）を通過させた後、既存の公開経路でのみ行う。

## 置き方

```text
article-queue/
  README.md                ← このファイル
  published-index.json     ← 公開済み記事の索引（生成ワークフローが更新）
  <blog-id>/
    <YYYY-MM-DD>-<slug>/
      draft.md             ← 下書き本文（タイトル案・検索説明・本文・内部リンク候補 等）
      meta.json            ← 状態管理（下記スキーマ）
```

- 1記事1ディレクトリ。並列生成で同一ファイルに書かない。
- `draft.md` の版が変わったら、旧版は同じディレクトリに `draft.v2.md` のように残し、`meta.json` の `current_draft` で現行版を示す。

## meta.json の項目

| 項目 | 内容 |
|---|---|
| `id` | `<blog-id>-<YYYYMMDD>-<slug>` |
| `blog` | ブログ ID（config/blogs.json のキー） |
| `platform` | `blogger` / `note` |
| `article_type` | `traffic`（集客記事）/ `revenue`（収益記事） |
| `status` | 下記の状態遷移を参照 |
| `created_at` | 生成日時（ISO 8601, JST） |
| `topic` | テーマと、クラスター内の位置づけ（柱／枝） |
| `current_draft` | 現行の下書きファイル名 |
| `sources` | 出典の一覧（タイトル・URL・確認日） |
| `self_check` | 生成側の自己点検結果（prompts/self-check.md の出力） |
| `gate` | Muse 側の判定記録（下記） |
| `published_url` | 公開後に記録 |
| `published_at` | 公開後に記録 |

`gate` には判定のたびに追記する: `reviewed_at`、`result`（approved / returned / discarded）、差し戻し理由コード、`fixed_points`（添削で直した点の要約）。差し戻し理由コードは定型:

- `thin` — 内容が薄い（判断材料・独自の核が不足）
- `no-source` — 出典不足・裏取りできない断定
- `dup` — 既存記事と重複（新規にせず既存への加筆に回す）
- `facts` — 事実誤認
- `voice` — 文体（人間らしい文になっていない）
- `fabrication` — 体験の捏造にあたる表現
- `policy` — 媒体ルール・開示・広告の扱いの問題

## 状態遷移

```text
draft      生成済み・未添削
  → in_review   Muse が添削中
  → approved    ゲート通過・公開待ち
  → published   公開済み（published_url / published_at を記録）
draft / in_review → returned   差し戻し（理由コードつき。再生成 or 加筆材料へ）
                  → discarded  廃棄（重複・方針外）
```

## 運用ルール

1. Muse は `status: draft` のものを古い順に処理し、判定結果と「直した点」を必ず `gate` に書き戻す。
2. 公開したら同じ処理の中で `published` に更新し、URL を記録する。結果が不明な公開（処理中・応答なし）は再送せず、公式画面と実行記録で照合してから状態を進める。
3. 同じ理由コードの差し戻しが繰り返されるブログ／テーマは、生成プロンプトとブログ定義の見直し対象として週次レビューに上げる。
4. `published-index.json` は週次メトリクスとの突き合わせ用。個人を識別する値や ASP の計測情報は入れない。
5. キュー内の下書きを、ゲートを経ずに外部へ出さない（SNS への転用もしない）。
