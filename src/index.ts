#!/usr/bin/env node
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import {
  formatAtomicUsd,
  initBurnerWallet,
  loadWalletSigner,
  parseUsdCap,
} from "./wallet.js";

export interface OpenApiParam {
  name: string;
  in: string;
  required?: boolean;
  description?: string;
  schema?: Record<string, unknown>;
}

export interface OpenApiSpecDoc {
  info?: { title?: string; version?: string };
  paths?: Record<
    string,
    {
      get?: {
        operationId?: string;
        summary?: string;
        "x-payment-info"?: { price?: { amount?: string; currency?: string } };
        "x-token-savings"?: { whyUse?: string; savingsRatio?: string | null };
        parameters?: OpenApiParam[];
      };
    }
  >;
}

export interface EndpointToolEntry {
  tool: Tool;
  path: string;
  priceUsd: string;
}

const DEFAULT_BASE_URL = "https://extract.hackerwalablog.in";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BASE_RPC = "https://mainnet.base.org";
const CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_PER_CALL_USD = "0.05";
const DEFAULT_MAX_SESSION_USD = "1.00";

export function toToolName(routePath: string): string {
  return `x402_${routePath.replace(/^\/+/, "").replace(/[^a-zA-Z0-9]+/g, "_")}`;
}

export function buildToolsFromOpenApi(spec: OpenApiSpecDoc): EndpointToolEntry[] {
  const entries: EndpointToolEntry[] = [];
  for (const [routePath, methods] of Object.entries(spec.paths ?? {})) {
    const getOp = methods?.get;
    if (!getOp) continue;

    const amount = getOp["x-payment-info"]?.price?.amount ?? "0.001";
    const priceUsd = `$${amount}`;
    const whyUse = getOp["x-token-savings"]?.whyUse;
    const savings = getOp["x-token-savings"]?.savingsRatio;

    const properties: Record<string, Record<string, unknown>> = {};
    const required: string[] = [];
    for (const p of getOp.parameters ?? []) {
      if (p.in !== "query") continue;
      properties[p.name] = {
        ...(p.schema ?? { type: "string" }),
        ...(p.description ? { description: p.description } : {}),
      };
      if (p.required) required.push(p.name);
    }

    const descParts = [
      getOp.summary ?? `Call GET ${routePath}`,
      `Price: ${priceUsd} USDC on Base Mainnet (charged only on HTTP 200).`,
    ];
    if (whyUse) {
      descParts.push(savings ? `${whyUse} (${savings} token savings)` : whyUse);
    }

    entries.push({
      path: routePath,
      priceUsd,
      tool: {
        name: toToolName(routePath),
        description: descParts.join(" "),
        inputSchema: {
          type: "object",
          properties,
          ...(required.length > 0 ? { required } : {}),
        },
      },
    });
  }
  return entries;
}

export function loadOptionalSigner(env: NodeJS.ProcessEnv = process.env) {
  return loadWalletSigner(env).signer;
}

function extractRequestedAtomic(requirements: unknown): bigint {
  const req = requirements as { amount?: string; maxAmountRequired?: string } | undefined;
  const raw = req?.amount ?? req?.maxAmountRequired ?? "0";
  return /^\d+$/.test(raw) ? BigInt(raw) : 0n;
}

async function fetchBaseUsdcBalance(address: string): Promise<string> {
  const padded = address.slice(2).toLowerCase().padStart(64, "0");
  const res = await fetch(BASE_RPC, {
    method: "POST",
    signal: AbortSignal.timeout(6_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_call",
      params: [{ to: BASE_USDC, data: `0x70a08231${padded}` }, "latest"],
    }),
  });
  const data = (await res.json()) as { result?: string };
  const raw = BigInt(data.result || "0x0");
  return (Number(raw) / 1e6).toFixed(6);
}

