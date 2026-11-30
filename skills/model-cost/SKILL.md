---
name: model-cost
description: Check Antigravity model spend, token usage, peak/off-peak rates, and LiteLLM pricing mappings for the current conversation or globally across all conversations.
---

# Model Cost

Use the `agy-model-cost` MCP tools when the user asks about token usage, model spend, pricing rates, or cost breakdowns:

- **`open_model_cost`**: Opens the interactive Model Cost dashboard (global spend across all conversations, daily/hourly charts, grouped breakdowns, and LiteLLM price mapping editor).
- **`get_conversation_cost`**: Shows the cost breakdown for a specific conversation (or the latest active conversation if `conversationId` is omitted), including subagent spend and per-model rates.

Both tools render an interactive MCP App UI directly in Antigravity. When the user asks to open the dashboard or inspect costs, call the appropriate tool and summarize the returned numbers concisely.
