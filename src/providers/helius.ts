/**
 * Helius provider - enhanced Solana transaction indexer API.
 *
 * https://www.helius.dev/docs/api-reference/enhanced-transactions
 */

import type {
  Balance,
  ChainKey,
  ProviderCapabilities,
  ProviderConfig,
  TokenBalance,
  TokenBalanceOptions,
  TokenTransfer,
  TokenTransferOptions,
  Transaction,
  TxHistoryOptions,
  TxStatus,
} from "../core/types.ts";
import { Provider } from "../core/provider.ts";
import { normalizeBaseUrl, buildQuery } from "../core/client.ts";
import {
  AuthError,
  ExplorerError,
  NotFoundError,
  UnsupportedChainError,
  UnsupportedOperationError,
} from "../core/errors.ts";
import { assertSafePathSegment } from "../core/path-safety.ts";
import { formatWei, historyPage, toTimestamp } from "../core/types.ts";

const DEFAULT_BASE = "https://mainnet.helius-rpc.com";

/** Largest page of enhanced transactions the address history endpoint returns. */
const HISTORY_PAGE_SIZE = 100;

/** A history read walks at most this many rows, 10 `before-signature` pages, to reach its page. */
const HISTORY_ROWS = 1000;

/** Largest page the DAS search endpoint accepts; it answers 1001 with a validation error. */
const DAS_PAGE_LIMIT = 1000;

/** Pages the holdings walk visits, so one owner cannot fan out an unbounded number of requests. */
const DAS_MAX_PAGES = 20;

/** Programs present in plain transfers that do not make a transaction a contract interaction. */
const SYSTEM_PROGRAMS = new Set([
  "11111111111111111111111111111111",
  "ComputeBudget111111111111111111111111111111",
]);

interface SplMovement {
  readonly mint: string;
  readonly tokenAmount: string;
  readonly fromUserAccount: string;
  readonly toUserAccount: string;
  readonly tokenStandard?: string;
}

/** A balance change gives the mint's scale, not the amount of an individual swap leg. */
interface TokenChange {
  readonly mint: string;
  readonly rawTokenAmount: { readonly decimals: number };
}

interface HeliusTransaction {
  readonly signature: string;
  readonly slot: number;
  readonly timestamp: number;
  readonly fee: string | number;
  readonly feePayer: string;
  readonly transactionError?: unknown;
  readonly tokenTransfers?: readonly SplMovement[];
  readonly accountData?: readonly { readonly tokenBalanceChanges?: readonly TokenChange[] }[];
  readonly instructions?: readonly { readonly programId: string }[];
}

/** JSON-RPC envelope shared by the DAS methods; failures arrive inside a 200 response. */
interface HeliusRpcResponse<T> {
  readonly result?: T;
  readonly error?: { readonly code: number; readonly message: string };
}

interface HeliusAsset {
  readonly id: string;
  readonly content?: { readonly metadata?: { readonly name?: string; readonly symbol?: string } };
  readonly token_info?: {
    readonly balance?: string | number;
    readonly decimals?: number;
    readonly symbol?: string;
    readonly price_info?: { readonly price_per_token?: number; readonly total_price?: number };
  };
}

/** The history query parameters for one order and slot range, and the cursor that pages it. */
interface HistoryQuery {
  readonly numberSourceKey?: string;
  readonly filters: Readonly<Record<string, string | number | undefined>>;
  readonly cursor: "before-signature" | "after-signature";
}

function transferUnits(amount: string, decimals: number): string {
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(amount);
  if (match) {
    const [, whole, fraction = "", exponent = "0"] = match;
    const digits = whole + fraction;
    const significant = digits.replace(/0+$/, "");
    if (!significant) return "0";
    const shift =
      decimals + Number(exponent) - fraction.length + digits.length - significant.length;
    if (shift >= 0 && shift < 20) {
      const units = BigInt(significant) * 10n ** BigInt(shift);
      if (units < 2n ** 64n) return String(units);
    }
  }
  throw new ExplorerError(
    "Helius transfer amount cannot be represented in exact mint units",
    Helius.key,
  );
}

function mintDecimals(tx: Readonly<HeliusTransaction>, mint: string): number {
  for (const account of tx.accountData ?? []) {
    const change = account.tokenBalanceChanges?.find((item) => item.mint === mint);
    if (change) return change.rawTokenAmount.decimals;
  }
  throw new ExplorerError(`Helius omitted decimals for ${mint} in ${tx.signature}`, Helius.key);
}

function matchesMovement(
  movement: Readonly<SplMovement>,
  address: string,
  token?: string,
): boolean {
  const { mint, fromUserAccount: from, toUserAccount: to } = movement;
  if (!from || !to || (from !== address && to !== address)) return false;
  return token === undefined || token === mint;
}

