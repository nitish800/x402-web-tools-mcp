import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  getBase58Decoder,
  getBase58Encoder,
  type KeyPairSigner,
} from "@solana/kit";
import {
  generatePrivateKey,
  mnemonicToAccount,
  privateKeyToAccount,
  type LocalAccount,
  type PrivateKeyAccount,
} from "viem/accounts";

export type WalletSource =
  | "env_private_key"
  | "env_mnemonic"
  | "burner_file"
  | "burner_file_created"
  | "none";

export interface LoadedWallet {
  signer: LocalAccount | null;
  source: WalletSource;
  walletFile: string;
  encrypted: boolean;
}

export interface LoadedSolanaWallet {
  signer: KeyPairSigner | null;
  source: Exclude<WalletSource, "env_mnemonic">;
  walletFile: string;
  encrypted: boolean;
}

export interface UsdCap {
  usd: string;
  atomic: bigint;
}

interface PlainBurnerFile {
  version: 1;
  encrypted?: false;
  address: string;
  privateKey: `0x${string}`;
  createdAt: string;
  note: string;
}

interface EncryptedSecretFields {
  kdf: "scrypt";
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

interface EncryptedBurnerFile extends EncryptedSecretFields {
  version: 2;
  encrypted: true;
  address: string;
  createdAt: string;
  note: string;
}

interface PlainSolanaBurnerFile {
  version: 1;
  encrypted?: false;
  address: string;
  secretKey: string;
  createdAt: string;
  note: string;
}

type SolanaBurnerFilePayload = PlainSolanaBurnerFile | EncryptedBurnerFile;

type BurnerFilePayload = PlainBurnerFile | EncryptedBurnerFile;

const BURNER_NOTE =
  "Dedicated micro-spending Base/EVM USDC wallet for x402-web-tools-mcp. Fund only with small pocket money ($1-$5).";
const SOLANA_BURNER_NOTE =
  "Dedicated micro-spending Solana USDC/USDT wallet for x402-web-tools-mcp. Fund only with small pocket money ($1-$5).";

export function getDefaultWalletFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.X402_WALLET_FILE?.trim();
  if (custom) {
    if (custom.startsWith("~/")) {
      return path.join(os.homedir(), custom.slice(2));
    }
    return path.resolve(custom);
  }
  return path.join(os.homedir(), ".x402-web-tools", "wallet.json");
}

export function getDefaultSolanaWalletFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.X402_SOLANA_WALLET_FILE?.trim();
  if (custom) {
    if (custom.startsWith("~/")) {
      return path.join(os.homedir(), custom.slice(2));
    }
    return path.resolve(custom);
  }
  return path.join(os.homedir(), ".x402-web-tools", "solana-wallet.json");
}

export function parseUsdCap(raw: string | undefined, defaultUsd: string): UsdCap {
  const value = (raw?.trim() || defaultUsd).replace(/^\$/, "");
  if (!/^\d+(\.\d{1,6})?$/.test(value)) {
    throw new Error(`Invalid USD spend cap "${raw}". Expected decimal like "0.05" or "1.00".`);
  }
  const [whole, frac = ""] = value.split(".");
  const atomic = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
  return { usd: `$${value}`, atomic };
}

export function formatAtomicUsd(atomic: bigint): string {
  const whole = atomic / 1_000_000n;
  const frac = (atomic % 1_000_000n).toString().padStart(6, "0");
  return `$${whole}.${frac}`;
}

function normalizeHexKey(raw: string): `0x${string}` {
  const trimmed = raw.trim();
  const hex = (trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`) as `0x${string}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("Private key must be a 32-byte hex string (64 hex chars).");
  }
  return hex;
}

function encryptSecret(secret: string, passphrase: string): EncryptedSecretFields {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    kdf: "scrypt",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

function decryptSecret(payload: EncryptedSecretFields, passphrase: string): string {
  const key = crypto.scryptSync(passphrase, Buffer.from(payload.salt, "base64"), 32);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(payload.iv, "base64"));
  decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

function writeRestrictedJson(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Windows filesystems ignore POSIX chmod bits
  }
}

