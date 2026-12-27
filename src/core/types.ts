/** Explorers — Unified block explorer provider types */

import { getChain } from "@agntn/chains";
import type { ChainKey } from "@agntn/chains";
import { ExplorerError } from "./errors.ts";

export type { ChainKey } from "@agntn/chains";

/** Transaction status */
export type TxStatus = "success" | "failed" | "pending";

/** Normalized fungible-token transfer */
export interface TokenTransfer {
  /** Token contract address */
  contract: string;
  /** Token symbol */
  symbol: string;
  /** Token name */
  name?: string;
  /** Token decimals */
  decimals: number;
  /** Transfer amount (raw, string to avoid float) */
  value: string;
  /** Human-readable amount */
  valueFormatted: string;
  /** From address */
  from: string;
  /** To address */
  to: string;
  /** Transaction hash */
  txHash: string;
  /** Block number */
  blockNumber: number;
  /** Timestamp (ISO) */
  timestamp?: string;
}

/** One data push carried by an OP_RETURN output */
export interface OpReturnPayload {
  /** Pushed bytes as lowercase hex, without the opcode and the push prefix */
  hex: string;
  /** UTF-8 reading of the payload, present only when the bytes are printable text */
  text?: string;
}

/** The data pushes of one OP_RETURN output script */
export interface OpReturnScript {
  /** Pushed payloads in script order */
  pushes: OpReturnPayload[];
  /** False when a non-push opcode or a truncated push stopped the read before the script ended */
  complete: boolean;
}

/** One Ordinals inscription revealed in an input witness */
export interface Inscription {
  /** Index of the input whose witness carries the envelope */
  input: number;
  /** MIME type the envelope declares, when it is one printable line */
  contentType?: string;
  /** Content encoding such as `br`, set when the body is compressed */
  contentEncoding?: string;
  /** Body length in bytes */
  size: number;
  /** Body as lowercase hex, left out when it is empty or runs past 4096 bytes */
  hex?: string;
  /** UTF-8 reading of the body, present only when it is printable text within the same cap */
  text?: string;
}

/** Normalized transaction */
export interface Transaction {
  /** Transaction hash */
  hash: string;
  /** Block number */
  blockNumber: number;
  /** Timestamp (ISO) */
  timestamp?: string;
  /** Sender; an empty string when the explorer names none */
  from: string;
  /** Recipient; null when the explorer names none, an empty string for an Arweave data upload */
  to: string | null;
  /** Address of the contract this transaction deployed, when the explorer reports one */
  createdContract?: string;
  /** Value in the chain's smallest native unit */
  value: string;
  /** Human-readable value in native token */
  valueFormatted: string;
  /** Execution units consumed, when the chain exposes them */
  gasUsed?: string;
  /** Price per execution unit in the chain's smallest native unit */
  gasPrice?: string;
  /** Total transaction fee in the chain's smallest native unit */
  fee?: string;
  /** Transaction status */
  status: TxStatus;
  /** Method ID (first 4 bytes of input data) */
  methodId?: string;
  /** Function name if decoded */
  functionName?: string;
  /** Whether this is a contract interaction */
  isContractInteraction: boolean;
  /** Token transfers within this tx */
  tokenTransfers: TokenTransfer[];
  /** Data pushed by the OP_RETURN outputs, on chains that carry them */
  opReturn?: OpReturnPayload[];
  /** Ordinals inscriptions in the input witnesses, read on transaction detail from Esplora */
  inscriptions?: Inscription[];
  /** Raw provider data */
  raw?: Record<string, unknown>;
}

/** Where an address has shown its public key on chain, if anywhere */
export interface PubkeyReveal {
  /** Address */
  address: string;
  /** Chain */
  chain: ChainKey;
  /** Hex key: compressed, uncompressed or a 32-byte taproot output key; null when none showed */
  pubkey: string | null;
  /** `spend` for a key in a spending input, `output` when a taproot address is the key itself */
  source: "spend" | "output" | null;
  /** The spend that showed the key, or the transaction paying the taproot address */
  txid: string | null;
  /** Whether the address spent; `true` beside a null key means the read missed how */
  spent: boolean;
}