export function createMcpServer(options?: {
  baseUrl?: string;
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}) {
  const env = options?.env ?? process.env;
  const baseUrl = (options?.baseUrl || env.X402_API_BASE_URL || DEFAULT_BASE_URL).replace(
    /\/+$/,
    ""
  );
  const baseFetch = options?.fetchFn ?? fetch;
  const wallet = loadWalletSigner(env);
  const perCallCap = parseUsdCap(env.X402_MAX_PER_CALL_USD, DEFAULT_MAX_PER_CALL_USD);
  const sessionCap = parseUsdCap(env.X402_MAX_SESSION_USD, DEFAULT_MAX_SESSION_USD);

  let sessionSpentAtomic = 0n;
  let inFlightAtomic = 0n;
  const callChargeStore = new AsyncLocalStorage<{ reservedAtomic: bigint }>();

  let fetchWithPay: typeof fetch = baseFetch;
  if (wallet.signer) {
    const client = new x402Client();
    client.setSpendControls({ maxAmountPerPayment: perCallCap.usd });
    registerExactEvmScheme(client, { signer: wallet.signer });

    client.onBeforePaymentCreation(async (ctx) => {
      const requestedAtomic = extractRequestedAtomic(ctx.selectedRequirements);
      if (requestedAtomic > perCallCap.atomic) {
        return {
          abort: true,
          reason: `Requested payment ${formatAtomicUsd(requestedAtomic)} exceeds per-call limit ${perCallCap.usd}. Raise X402_MAX_PER_CALL_USD if intentional.`,
        };
      }
      if (sessionSpentAtomic + inFlightAtomic + requestedAtomic > sessionCap.atomic) {
        return {
          abort: true,
          reason: `Requested payment ${formatAtomicUsd(requestedAtomic)} would exceed session budget ${sessionCap.usd} (spent so far: ${formatAtomicUsd(sessionSpentAtomic)}). Raise X402_MAX_SESSION_USD or restart MCP session.`,
        };
      }
      return undefined;
    });

    client.onAfterPaymentCreation(async (ctx) => {
      const requestedAtomic = extractRequestedAtomic(ctx.selectedRequirements);
      const store = callChargeStore.getStore();
      if (store && requestedAtomic > 0n) {
        store.reservedAtomic = requestedAtomic;
        inFlightAtomic += requestedAtomic;
      }
    });

    fetchWithPay = wrapFetchWithPayment(baseFetch, client);
  }

  let cachedEntries: EndpointToolEntry[] = [];
  let cacheExpiresAt = 0;

  async function getEndpointEntries(): Promise<EndpointToolEntry[]> {
    if (cachedEntries.length > 0 && Date.now() < cacheExpiresAt) {
      return cachedEntries;
    }
    const res = await baseFetch(`${baseUrl}/openapi.json`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch ${baseUrl}/openapi.json (HTTP ${res.status})`);
    }
    const spec = (await res.json()) as OpenApiSpecDoc;
    cachedEntries = buildToolsFromOpenApi(spec);
    cacheExpiresAt = Date.now() + CACHE_TTL_MS;
    return cachedEntries;
  }

  const walletStatusTool: Tool = {
    name: "x402_wallet_status",
    description:
      "Check the configured Base USDC micro-wallet address, USDC balance, wallet source, and active per-call/session spending caps (free local check).",
    inputSchema: { type: "object", properties: {} },
  };

  const server = new Server(
    { name: "x402-web-tools-mcp", version: "1.0.1" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const endpoints = await getEndpointEntries();
    return {
      tools: [walletStatusTool, ...endpoints.map((e) => e.tool)],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;

    if (name === walletStatusTool.name) {
      if (!wallet.signer) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  configured: false,
                  walletSource: wallet.source,
                  defaultWalletFile: wallet.walletFile,
                  apiBaseUrl: baseUrl,
                  spendLimits: {
                    maxPerCallUsd: perCallCap.usd,
                    maxSessionUsd: sessionCap.usd,
                    sessionSpentUsd: formatAtomicUsd(sessionSpentAtomic),
                  },
                  howToSetup: [
                    "Recommended (no main seed phrase needed): run `npx -y @nitish800/x402-web-tools-mcp --init` to create an isolated burner wallet, or set X402_AUTO_WALLET=true.",
                    "Developer CI/hot-key option: set EVM_PRIVATE_KEY (or BUYER_PRIVATE_KEY) in MCP env.",
                    "No-key browser OAuth option: use Coinbase @coinbase/payments-mcp directly against " +
                      baseUrl,
                  ],
                },
                null,
                2
              ),
            },
          ],
        };
      }
      const usdcBalance = await fetchBaseUsdcBalance(wallet.signer.address).catch(() => "unknown");
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                configured: true,
                buyerAddress: wallet.signer.address,
                walletSource: wallet.source,
                ...(wallet.source.startsWith("burner_file")
                  ? { walletFile: wallet.walletFile, encrypted: wallet.encrypted }
                  : {}),
                network: "eip155:8453 (Base Mainnet)",
                usdcBalance,
                spendLimits: {
                  maxPerCallUsd: perCallCap.usd,
                  maxSessionUsd: sessionCap.usd,
                  sessionSpentUsd: formatAtomicUsd(sessionSpentAtomic),
                  remainingSessionUsd: formatAtomicUsd(
                    sessionCap.atomic > sessionSpentAtomic
                      ? sessionCap.atomic - sessionSpentAtomic
                      : 0n
                  ),
                },
                apiBaseUrl: baseUrl,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    const endpoints = await getEndpointEntries();
    const target = endpoints.find((e) => e.tool.name === name);
    if (!target) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
      };
    }

    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(args)) {
      if (v !== undefined && v !== null && String(v).trim() !== "") {
        params.set(k, String(v));
      }
    }
    const targetUrl = `${baseUrl}${target.path}?${params.toString()}`;

    const chargeState = { reservedAtomic: 0n };
    let res: Response;
    try {
      res = await callChargeStore.run(chargeState, () => fetchWithPay(targetUrl));
    } catch (err) {
      if (chargeState.reservedAtomic > 0n) {
        inFlightAtomic -= chargeState.reservedAtomic;
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                error: message,
                endpoint: target.path,
                priceUsd: target.priceUsd,
                spendLimits: {
                  maxPerCallUsd: perCallCap.usd,
                  maxSessionUsd: sessionCap.usd,
                  sessionSpentUsd: formatAtomicUsd(sessionSpentAtomic),
                },
              },
              null,
              2
            ),
          },
        ],
      };
    }

    const paymentHeader = res.headers.get("payment-response");
    const receipt = paymentHeader ? decodePaymentResponseHeader(paymentHeader) : null;

    if (chargeState.reservedAtomic > 0n) {
      inFlightAtomic -= chargeState.reservedAtomic;
      if (res.ok && receipt?.transaction) {
        sessionSpentAtomic += chargeState.reservedAtomic;
      }
    }

    const bodyText = await res.text();
    let parsed: unknown = bodyText;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      // keep plain text
    }

    if (res.status === 402 && !wallet.signer) {
      const header = res.headers.get("payment-required");
      let decoded: unknown = null;
      if (header) {
        try {
          decoded = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
        } catch {
          // ignore
        }
      }
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                error: "HTTP 402 Payment Required — no buyer wallet configured.",
                endpoint: target.path,
                priceUsd: target.priceUsd,
                howToEnable: [
                  "Recommended: run `npx -y @nitish800/x402-web-tools-mcp --init` (or set X402_AUTO_WALLET=true) and fund the generated burner address with $1-$5 Base USDC.",
                  "Or set EVM_PRIVATE_KEY (or BUYER_PRIVATE_KEY) in MCP env.",
                ],
                paymentRequirements: decoded,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (!res.ok) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({ status: res.status, error: parsed }, null, 2),
          },
        ],
      };
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ...(receipt?.transaction
                ? {
                    paymentSettled: {
                      priceUsd: target.priceUsd,
                      txHash: receipt.transaction,
                      basescan: `https://basescan.org/tx/${receipt.transaction}`,
                      sessionSpentUsd: formatAtomicUsd(sessionSpentAtomic),
                    },
                  }
                : {}),
              data: parsed,
            },
            null,
            2
          ),
        },
      ],
    };
  });

  return { server, getEndpointEntries };
}

