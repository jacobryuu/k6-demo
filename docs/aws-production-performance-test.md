# AWS 本番性能テスト手順

この手順は、本番または本番相当環境に対して k6 + Prometheus + Grafana で性能テストを実施するための運用手順です。AWS では、メトリクス基盤に Amazon Managed Service for Prometheus、可視化に Amazon Managed Grafana、k6 実行基盤に ECS/Fargate または EC2 Auto Scaling を使う構成を推奨します。

## 推奨システム構成図

```mermaid
flowchart LR
  operator["Operator / QA Engineer"] --> pipeline["CI/CD or Runbook\nGitHub Actions / CodeBuild"]
  pipeline --> ecs["k6 runners\nECS Fargate or EC2 Auto Scaling"]
  pipeline --> s3["S3\nscripts, summaries, reports"]

  subgraph test_vpc["AWS Account - Performance Test VPC"]
    direction TB
    ecs
    nat["NAT Gateway\nfor public target access"]
    vpce["VPC Endpoints\nS3 / CloudWatch / STS / ECR"]
    ecs --> nat
    ecs --> vpce
  end

  subgraph observability["AWS Observability"]
    amp["Amazon Managed Service for Prometheus\nremote write endpoint"]
    amg["Amazon Managed Grafana\nk6 dashboard"]
    cw["CloudWatch\nlogs, runner metrics, alarms"]
    sns["SNS / ChatOps\nalerts and stop notifications"]
    amg --> amp
    cw --> sns
  end

  ecs -- "k6 metrics\nPrometheus remote write" --> amp
  ecs -- "stdout / task logs" --> cw
  ecs -- "summary.json / reports" --> s3

  subgraph prod_account["AWS Account - Production or Staging"]
    direction TB
    route53["Route 53 / DNS"]
    waf["AWS WAF"]
    cf["CloudFront optional"]
    alb["ALB / NLB"]
    app["Application\nECS / EKS / EC2 / Lambda"]
    db["Data layer\nRDS / DynamoDB / ElastiCache"]
    route53 --> cf
    cf --> waf
    waf --> alb
    route53 --> alb
    alb --> app
    app --> db
  end

  ecs -- "HTTP/S load\npublic endpoint or private connectivity" --> route53
  test_vpc -. "VPC Peering / Transit Gateway / PrivateLink\nfor private tests" .- prod_account
```

Mermaid単体ファイルは `docs/diagrams/aws-production-performance-test.mmd` にも配置しています。

## 構成方針

| 項目 | 推奨 | 理由 |
| --- | --- | --- |
| k6実行基盤 | ECS Fargate または EC2 Auto Scaling | テストごとに分離しやすく、水平スケールしやすい |
| メトリクス保存 | Amazon Managed Service for Prometheus | remote writeを受け、Prometheus運用負荷を下げられる |
| 可視化 | Amazon Managed Grafana | IAM Identity Center連携、AMPデータソース、共有ダッシュボードに向く |
| ログ | CloudWatch Logs | k6標準出力、ECSタスクログ、実行履歴を集約 |
| 成果物 | S3 | `summary.json`、HTML/CSVレポート、実行条件を保存 |
| 秘密情報 | AWS Secrets Manager / SSM Parameter Store | APIキー、Basic認証、Bearer tokenを環境変数に直書きしない |
| ネットワーク | 専用テストVPC + NAT / PrivateLink / TGW | 本番VPCと責務分離し、経路と帯域を制御する |

## 本番テスト前提条件

1. テスト実施の承認を得ます。対象システム、時間帯、最大負荷、停止条件、連絡先、ロールバック責任者を明確にします。
2. 本番データを破壊しないテストアカウント、テストテナント、冪等なAPI、または読み取り中心のシナリオを準備します。
3. WAF、Rate Limit、Bot対策、CDNキャッシュ、認証基盤への影響を事前確認します。意図的に制限を含めて測るのか、性能試験用に許可リスト化するのかを決めます。
4. AWS Service Quotasを確認します。ECS/Fargate vCPU、NAT Gateway帯域、ALB LCU、CloudWatch Logs、AMP ingest、Grafanaユーザー権限を確認します。
5. テスト元IPを固定したい場合は NAT Gateway の Elastic IP を利用し、対象側の許可リストに登録します。
6. DNS、TLS証明書、認証トークン、テストユーザー、テストデータ投入手順を準備します。
7. CloudWatch、APM、DB監視、アプリログ、インフラメトリクスを確認できる状態にします。k6だけで合否判断しないでください。