export function saveBurnerWalletFile(
  filePath: string,
  privateKey: `0x${string}`,
  passphrase?: string
): { address: string; encrypted: boolean } {
  const account = privateKeyToAccount(privateKey);
  const payload: BurnerFilePayload = passphrase
    ? {
        version: 2,
        encrypted: true,
        address: account.address,
        ...encryptSecret(privateKey, passphrase),
        createdAt: new Date().toISOString(),
        note: BURNER_NOTE,
      }
    : {
        version: 1,
        address: account.address,
        privateKey,
        createdAt: new Date().toISOString(),
        note: BURNER_NOTE,
      };

  writeRestrictedJson(filePath, payload);
  return { address: account.address, encrypted: Boolean(passphrase) };
}

function readBurnerWalletFile(filePath: string, passphrase?: string): { signer: PrivateKeyAccount; encrypted: boolean } {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as BurnerFilePayload;
  if (raw.encrypted) {
    if (!passphrase) {
      throw new Error(
        `Wallet file ${filePath} is passphrase-encrypted. Set X402_WALLET_PASSPHRASE in MCP env.`
      );
    }
    return { signer: privateKeyToAccount(normalizeHexKey(decryptSecret(raw, passphrase))), encrypted: true };
  }
  return { signer: privateKeyToAccount(normalizeHexKey(raw.privateKey)), encrypted: false };
}

export function initBurnerWallet(
  env: NodeJS.ProcessEnv = process.env,
  options: { force?: boolean } = {}
): { created: boolean; address: string; walletFile: string; encrypted: boolean } {
  const walletFile = getDefaultWalletFilePath(env);
  const passphrase = env.X402_WALLET_PASSPHRASE?.trim() || undefined;

  if (!options.force && fs.existsSync(walletFile)) {
    const existing = readBurnerWalletFile(walletFile, passphrase);
    return {
      created: false,
      address: existing.signer.address,
      walletFile,
      encrypted: existing.encrypted,
    };
  }

  const pk = generatePrivateKey();
  const saved = saveBurnerWalletFile(walletFile, pk, passphrase);
  return {
    created: true,
    address: saved.address,
    walletFile,
    encrypted: saved.encrypted,
  };
}

export function loadWalletSigner(env: NodeJS.ProcessEnv = process.env): LoadedWallet {
  const walletFile = getDefaultWalletFilePath(env);
  const passphrase = env.X402_WALLET_PASSPHRASE?.trim() || undefined;

  const pk = env.EVM_PRIVATE_KEY?.trim() || env.BUYER_PRIVATE_KEY?.trim();
  if (pk) {
    return {
      signer: privateKeyToAccount(normalizeHexKey(pk)),
      source: "env_private_key",
      walletFile,
      encrypted: false,
    };
  }

  const mnemonic = env.BUYER_MNEMONIC?.trim();
  if (mnemonic) {
    return {
      signer: mnemonicToAccount(mnemonic),
      source: "env_mnemonic",
      walletFile,
      encrypted: false,
    };
  }

  if (fs.existsSync(walletFile)) {
    const loaded = readBurnerWalletFile(walletFile, passphrase);
    return {
      signer: loaded.signer,
      source: "burner_file",
      walletFile,
      encrypted: loaded.encrypted,
    };
  }

  if (env.X402_AUTO_WALLET?.trim().toLowerCase() === "true") {
    const initialized = initBurnerWallet(env);
    const loaded = readBurnerWalletFile(initialized.walletFile, passphrase);
    return {
      signer: loaded.signer,
      source: initialized.created ? "burner_file_created" : "burner_file",
      walletFile: initialized.walletFile,
      encrypted: initialized.encrypted,
    };
  }

  return {
    signer: null,
    source: "none",
    walletFile,
    encrypted: false,
  };
}

function parseSolanaKeyBytes(raw: string): Uint8Array {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    const arr = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(arr) || (arr.length !== 32 && arr.length !== 64)) {
      throw new Error("Solana JSON secret key must be a 32-byte or 64-byte array.");
    }
    return Uint8Array.from(arr as number[]);
  }
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(trimmed) || /^(0x)?[0-9a-fA-F]{128}$/.test(trimmed)) {
    const hex = trimmed.startsWith("0x") ? trimmed.slice(2) : trimmed;
    return Uint8Array.from(Buffer.from(hex, "hex"));
  }
  const bytes = new Uint8Array(getBase58Encoder().encode(trimmed));
  if (bytes.length !== 32 && bytes.length !== 64) {
    throw new Error("Solana private key must decode to 32 or 64 bytes.");
  }
  return bytes;
}

