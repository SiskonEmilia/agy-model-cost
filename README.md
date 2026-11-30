# agy-model-cost

Per-conversation and global model spend for **Antigravity**, priced with the [LiteLLM Model Cost Map](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json) (including peak/off-peak windows and subagent attribution).

## Preview

### Global Overview

![Global Cost Dashboard](docs/images/global.png)

### Conversation Detail (Sidecar Pane)

![Conversation Cost Detail](docs/images/conversation.png)

## Features

- **5h & Weekly Account Quota + Forecast**: Queries the local Antigravity Language Server (`RetrieveUserQuotaSummary` & `GetUserStatus`) to display both 5-hour and weekly quota windows for Gemini and Claude/GPT pools, along with burn-rate forecasts (`On track`, `Tight`, `Runs out before reset`).
- **Global Cost Dashboard** (`open_model_cost`): Available from the left sidebar and side-pane `+` menu (`Model Cost`). Filter by time range (`All`, `Today`, `7 Days`, `30 Days`), group by `Model`, `Conversation`, `Provider`, `Day`, or `Peak / Off-Peak`, toggle provider sources, and inspect daily/hourly stacked charts.
- **Conversation Cost Detail** (`get_conversation_cost`): Inspect any conversation's spend, subagent attribution, and per-1M-token rates.
- **Price Mapping Editor**: Map internal or custom Antigravity model IDs (e.g. `gemini-4-hydrogen-medium`) to any LiteLLM cost-map entry, stored locally under `${PLUGIN_DATA}/rules.json`. Automatically matches `-tiered-*` and thinking-effort variants.
- **Privacy**: Reads only `model`, token counts, and `created_at` from local `transcript.jsonl` files plus conversation titles/hierarchy from `conversation_summaries.db`. Never reads message content or uploads data.

## Install

Requires **Node.js** (v18+ recommended).

### Windows (PowerShell)

```powershell
powershell -NoProfile -File .\install.ps1
```

To uninstall:

```powershell
powershell -NoProfile -File .\install.ps1 -Uninstall
```

### macOS / Linux

```bash
bash ./install.sh
```

To uninstall:

```bash
bash ./install.sh --uninstall
```

The installer installs npm dependencies (if needed), builds `dist/index.html` (if needed), and copies the plugin into `~/.gemini/config/plugins/agy-model-cost`. Restart or refresh Antigravity after installing.