/** Unspent output an address still controls */
export interface Utxo {
  /** Transaction that created the output */
  txid: string;
  /** Output index inside that transaction */
  vout: number;
  /** Value in the chain's smallest native unit */
  value: string;
  /** Human-readable value in native token */
  valueFormatted: string;
  /** Whether the funding transaction is in a block */
  confirmed: boolean;
  /** Block number of the funding transaction, or null while it waits in the mempool */
  blockNumber: number | null;
  /** Block hash of the funding transaction, or null while it waits in the mempool */
  blockHash: string | null;
  /** Timestamp (ISO) of the funding block */
  timestamp?: string;
}

/** Where one output of a transaction went, if anywhere yet */
export interface Outspend {
  /** Output index inside the transaction */
  vout: number;
  /** Address the output pays; null for a script without one, such as P2PK or OP_RETURN */
  address: string | null;
  /** Value in the chain's smallest native unit */
  value: string;
  /** Human-readable value in native token */
  valueFormatted: string;
  /** Whether a later transaction spent it; null when the explorer gave no answer for this output */
  spent: boolean | null;
  /** The transaction that spent it, or null while nothing has */
  txid: string | null;
  /** Input index of that spend inside its transaction */
  vin: number | null;
  /** Block of the spend, or null while it waits in the mempool or nothing has spent the output */
  blockNumber: number | null;
}

/** Normalized address balance */
export interface Balance {
  /** Address */
  address: string;
  /** Chain */
  chain: ChainKey;
  /** Time when the provider completed the read */
  fetchedAt: string;
  /** Chain height represented by the response, or null when unavailable */
  blockNumber: number | null;
  /** Block hash represented by the response, or null when unavailable */
  blockHash: string | null;
  /** Balance in the chain's smallest native unit */
  balance: string;
  /** Human-readable balance */
  balanceFormatted: string;
  /** Cumulative value received in the smallest native unit, when the provider exposes it */
  funded?: string;
  /** Cumulative value spent in the smallest native unit, when the provider exposes it */
  spent?: string;
  /** Signed mempool delta in base units, separate from balance; absent when unavailable. */
  unconfirmed?: string;
  /** Native token symbol (ETH, BNB, etc.) */
  symbol: string;
}

/** Fungible token holding for an address */
export interface TokenBalance {
  /** Token contract address */
  contract: string;
  /** Token symbol */
  symbol: string;
  /** Token name */
  name?: string;
  /** Token decimals */
  decimals: number;
  /** Balance (raw string) */
  balance: string;
  /** Human-readable balance */
  balanceFormatted: string;
  /** USD price if available */
  priceUsd?: number;
  /** USD value if available */
  valueUsd?: number;
}

/** Contract information */
export interface ContractInfo {
  /** Contract address */
  address: string;
  /** Whether verified (source code available) */
  isVerified: boolean;
  /** Whether it's a proxy contract */
  isProxy?: boolean;
  /** Implementation address if proxy */
  implementationAddress?: string;
  /** Contract name */
  name?: string;
  /** Compiler version */
  compilerVersion?: string;
  /** Contract ABI (JSON string) */
  abi?: string;
  /** Source code */
  sourceCode?: string;
  /** Whether it's a token (ERC-20/721/1155) */
  isToken?: boolean;
  /** Token standard if applicable */
  tokenStandard?: "ERC-20" | "ERC-721" | "ERC-1155";
  /** Creator address */
  creator?: string;
  /** Creation transaction hash */
  creationTxHash?: string;
}

/** Unit used by a provider's fee suggestions. */
export type GasUnit = "gwei" | "sat/vB" | "litoshi/vB" | "micro-lamports/CU" | "MIST" | "stroops";

