import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

interface EncryptedBurnerFile {
  version: 2;
  encrypted: true;
  address: string;
  kdf: "scrypt";
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  createdAt: string;
  note: string;
}

type BurnerFilePayload = PlainBurnerFile | EncryptedBurnerFile;

const BURNER_NOTE =
  "Dedicated micro-spending Base USDC wallet for x402-web-tools-mcp. Fund only with small pocket money ($1-$5).";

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

function encryptKey(privateKey: `0x${string}`, address: string, passphrase: string): EncryptedBurnerFile {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(privateKey, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 2,
    encrypted: true,
    address,
    kdf: "scrypt",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    createdAt: new Date().toISOString(),
    note: BURNER_NOTE,
  };
}

function decryptKey(payload: EncryptedBurnerFile, passphrase: string): `0x${string}` {
  const key = crypto.scryptSync(passphrase, Buffer.from(payload.salt, "base64"), 32);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(payload.iv, "base64"));
  decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
  return normalizeHexKey(plain);
}

export function saveBurnerWalletFile(
  filePath: string,
  privateKey: `0x${string}`,
  passphrase?: string
): { address: string; encrypted: boolean } {
  const account = privateKeyToAccount(privateKey);
  const payload: BurnerFilePayload = passphrase
    ? encryptKey(privateKey, account.address, passphrase)
    : {
        version: 1,
        address: account.address,
        privateKey,
        createdAt: new Date().toISOString(),
        note: BURNER_NOTE,
      };

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Windows filesystems ignore POSIX chmod bits
  }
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
    return { signer: privateKeyToAccount(decryptKey(raw, passphrase)), encrypted: true };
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