async function signerFromSolanaSecret(raw: string): Promise<KeyPairSigner> {
  const bytes = parseSolanaKeyBytes(raw);
  return bytes.length === 64
    ? createKeyPairSignerFromBytes(bytes)
    : createKeyPairSignerFromPrivateKeyBytes(bytes);
}

/**
 * Create (or reuse) an isolated Solana burner wallet keystore file.
 */
export async function initSolanaBurnerWallet(
  env: NodeJS.ProcessEnv = process.env,
  options: { force?: boolean } = {}
): Promise<{ created: boolean; address: string; walletFile: string; encrypted: boolean }> {
  const walletFile = getDefaultSolanaWalletFilePath(env);
  const passphrase = env.X402_WALLET_PASSPHRASE?.trim() || undefined;

  if (!options.force && fs.existsSync(walletFile)) {
    const raw = JSON.parse(fs.readFileSync(walletFile, "utf8")) as SolanaBurnerFilePayload;
    const secret = raw.encrypted
      ? (() => {
          if (!passphrase) {
            throw new Error(
              `Solana wallet file ${walletFile} is passphrase-encrypted. Set X402_WALLET_PASSPHRASE in MCP env.`
            );
          }
          return decryptSecret(raw, passphrase);
        })()
      : raw.secretKey;
    const signer = await signerFromSolanaSecret(secret);
    return {
      created: false,
      address: signer.address,
      walletFile,
      encrypted: Boolean(raw.encrypted),
    };
  }

  const seed = new Uint8Array(crypto.randomBytes(32));
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  const encodedSeed = getBase58Decoder().decode(seed);
  const payload: SolanaBurnerFilePayload = passphrase
    ? {
        version: 2,
        encrypted: true,
        address: signer.address,
        ...encryptSecret(encodedSeed, passphrase),
        createdAt: new Date().toISOString(),
        note: SOLANA_BURNER_NOTE,
      }
    : {
        version: 1,
        address: signer.address,
        secretKey: encodedSeed,
        createdAt: new Date().toISOString(),
        note: SOLANA_BURNER_NOTE,
      };
  writeRestrictedJson(walletFile, payload);
  return {
    created: true,
    address: signer.address,
    walletFile,
    encrypted: Boolean(passphrase),
  };
}

/**
 * Load an optional Solana KeyPairSigner from env vars or local Solana burner file.
 */
export async function loadSolanaWalletSigner(
  env: NodeJS.ProcessEnv = process.env
): Promise<LoadedSolanaWallet> {
  const walletFile = getDefaultSolanaWalletFilePath(env);
  const passphrase = env.X402_WALLET_PASSPHRASE?.trim() || undefined;

  const pk = env.SOLANA_PRIVATE_KEY?.trim() || env.BUYER_SOLANA_PRIVATE_KEY?.trim();
  if (pk) {
    return {
      signer: await signerFromSolanaSecret(pk),
      source: "env_private_key",
      walletFile,
      encrypted: false,
    };
  }

  if (fs.existsSync(walletFile)) {
    const raw = JSON.parse(fs.readFileSync(walletFile, "utf8")) as SolanaBurnerFilePayload;
    const secret = raw.encrypted
      ? (() => {
          if (!passphrase) {
            throw new Error(
              `Solana wallet file ${walletFile} is passphrase-encrypted. Set X402_WALLET_PASSPHRASE in MCP env.`
            );
          }
          return decryptSecret(raw, passphrase);
        })()
      : raw.secretKey;
    return {
      signer: await signerFromSolanaSecret(secret),
      source: "burner_file",
      walletFile,
      encrypted: Boolean(raw.encrypted),
    };
  }

  if (env.X402_AUTO_SOLANA_WALLET?.trim().toLowerCase() === "true") {
    const initialized = await initSolanaBurnerWallet(env);
    const loaded = await loadSolanaWalletSigner({
      ...env,
      X402_SOLANA_WALLET_FILE: initialized.walletFile,
    });
    return {
      ...loaded,
      source: initialized.created ? "burner_file_created" : "burner_file",
    };
  }

  return {
    signer: null,
    source: "none",
    walletFile,
    encrypted: false,
  };
}
