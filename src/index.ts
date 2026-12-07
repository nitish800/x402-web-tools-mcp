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
import {
  decodePaymentResponseHeader,
  wrapFetchWithPayment,
  x402Client,
  type SelectPaymentRequirements,
} from "@x402/fetch";
import type { PaymentRequirements } from "@x402/core/types";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { SOLANA_MAINNET_CAIP2, USDC_MAINNET_ADDRESS } from "@x402/svm";
import { registerExactSvmScheme } from "@x402/svm/exact/client";
import {
  formatAtomicUsd,
  initBurnerWallet,
  initSolanaBurnerWallet,
  loadSolanaWalletSigner,
  loadWalletSigner,
  parseUsdCap,
  type LoadedSolanaWallet,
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
const SOLANA_RPC = "https://api.mainnet-beta.solana.com";
const SOLANA_USDT_MAINNET = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_PER_CALL_USD = "0.50";
const DEFAULT_MAX_SESSION_USD = "2.00";

const EVM_CHAINS = [
  {
    network: "eip155:8453",
    name: "Base",
    rpc: BASE_RPC,
    usdc: BASE_USDC,
    explorerTx: "https://basescan.org/tx/",
  },
  {
    network: "eip155:42161",
    name: "Arbitrum",
    rpc: "https://arb1.arbitrum.io/rpc",
    usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    explorerTx: "https://arbiscan.io/tx/",
  },
  {
    network: "eip155:137",
    name: "Polygon",
    rpc: "https://polygon-rpc.com",
    usdc: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
    explorerTx: "https://polygonscan.com/tx/",
  },
  {
    network: "eip155:43114",
    name: "Avalanche",
    rpc: "https://api.avax.network/ext/bc/C/rpc",
    usdc: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E",
    explorerTx: "https://snowscan.xyz/tx/",
  },
] as const;

const NETWORK_ALIASES: Record<string, string> = {
  base: "eip155:8453",
  arbitrum: "eip155:42161",
  arb: "eip155:42161",
  polygon: "eip155:137",
  matic: "eip155:137",
  avalanche: "eip155:43114",
  avax: "eip155:43114",
  solana: SOLANA_MAINNET_CAIP2,
  sol: SOLANA_MAINNET_CAIP2,
};

function normalizePreferredNetwork(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return undefined;
  return NETWORK_ALIASES[trimmed] ?? raw!.trim();
}

function getExplorerUrl(network: string | undefined, tx: string): string {
  if (network?.startsWith("solana:")) {
    return `https://solscan.io/tx/${tx}`;
  }
  const evm = EVM_CHAINS.find((c) => c.network === network);
  return `${evm?.explorerTx ?? "https://basescan.org/tx/"}${tx}`;
}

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
      `Price: ${priceUsd} USDC (Base/Arbitrum/Polygon/Avalanche/Solana, charged only on HTTP 200).`,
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

async function fetchEvmErc20Balance(rpcUrl: string, tokenAddress: string, address: string): Promise<string> {
  const padded = address.slice(2).toLowerCase().padStart(64, "0");
  const res = await fetch(rpcUrl, {
    method: "POST",
    signal: AbortSignal.timeout(5_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_call",
      params: [{ to: tokenAddress, data: `0x70a08231${padded}` }, "latest"],
    }),
  });
  const data = (await res.json()) as { result?: string };
  const raw = BigInt(data.result || "0x0");
  return (Number(raw) / 1e6).toFixed(6);
}

async function fetchSolanaSplBalance(owner: string, mint: string): Promise<string> {
  const res = await fetch(SOLANA_RPC, {
    method: "POST",
    signal: AbortSignal.timeout(5_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getTokenAccountsByOwner",
      params: [owner, { mint }, { encoding: "jsonParsed" }],
    }),
  });
  const data = (await res.json()) as {
    result?: {
      value?: Array<{
        account?: { data?: { parsed?: { info?: { tokenAmount?: { uiAmountString?: string } } } } };
      }>;
    };
  };
  const accounts = data.result?.value ?? [];
  let total = 0;
  for (const acc of accounts) {
    const val = Number(acc.account?.data?.parsed?.info?.tokenAmount?.uiAmountString ?? "0");
    if (Number.isFinite(val)) total += val;
  }
  return total.toFixed(6);
}