## 推奨ディレクトリと成果物

| 成果物 | 保存先例 |
| --- | --- |
| k6スクリプト | Gitリポジトリ、または `s3://<bucket>/k6/scripts/` |
| テスト条件 | `s3://<bucket>/k6/runs/<test_id>/config.json` |
| k6 summary | `s3://<bucket>/k6/runs/<test_id>/summary.json` |
| 実行ログ | CloudWatch Logs `/aws/ecs/k6/<env>` |
| Grafanaスナップショット | Amazon Managed Grafana、またはエクスポートJSON |
| 判定レポート | `s3://<bucket>/k6/runs/<test_id>/report.md` |

## AWSリソース準備

### 1. テスト用VPCを準備する

本番VPCとは分離したPerformance Test VPCを用意します。パブリックな本番エンドポイントを叩く場合は NAT Gateway 経由、プライベートエンドポイントを叩く場合は VPC Peering、Transit Gateway、PrivateLink のいずれかを使います。

最低限の構成:

| リソース | 用途 |
| --- | --- |
| Private Subnet x 2以上 | k6 runner配置 |
| NAT Gateway | 外部または本番公開エンドポイントへの送信 |
| Security Group | egressを対象ポートへ限定 |
| VPC Endpoint | S3、ECR、CloudWatch Logs、STSへのAWS内部通信 |

### 2. AMP workspaceを作成する

Amazon Managed Service for Prometheusのworkspaceを作成し、remote write endpointを控えます。

```bash
aws amp create-workspace --alias k6-performance-test
aws amp list-workspaces
```

remote write URLの形式:

```text
https://aps-workspaces.<region>.amazonaws.com/workspaces/<workspace-id>/api/v1/remote_write
```

k6からAMPへ送信する場合はSigV4署名が必要です。k6のPrometheus remote write設定で以下を指定します。

```bash
K6_PROMETHEUS_RW_SERVER_URL="https://aps-workspaces.<region>.amazonaws.com/workspaces/<workspace-id>/api/v1/remote_write"
K6_PROMETHEUS_RW_SIGV4_REGION="<region>"
K6_PROMETHEUS_RW_TREND_STATS="p(90),p(95),p(99),avg,min,max"
```

ECSタスクロールには少なくともAMP remote write権限を付与します。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "aps:RemoteWrite"
      ],
      "Resource": "arn:aws:aps:<region>:<account-id>:workspace/<workspace-id>"
    }
  ]
}
```

### 3. Amazon Managed Grafanaを準備する

Amazon Managed Grafana workspaceを作成し、AMPをデータソースとして追加します。ローカル用ダッシュボード `grafana/dashboards/k6-prometheus-dashboard.json` をインポートし、データソースUIDを本番GrafanaのPrometheusデータソースに合わせます。

確認するダッシュボード項目:

| 観点 | メトリクス |
| --- | --- |
| トラフィック | `k6_http_reqs_total` |
| エラー | `k6_http_req_failed_rate`, `k6_checks_rate` |
| レイテンシ | `k6_http_req_duration_seconds_p95`, `k6_http_req_duration_seconds_p99` |
| 実行負荷 | `k6_vus`, `k6_vus_max` |
| 業務観点 | `k6_successful_responses_rate`, `k6_business_errors_total` |

### 4. k6 runnerを準備する

ECS Fargateを使う場合は、`grafana/k6` イメージ、k6スクリプト、環境変数、CloudWatch Logsを指定したタスク定義を作成します。スクリプトはコンテナイメージに同梱するか、S3から起動時に取得します。再現性を重視する場合は、テストスクリプトを含む専用イメージをECRにpushしてください。

ECSタスクの主要環境変数:

| 変数 | 例 |
| --- | --- |
| `TARGET_URL` | `https://api.example.com` |
| `ENDPOINTS` | `/health,/api/items,/api/orders` |
| `VUS` | `100` |
| `RAMP_UP` | `10m` |
| `DURATION` | `30m` |
| `RAMP_DOWN` | `10m` |
| `TEST_ID` または `K6_TAGS` | `testid=prod-20260427-001` |
| `K6_PROMETHEUS_RW_SERVER_URL` | AMP remote write URL |
| `K6_PROMETHEUS_RW_SIGV4_REGION` | `ap-northeast-1` |