/** Gas or fee-market data in provider-native units. */
export interface GasData {
  /** Chain */
  chain: ChainKey;
  /** Unit shared by all price fields in this result. */
  unit: GasUnit;
  /** Safe/low price */
  safeGasPrice?: string;
  /** Proposed/average price */
  proposedGasPrice?: string;
  /** Fast price */
  fastGasPrice?: string;
  /** Base fee */
  baseFee?: string;
  /** Suggested priority fee */
  priorityFee?: string;
}

/** Block info */
export interface BlockInfo {
  /** Block number */
  number: number;
  /** Block hash */
  hash: string;
  /** Parent hash */
  parentHash: string;
  /** Block header time (ISO) */
  timestamp: string;
  /** When the explorer received the block (ISO), if it reports that time */
  receivedAt?: string;
  /** Miner/validator address */
  miner: string;
  /** Gas used, absent where the explorer reports no gas at all, as on the Bitcoin family */
  gasUsed?: string;
  /** Gas limit, absent together with `gasUsed` */
  gasLimit?: string;
  /** Number of transactions */
  txCount: number;
  /** Base fee per gas (EIP-1559) */
  baseFee?: string;
  /** Header version, on chains with a Bitcoin-style header */
  version?: number;
  /** Merkle root of the block's transactions, as the explorer prints it */
  merkleRoot?: string;
  /** Compact difficulty target (`nBits`) */
  bits?: number;
  /** Header nonce */
  nonce?: number;
  /** Difficulty relative to the minimum target */
  difficulty?: number;
  /** Median time past over the last eleven blocks, this one included (ISO) */
  medianTime?: string;
  /** Serialized size in bytes */
  size?: number;
  /** Block weight in weight units (BIP 141) */
  weight?: number;
}

/** Feature flags for operations available on a provider at runtime. */
export interface ProviderCapabilities {
  /** Can get address balances */
  balances: boolean;
  /** Can list transaction history */
  txHistory: boolean;
  /** Can get single tx detail */
  txDetail: boolean;
  /** Can list the unspent outputs of an address */
  utxos: boolean;
  /** Can tell whether an address has shown its public key */
  pubkeys: boolean;
  /** Can tell where each output of a transaction went. Optional, so old providers compile */
  outspends?: boolean;
  /** Can return a transaction as serialized hex. Optional, so old providers compile */
  txHex?: boolean;
  /** Can get contract info (ABI, source) */
  contractInfo: boolean;
  /** Can get token holdings for address */
  tokenBalances: boolean;
  /** Can list token transfers involving an address */
  tokenTransfers: boolean;
  /** Can get gas estimates */
  gasData: boolean;
  /** Can get block info */
  blockInfo: boolean;
  /** Can filter tx history by tags. Optional, so older providers still compile */
  txHistoryTags?: boolean;
}

/** One tag a transaction must carry: this name with any of these values */
export interface TagFilter {
  readonly name: string;
  readonly values: readonly string[];
}

/** Options for tx history */
export interface TxHistoryOptions {
  /** Start block (inclusive) */
  startBlock?: number;
  /** End block (inclusive) */
  endBlock?: number;
  /** Sort order */
  sort?: "asc" | "desc";
  /** Max results */
  limit?: number;
  /** Page number (1-indexed) */
  page?: number;
  /** Tags every transaction must carry, read where `capabilities.txHistoryTags` is set */
  tags?: readonly TagFilter[];
}

/** Options for token transfer history */
export interface TokenTransferOptions extends Omit<TxHistoryOptions, "tags"> {
  /** Only include transfers of this token contract */
  token?: string;
}

/** Options for token balances */
export interface TokenBalanceOptions {
  /** Only include tokens with non-zero balance */
  nonZeroOnly?: boolean;
}

/** Shared construction options. Providers ignore fields they cannot use. */
export interface ProviderConfig {
  /** API key for providers that require one. */
  apiKey?: string;
  /** Custom API or RPC base URL when the provider supports an override. */
  baseUrl?: string;
  /** Request timeout in milliseconds. Defaults to 15 seconds. */
  timeout?: number;
  /** Fallback chain for multi-chain providers. */
  defaultChain?: ChainKey;
  /** Cancels every request the provider makes, rate limit waits included. */
  signal?: AbortSignal;
}

