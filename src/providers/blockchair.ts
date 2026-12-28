/**
 * Blockchair provider — multi-chain block explorer
 *
 * Supports Bitcoin, Bitcoin Cash, Litecoin, Dogecoin, Ethereum, eCash and Zcash. Free tier: limited
 * requests, dashboard queries. Auth: optional BLOCKCHAIR_API_KEY for higher limits.
 */

import type {
  ProviderCapabilities,
  ProviderConfig,
  ChainKey,
  Balance,
  Transaction,
  TxHistoryOptions,
  TxStatus,
  BlockInfo,
} from "../core/types.ts";
import { Provider } from "../core/provider.ts";
import { collectOpReturns } from "../core/script.ts";
import {
  AuthError,
  ExplorerError,
  HTTPError,
  NotFoundError,
  RateLimitError,
  UnsupportedChainError,
} from "../core/errors.ts";
import { buildQuery, normalizeBaseUrl } from "../core/client.ts";
import { create as createChain } from "@agntn/chains";
import { clampMaxResults, formatWei, historyPage } from "../core/types.ts";
import { assertSafePathSegment } from "../core/path-safety.ts";

const CHAIN_NAMES: Partial<Record<ChainKey, string>> = {
  bitcoin: "bitcoin",
  bitcoincash: "bitcoin-cash",
  litecoin: "litecoin",
  dogecoin: "dogecoin",
  ethereum: "ethereum",
  ecash: "ecash",
  zcash: "zcash",
};

/** Blockchair's UTXO-shaped chains and their base-unit decimals. */
const UTXO_DECIMALS: Partial<Record<ChainKey, number>> = {
  bitcoin: 8,
  bitcoincash: 8,
  litecoin: 8,
  dogecoin: 8,
  ecash: 2,
  zcash: 8,
};

const DEFAULT_BASE = "https://api.blockchair.com";

/** An address dashboard skips at most a million rows. */
const MAX_OFFSET = 1_000_000;

/* Blockchair's own statuses for an exceeded request limit (402, 435-437) and a blocked IP (430,
   434). Its docs say both clear on their own after a while, and a key lifts an IP block. */
const LIMIT_STATUSES: readonly number[] = [402, 430, 434, 435, 436, 437];
const BLOCK_STATUSES: readonly number[] = [430, 434];
/* A key Blockchair does not know also comes back as 402, and only the reason tells it apart
   from a spent limit: "Invalid API token. Please contact us at info@blockchair.com." */
const REJECTED_KEY = /\binvalid api (?:token|key)\b/i;

interface BlockchairResponse<T> {
  readonly data: T;
  readonly context: {
    readonly code: number;
    readonly error?: string;
    readonly limit?: string;
    readonly offset?: string;
    readonly state?: number;
  };
}

interface BlockchairAddressData {
  readonly address: {
    readonly type: string;
    readonly address: string;
    readonly balance: string | number;
    readonly balance_usd?: number;
    readonly received: string | number;
    readonly spent: string | number;
    readonly unspent_output_count: number;
    readonly first_seen_receiving?: string;
    readonly last_seen_receiving?: string;
    readonly transaction_count: number;
    readonly output_count: number;
    // ETH-specific
    readonly call_count?: number;
    readonly type_is_contract?: boolean;
  };
  readonly transactions?: readonly string[];
  /** Ethereum lists calls instead of hashes, and the genesis allocation has none. */
  readonly calls?: ReadonlyArray<{ readonly transaction_hash?: string | null }>;
  readonly utxo?: ReadonlyArray<{
    readonly block_id: number;
    readonly transaction_hash: string;
    readonly index: number;
    readonly value: number;
  }>;
}

interface BlockchairTxData {
  readonly transaction: {
    readonly hash: string;
    readonly block_id: number;
    readonly time: string;
    readonly output_total?: string | number;
    readonly fee: string | number;
    readonly sender?: string;
    readonly recipient?: string | null;
    readonly value?: string;
    readonly gas_used?: number;
    readonly gas_price?: string | number;
    readonly failed?: boolean;
    readonly input_hex?: string;
  };
  /** Outputs of a UTXO transaction; account chains leave the list out. */
  readonly outputs?: ReadonlyArray<{ readonly script_hex?: string }>;
}

interface BlockchairBlockData {
  readonly block: {
    readonly id: number;
    readonly hash: string;
    readonly parent_hash?: string;
    readonly time: string;
    readonly miner?: string;
    readonly transaction_count: number;
    readonly gas_used?: string | number;
    readonly gas_limit?: string | number;
    readonly base_fee_per_gas?: string | number;
  };
}

function chainName(chain: ChainKey): string {
  const name = CHAIN_NAMES[chain];
  if (!name) throw new UnsupportedChainError(chain, "blockchair");
  return name;
}

