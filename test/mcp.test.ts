import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { generatePrivateKey } from "viem/accounts";
import {
  buildToolsFromOpenApi,
  createMcpServer,
  toToolName,
  type OpenApiSpecDoc,
} from "../src/index.js";
import {
  initBurnerWallet,
  initSolanaBurnerWallet,
  loadSolanaWalletSigner,
  loadWalletSigner,
} from "../src/wallet.js";

const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

function loadOpenApiFixture(): string {
  const sampleSpec: OpenApiSpecDoc = {
    info: { title: "x402 Web Tools API", version: "1.0.0" },
    paths: {
      "/extract": { get: { summary: "Extract OpenGraph and JSON-LD", "x-payment-info": { price: { amount: "0.001" } }, parameters: [{ name: "url", in: "query", required: true }] } },
      "/read": { get: { summary: "Read clean Markdown", "x-payment-info": { price: { amount: "0.001" } }, parameters: [{ name: "url", in: "query", required: true }] } },
      "/links": { get: { summary: "Extract links", "x-payment-info": { price: { amount: "0.001" } }, parameters: [{ name: "url", in: "query", required: true }] } },
      "/feed": { get: { summary: "Parse RSS/Atom/JSON Feed", "x-payment-info": { price: { amount: "0.001" } }, parameters: [{ name: "url", in: "query", required: true }] } },
      "/openapi-summary": { get: { summary: "Summarize OpenAPI", "x-payment-info": { price: { amount: "0.003" } }, parameters: [{ name: "url", in: "query", required: true }] } },
      "/sitemap": { get: { summary: "Parse XML sitemaps", "x-payment-info": { price: { amount: "0.001" } }, parameters: [{ name: "url", in: "query", required: true }] } },
      "/tables": { get: { summary: "Extract HTML tables", "x-payment-info": { price: { amount: "0.001" } }, parameters: [{ name: "url", in: "query", required: true }] } },
      "/site-audit": { get: { summary: "Audit site readiness", "x-payment-info": { price: { amount: "0.003" } }, parameters: [{ name: "url", in: "query", required: true }] } },
      "/outline": { get: { summary: "Extract document outline", "x-payment-info": { price: { amount: "0.001" } }, parameters: [{ name: "url", in: "query", required: true }] } },
      "/dns": { get: { summary: "DNS, SPF & DMARC lookup", "x-payment-info": { price: { amount: "0.001" } }, parameters: [{ name: "domain", in: "query", required: true }] } },
      "/tls": { get: { summary: "TLS cert & redirect chain", "x-payment-info": { price: { amount: "0.001" } }, parameters: [{ name: "url", in: "query", required: true }] } },
      "/rdap": { get: { summary: "RDAP registrar & domain age", "x-payment-info": { price: { amount: "0.001" } }, parameters: [{ name: "domain", in: "query", required: true }] } },
      "/pkg": { get: { summary: "Inspect npm/PyPI/Crates package", "x-payment-info": { price: { amount: "0.001" } }, parameters: [{ name: "ecosystem", in: "query", required: true }, { name: "name", in: "query", required: true }] } },
      "/llms-search": { get: { summary: "Search llms.txt sections", "x-payment-info": { price: { amount: "0.003" } }, parameters: [{ name: "url", in: "query", required: true }, { name: "q", in: "query", required: true }] } },
      "/data-profile": { get: { summary: "Profile remote CSV/JSONL", "x-payment-info": { price: { amount: "0.003" } }, parameters: [{ name: "url", in: "query", required: true }] } },
      "/x402-verify": { get: { summary: "Verify x402 endpoint safety", "x-payment-info": { price: { amount: "0.005" } }, parameters: [{ name: "url", in: "query", required: true }] } },
      "/sec-filing": { get: { summary: "Inspect SEC EDGAR filings", "x-payment-info": { price: { amount: "0.010" } }, parameters: [{ name: "ticker", in: "query", required: true }] } },
      "/token-check": { get: { summary: "Check EVM token & honeypot", "x-payment-info": { price: { amount: "0.005" } }, parameters: [{ name: "address", in: "query", required: true }] } },
      "/tx-decode": { get: { summary: "Decode Base/EVM transaction", "x-payment-info": { price: { amount: "0.005" } }, parameters: [{ name: "tx", in: "query", required: true }] } },
      "/email-check": { get: { summary: "Check email deliverability", "x-payment-info": { price: { amount: "0.005" } }, parameters: [{ name: "email", in: "query", required: true }] } },
      "/github-brief": { get: { summary: "Summarize GitHub repo", "x-payment-info": { price: { amount: "0.003" } }, parameters: [{ name: "repo", in: "query", required: true }] } },
      "/wallet-profile": { get: { summary: "Profile EVM wallet", "x-payment-info": { price: { amount: "0.003" } }, parameters: [{ name: "address", in: "query", required: true }] } },
      "/contract-info": { get: { summary: "Inspect EVM smart contract", "x-payment-info": { price: { amount: "0.005" } }, parameters: [{ name: "address", in: "query", required: true }] } },
      "/domain-report": { get: { summary: "Executive domain due-diligence report", "x-payment-info": { price: { amount: "0.500" } }, parameters: [{ name: "domain", in: "query", required: false }] } },
      "/token-verdict": { get: { summary: "Base & Solana token verdict", "x-payment-info": { price: { amount: "0.020" } }, parameters: [{ name: "address", in: "query", required: true }] } },
    },
  };
  return JSON.stringify(sampleSpec);
}