function buildPaymentSelector(
  hasEvm: boolean,
  hasSvm: boolean,
  preferredNetwork?: string,
  preferredCoin?: string
): SelectPaymentRequirements {
  const coinFilter = preferredCoin?.trim().toUpperCase();
  return (_version, options: PaymentRequirements[]) => {
    const supported = options.filter((opt) =>
      opt.network.startsWith("solana:") ? hasSvm : hasEvm
    );
    const pool = supported.length > 0 ? supported : options;

    const netMatches = preferredNetwork
      ? pool.filter((opt) => opt.network === preferredNetwork)
      : pool;
    const netPool = netMatches.length > 0 ? netMatches : pool;

    if (coinFilter === "USDT") {
      const usdt = netPool.find(
        (opt) => opt.asset === SOLANA_USDT_MAINNET || String(opt.extra?.name ?? "").toUpperCase().includes("TETHER")
      );
      if (usdt) return usdt;
    } else if (coinFilter === "USDC") {
      const usdc = netPool.find(
        (opt) =>
          opt.asset === USDC_MAINNET_ADDRESS ||
          EVM_CHAINS.some((c) => c.usdc.toLowerCase() === opt.asset.toLowerCase())
      );
      if (usdc) return usdc;
    }
    return netPool[0];
  };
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
  const solanaWalletPromise: Promise<LoadedSolanaWallet> = loadSolanaWalletSigner(env).catch(
    () => ({
      signer: null,
      source: "none",
      walletFile: "",
      encrypted: false,
    })
  );
  const perCallCap = parseUsdCap(env.X402_MAX_PER_CALL_USD, DEFAULT_MAX_PER_CALL_USD);
  const sessionCap = parseUsdCap(env.X402_MAX_SESSION_USD, DEFAULT_MAX_SESSION_USD);
  const preferredNetwork = normalizePreferredNetwork(env.X402_PREFERRED_NETWORK);
  const preferredCoin = env.X402_PREFERRED_COIN?.trim().toUpperCase() || undefined;

  let sessionSpentAtomic = 0n;
  let inFlightAtomic = 0n;
  const callChargeStore = new AsyncLocalStorage<{ reservedAtomic: bigint }>();

  let cachedFetchWithPayPromise: Promise<typeof fetch> | null = null;
  function getFetchWithPay(): Promise<typeof fetch> {
    if (cachedFetchWithPayPromise) {
      return cachedFetchWithPayPromise;
    }
    cachedFetchWithPayPromise = (async () => {
      const solanaWallet = await solanaWalletPromise;
      if (!wallet.signer && !solanaWallet.signer) {
        return baseFetch;
      }

      const client = new x402Client(
        buildPaymentSelector(
          Boolean(wallet.signer),
          Boolean(solanaWallet.signer),
          preferredNetwork,
          preferredCoin
        )
      );
      client.setSpendControls({ maxAmountPerPayment: perCallCap.usd });
      if (wallet.signer) {
        registerExactEvmScheme(client, { signer: wallet.signer });
      }
      if (solanaWallet.signer) {
        registerExactSvmScheme(client, { signer: solanaWallet.signer });
      }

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

      return wrapFetchWithPayment(baseFetch, client);
    })();
    return cachedFetchWithPayPromise;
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
      "Check the configured EVM (Base/Arbitrum/Polygon/Avalanche) and Solana micro-wallet addresses, stablecoin balances, wallet source, and active per-call/session spending caps (free local check).",
    inputSchema: { type: "object", properties: {} },
  };

  const server = new Server(
    { name: "x402-web-tools-mcp", version: "1.1.0" },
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
      const solanaWallet = await solanaWalletPromise;
      if (!wallet.signer && !solanaWallet.signer) {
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
                    "Recommended (no main seed phrase needed): run `npx -y @nitish800/x402-web-tools-mcp --init` (add `--solana` for Solana too) or set X402_AUTO_WALLET=true.",
                    "Developer CI/hot-key option: set EVM_PRIVATE_KEY and/or SOLANA_PRIVATE_KEY in MCP env.",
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

      const evmBalances: Record<string, string> = {};
      if (wallet.signer) {
        const addr = wallet.signer.address;
        const results = await Promise.all(
          EVM_CHAINS.map(async (chain) => ({
            label: `${chain.name} (${chain.network}) USDC`,
            balance: await fetchEvmErc20Balance(chain.rpc, chain.usdc, addr).catch(() => "unknown"),
          }))
        );
        for (const r of results) {
          evmBalances[r.label] = r.balance;
        }
      }

      const solanaBalances: Record<string, string> = {};
      if (solanaWallet.signer) {
        const solAddr = solanaWallet.signer.address;
        const [usdc, usdt] = await Promise.all([
          fetchSolanaSplBalance(solAddr, USDC_MAINNET_ADDRESS).catch(() => "unknown"),
          fetchSolanaSplBalance(solAddr, SOLANA_USDT_MAINNET).catch(() => "unknown"),
        ]);
        solanaBalances[`Solana (${SOLANA_MAINNET_CAIP2}) USDC`] = usdc;
        solanaBalances[`Solana (${SOLANA_MAINNET_CAIP2}) USDT`] = usdt;
      }

      const usdcBalance = evmBalances[`Base (eip155:8453) USDC`] ?? "0.000000";
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                configured: true,
                ...(wallet.signer ? { buyerAddress: wallet.signer.address } : {}),
                ...(solanaWallet.signer ? { solanaAddress: solanaWallet.signer.address } : {}),
                walletSource: wallet.signer ? wallet.source : solanaWallet.source,
                ...(wallet.source.startsWith("burner_file")
                  ? { walletFile: wallet.walletFile, encrypted: wallet.encrypted }
                  : {}),
                ...(solanaWallet.source.startsWith("burner_file")
                  ? { solanaWalletFile: solanaWallet.walletFile }
                  : {}),
                network: preferredNetwork ?? "eip155:8453 (Base Mainnet)",
                ...(preferredCoin ? { preferredCoin } : {}),
                usdcBalance,
                balancesByNetwork: { ...evmBalances, ...solanaBalances },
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
      const fetchWithPay = await getFetchWithPay();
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

    const solanaWallet = await solanaWalletPromise;
    if (res.status === 402 && !wallet.signer && !solanaWallet.signer) {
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
                  "Recommended: run `npx -y @nitish800/x402-web-tools-mcp --init` (add `--solana` for Solana) or set X402_AUTO_WALLET=true, then fund with $1-$5 USDC.",
                  "Or set EVM_PRIVATE_KEY and/or SOLANA_PRIVATE_KEY in MCP env.",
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
                      ...(receipt.network ? { network: receipt.network } : {}),
                      txHash: receipt.transaction,
                      explorerUrl: getExplorerUrl(receipt.network, receipt.transaction),
                      ...(receipt.network === "eip155:8453" || !receipt.network
                        ? { basescan: `https://basescan.org/tx/${receipt.transaction}` }
                        : {}),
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

async function runCliInit(argv: string[]) {
  const force = argv.includes("--force");
  const withSolana = argv.includes("--solana") || argv.includes("--all");
  const result = initBurnerWallet(process.env, { force });
  const statusLine = result.created
    ? "Created new dedicated x402 EVM burner wallet:"
    : "Existing x402 EVM burner wallet found:";
  console.log(statusLine);
  console.log(`  Address:   ${result.address} (Base / Arbitrum / Polygon / Avalanche USDC)`);
  console.log(`  File:      ${result.walletFile} (chmod 600)`);
  console.log(`  Encrypted: ${result.encrypted ? "yes (AES-256-GCM)" : "no (set X402_WALLET_PASSPHRASE to encrypt)"}`);

  if (withSolana) {
    const solResult = await initSolanaBurnerWallet(process.env, { force });
    console.log("");
    console.log(
      solResult.created
        ? "Created new dedicated x402 Solana burner wallet:"
        : "Existing x402 Solana burner wallet found:"
    );
    console.log(`  Address:   ${solResult.address} (Solana USDC / USDT)`);
    console.log(`  File:      ${solResult.walletFile} (chmod 600)`);
  }

  console.log("");
  console.log("Next steps:");
  console.log(`  1. Send $1-$5 USDC on Base/Arbitrum/Polygon/Avalanche to ${result.address}`);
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
  x402-web-tools-mcp             Start MCP server on stdio
  x402-web-tools-mcp --init      Create a dedicated local EVM burner wallet (~/.x402-web-tools/wallet.json)
  x402-web-tools-mcp --init --solana  Also create a dedicated local Solana burner wallet
  x402-web-tools-mcp --help      Show this help

Environment variables:
  EVM_PRIVATE_KEY         Optional 0x hex key (alias: BUYER_PRIVATE_KEY)
  SOLANA_PRIVATE_KEY      Optional base58/JSON Solana secret key (alias: BUYER_SOLANA_PRIVATE_KEY)
  X402_WALLET_FILE        Custom EVM burner wallet path (default: ~/.x402-web-tools/wallet.json)
  X402_SOLANA_WALLET_FILE Custom Solana burner wallet path (default: ~/.x402-web-tools/solana-wallet.json)
  X402_WALLET_PASSPHRASE  Optional AES-256-GCM passphrase for burner file encryption
  X402_AUTO_WALLET=true   Auto-create EVM burner wallet on first start if unconfigured
  X402_AUTO_SOLANA_WALLET=true  Auto-create Solana burner wallet on first start if unconfigured
  X402_PREFERRED_NETWORK  Preferred payment network (e.g. base, arbitrum, polygon, avalanche, solana)
  X402_PREFERRED_COIN     Preferred payment coin (e.g. USDC, USDT)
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
    await runCliInit(argv);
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
