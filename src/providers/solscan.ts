/**
 * Solscan provider — indexed Solana explorer API.
 *
 * https://pro-api.solscan.io/pro-api-docs/v2.0
 */

import type {
  Balance,
  BlockInfo,
  ChainKey,
  ProviderCapabilities,
  ProviderConfig,
  TokenTransfer,
  TokenTransferOptions,
  Transaction,
  TxHistoryOptions,
  TxStatus,
} from "../core/types.ts";
import { Provider } from "../core/provider.ts";
import { normalizeBaseUrl, buildQuery } from "../core/client.ts";
import { AuthError, ExplorerError, UnsupportedChainError } from "../core/errors.ts";
import { assertSafePathSegment } from "../core/path-safety.ts";
import { formatWei, historyPage, toTimestamp } from "../core/types.ts";

const DEFAULT_BASE = "https://pro-api.solscan.io/v2.0";
const TRANSACTION_PAGE_SIZE = 40;

/** A history read walks at most this many rows, 25 `before` pages, to reach its page. */
const HISTORY_ROWS = 1000;

interface SolscanResponse<T> {
  readonly success: boolean;
  readonly data: T;
  readonly errors?: string | { readonly message?: string };
}

/** Solscan gives native SOL a lookalike address. Wrapped SOL ends in 2. */
const NATIVE_SOL = "So11111111111111111111111111111111111111111";
const TRANSFER_PAGE_SIZE = 100;

interface SolscanTransfer {
  readonly trans_id: string;
  readonly block_id: number;
  readonly block_time: number;
  readonly activity_type: string;
  readonly from_address: string;
  readonly to_address: string;
  readonly token_address: string;
  readonly token_decimals: number;
  readonly amount: number | string;
}

function matchesTransfer(row: Readonly<SolscanTransfer>, address: string, token?: string): boolean {
  const { token_address: mint, from_address: from, to_address: to } = row;
  if (row.activity_type !== "ACTIVITY_SPL_TRANSFER" || mint === NATIVE_SOL) return false;
  if (token !== undefined && mint !== token) return false;
  return Boolean(from && to && (from === address || to === address));
}

function mapTransfer(row: Readonly<SolscanTransfer>): TokenTransfer {
  const value = String(row.amount);
  return {
    contract: row.token_address,
    symbol: row.token_address,
    decimals: row.token_decimals,
    value,
    valueFormatted: formatWei(value, row.token_decimals),
    from: row.from_address,
    to: row.to_address,
    txHash: row.trans_id,
    blockNumber: row.block_id,
    timestamp: toTimestamp(row.block_time),
  };
}

function transferWindow(options: Readonly<TokenTransferOptions>) {
  if (options.startBlock !== undefined || options.endBlock !== undefined)
    throw new ExplorerError("Solscan account transfers take no slot bounds", Solscan.key);
  return historyPage(options, { maxRows: HISTORY_ROWS, provider: Solscan.key });
}

interface SolscanAccount {
  readonly account: string;
  readonly lamports: string | number;
}

type SolscanSigner = string | readonly string[];

interface SolscanAccountTransaction {
  readonly slot: number;
  readonly fee: string | number;
  readonly status: string;
  readonly signer: SolscanSigner;
  readonly block_time: number;
  readonly tx_hash: string;
  readonly program_ids?: readonly string[];
}

interface SolscanTransactionDetail {
  readonly tx_hash: string;
  readonly block_id: number;
  readonly block_time: number;
  readonly fee: string | number;
  readonly signer: SolscanSigner;
  readonly status: number;
  readonly compute_units_consumed?: string | number;
  readonly programs_involved?: readonly string[];
}

interface SolscanBlock {
  readonly fee_rewards: string | number;
  readonly transactions_count: number;
  readonly current_slot: number;
  readonly block_height: number;
  readonly block_time: number;
  readonly blockhash: string;
  readonly parent_slot: number;
}

function firstSigner(signer: SolscanSigner): string {
  return typeof signer === "string" ? signer : (signer[0] ?? "");
}

function mapAccountTransaction(raw: Readonly<SolscanAccountTransaction>): Transaction {
  return {
    hash: raw.tx_hash,
    blockNumber: raw.slot,
    timestamp: toTimestamp(raw.block_time),
    from: firstSigner(raw.signer),
    to: null,
    value: "0",
    valueFormatted: "0",
    fee: String(raw.fee),
    status: (raw.status.toLowerCase() === "success" ? "success" : "failed") as TxStatus,
    isContractInteraction: (raw.program_ids?.length ?? 0) > 0,
    tokenTransfers: [],
    raw: raw as unknown as Record<string, unknown>,
  };
}

/**
 * Account transactions only page back from the newest through `before`, with no order or slot filter.
 *
 * @param {Readonly<TxHistoryOptions>} options - The caller's history options.
 * @returns {{ limit: number; offset: number }} The page to walk to.
 */
function historyWindow(options: Readonly<TxHistoryOptions> = {}) {
  if (options.sort === "asc")
    throw new ExplorerError("Solscan lists account history newest first only", Solscan.key);
  if (options.startBlock !== undefined || options.endBlock !== undefined)
    throw new ExplorerError("Solscan account history takes no block bounds", Solscan.key);
  return historyPage(options, { maxRows: HISTORY_ROWS, provider: Solscan.key });
}

async function collectAccountTransactions(
  limit: number,
  readPage: (before: string | undefined) => Promise<SolscanAccountTransaction[]>,
): Promise<SolscanAccountTransaction[]> {
  const transactions: SolscanAccountTransaction[] = [];
  const seenCursors = new Set<string>();
  let before: string | undefined;

  while (transactions.length < limit) {
    const page = await readPage(before);
    const cursor = page.at(-1)?.tx_hash;
    if (cursor !== undefined && seenCursors.has(cursor)) break;
    transactions.push(...page.slice(0, limit - transactions.length));
    if (page.length < TRANSACTION_PAGE_SIZE || cursor === undefined) break;
    seenCursors.add(cursor);
    before = cursor;
  }
  return transactions;
}