function parseToolText(res: unknown): Record<string, unknown> {
  const items = (res as { content: Array<{ text: string }> }).content;
  return JSON.parse(items[0].text) as Record<string, unknown>;
}

function make402Response(amountAtomic: string): Response {
  const paymentRequired = {
    x402Version: 2,
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        asset: BASE_USDC,
        amount: amountAtomic,
        payTo: "0x1111111111111111111111111111111111111111",
        maxTimeoutSeconds: 60,
        extra: { name: "USD Coin", version: "2" },
      },
    ],
  };
  const encoded = Buffer.from(JSON.stringify(paymentRequired), "utf8").toString("base64");
  return new Response(JSON.stringify({ error: "Payment Required" }), {
    status: 402,
    headers: { "payment-required": encoded },
  });
}

test("buildToolsFromOpenApi maps all live hosting/openapi.json endpoints cleanly", () => {
  const spec = JSON.parse(loadOpenApiFixture()) as OpenApiSpecDoc;

  const entries = buildToolsFromOpenApi(spec);
  assert.equal(entries.length, 25);

  const txTool = entries.find((e) => e.tool.name === "x402_tx_decode");
  assert.ok(txTool, "Expected x402_tx_decode tool");
  assert.equal(txTool.priceUsd, "$0.005");
  assert.deepEqual(txTool.tool.inputSchema.required, ["tx"]);

  const secTool = entries.find((e) => e.tool.name === "x402_sec_filing");
  assert.ok(secTool, "Expected x402_sec_filing tool");
  assert.equal(secTool.priceUsd, "$0.010");
  assert.match(secTool.tool.description ?? "", /Price: \$0\.010 USDC/);
});