function toIsoTimestamp(timestamp: string): string {
  return new Date(`${timestamp.replace(" ", "T")}Z`).toISOString();
}

function firstRecord<T>(data: Readonly<Record<string, T>>): T | undefined {
  const key = Object.keys(data)[0];
  return key === undefined ? undefined : data[key];
}

/* The address dashboard knows only `limit` and `offset` over its latest hashes, newest first. */
function refuseHistoryOrder(options: Readonly<TxHistoryOptions> | undefined): void {
  if (options?.sort === "asc")
    throw new ExplorerError("Blockchair lists history newest first only", Blockchair.key);
  if (options?.startBlock !== undefined || options?.endBlock !== undefined)
    throw new ExplorerError("Blockchair history takes no block bounds", Blockchair.key);
}

/**
 * UTXO dashboards list hashes; Ethereum lists calls, sometimes several per transaction.
 *
 * @param {Readonly<BlockchairAddressData> | undefined} data - One address dashboard entry.
 * @returns {string[]} Its transaction hashes, newest first, each once.
 */
function historyHashes(data: Readonly<BlockchairAddressData> | undefined): string[] {
  if (data?.calls === undefined) return [...(data?.transactions ?? [])];
  const hashes = data.calls.map((call) => call.transaction_hash);
  return [...new Set(hashes.filter((hash) => typeof hash === "string"))];
}

