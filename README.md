# x402 Web Tools MCP Server

Standalone Model Context Protocol (`stdio`) wrapper that dynamically discovers all **25+ endpoints** from `https://extract.hackerwalablog.in/openapi.json` (plus any future endpoints added to the API) and handles **x402 v2 multi-network micropayments** (**Base, Arbitrum, Polygon, Avalanche `USDC` & Solana `USDC`/`USDT`**) with client-side spending caps.

- Live API & Discovery: https://extract.hackerwalablog.in/llms.txt
- Repository: https://github.com/nitish800/x402-web-tools-mcp
- npm Package: `@nitish800/x402-web-tools-mcp`

## Why Use This (95–99.9% LLM Token Savings)

Raw web pages (~400 KB HTML), SEC EDGAR facts (~20 MB), npm packuments (~2 MB), OpenAPI specs, and smart contract ABIs (~200 KB) burn **25,000–500,000 input tokens (\$0.05–\$1.00+)** per LLM prompt. Calling these x402 tools costs **\$0.001–\$0.010 USDC** (only settled on `200 OK`) and returns ~200–1,200 clean structured tokens — plus capabilities sandboxed agents lack (`DNS`/`TLS`/`RDAP`, `Base/EVM` balances & contracts, pre-pay `x402-verify`).

## Quick Setup (Recommended: Isolated Burner Wallet)

**Never paste your main wallet seed phrase into an MCP config.** Create a dedicated micro-spending wallet (`chmod 600` in `~/.x402-web-tools/wallet.json`) and fund it with only \$1–\$5 of USDC (or pass `--solana` for a Solana `USDC`/`USDT` burner wallet too):

```zsh
npx -y @nitish800/x402-web-tools-mcp --init
# Optional: also create a Solana burner wallet
npx -y @nitish800/x402-web-tools-mcp --init --solana
```

Send \$1–\$5 USDC on Base/Arbitrum/Polygon/Avalanche to the printed `0x...` address (or Solana `USDC`/`USDT` to the printed Solana address), then add to Claude Desktop / Cursor / Antigravity `mcpServers`:

```json
{
  "x402-web-tools": {
    "command": "npx",
    "args": ["-y", "@nitish800/x402-web-tools-mcp"],
    "env": {
      "X402_MAX_PER_CALL_USD": "0.50",
      "X402_MAX_SESSION_USD": "2.00"
    }
  }
}
```

## Framework Copy-Paste Recipes (5 Lines)

### 1. `@x402/fetch` (Node / TypeScript)
```ts
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
const client = registerExactEvmScheme(new x402Client(), { signer: account });
const fetchWithPay = wrapFetchWithPayment(fetch, client);
const res = await fetchWithPay("https://extract.hackerwalablog.in/read?url=https://github.com").then(r => r.json());
```

### 2. Vercel AI SDK (`ai`)
```ts
import { tool } from "ai";
import { z } from "zod";
export const secBrief = tool({
  description: "Condense SEC 10-K/10-Q/8-K filings (99.9% fewer tokens for $0.01)",
  parameters: z.object({ ticker: z.string() }),
  execute: ({ ticker }) => fetchWithPay(`https://extract.hackerwalablog.in/sec-filing?ticker=${ticker}`).then(r => r.json()),
});
```

### 3. LangChain (`@langchain/core/tools`)
```ts
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
export const walletProfile = new DynamicStructuredTool({
  name: "evm_wallet_profile",
  description: "Check Base/EVM ETH, USDC, WETH balances, tx nonce & GoPlus safety ($0.003)",
  schema: z.object({ address: z.string(), chain: z.string().default("base") }),
  func: ({ address, chain }) => fetchWithPay(`https://extract.hackerwalablog.in/wallet-profile?address=${address}&chain=${chain}`).then(r => r.text()),
});
```

### 4. Coinbase Payments MCP (`@coinbase/payments-mcp`)
Already using Coinbase's OAuth wallet MCP? Just install `@coinbase/payments-mcp` and point your agent directly to `https://extract.hackerwalablog.in/llms.txt` or `https://extract.hackerwalablog.in/.well-known/x402` — no local private key needed.

## Alternative Connection Modes & Guardrails

- **Auto-create burner on first launch:** Set `"X402_AUTO_WALLET": "true"` (and optionally `"X402_AUTO_SOLANA_WALLET": "true"`) in `env`, then call `x402_wallet_status` for deposit addresses & multi-chain balances.
- **Developer / CI hot key:** Set `EVM_PRIVATE_KEY` and/or `SOLANA_PRIVATE_KEY` in `env` using dedicated spending keys.
- **Choose chain/coin:** Set `X402_PREFERRED_NETWORK` (`base`, `arbitrum`, `polygon`, `avalanche`, `solana`) and `X402_PREFERRED_COIN` (`USDC` or `USDT`).
- **Read-only discovery mode:** Omit all wallet config; agents still see all 25+ tool schemas and exact HTTP `402` pricing requirements without spending funds.

| Variable | Default | Purpose |
|---|---|---|
| `X402_MAX_PER_CALL_USD` | `0.50` | Hard per-request cap enforced before signing |
| `X402_MAX_SESSION_USD` | `2.00` | Cumulative session spend cap enforced before signing |
| `X402_PREFERRED_NETWORK` | unset | Preferred network (`base`, `arbitrum`, `polygon`, `avalanche`, `solana`, or CAIP-2 ID) |
| `X402_PREFERRED_COIN` | unset | Preferred stablecoin (`USDC` or `USDT`) |
| `X402_WALLET_FILE` | `~/.x402-web-tools/wallet.json` | Custom EVM keystore path |
| `X402_SOLANA_WALLET_FILE` | `~/.x402-web-tools/solana-wallet.json` | Custom Solana keystore path |
| `X402_WALLET_PASSPHRASE` | unset | Enables AES-256-GCM encryption for burner files |
| `X402_AUTO_WALLET` | `false` | Auto-generate EVM burner wallet on startup if missing |
| `X402_AUTO_SOLANA_WALLET` | `false` | Auto-generate Solana burner wallet on startup if missing |
| `EVM_PRIVATE_KEY` | unset | Dedicated `0x` hex spending key (alias: `BUYER_PRIVATE_KEY`) |
| `SOLANA_PRIVATE_KEY` | unset | Dedicated base58 or JSON-array Solana secret key (alias: `BUYER_SOLANA_PRIVATE_KEY`) |
| `X402_API_BASE_URL` | `https://extract.hackerwalablog.in` | Override target x402 API base URL |