test("initBurnerWallet creates isolated keystore (plaintext & encrypted) and loads EVM_PRIVATE_KEY", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "x402-mcp-wallet-"));
  try {
    const plainFile = path.join(tmpDir, "plain.json");
    const first = initBurnerWallet({ X402_WALLET_FILE: plainFile });
    assert.equal(first.created, true);
    assert.equal(first.encrypted, false);
    assert.match(first.address, /^0x[0-9a-fA-F]{40}$/);

    const second = initBurnerWallet({ X402_WALLET_FILE: plainFile });
    assert.equal(second.created, false);
    assert.equal(second.address, first.address);

    const encFile = path.join(tmpDir, "enc.json");
    const enc = initBurnerWallet({
      X402_WALLET_FILE: encFile,
      X402_WALLET_PASSPHRASE: "test-passphrase-123",
    });
    assert.equal(enc.created, true);
    assert.equal(enc.encrypted, true);

    assert.throws(
      () => loadWalletSigner({ X402_WALLET_FILE: encFile }),
      /passphrase-encrypted/
    );
    const loadedEnc = loadWalletSigner({
      X402_WALLET_FILE: encFile,
      X402_WALLET_PASSPHRASE: "test-passphrase-123",
    });
    assert.equal(loadedEnc.signer?.address, enc.address);
    assert.equal(loadedEnc.source, "burner_file");

    const envKey = generatePrivateKey();
    const loadedEnv = loadWalletSigner({ EVM_PRIVATE_KEY: envKey });
    assert.equal(loadedEnv.source, "env_private_key");
    assert.ok(loadedEnv.signer?.address);

    const autoFile = path.join(tmpDir, "auto.json");
    const loadedAuto = loadWalletSigner({
      X402_WALLET_FILE: autoFile,
      X402_AUTO_WALLET: "true",
    });
    assert.equal(loadedAuto.source, "burner_file_created");
    assert.ok(fs.existsSync(autoFile));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP server exposes all 25 tools + wallet status and handles tool calls + 402 guidance", async () => {
  const openApiText = loadOpenApiFixture();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "x402-mcp-unconfigured-"));

  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/openapi.json")) {
      return new Response(openApiText, { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/dns?")) {
      return new Response(JSON.stringify({ domain: "example.com", hasRecords: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return make402Response("5000");
  };

  const { server } = createMcpServer({
    baseUrl: "https://extract.hackerwalablog.in",
    fetchFn: fakeFetch,
    env: { X402_WALLET_FILE: path.join(tmpDir, "nonexistent.json") },
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 26);
    assert.ok(listed.tools.some((t) => t.name === toToolName("/tx-decode")));
    assert.ok(listed.tools.some((t) => t.name === toToolName("/wallet-profile")));
    assert.ok(listed.tools.some((t) => t.name === toToolName("/contract-info")));
    assert.ok(listed.tools.some((t) => t.name === toToolName("/domain-report")));
    assert.ok(listed.tools.some((t) => t.name === toToolName("/token-verdict")));

    const walletRes = await client.callTool({ name: "x402_wallet_status", arguments: {} });
    const walletPayload = parseToolText(walletRes);
    assert.equal(walletPayload.configured, false);

    const dnsRes = await client.callTool({ name: "x402_dns", arguments: { domain: "example.com" } });
    const dnsPayload = parseToolText(dnsRes) as { data: { domain: string } };
    assert.equal(dnsPayload.data.domain, "example.com");

    const unpaidRes = await client.callTool({
      name: "x402_tx_decode",
      arguments: { tx: "0x" + "11".repeat(32) },
    });
    assert.equal(unpaidRes.isError, true);
    const unpaidPayload = parseToolText(unpaidRes);
    assert.equal(unpaidPayload.priceUsd, "$0.005");
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP server enforces per-call and cumulative session spend caps before signing payments", async () => {
  const openApiText = loadOpenApiFixture();
  const buyerKey = generatePrivateKey();
  let signedAttempts = 0;

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/openapi.json")) {
      return new Response(openApiText, { status: 200, headers: { "content-type": "application/json" } });
    }

    const headers =
      input instanceof Request ? input.headers : new Headers(init?.headers);
    const hasPaymentSig = Boolean(headers.get("payment-signature") || headers.get("x-payment"));
    if (hasPaymentSig) {
      signedAttempts += 1;
      const receipt = Buffer.from(
        JSON.stringify({
          success: true,
          transaction: `0x${signedAttempts.toString(16).padStart(64, "0")}`,
          network: "eip155:8453",
        }),
        "utf8"
      ).toString("base64");
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "payment-response": receipt,
        },
      });
    }

    // /sec-filing charges $0.010, /tx-decode charges $0.005
    return make402Response(url.includes("/sec-filing") ? "10000" : "5000");
  };

  const { server } = createMcpServer({
    baseUrl: "https://extract.hackerwalablog.in",
    fetchFn: fakeFetch,
    env: {
      EVM_PRIVATE_KEY: buyerKey,
      X402_MAX_PER_CALL_USD: "0.006",
      X402_MAX_SESSION_USD: "0.008",
    },
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "spend-cap-client", version: "1.0.0" }, { capabilities: {} });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    // 1. Over per-call cap ($0.010 > $0.006) must fail BEFORE signing
    const overPerCall = await client.callTool({
      name: "x402_sec_filing",
      arguments: { ticker: "AAPL" },
    });
    assert.equal(overPerCall.isError, true);
    assert.equal(signedAttempts, 0);

    // 2. Within both caps ($0.005 <= $0.006 and <= $0.008) succeeds once
    const firstPaid = await client.callTool({
      name: "x402_tx_decode",
      arguments: { tx: "0x" + "11".repeat(32) },
    });
    assert.equal(firstPaid.isError ?? false, false);
    assert.equal(signedAttempts, 1);
    const firstPayload = parseToolText(firstPaid) as {
      paymentSettled: { sessionSpentUsd: string };
    };
    assert.equal(firstPayload.paymentSettled.sessionSpentUsd, "$0.005000");

    // 3. Second call ($0.005) would reach $0.010 > $0.008 session cap -> aborts BEFORE signing
    const overSession = await client.callTool({
      name: "x402_tx_decode",
      arguments: { tx: "0x" + "22".repeat(32) },
    });
    assert.equal(overSession.isError, true);
    assert.equal(signedAttempts, 1);
    const errPayload = parseToolText(overSession) as { error: string };
    assert.match(errPayload.error, /session budget/i);
  } finally {
    await client.close();
  }
});