/**
 * Round a requested result limit and keep it inside the provider's range.
 *
 * A missing or zero limit uses `max`.
 *
 * @param {number} limit - The `limit` value.
 * @param {number} max - Provider-specific upper bound.
 * @returns {number} The resulting value.
 */
export function clampMaxResults(limit?: number, max = 100): number {
  if (!limit) return max;
  return Math.min(Math.max(1, Math.round(limit)), max);
}

/**
 * Turn `limit` and the 1-based `page` into the rows a history read keeps and the rows it skips.
 *
 * @param {Readonly<TxHistoryOptions> | undefined} options - The caller's `limit` and `page`.
 * @param {number} maxRows - The most rows a read may walk to reach its page.
 * @param {string} provider - The provider key the error names.
 * @param {number} maxLimit - The most rows the provider's API returns in one page.
 * @returns {{ limit: number; offset: number }} The clamped limit and the rows before the page.
 */
export function historyPage(
  options: Readonly<TxHistoryOptions> | undefined,
  maxRows: number,
  provider: string,
  maxLimit = 100,
): { limit: number; offset: number } {
  const limit = clampMaxResults(options?.limit, maxLimit);
  const page = options?.page ?? 1;
  if (!Number.isSafeInteger(page) || page < 1 || page * limit > maxRows) {
    throw new ExplorerError(
      `${provider} history requires a whole page from 1 and page * limit <= ${maxRows}`,
      provider,
    );
  }
  return { limit, offset: (page - 1) * limit };
}

/**
 * Convert a unix timestamp in seconds to an ISO 8601 string.
 *
 * @param {number} seconds - The `seconds` value.
 * @returns {string} The resulting value.
 */
export function toTimestamp(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

/**
 * Format a raw integer amount using token decimals, without float rounding.
 *
 * @example
 *   ```ts
 *   formatWei("1234500000000000000"); // '1.2345'
 *   ```
 *
 * @param {string | bigint} wei - The `wei` value.
 * @param {number} decimals - Number of fractional base-10 digits.
 * @returns {string} The resulting value.
 */
export function formatWei(wei: string | bigint, decimals = 18): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new RangeError(`Invalid decimals: ${decimals}`);
  }
  const w = typeof wei === "string" ? BigInt(wei) : wei;
  const negative = w < 0n;
  const abs = negative ? -w : w;
  const base = 10n ** BigInt(decimals);
  const intPart = abs / base;
  const fracPart = abs % base;
  const fracStr = fracPart.toString().padStart(decimals, "0").replace(/0+$/, "");
  const result = fracStr ? `${intPart}.${fracStr}` : `${intPart}`;
  return negative ? `-${result}` : result;
}

/**
 * Convert a hexadecimal integer into a decimal string.
 *
 * @example
 *   ```ts
 *   hexToWei("0xff"); // '255'
 *   ```
 *
 * @param {string} hex - The `hex` value.
 * @returns {string} The resulting value.
 */
export function hexToWei(hex: string): string {
  return BigInt(hex).toString();
}

/**
 * Multiply decimal integer strings without crossing the IEEE-754 boundary.
 *
 * @param {string} left - The `left` value.
 * @param {string} right - The `right` value.
 * @returns {string} The resulting value.
 */
export function multiplyIntegerStrings(left: string, right: string): string {
  return (BigInt(left) * BigInt(right)).toString();
}

/**
 * Normalize a canonical chain key, display name, or common CLI alias.
 *
 * Missing values default to `ethereum`. Unknown values are rejected, an empty string included, so a
 * typo cannot silently query the wrong network.
 *
 * @example
 *   ```ts
 *   normalizeChain("arb"); // 'arbitrum'
 *   ```
 *
 * @param {string} input - The `input` value.
 * @returns {ChainKey} The resulting value.
 */
export function normalizeChain(input?: string): ChainKey {
  try {
    return getChain(input).key;
  } catch {
    throw new RangeError(`Unknown chain: ${input}`);
  }
}