function* walletTransfers(
  tx: Readonly<HeliusTransaction>,
  address: string,
  token?: string,
): Generator<TokenTransfer> {
  if (tx.transactionError) return;
  for (const movement of tx.tokenTransfers ?? []) {
    if (!matchesMovement(movement, address, token)) continue;
    const { mint, fromUserAccount: from, toUserAccount: to, tokenStandard } = movement;
    if (tokenStandard && tokenStandard !== "Fungible" && tokenStandard !== "FungibleAsset")
      continue;

    const decimals = mintDecimals(tx, mint);
    const value = transferUnits(movement.tokenAmount, decimals);
    yield {
      contract: mint,
      symbol: mint,
      decimals,
      value,
      valueFormatted: formatWei(value, decimals),
      from,
      to,
      txHash: tx.signature,
      blockNumber: tx.slot,
      timestamp: toTimestamp(tx.timestamp),
    };
  }
}

function isSlot(value: number | undefined): boolean {
  return value === undefined || (Number.isSafeInteger(value) && value >= 0);
}

/**
 * Solana block numbers here are slots, so block bounds map onto Helius's inclusive slot filters.
 *
 * @param {Readonly<TxHistoryOptions>} options - The caller's order and block bounds.
 * @returns {HistoryQuery} The query parameters and the cursor that pages them.
 */
function historyQuery(options: Readonly<TxHistoryOptions> = {}): HistoryQuery {
  const { startBlock, endBlock } = options;
  if (!isSlot(startBlock) || !isSlot(endBlock) || (startBlock ?? 0) > (endBlock ?? Infinity)) {
    throw new ExplorerError(
      "Helius block bounds must be whole slots from 0 with startBlock <= endBlock",
      Helius.key,
    );
  }
  const ascending = options.sort === "asc";
  return {
    filters: {
      "sort-order": ascending ? "asc" : undefined,
      "gte-slot": startBlock,
      "lte-slot": endBlock,
    },
    cursor: ascending ? "after-signature" : "before-signature",
  };
}

const isNonSystemProgram = (instruction: Readonly<{ programId: string }>): boolean =>
  !SYSTEM_PROGRAMS.has(instruction.programId);

function tokenIdentity(asset: Readonly<HeliusAsset>): {
  readonly name?: string;
  readonly symbol: string;
} {
  const metadata = asset.content?.metadata;
  return {
    name: metadata?.name,
    symbol: metadata?.symbol ?? asset.token_info?.symbol ?? "",
  };
}

/* Read one holding off a DAS asset. Metaplex metadata names a token more often than its mint. */
function mapTokenBalance(asset: Readonly<HeliusAsset>): TokenBalance {
  const info = asset.token_info;
  const identity = tokenIdentity(asset);
  const decimals = info?.decimals ?? 0;
  const balance = String(info?.balance ?? "0");
  const price = info?.price_info;

  return {
    contract: asset.id,
    symbol: identity.symbol,
    name: identity.name,
    decimals,
    balance,
    balanceFormatted: formatWei(balance, decimals),
    priceUsd: price?.price_per_token,
    valueUsd: price?.total_price,
  };
}

function mapTransaction(raw: Readonly<HeliusTransaction>): Transaction {
  return {
    hash: raw.signature,
    blockNumber: raw.slot,
    timestamp: toTimestamp(raw.timestamp),
    from: raw.feePayer,
    to: null,
    value: "0",
    valueFormatted: "0",
    fee: String(raw.fee),
    status: (raw.transactionError === null || raw.transactionError === undefined
      ? "success"
      : "failed") as TxStatus,
    isContractInteraction: raw.instructions?.some(isNonSystemProgram) ?? false,
    tokenTransfers: [],
    raw: raw as unknown as Record<string, unknown>,
  };
}

