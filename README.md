# k6 + Prometheus + Grafana テストプラットフォーム

k6 の負荷試験結果を Prometheus remote write で収集し、Grafana のプロビジョニング済みダッシュボードで可視化するローカルテスト基盤です。`docker compose` だけで Prometheus、Grafana、サンプルテスト対象、k6 実行環境を起動できます。

AWS 本番性能テスト向けの運用手順とシステム構成図は [docs/aws-production-performance-test.md](docs/aws-production-performance-test.md) を参照してください。

## 構成

| コンポーネント | 用途 | URL |
| --- | --- | --- |
| k6 | 負荷試験実行、Prometheus へメトリクス送信 | Compose profile `loadtest` |
| Prometheus | k6 remote write 受信、メトリクス保存、アラート評価 | <http://localhost:9090> |
| Grafana | Prometheus データソースと k6 ダッシュボード | <http://localhost:3000> |
| test-api | 動作確認用の Nginx サンプルターゲット | <http://localhost:8080> |

## ファイル構成

```text
.
├── docker-compose.yml
├── .env.example
├── docs/
│   ├── aws-production-performance-test.md
│   └── diagrams/aws-production-performance-test.mmd
├── k6/
│   ├── scripts/load-test.js
│   └── results/
├── prometheus/
│   ├── prometheus.yml
│   └── rules/k6-alerts.yml
└── grafana/
    ├── provisioning/
    │   ├── datasources/prometheus.yml
    │   └── dashboards/dashboards.yml
    └── dashboards/k6-prometheus-dashboard.json
```

## 導入手順

1. 設定ファイルを作成します。

   ```bash
   cp .env.example .env
   ```

2. Prometheus、Grafana、サンプルターゲットを起動します。

   ```bash
   docker compose up -d prometheus grafana test-api
   ```

3. Grafana にアクセスします。

   - URL: <http://localhost:3000>
   - 初期ユーザー: `.env` の `GRAFANA_ADMIN_USER`
   - 初期パスワード: `.env` の `GRAFANA_ADMIN_PASSWORD`
   - ダッシュボード: **k6 Prometheus Load Testing**

4. サンプル負荷試験を実行します。

   ```bash
   TEST_ID="$(date +%Y%m%d-%H%M%S)" docker compose --profile loadtest run --rm k6
   ```

5. 試験終了後、`k6/results/summary.json` と Grafana ダッシュボードを確認します。

## 外部APIをテストする

`.env` を編集するか、実行時に環境変数を指定します。

```bash
TARGET_URL="https://example.com" \
ENDPOINTS="/,/api/health,/api/items" \
VUS=20 \
DURATION=5m \
TEST_ID="example-$(date +%Y%m%d-%H%M%S)" \
docker compose --profile loadtest run --rm k6
```

`ENDPOINTS` はカンマ区切りです。絶対URLを指定した場合は `TARGET_URL` ではなく、そのURLを直接呼び出します。

## k6 スクリプト設定

`k6/scripts/load-test.js` は以下の環境変数で制御できます。

| 変数 | デフォルト | 説明 |
| --- | --- | --- |
| `TARGET_URL` | `http://test-api` | テスト対象のベースURL |
| `ENDPOINTS` | `/` | カンマ区切りのパスまたは絶対URL |
| `VUS` | `10` | 最大仮想ユーザー数 |
| `RAMP_UP` | `30s` | VUを増やす時間 |
| `DURATION` | `2m` | 最大VUで維持する時間 |
| `RAMP_DOWN` | `30s` | VUを減らす時間 |
| `SLEEP_SECONDS` | ランダム `1-3s` | 各リクエスト間の待機秒数。空ならランダム |
| `P95_THRESHOLD_MS` | `500` | `http_req_duration` p95 の閾値 |
| `FAILURE_RATE_THRESHOLD` | `0.01` | HTTP失敗率の閾値 |
| `TEST_TYPE` | `load` | k6タグ `test_type` |

## Prometheus remote write

k6 は `experimental-prometheus-rw` 出力を使い、Prometheus の remote write receiver にメトリクスを送信します。

Compose では以下を設定済みです。

```yaml
K6_PROMETHEUS_RW_SERVER_URL: http://prometheus:9090/api/v1/write
K6_PROMETHEUS_RW_TREND_STATS: p(90),p(95),p(99),avg,min,max
```

Prometheus は `--web.enable-remote-write-receiver` を有効化しています。Native Histogram も試せるよう `--enable-feature=native-histograms` を付けていますが、このダッシュボードは Trend stats 方式のメトリクスを使用します。

## 主要メトリクス

| メトリクス | 種別 | 説明 |
| --- | --- | --- |
| `k6_http_reqs_total` | Counter | HTTPリクエスト総数 |
| `k6_http_req_failed_rate` | Gauge | HTTP失敗率 |
| `k6_http_req_duration_seconds_p90` | Gauge | HTTPレスポンス時間 p90 |
| `k6_http_req_duration_seconds_p95` | Gauge | HTTPレスポンス時間 p95 |
| `k6_http_req_duration_seconds_p99` | Gauge | HTTPレスポンス時間 p99 |
| `k6_http_req_duration_seconds_avg` | Gauge | HTTPレスポンス時間平均 |
| `k6_vus` | Gauge | 実行中 VU 数 |
| `k6_checks_rate` | Gauge | k6 check 成功率 |
| `k6_iteration_duration_seconds_p95` | Gauge | iteration 実行時間 p95 |
| `k6_successful_responses_rate` | Gauge | カスタム成功率 |
| `k6_business_errors_total` | Counter | カスタム業務エラー数 |
| `k6_app_latency_seconds_p95` | Gauge | カスタムアプリレイテンシ p95 |

よく使うラベルは `testid`, `scenario`, `status`, `method`, `url`, `endpoint`, `target`, `test_type` です。Grafana ダッシュボードでは `testid` と `scenario` で絞り込みできます。

## PromQL 例

リクエスト数/秒:

```promql
sum(rate(k6_http_reqs_total{testid=~"$testid",scenario=~"$scenario"}[$__rate_interval]))
```

HTTP失敗率:

```promql
avg(k6_http_req_failed_rate{testid=~"$testid",scenario=~"$scenario"}) * 100
```

p95 レイテンシ(ms):

```promql
avg(k6_http_req_duration_seconds_p95{testid=~"$testid",scenario=~"$scenario"}) * 1000
```

ステータスコード別リクエスト数/秒:

```promql
sum by (status) (rate(k6_http_reqs_total{testid=~"$testid",scenario=~"$scenario"}[$__rate_interval]))
```

## アラート

`prometheus/rules/k6-alerts.yml` に以下のサンプルルールを定義しています。

| アラート | 条件 |
| --- | --- |
| `K6HighHttpFailureRate` | 失敗率が 5% を超過 |
| `K6HighP95Latency` | p95 レイテンシが 1秒を超過 |
| `K6LowCheckSuccessRate` | check 成功率が 99% 未満 |

必要に応じて閾値や `for` を環境に合わせて調整してください。

## 停止・削除

```bash
docker compose down
```

Prometheus の保存データも削除する場合:

```bash
docker compose down -v
```
