# 生成側 自己点検プロンプト（案）

生成した下書きについて、キューに置く前に機械的に点検し、結果を `meta.json` の `self_check` に記録するためのプロンプト。**これは品質ゲートの代替ではない。** 最終判定は後段の編集担当（Muse）が `docs/article-quality-gate.md` の全項目で行う。ここでは「明らかな不足を早期に見つけて、下書きと一緒に申告する」ことが目的。

## 点検項目（各項目 pass / warn / fail と根拠を1行で）

1. `sources_attached` — 断定している事実のうち、出典 ID が対応づいている割合。出典のない断定があれば fail
2. `decision_materials` — 比較表／判断基準／手順／影響のうち2つ以上あるか
3. `unique_angle` — その記事ならではの核（独自の比較軸・判断基準・整理）が言語化できるか。要約の寄せ集めに見える場合は warn
4. `thin_risk` — 見出しだけあって中身が薄い節、結論先出しになっていない書き出し、「作成中」相当のプレースホルダ残りがないか
5. `no_fabricated_experience` — 実体験を装う表現（「使ってみた」「試した結果」等）が紛れていないか。あれば fail
6. `duplication_risk` — 渡された既存記事一覧・公開済み索引とタイトル／見出し構成が酷似していないか
7. `expectation_control` — 成果の約束表現、向かない条件の欠落がないか
8. `meta_completeness` — 検索説明・ラベル候補・パーマリンク案・内部リンク候補・alt 案が揃っているか

## 出力

JSON のみを返す。

```json
{
  "checked_at": "YYYY-MM-DD",
  "items": {
    "sources_attached": { "result": "pass|warn|fail", "note": "..." },
    "decision_materials": { "result": "pass|warn|fail", "note": "..." },
    "unique_angle": { "result": "pass|warn|fail", "note": "..." },
    "thin_risk": { "result": "pass|warn|fail", "note": "..." },
    "no_fabricated_experience": { "result": "pass|warn|fail", "note": "..." },
    "duplication_risk": { "result": "pass|warn|fail", "note": "..." },
    "expectation_control": { "result": "pass|warn|fail", "note": "..." },
    "meta_completeness": { "result": "pass|warn|fail", "note": "..." }
  },
  "summary": "全体の所感を2〜3行で"
}
```

fail があっても下書きはキューに置く（握りつぶさない）。ただし `no_fabricated_experience` が fail の場合は、その表現を含む箇所を下書き側で削ってから置く。