export class Helius extends Provider {
  static readonly key = "helius";

  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(config: Readonly<ProviderConfig>) {
    super(config);
    const apiKey = config.apiKey ?? process.env.HELIUS_API_KEY ?? "";
    if (!apiKey) {
      throw new AuthError("helius", "Set HELIUS_API_KEY or pass apiKey in config");
    }
    this.apiKey = apiKey;
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? DEFAULT_BASE);
  }

  get capabilities(): ProviderCapabilities {
    return {
      balances: false,
      txHistory: true,
      txDetail: true,
      utxos: false,
      pubkeys: false,
      contractInfo: false,
      tokenBalances: true,
      tokenTransfers: true,
      gasData: false,
      blockInfo: false,
    };
  }

  private apiPost<T>(path: string, body: unknown): Promise<T> {
    return this.postJSON<T>(
      `${this.baseUrl}${path}${buildQuery({ "api-key": this.apiKey })}`,
      body,
    );
  }

  /* Call a DAS method on the RPC root and unwrap its JSON-RPC envelope. */
  private async rpc<T>(method: string, params: unknown): Promise<T> {
    const response = await this.apiPost<HeliusRpcResponse<T>>("/", {
      jsonrpc: "2.0",
      id: "explorers",
      method,
      params,
    });

    if (response.error) {
      throw new ExplorerError(`Helius API error: ${response.error.message}`, this.name);
    }
    if (response.result === null || response.result === undefined) {
      throw new ExplorerError(`Helius returned no result for ${method}`, this.name);
    }
    return response.result;
  }

  async getBalance(_address: string, chain?: ChainKey): Promise<Balance> {
    const c = chain ?? "solana";
    if (c !== "solana") throw new UnsupportedChainError(c, this.name);
    throw new UnsupportedOperationError("getBalance", this.name);
  }

  async getTxHistory(
    address: string,
    chain?: ChainKey,
    options?: Readonly<TxHistoryOptions>,
  ): Promise<Transaction[]> {
    const c = chain ?? "solana";
    if (c !== "solana") throw new UnsupportedChainError(c, this.name);
    assertSafePathSegment(address, "address");

    const { limit, offset } = historyPage(options, { maxRows: HISTORY_ROWS, provider: this.name });
    const transactions: HeliusTransaction[] = [];
    for await (const page of this.historyPages(address, historyQuery(options), offset + limit)) {
      transactions.push(...page);
    }
    return transactions.slice(offset).map(mapTransaction);
  }

  private async *historyPages(address: string, query: Readonly<HistoryQuery>, rows: number) {
    const path = `/v0/addresses/${encodeURIComponent(address)}/transactions`;
    let last: string | undefined;
    let remaining = rows;
    while (remaining > 0) {
      const size = Math.min(HISTORY_PAGE_SIZE, remaining);
      const params = buildQuery({
        "api-key": this.apiKey,
        limit: size,
        ...query.filters,
        [query.cursor]: last,
      });
      const page = await this.getJSON<HeliusTransaction[]>(`${this.baseUrl}${path}${params}`, {
        numberSourceKey: query.numberSourceKey,
      });
      yield page;
      const next = page.at(-1)?.signature;
      if (page.length < size || next === undefined || next === last) break;
      last = next;
      remaining -= page.length;
    }
  }

  override async getTokenTransfers(
    address: string,
    chain: ChainKey = "solana",
    options: Readonly<TokenTransferOptions> = {},
  ): Promise<TokenTransfer[]> {
    if (chain !== "solana") throw new UnsupportedChainError(chain, this.name);
    assertSafePathSegment(address, "address");
    const { limit, offset } = historyPage(options, { maxRows: HISTORY_ROWS, provider: this.name });
    const { filters, cursor } = historyQuery(options);
    const query = {
      filters: { ...filters, "token-accounts": "balanceChanged" },
      cursor,
      numberSourceKey: "tokenAmount",
    };
    const transfers: TokenTransfer[] = [];
    let skip = offset;
    for await (const page of this.historyPages(address, query, HISTORY_ROWS)) {
      for (const tx of page) {
        for (const transfer of walletTransfers(tx, address, options.token)) {
          if (skip > 0) {
            skip--;
            continue;
          }
          transfers.push(transfer);
          if (transfers.length === limit) return transfers;
        }
      }
    }
    return transfers;
  }

  /**
   * List an owner's fungible holdings. Airdrop spam pushes ordinary wallets past one page.
   *
   * @param {string} address - The `address` value.
   * @param {ChainKey} chain - The `chain` value.
   * @param {Readonly<TokenBalanceOptions>} options - The `options` value.
   * @returns {Promise<TokenBalance[]>} The resulting value.
   */
  override async getTokenBalances(
    address: string,
    chain?: ChainKey,
    options?: Readonly<TokenBalanceOptions>,
  ): Promise<TokenBalance[]> {
    const c = chain ?? "solana";
    if (c !== "solana") throw new UnsupportedChainError(c, this.name);

    const tokens: TokenBalance[] = [];
    for (let page = 1; page <= DAS_MAX_PAGES; page++) {
      const result = await this.rpc<{ items?: HeliusAsset[] }>("searchAssets", {
        ownerAddress: address,
        tokenType: "fungible",
        limit: DAS_PAGE_LIMIT,
        page,
      });
      const items = result.items ?? [];
      tokens.push(...items.map(mapTokenBalance));
      if (items.length < DAS_PAGE_LIMIT) break;
    }

    return options?.nonZeroOnly ? tokens.filter((token) => token.balance !== "0") : tokens;
  }

  override async getTxDetail(hash: string, chain?: ChainKey): Promise<Transaction> {
    const c = chain ?? "solana";
    if (c !== "solana") throw new UnsupportedChainError(c, this.name);

    const transactions = await this.apiPost<HeliusTransaction[]>("/v0/transactions", {
      transactions: [hash],
    });
    const transaction = transactions[0];
    if (!transaction) throw new NotFoundError(hash, this.name);
    return mapTransaction(transaction);
  }
}