ECSの起動コマンド例:

```bash
aws ecs run-task \
  --cluster k6-performance-test \
  --launch-type FARGATE \
  --task-definition k6-runner:1 \
  --count 1 \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-xxxx,subnet-yyyy],securityGroups=[sg-xxxx],assignPublicIp=DISABLED}" \
  --overrides '{
    "containerOverrides": [
      {
        "name": "k6",
        "environment": [
          {"name": "TARGET_URL", "value": "https://api.example.com"},
          {"name": "ENDPOINTS", "value": "/health,/api/items"},
          {"name": "VUS", "value": "100"},
          {"name": "RAMP_UP", "value": "10m"},
          {"name": "DURATION", "value": "30m"},
          {"name": "RAMP_DOWN", "value": "10m"},
          {"name": "K6_TAGS", "value": "testid=prod-20260427-001"},
          {"name": "K6_PROMETHEUS_RW_TREND_STATS", "value": "p(90),p(95),p(99),avg,min,max"}
        ]
      }
    ]
  }'
```

大規模テストでは、単一k6プロセスのCPU、ネットワーク、ソケット上限が先に詰まることがあります。複数タスクへ分散する場合は、同じ `testid` を付け、`runner_id` タグを追加して runner ごとの差分も見えるようにします。

```bash
K6_TAGS="testid=prod-20260427-001,runner_id=runner-01"
```

## 本番性能テスト実施手順

### 1. 実施計画を確定する

| 項目 | 記入例 |
| --- | --- |
| 対象環境 | production / production-like |
| 対象URL | `https://api.example.com` |
| テストID | `prod-YYYYMMDD-NNN` |
| シナリオ | smoke, baseline, load, stress, soak, spike |
| 最大VU / RPS | `100 VUs`, `500 req/s` |
| 実施時間 | 業務影響の少ない時間帯 |
| 停止条件 | エラー率、p95、CPU、DB負荷、5xx、ビジネスKPI |
| 連絡先 | SRE、開発、DBA、CS、運用責任者 |

### 2. 実行前チェックを行う

| チェック | 確認内容 |
| --- | --- |
| k6 | スクリプト、タグ、閾値、テストデータが正しい |
| AWS | ECSタスク数、Fargate quota、NAT Gateway、AMP ingest quotaに余裕がある |
| 対象システム | Auto Scaling、ALB、WAF、DB接続数、キャッシュ、キューが監視できる |
| 監視 | Grafana、CloudWatch、APM、ログ検索、アラート通知が動作する |
| 安全性 | 停止判断者、停止コマンド、ロールバック、問い合わせ窓口が明確 |

### 3. Smoke testを実行する

本番に対して最初から大きな負荷をかけないでください。まず1 runner、1-5 VUs、短時間で疎通、認証、メトリクス送信、Grafana表示を確認します。

```bash
TARGET_URL="https://api.example.com" \
ENDPOINTS="/health" \
VUS=1 \
RAMP_UP=30s \
DURATION=2m \
RAMP_DOWN=30s \
K6_TAGS="testid=prod-smoke-001" \
k6 run -o experimental-prometheus-rw k6/scripts/load-test.js
```

確認ポイント:

| 観点 | 期待値 |
| --- | --- |
| k6終了コード | threshold失敗がない |
| Grafana | `testid=prod-smoke-001` が選択できる |
| Prometheus/AMP | `k6_http_reqs_total` が増加する |
| 対象アプリ | 想定外の5xx、認証エラー、DBエラーがない |

### 4. Baseline testを実行する

通常トラフィック相当または小さめの負荷で、ベースラインを取得します。この結果を本番性能テストの比較対象にします。

推奨例:

```text
RAMP_UP=5m
DURATION=15m
RAMP_DOWN=5m
VUS=<通常ピークの25-50%相当>
```

取得する値:

| 指標 | 目的 |
| --- | --- |
| p50/p90/p95/p99 | レイテンシ分布 |
| エラー率 | 通常時の失敗率 |
| RPS | 実効スループット |
| CPU/Memory | アプリの余力 |
| DB接続数/クエリ時間 | ボトルネック確認 |
| ALB target response time | アプリ側遅延との比較 |

### 5. Load testを実行する

合意済みの目標負荷まで段階的に上げます。1回で最大負荷まで上げず、25%、50%、75%、100%のように分割して観測します。

推奨実行順:

| フェーズ | 例 | 判定 |
| --- | --- | --- |
| 25% | 10-15分 | 監視とログに異常がない |
| 50% | 10-15分 | p95、5xx、DB負荷が許容範囲 |
| 75% | 10-15分 | Auto Scalingやキャッシュが想定通り |
| 100% | 30分以上 | SLA/SLO、ビジネスKPIを満たす |

### 6. Stress / Spike / Soak testを必要に応じて実行する

| 種別 | 目的 | 注意点 |
| --- | --- | --- |
| Stress | 限界点と劣化挙動を把握 | 本番では事前承認された上限を超えない |
| Spike | 急増時のAuto Scaling、キュー、キャッシュを確認 | WAF/Rate Limit誤検知に注意 |
| Soak | 長時間運用時のリークや劣化を確認 | ログ量、コスト、DB肥大化を監視 |

本番ではStress testの上限を厳格に決め、停止条件を超えたら即時停止します。

### 7. 停止条件と停止手順

以下のいずれかに該当した場合は停止を検討します。

| 停止条件 | 例 |
| --- | --- |
| ユーザー影響 | 実ユーザーの5xx増加、問い合わせ増加 |
| k6エラー | `k6_http_req_failed_rate > 5%` が継続 |
| レイテンシ | p95がSLOの2倍以上で継続 |
| インフラ | CPU/Memory/DB接続/キュー滞留が危険域 |
| セキュリティ | WAF、認証基盤、外部API制限に影響 |

ECSタスク停止例:

```bash
aws ecs list-tasks --cluster k6-performance-test
aws ecs stop-task \
  --cluster k6-performance-test \
  --task <task-arn> \
  --reason "Stop production performance test"
```

複数runnerの場合は、実行中タスクを全て停止します。

## 合否判定

代表的な判定基準:

| 項目 | 例 |
| --- | --- |
| 可用性 | HTTP失敗率 `< 1%` |
| レイテンシ | p95 `< 500ms`, p99 `< 1000ms` |
| スループット | 目標RPSを達成 |
| 安定性 | 30分以上、主要指標が悪化し続けない |
| システム余力 | CPU、Memory、DB、キューに合意済み余力がある |
| 業務成功率 | `k6_successful_responses_rate > 99%` |

判定はk6メトリクスだけでなく、CloudWatch、APM、DBメトリクス、アプリログ、ビジネスKPIを合わせて行います。

## 事後作業

1. `summary.json`、Grafanaスクリーンショット、CloudWatchログ、APM画面、実行条件をS3へ保存します。
2. テストID、対象URL、負荷条件、変更点、観測結果、ボトルネック、改善案をレポート化します。
3. テストデータ、テストユーザー、キャッシュ、キュー、不要ログを整理します。
4. WAF許可リスト、テスト用Secrets、臨時IAM権限を戻します。
5. AMP、CloudWatch Logs、S3の保存期間とコストを確認します。

## 本番実行時の注意事項

- 本番ユーザーと同じ認証基盤を使う場合、認証APIやIdPが先にボトルネックになることがあります。ログイン処理を毎iterationで実行しない設計を検討してください。
- 書き込みAPIをテストする場合は、テストデータの識別子を付け、後で安全に削除できるようにします。
- CDNやキャッシュを含めるテストと、アプリ直撃のテストは目的が異なります。結果を混同しないでください。
- NAT Gatewayの送信元IP、帯域、コストに注意してください。大規模テストでは複数AZ/複数NAT Gatewayへの分散を検討します。
- 複数runnerを使う場合、各runnerの時計ずれ、CPU飽和、ネットワーク飽和を確認します。k6 runnerがボトルネックになると対象システムの性能を正しく測れません。
- 本番では、`TEST_ID`、`scenario`、`runner_id`、`test_type` を必ずタグ付けし、通常トラフィックと識別できるようにします。

