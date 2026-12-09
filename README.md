# Vitna Stack Guard

[![CI](https://github.com/convexityos/stack-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/convexityos/stack-guard/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/convexityos/stack-guard?style=flat-square)](https://github.com/convexityos/stack-guard/releases)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg?style=flat-square)](LICENSE)

Zero-dependency GitHub Action and CLI gate that catches **imminent AI model retirements / deprecations** and **standing-decision drift** before they break production.

Writes structured GitHub Actions outputs and Markdown Job Summaries automatically.

## Keyless Quick Start (`vitna.stack.json`)

No API key required. Declare the models your workloads depend on in `vitna.stack.json`:

```json
{
  "schema": "vitna.stackfile.v1",
  "workloads": [
    { "id": "app/support", "incumbentSkuId": "openai/gpt-5.4-mini" },
    { "id": "app/coding", "incumbentSkuId": "anthropic/claude-sonnet-4.6" }
  ]
}
```

Add the action to `.github/workflows/ai-stack-guard.yml`:

```yaml
name: AI Stack Guard

on:
  pull_request:
    paths: ["vitna.stack.json"]
  schedule:
    - cron: "0 13 * * 1" # Weekly Monday check
  workflow_dispatch:

jobs:
  stack-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: convexityos/stack-guard@v1
        with:
          stackfile: vitna.stack.json
          deprecation-window-days: "60"
          fail-on-deprecation: "true"
```

Checks every workload's incumbent SKU against Vitna's public Witness deprecation calendar (`https://vitna.ai/api/v1/switched-off`) and model tape (`https://vitna.ai/api/v1/markets/model/tape`).

## Authenticated Org Mode

To check your live Vitna organization exposure register and rollout watchdog alerts (`staleDecisions`, deprecation exposure, drift verdicts):

```yaml
      - uses: convexityos/stack-guard@v1
        with:
          api-key: ${{ secrets.VITNA_KEY }}
          deprecation-window-days: "60"
          fail-on-deprecation: "true"
          fail-on-drift: "false"
```

## Inputs & Outputs

### Inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `stackfile` | No | `""` | Path to `vitna.stack.json` (keyless Witness check). |
| `api-key` | No | `""` | Optional `vitna_push_...` or `vitna_key_...` for live org exposure checks. |
| `base-url` | No | `https://vitna.ai` | Vitna API base URL. |
| `deprecation-window-days` | No | `"60"` | Fail window in days for imminent model shutdowns. |
| `fail-on-deprecation` | No | `"true"` | Fail workflow if an incumbent model retires within the window. |
| `fail-on-drift` | No | `"false"` | Fail workflow on any standing-decision drift or watchdog alert. |

### Outputs

- `drift_detected`: `"true"` or `"false"`
- `deprecated_count`: total deprecated incumbent models found
- `imminent_count`: models retiring within `deprecation-window-days`
- `stale_decision_count`: standing decisions flagged stale by Witness market movement
- `finding_count`: total findings emitted

## Local CLI Usage

```bash
node scripts/stack-guard.mjs --stackfile examples/vitna.stack.json --deprecation-window-days 60
```

## Testing

```bash
npm test
```

## License

Apache License 2.0. See [LICENSE](LICENSE).