test("Solana burner wallet and multi-network EVM preference selection work in MCP", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "x402-mcp-sol-"));
  try {
    const solFile = path.join(tmpDir, "solana-wallet.json");
    const solInit = await initSolanaBurnerWallet({
      X402_SOLANA_WALLET_FILE: solFile,
      X402_WALLET_PASSPHRASE: "sol-secret-passphrase",
    });
    assert.equal(solInit.created, true);
    assert.equal(solInit.encrypted, true);
    assert.match(solInit.address, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

    const solLoaded = await loadSolanaWalletSigner({
      X402_SOLANA_WALLET_FILE: solFile,
      X402_WALLET_PASSPHRASE: "sol-secret-passphrase",
    });
    assert.equal(solLoaded.signer?.address, solInit.address);
    assert.equal(solLoaded.source, "burner_file");

    // Verify JSON 32-byte key format also loads cleanly
    const jsonKey = JSON.stringify(new Array(32).fill(9));
    const solFromJson = await loadSolanaWalletSigner({ SOLANA_PRIVATE_KEY: jsonKey });
    assert.equal(solFromJson.source, "env_private_key");
    assert.ok(solFromJson.signer?.address);

    // Verify preferred network (polygon) selects Polygon option from multi-network 402
    const openApiText = loadOpenApiFixture();
    const buyerKey = generatePrivateKey();
    let paidNetworkFromHeader = "";

    const multiNetFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/openapi.json")) {
        return new Response(openApiText, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const headers =
        input instanceof Request ? input.headers : new Headers(init?.headers);
      const sig = headers.get("payment-signature");
      if (sig) {
        const decodedSig = JSON.parse(Buffer.from(sig, "base64").toString("utf8")) as {
          accepted: { network: string };
        };
        paidNetworkFromHeader = decodedSig.accepted.network;
        const receipt = Buffer.from(
          JSON.stringify({
            success: true,
            transaction: "0x" + "ab".repeat(32),
            network: paidNetworkFromHeader,
          }),
          "utf8"
        ).toString("base64");
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json", "payment-response": receipt },
        });
      }

      const paymentRequired = {
        x402Version: 2,
        accepts: [
          {
            scheme: "exact",
            network: "eip155:8453",
            asset: BASE_USDC,
            amount: "1000",
            payTo: "0x1111111111111111111111111111111111111111",
            maxTimeoutSeconds: 60,
            extra: { name: "USD Coin", version: "2" },
          },
          {
            scheme: "exact",
            network: "eip155:137",
            asset: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
            amount: "1000",
            payTo: "0x1111111111111111111111111111111111111111",
            maxTimeoutSeconds: 60,
            extra: { name: "USD Coin", version: "2" },
          },
        ],
      };
      return new Response(JSON.stringify({ error: "Payment Required" }), {
        status: 402,
        headers: {
          "payment-required": Buffer.from(JSON.stringify(paymentRequired), "utf8").toString("base64"),
        },
      });
    };

    const { server } = createMcpServer({
      baseUrl: "https://extract.hackerwalablog.in",
      fetchFn: multiNetFetch,
      env: {
        EVM_PRIVATE_KEY: buyerKey,
        X402_SOLANA_WALLET_FILE: solFile,
        X402_WALLET_PASSPHRASE: "sol-secret-passphrase",
        X402_PREFERRED_NETWORK: "polygon",
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "multi-net-client", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const statusRes = await client.callTool({ name: "x402_wallet_status", arguments: {} });
      const status = parseToolText(statusRes) as {
        buyerAddress: string;
        solanaAddress: string;
        network: string;
      };
      assert.match(status.buyerAddress, /^0x[0-9a-fA-F]{40}$/);
      assert.equal(status.solanaAddress, solInit.address);
      assert.equal(status.network, "eip155:137");

      const callRes = await client.callTool({
        name: "x402_dns",
        arguments: { domain: "example.com" },
      });
      assert.equal(callRes.isError ?? false, false);
      assert.equal(paidNetworkFromHeader, "eip155:137");
      const paid = parseToolText(callRes) as {
        paymentSettled: { network: string; explorerUrl: string };
      };
      assert.equal(paid.paymentSettled.network, "eip155:137");
      assert.match(paid.paymentSettled.explorerUrl, /^https:\/\/polygonscan\.com\/tx\//);
    } finally {
      await client.close();
    }

    // Also verify real Solana SPL transaction signing & Solscan receipt end-to-end in MCP
    let solPayloadPresent = false;
    const solFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/openapi.json")) {
        return new Response(openApiText, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const headers =
        input instanceof Request ? input.headers : new Headers(init?.headers);
      const sig = headers.get("payment-signature");
      if (sig) {
        const decodedSig = JSON.parse(Buffer.from(sig, "base64").toString("utf8")) as {
          accepted: { network: string; asset: string };
          payload: { transaction?: string };
        };
        solPayloadPresent =
          decodedSig.accepted.network === "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" &&
          decodedSig.accepted.asset === "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" &&
          typeof decodedSig.payload?.transaction === "string" &&
          decodedSig.payload.transaction.length > 20;
        const receipt = Buffer.from(
          JSON.stringify({
            success: true,
            transaction: "5mockSolanaTxSignature111111111111111111111111",
            network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
          }),
          "utf8"
        ).toString("base64");
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json", "payment-response": receipt },
        });
      }

      const paymentRequired = {
        x402Version: 2,
        accepts: [
          {
            scheme: "exact",
            network: "eip155:8453",
            asset: BASE_USDC,
            amount: "1000",
            payTo: "0x1111111111111111111111111111111111111111",
            maxTimeoutSeconds: 60,
            extra: { name: "USD Coin", version: "2" },
          },
          {
            scheme: "exact",
            network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
            asset: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
            amount: "1000",
            payTo: "FCCp9qJHfwGCgHRSz8YebKFVfVHz4Xe5yg3MazDiwBuC",
            maxTimeoutSeconds: 60,
            extra: {
              feePayer: "FAC42xNoVBZctsRJqwNcRZnXCwmGZvfHcZLD7hQPXuwu",
              recentBlockhash: "11111111111111111111111111111111",
            },
          },
        ],
      };
      return new Response(JSON.stringify({ error: "Payment Required" }), {
        status: 402,
        headers: {
          "payment-required": Buffer.from(JSON.stringify(paymentRequired), "utf8").toString("base64"),
        },
      });
    };

    const { server: solServer } = createMcpServer({
      baseUrl: "https://extract.hackerwalablog.in",
      fetchFn: solFetch,
      env: {
        X402_SOLANA_WALLET_FILE: solFile,
        X402_WALLET_PASSPHRASE: "sol-secret-passphrase",
        X402_PREFERRED_NETWORK: "solana",
        X402_PREFERRED_COIN: "USDT",
      },
    });
    const [solClientTransport, solServerTransport] = InMemoryTransport.createLinkedPair();
    const solClient = new Client({ name: "sol-client", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([solServer.connect(solServerTransport), solClient.connect(solClientTransport)]);
    try {
      const solCallRes = await solClient.callTool({
        name: "x402_dns",
        arguments: { domain: "example.com" },
      });
      assert.equal(solCallRes.isError ?? false, false);
      assert.equal(solPayloadPresent, true, "Expected real signed Solana USDT transaction payload");
      const solPaid = parseToolText(solCallRes) as {
        paymentSettled: { network: string; explorerUrl: string };
      };
      assert.equal(solPaid.paymentSettled.network, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
      assert.match(solPaid.paymentSettled.explorerUrl, /^https:\/\/solscan\.io\/tx\//);
    } finally {
      await solClient.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