function mapTransactionDetail(raw: Readonly<SolscanTransactionDetail>): Transaction {
  return {
    hash: raw.tx_hash,
    blockNumber: raw.block_id,
    timestamp: toTimestamp(raw.block_time),
    from: firstSigner(raw.signer),
    to: null,
    value: "0",
    valueFormatted: "0",
    gasUsed:
      raw.compute_units_consumed === undefined ? undefined : String(raw.compute_units_consumed),
    fee: String(raw.fee),
    status: (raw.status === 1 ? "success" : "failed") as TxStatus,
    isContractInteraction: (raw.programs_involved?.length ?? 0) > 0,
    tokenTransfers: [],
    raw: raw as unknown as Record<string, unknown>,
  };
}

export class Solscan extends Provider {
  static readonly key = "solscan";

  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(config: Readonly<ProviderConfig>) {
    super(config);
    const apiKey = config.apiKey ?? process.env.SOLSCAN_API_KEY ?? "";
    if (!apiKey) {
      throw new AuthError("solscan", "Set SOLSCAN_API_KEY or pass apiKey in config");
    }
    this.apiKey = apiKey;
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? DEFAULT_BASE);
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
      tokenTransfers: true,
      gasData: false,
      blockInfo: true,
    };
  }

  private async api<T>(
    path: string,
    params: Readonly<Record<string, string | number | undefined>>,
  ): Promise<T> {
    const response = await this.getJSON<SolscanResponse<T>>(
      `${this.baseUrl}${path}${buildQuery(params)}`,
      { headers: { token: this.apiKey } },
    );
    if (!response.success) {
      const detail =
        typeof response.errors === "string" ? response.errors : response.errors?.message;
      throw new ExplorerError(`Solscan API error${detail ? `: ${detail}` : ""}`, this.name);
    }
    return response.data;
  }

  async getBalance(address: string, chain?: ChainKey): Promise<Balance> {
    const c = chain ?? "solana";
    if (c !== "solana") throw new UnsupportedChainError(c, this.name);
    assertSafePathSegment(address, "address");

    const data = await this.api<SolscanAccount>("/account/detail", { address });
    const balance = String(data.lamports);
    return this.snapshotBalance({
      address,
      chain: "solana",
      balance,
      balanceFormatted: formatWei(balance, 9),
      symbol: "SOL",
    });
  }

  override async getTokenTransfers(
    address: string,
    chain: ChainKey = "solana",
    options: Readonly<TokenTransferOptions> = {},
  ): Promise<TokenTransfer[]> {
    if (chain !== "solana") throw new UnsupportedChainError(chain, this.name);
    assertSafePathSegment(address, "address");
    const { limit, offset } = transferWindow(options);
    const transfers: TokenTransfer[] = [];
    let skip = offset;
    for await (const rows of this.transferPages(address, options)) {
      for (const row of rows) {
        if (!matchesTransfer(row, address, options.token)) continue;
        if (skip > 0) {
          skip--;
          continue;
        }
        transfers.push(mapTransfer(row));
        if (transfers.length === limit) return transfers;
      }
    }
    return transfers;
  }

  private async *transferPages(address: string, options: Readonly<TokenTransferOptions>) {
    for (let page = 1; page <= HISTORY_ROWS / TRANSFER_PAGE_SIZE; page++) {
      const rows = await this.api<SolscanTransfer[]>("/account/transfer", {
        address,
        "activity_type[]": "ACTIVITY_SPL_TRANSFER",
        token: options.token,
        sort_order: options.sort ?? "desc",
        page,
        page_size: TRANSFER_PAGE_SIZE,
      });
      yield rows;
      if (rows.length < TRANSFER_PAGE_SIZE) break;
    }
  }

  async getTxHistory(
    address: string,
    chain?: ChainKey,
    options?: Readonly<TxHistoryOptions>,
  ): Promise<Transaction[]> {
    const c = chain ?? "solana";
    if (c !== "solana") throw new UnsupportedChainError(c, this.name);
    assertSafePathSegment(address, "address");

    const { limit, offset } = historyWindow(options);
    const transactions = await collectAccountTransactions(offset + limit, (before) =>
      this.api<SolscanAccountTransaction[]>("/account/transactions", {
        address,
        before,
        limit: TRANSACTION_PAGE_SIZE,
      }),
    );
    return transactions.slice(offset).map(mapAccountTransaction);
  }

  override async getTxDetail(hash: string, chain?: ChainKey): Promise<Transaction> {
    const c = chain ?? "solana";
    if (c !== "solana") throw new UnsupportedChainError(c, this.name);
    assertSafePathSegment(hash, "tx hash");

    const transaction = await this.api<SolscanTransactionDetail>("/transaction/detail", {
      tx: hash,
    });
    return mapTransactionDetail(transaction);
  }

  override async getBlockInfo(blockNumber: number, chain?: ChainKey): Promise<BlockInfo> {
    const c = chain ?? "solana";
    if (c !== "solana") throw new UnsupportedChainError(c, this.name);
    assertSafePathSegment(String(blockNumber), "block number");

    const block = await this.api<SolscanBlock>("/block/detail", { block: blockNumber });
    return {
      number: block.current_slot,
      hash: block.blockhash,
      parentHash: String(block.parent_slot),
      timestamp: toTimestamp(block.block_time),
      miner: "",
      gasUsed: String(block.fee_rewards),
      gasLimit: "0",
      txCount: block.transactions_count,
    };
  }
}