async function fetchTransactionDetails(
  hashes: readonly string[],
  read: (hash: string) => Promise<Transaction>,
): Promise<Transaction[]> {
  const transactions: Transaction[] = [];
  for (const hash of hashes) {
    try {
      transactions.push(await read(hash));
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
  }
  return transactions;
}

function blockchairStatus(data: Readonly<BlockchairTxData["transaction"]>): TxStatus {
  if (data.block_id < 0) return "pending";
  return data.failed === true ? "failed" : "success";
}

function transactionValue(
  data: Readonly<BlockchairTxData["transaction"]>,
  decimals: number | undefined,
): string {
  return decimals === undefined ? (data.value ?? "0") : String(data.output_total ?? 0);
}

function isBlockchairContractCall(
  data: Readonly<BlockchairTxData["transaction"]>,
  decimals: number | undefined,
): boolean {
  return decimals === undefined && (data.input_hex?.length ?? 0) > 0;
}

function mapTransactionData(
  data: Readonly<BlockchairTxData["transaction"]>,
  chain: ChainKey,
  outputs: BlockchairTxData["outputs"] = [],
): Transaction {
  const decimals = UTXO_DECIMALS[chain];
  const value = transactionValue(data, decimals);
  return {
    hash: data.hash,
    blockNumber: data.block_id,
    timestamp: toIsoTimestamp(data.time),
    from: data.sender ?? "",
    to: data.recipient ?? null,
    value,
    valueFormatted: formatWei(value, decimals ?? 18),
    gasUsed: data.gas_used?.toString(),
    gasPrice: data.gas_price?.toString(),
    fee: String(data.fee),
    status: blockchairStatus(data),
    isContractInteraction: isBlockchairContractCall(data, decimals),
    tokenTransfers: [],
    opReturn: collectOpReturns(outputs.map((output) => output.script_hex)),
    raw: data as unknown as Record<string, unknown>,
  };
}

/* The reason Blockchair gives in `context.error`, when the body carries one. */
function limitReason(body: string | undefined): string | undefined {
  if (body === undefined) return undefined;
  try {
    const parsed = JSON.parse(body) as { context?: { error?: unknown } } | null;
    const reason = parsed?.context?.error;
    return typeof reason === "string" && reason !== "" ? reason : undefined;
  } catch {
    return undefined;
  }
}

export class Blockchair extends Provider {
  static readonly key = "blockchair";

  private apiKey: string | undefined;
  private readonly baseUrl: string;
  private defaultChain: ChainKey;

  constructor(config: Readonly<ProviderConfig>) {
    super(config);
    /* An empty variable is no key, as provider selection reads it: sent as `?key=`, it comes back
       as "Invalid API token". */
    this.apiKey = (config.apiKey ?? process.env.BLOCKCHAIR_API_KEY) || undefined;
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? DEFAULT_BASE);
    this.defaultChain = config.defaultChain ?? "ethereum";
  }
  get capabilities(): ProviderCapabilities {
    return {
      balances: true,
      txHistory: true,
      txDetail: true,
      utxos: false,
      pubkeys: false,
      contractInfo: false,
      tokenBalances: false,
      tokenTransfers: false,
      gasData: false,
      blockInfo: true,
    };
  }

  /* A limit or block comes back as a status outside HTTP, so it would otherwise leave as a bare
     HTTPError that no fallback picks up and that hides Blockchair's reason. A rejected key shares
     402 with a spent limit, but waiting never clears it, so it leaves as an AuthError. */
  private async read<T>(url: string): Promise<T> {
    try {
      return await this.getJSON<T>(url);
    } catch (error) {
      if (!(error instanceof HTTPError) || !LIMIT_STATUSES.includes(error.statusCode)) throw error;
      const reason = limitReason(error.body) ?? `HTTP ${error.statusCode}`;
      if (REJECTED_KEY.test(reason)) throw new AuthError(Blockchair.key, reason);
      const hint =
        !this.apiKey && BLOCK_STATUSES.includes(error.statusCode)
          ? "; set BLOCKCHAIR_API_KEY to lift the block"
          : "";
      throw new RateLimitError(Blockchair.key, undefined, `${reason}${hint}`);
    }
  }

  private buildUrl(
    chain: ChainKey,
    path: string,
    params: Readonly<Record<string, string | number | undefined>> = {},
  ): string {
    const cn = chainName(chain);
    const base = `${this.baseUrl}/${cn}`;
    const query = buildQuery({
      key: this.apiKey,
      ...params,
    });
    return `${base}${path}${query}`;
  }

  async getBalance(address: string, chain?: ChainKey): Promise<Balance> {
    const c = chain ?? this.defaultChain;
    assertSafePathSegment(address, "address");
    const url = this.buildUrl(c, `/dashboards/address/${encodeURIComponent(address)}`);
    const res = await this.read<BlockchairResponse<Record<string, BlockchairAddressData>>>(url);

    const key = Object.keys(res.data)[0];
    if (!key) throw new NotFoundError(`Address ${address}`, "blockchair");
    const data = res.data[key];
    if (!data) throw new NotFoundError(`Address ${address}`, "blockchair");
    const balance = String(data.address.balance);
    const utxoTotals =
      UTXO_DECIMALS[c] === undefined
        ? {}
        : {
            funded: String(data.address.received),
            spent: String(data.address.spent),
          };

    return this.snapshotBalance(
      {
        address,
        chain: c,
        balance,
        balanceFormatted: formatWei(balance, UTXO_DECIMALS[c] ?? 18),
        ...utxoTotals,
        symbol: createChain(c).symbol,
      },
      res.context.state === undefined ? {} : { blockNumber: res.context.state },
    );
  }

  async getTxHistory(
    address: string,
    chain?: ChainKey,
    options?: Readonly<TxHistoryOptions>,
  ): Promise<Transaction[]> {
    const c = chain ?? this.defaultChain;
    assertSafePathSegment(address, "address");
    refuseHistoryOrder(options);
    const { limit, offset } = historyPage(options, {
      maxRows: MAX_OFFSET + clampMaxResults(options?.limit),
      provider: this.name,
    });
    const url = this.buildUrl(c, `/dashboards/address/${encodeURIComponent(address)}`, {
      limit,
      offset: offset || undefined,
    });
    const res = await this.read<BlockchairResponse<Record<string, BlockchairAddressData>>>(url);

    const hashes = historyHashes(firstRecord(res.data));
    if (hashes.length === 0) return [];

    return fetchTransactionDetails(hashes.slice(0, limit), (hash) => this.getTxDetail(hash, c));
  }

  override async getTxDetail(hash: string, chain?: ChainKey): Promise<Transaction> {
    const c = chain ?? this.defaultChain;
    assertSafePathSegment(hash, "tx hash");
    const url = this.buildUrl(c, `/dashboards/transaction/${encodeURIComponent(hash)}`);
    const res = await this.read<BlockchairResponse<Record<string, BlockchairTxData>>>(url);

    const entry = firstRecord(res.data);
    if (!entry) throw new NotFoundError(`Transaction ${hash}`, "blockchair");
    return mapTransactionData(entry.transaction, c, entry.outputs);
  }

  override async getBlockInfo(blockNumber: number, chain?: ChainKey): Promise<BlockInfo> {
    const c = chain ?? this.defaultChain;
    assertSafePathSegment(String(blockNumber), "block number");
    const url = this.buildUrl(c, `/dashboards/blocks/${encodeURIComponent(String(blockNumber))}`);
    const res = await this.read<BlockchairResponse<Record<string, BlockchairBlockData>>>(url);

    const block = res.data[blockNumber]?.block;
    if (!block) throw new NotFoundError(`Block ${blockNumber}`, "blockchair");

    return {
      number: block.id,
      hash: block.hash,
      parentHash: block.parent_hash ?? "",
      timestamp: toIsoTimestamp(block.time),
      miner: block.miner ?? "",
      gasUsed: (block.gas_used ?? 0).toString(),
      gasLimit: (block.gas_limit ?? 0).toString(),
      txCount: block.transaction_count,
      baseFee: block.base_fee_per_gas?.toString(),
    };
  }
}