function runCliInit(argv: string[]) {
  const force = argv.includes("--force");
  const result = initBurnerWallet(process.env, { force });
  const statusLine = result.created
    ? "Created new dedicated x402 burner wallet:"
    : "Existing x402 burner wallet found:";
  console.log(statusLine);
  console.log(`  Address:   ${result.address} (Base Mainnet USDC)`);
  console.log(`  File:      ${result.walletFile} (chmod 600)`);
  console.log(`  Encrypted: ${result.encrypted ? "yes (AES-256-GCM)" : "no (set X402_WALLET_PASSPHRASE to encrypt)"}`);
  console.log("");
  console.log("Next steps:");
  console.log(`  1. Send $1-$5 USDC on Base Mainnet to ${result.address}`);
  console.log("  2. Add to your Claude Desktop / Cursor / Antigravity MCP config:");
  console.log(
    JSON.stringify(
      {
        "x402-web-tools": {
          command: "npx",
          args: ["-y", "@nitish800/x402-web-tools-mcp"],
          env: {
            X402_MAX_PER_CALL_USD: DEFAULT_MAX_PER_CALL_USD,
            X402_MAX_SESSION_USD: DEFAULT_MAX_SESSION_USD,
            ...(result.encrypted ? { X402_WALLET_PASSPHRASE: "<your-passphrase>" } : {}),
          },
        },
      },
      null,
      2
    )
  );
}

function printHelp() {
  console.log(`x402-web-tools-mcp - MCP stdio server for ${DEFAULT_BASE_URL}

Usage:
  x402-web-tools-mcp           Start MCP server on stdio
  x402-web-tools-mcp --init    Create a dedicated local burner wallet (~/.x402-web-tools/wallet.json)
  x402-web-tools-mcp --help    Show this help

Environment variables:
  EVM_PRIVATE_KEY         Optional 0x hex key (alias: BUYER_PRIVATE_KEY)
  X402_WALLET_FILE        Custom burner wallet path (default: ~/.x402-web-tools/wallet.json)
  X402_WALLET_PASSPHRASE  Optional AES-256-GCM passphrase for burner file encryption
  X402_AUTO_WALLET=true   Auto-create burner wallet on first start if unconfigured
  X402_MAX_PER_CALL_USD   Per-request spend cap in USD (default: ${DEFAULT_MAX_PER_CALL_USD})
  X402_MAX_SESSION_USD    Session cumulative spend cap in USD (default: ${DEFAULT_MAX_SESSION_USD})
  X402_API_BASE_URL       API base URL (default: ${DEFAULT_BASE_URL})
`);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    return;
  }
  if (argv.includes("--init") || argv[0] === "init") {
    runCliInit(argv);
    return;
  }
  const { server } = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
if (isEntrypoint) {
  main().catch((err) => {
    console.error("MCP server fatal error:", err);
    process.exit(1);
  });
}
